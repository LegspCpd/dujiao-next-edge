import { uuid } from '../../core/crypto';
import { nowIso, rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { ORDER_STATUS, getOrderById, syncParentStatus, type OrderEntity } from '../order/service';

export { syncParentStatus };
import { connectionPresenter, getAdapterForConnection, getConnectionByID, type SiteConnection } from '../siteconnection/service';
import { isUpstreamCancelNotAllowed, type UpstreamFulfillment, type UpstreamOrderDetail } from '../upstream/adapter';
import { enqueueNotificationEvent } from '../notification/service';
import { sendOrderStatusEmailForOrder } from '../order/email';
import { notifyBotOrderFulfilled } from '../botnotify/service';
import { enqueueDownstreamCallback } from '../downstreamcallback/service';

export const PROCUREMENT_STATUS = {
  pending: 'pending',
  accepted: 'accepted',
  failed: 'failed',
  rejected: 'rejected',
  fulfilled: 'fulfilled',
  completed: 'completed',
  canceled: 'canceled',
  partiallyRefunded: 'partially_refunded',
  refunded: 'refunded',
} as const;

const PAYLOAD_PREVIEW_MAX_LINES = 100;

export interface ProcurementRow {
  id: number;
  connection_id: number;
  local_order_id: number;
  local_order_no: string;
  upstream_order_id: number;
  upstream_order_no: string;
  status: string;
  upstream_amount: string;
  upstream_currency: string;
  local_sell_amount: string;
  currency: string;
  error_message: string;
  retry_count: number;
  next_retry_at: string | null;
  upstream_payload: string;
  trace_id: string;
  created_at: string | null;
  updated_at: string | null;
}

function toProcurement(row: Record<string, unknown>): ProcurementRow {
  return {
    id: rowInt(row.id),
    connection_id: rowInt(row.connection_id),
    local_order_id: rowInt(row.local_order_id),
    local_order_no: rowString(row.local_order_no),
    upstream_order_id: rowInt(row.upstream_order_id),
    upstream_order_no: rowString(row.upstream_order_no),
    status: rowString(row.status) || 'pending',
    upstream_amount: formatMoney(parseMoney(row.upstream_amount)),
    upstream_currency: rowString(row.upstream_currency),
    local_sell_amount: formatMoney(parseMoney(row.local_sell_amount)),
    currency: rowString(row.currency),
    error_message: rowString(row.error_message),
    retry_count: rowInt(row.retry_count),
    next_retry_at: rowTime(row.next_retry_at),
    upstream_payload: rowString(row.upstream_payload),
    trace_id: rowString(row.trace_id),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export interface LocalOrderSnapshot {
  id: number;
  order_no: string;
  parent_id?: number;
  user_id?: number;
  guest_email?: string;
  status: string;
  currency: string;
  total_amount: string;
  refunded_amount: string;
  items: Array<Record<string, unknown>>;
}

function mapLocalOrder(order: OrderEntity): LocalOrderSnapshot {
  const out: LocalOrderSnapshot = {
    id: order.id,
    order_no: order.order_no,
    status: order.status,
    currency: order.currency,
    total_amount: order.total_amount,
    refunded_amount: order.refunded_amount,
    items: order.items.map((item) => ({
      product_id: item.product_id,
      sku_id: item.sku_id,
      title: item.title_json,
      sku_snapshot: item.sku_snapshot_json,
      cost_price: item.cost_price,
      quantity: item.quantity,
      total_price: item.total_price,
      fulfillment_type: item.fulfillment_type,
      manual_form_submission: item.manual_form_submission_json,
    })),
  };
  if (order.parent_id !== null && order.parent_id !== undefined) out.parent_id = order.parent_id;
  if (order.user_id) out.user_id = order.user_id;
  if (order.guest_email) out.guest_email = order.guest_email;
  return out;
}

export interface ProcurementPresenter {
  [key: string]: unknown;
}

function procurementPresenter(
  p: ProcurementRow,
  connection?: Record<string, unknown> | null,
  localOrder?: LocalOrderSnapshot | null,
  parentOrderNo?: string,
  upstreamRefundRecords?: Array<Record<string, unknown>>,
  upstreamRefundedAmount?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: p.id,
    connection_id: p.connection_id,
    local_order_id: p.local_order_id,
    local_order_no: p.local_order_no,
  };
  if (p.upstream_order_no) out.upstream_order_no = p.upstream_order_no;
  out.status = p.status;
  out.upstream_amount = p.upstream_amount;
  out.upstream_currency = p.upstream_currency;
  out.local_sell_amount = p.local_sell_amount;
  out.currency = p.currency;
  if (p.error_message) out.error_message = p.error_message;
  out.retry_count = p.retry_count;
  if (p.next_retry_at) out.next_retry_at = p.next_retry_at;
  if (p.upstream_payload) out.upstream_payload = p.upstream_payload;
  out.upstream_payload_line_count = p.upstream_payload ? p.upstream_payload.split('\n').length : 0;
  out.trace_id = p.trace_id;
  out.created_at = p.created_at;
  out.updated_at = p.updated_at;
  if (connection) out.connection = connection;
  if (localOrder) out.local_order = localOrder;
  if (parentOrderNo) out.parent_order_no = parentOrderNo;
  if (upstreamRefundRecords && upstreamRefundRecords.length) out.upstream_refund_records = upstreamRefundRecords;
  if (upstreamRefundedAmount) out.upstream_refunded_amount = upstreamRefundedAmount;
  return out;
}

async function getProcurementRowByID(db: Db, id: number): Promise<ProcurementRow | null> {
  const row = await db.get('SELECT * FROM procurement_orders WHERE deleted_at IS NULL AND id = ? LIMIT 1', [id]);
  return row ? toProcurement(row) : null;
}

async function attachLocalOrders(c: Ctx, rows: ProcurementRow[]): Promise<Map<number, LocalOrderSnapshot>> {
  const map = new Map<number, LocalOrderSnapshot>();
  for (const row of rows) {
    if (!row.local_order_id || map.has(row.local_order_id)) continue;
    const order = await getOrderById(c.db, row.local_order_id);
    if (order) map.set(row.local_order_id, mapLocalOrder(order));
  }
  return map;
}

async function fillParentOrderNos(c: Ctx, snapshots: LocalOrderSnapshot[]): Promise<Map<number, string>> {
  const parentNos = new Map<number, string>();
  const parentIds = Array.from(new Set(snapshots.map((s) => s.parent_id ?? 0).filter((x) => x > 0)));
  if (!parentIds.length) return parentNos;
  const placeholders = parentIds.map(() => '?').join(', ');
  const rows = await c.db.all(
    `SELECT id, order_no, refunded_amount FROM orders WHERE deleted_at IS NULL AND id IN (${placeholders})`,
    parentIds,
  );
  const parentMap = new Map<number, { order_no: string; refunded_amount: string }>();
  for (const row of rows) {
    parentMap.set(rowInt(row.id), {
      order_no: rowString(row.order_no),
      refunded_amount: formatMoney(parseMoney(row.refunded_amount)),
    });
  }
  for (const snap of snapshots) {
    if (!snap.parent_id) continue;
    const parent = parentMap.get(snap.parent_id);
    if (!parent) continue;
    parentNos.set(snap.id, parent.order_no);
    if (parseMoney(snap.refunded_amount) <= 0n && parseMoney(parent.refunded_amount) > 0n) {
      snap.refunded_amount = parent.refunded_amount;
    }
  }
  return parentNos;
}

function shouldSyncUpstreamRefundStatus(status: string): boolean {
  return ['fulfilled', 'completed', 'partially_refunded', 'refunded'].includes(status.toLowerCase().trim());
}

function normalizeUpstreamStatus(status: string): string {
  return String(status ?? '').trim().toLowerCase();
}

function parseRecordCreatedAt(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return v * 1000;
  const s = String(v).trim();
  if (!s) return null;
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + (s.includes('Z') ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function buildUpstreamRefundRecords(records: Array<Record<string, unknown>> | undefined): Array<Record<string, unknown>> {
  if (!records || !records.length) return [];
  const normalized = records.map((r) => ({ ...r }));
  normalized.sort((a, b) => {
    const ta = parseRecordCreatedAt(a.created_at);
    const tb = parseRecordCreatedAt(b.created_at);
    if (ta !== null && tb !== null) return ta === tb ? 0 : ta - tb;
    if (ta !== null) return -1;
    if (tb !== null) return 1;
    return 0;
  });
  normalized.forEach((r, i) => {
    r.id = i + 1;
  });
  return normalized;
}

async function fillUpstreamRefundRecords(c: Ctx, order: ProcurementRow): Promise<{
  records: Array<Record<string, unknown>>;
  refundedAmount: string;
}> {
  if (!order.upstream_order_id || !shouldSyncUpstreamRefundStatus(order.status)) {
    return { records: [], refundedAmount: '' };
  }
  let detail: UpstreamOrderDetail;
  try {
    const conn = await getConnectionByID(c.db, order.connection_id);
    if (!conn) return { records: [], refundedAmount: '' };
    const adapter = await getAdapterForConnection(c, conn);
    detail = await adapter.getOrder(order.upstream_order_id);
  } catch {
    return { records: [], refundedAmount: '' };
  }
  if (!detail) return { records: [], refundedAmount: '' };
  const records = buildUpstreamRefundRecords(detail.refund_records);
  const refundedRaw = String(detail.refunded_amount ?? '').trim();
  const refundedAmount = refundedRaw && parseMoney(refundedRaw) > 0n ? refundedRaw : '';
  const upstreamStatus = normalizeUpstreamStatus(detail.status);
  if (upstreamStatus === 'refunded' || upstreamStatus === 'partially_refunded') {
    const target = upstreamStatus === 'refunded' ? PROCUREMENT_STATUS.refunded : PROCUREMENT_STATUS.partiallyRefunded;
    if (order.status.toLowerCase() !== target) {
      const now = nowIso();
      await c.db.run(
        'UPDATE procurement_orders SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?',
        [target, now, order.id, order.status],
      );
      order.status = target;
    }
  }
  return { records, refundedAmount };
}

// ---------- queries ----------

export interface ProcurementListFilter {
  connectionId?: number;
  status?: string;
  localOrderNo?: string;
  upstreamOrderNo?: string;
  createdFrom?: string;
  createdTo?: string;
  page: number;
  pageSize: number;
}

function buildFilterSql(filter: ProcurementListFilter, includeStatus: boolean): { whereSql: string; params: unknown[] } {
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (filter.connectionId && filter.connectionId > 0) {
    where.push('connection_id = ?');
    params.push(filter.connectionId);
  }
  if (includeStatus && filter.status) {
    where.push('status = ?');
    params.push(filter.status);
  }
  if (filter.localOrderNo) {
    where.push('local_order_no = ?');
    params.push(filter.localOrderNo);
  }
  if (filter.upstreamOrderNo) {
    where.push('upstream_order_no = ?');
    params.push(filter.upstreamOrderNo);
  }
  if (filter.createdFrom) {
    where.push('created_at >= ?');
    params.push(filter.createdFrom);
  }
  if (filter.createdTo) {
    where.push('created_at <= ?');
    params.push(filter.createdTo);
  }
  return { whereSql: where.join(' AND '), params };
}

export async function listProcurementOrders(c: Ctx, filter: ProcurementListFilter): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const { whereSql, params } = buildFilterSql(filter, true);
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM procurement_orders WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const offset = (filter.page - 1) * filter.pageSize;
  const rawRows = await c.db.all(
    `SELECT * FROM procurement_orders WHERE ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...params, filter.pageSize, offset],
  );
  const orders = rawRows.map(toProcurement);
  const localMap = await attachLocalOrders(c, orders);
  const snapshots = Array.from(localMap.values());
  const parentNos = await fillParentOrderNos(c, snapshots);
  const connMap = new Map<number, Record<string, unknown>>();
  for (const connId of new Set(orders.map((o) => o.connection_id))) {
    const conn = await getConnectionByID(c.db, connId);
    if (conn) connMap.set(connId, connectionPresenter(conn));
  }
  const deadline = Date.now() + 5000;
  const out: Array<Record<string, unknown>> = [];
  for (const order of orders) {
    let records: Array<Record<string, unknown>> = [];
    let refundedAmount = '';
    if (Date.now() < deadline) {
      const res = await fillUpstreamRefundRecords(c, order);
      records = res.records;
      refundedAmount = res.refundedAmount;
    }
    const local = localMap.get(order.local_order_id) ?? null;
    out.push(
      procurementPresenter(
        order,
        connMap.get(order.connection_id) ?? null,
        local,
        local ? parentNos.get(local.id) : undefined,
        records,
        refundedAmount,
      ),
    );
  }
  return { rows: out, total };
}

export async function statsProcurementByStatus(c: Ctx, filter: ProcurementListFilter): Promise<{ total: number; by_status: Record<string, number> }> {
  const { whereSql, params } = buildFilterSql(filter, false);
  const rows = await c.db.all<{ status: unknown; count: unknown }>(
    `SELECT status, COUNT(*) AS count FROM procurement_orders WHERE ${whereSql} GROUP BY status`,
    params,
  );
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    const count = rowInt(row.count);
    byStatus[rowString(row.status)] = count;
    total += count;
  }
  return { total, by_status: byStatus };
}

export async function getProcurementOrderDetail(c: Ctx, id: number): Promise<Record<string, unknown>> {
  const order = await getProcurementRowByID(c.db, id);
  if (!order) throw new ApiError(404, 'error.procurement_not_found');
  const localMap = await attachLocalOrders(c, [order]);
  const local = localMap.get(order.local_order_id) ?? null;
  const parentNos = local ? await fillParentOrderNos(c, [local]) : new Map<number, string>();
  const conn = await getConnectionByID(c.db, order.connection_id);
  const { records, refundedAmount } = await fillUpstreamRefundRecords(c, order);
  const presenter = procurementPresenter(
    order,
    conn ? connectionPresenter(conn) : null,
    local,
    local ? parentNos.get(local.id) : undefined,
    records,
    refundedAmount,
  );
  const payload = order.upstream_payload;
  if (payload) {
    const lines = payload.split('\n');
    presenter.upstream_payload_line_count = lines.length;
    if (lines.length > PAYLOAD_PREVIEW_MAX_LINES) {
      presenter.upstream_payload = lines.slice(0, PAYLOAD_PREVIEW_MAX_LINES).join('\n');
    }
  }
  return presenter;
}

export async function getProcurementPayload(c: Ctx, id: number): Promise<{ payload: string; id: number }> {
  const order = await getProcurementRowByID(c.db, id);
  if (!order) throw new ApiError(404, 'error.procurement_not_found');
  if (!order.upstream_payload) throw new ApiError(404, 'error.fulfillment_not_found');
  return { payload: order.upstream_payload, id: order.id };
}

// ---------- lifecycle helpers ----------

export async function deliverUpstreamOrder(
  c: Ctx,
  orderId: number,
  fulfillment: UpstreamFulfillment | null,
  now: string,
): Promise<boolean> {
  const fulfillmentId = fulfillment ? await c.db.nextId('fulfillments') : 0;
  let delivered = false;
  await c.db.tx(async (tx) => {
    const order = await tx.get<Record<string, unknown>>('SELECT status FROM orders WHERE id = ? AND deleted_at IS NULL', [orderId]);
    if (!order) return;
    const status = rowString(order.status);
    if (status === ORDER_STATUS.refunded || status === ORDER_STATUS.canceled) return;
    if (fulfillment) {
      const existing = await tx.get('SELECT id FROM fulfillments WHERE order_id = ? AND deleted_at IS NULL LIMIT 1', [orderId]);
      if (!existing) {
        await tx.run(
          `INSERT INTO fulfillments (id, order_id, type, status, payload, logistics_json, delivered_at, created_at, updated_at)
           VALUES (?, ?, 'upstream', 'delivered', ?, ?, ?, ?, ?)`,
          [
            fulfillmentId,
            orderId,
            fulfillment.payload ?? '',
            JSON.stringify(fulfillment.delivery_data ?? {}),
            fulfillment.delivered_at || now,
            now,
            now,
          ],
        );
      }
    }
    await tx.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
      ORDER_STATUS.delivered,
      now,
      orderId,
    ]);
    await tx.guard(`(SELECT status FROM orders WHERE id = ${orderId}) = 'delivered'`);
    delivered = true;
  });
  return delivered;
}

function isUpstreamTransitionAllowed(current: string, upstreamStatus: string): boolean {
  if (upstreamStatus === 'partially_refunded') return current !== PROCUREMENT_STATUS.refunded;
  if (['delivered', 'completed', 'fulfilled', 'canceled'].includes(upstreamStatus)) {
    return ![
      PROCUREMENT_STATUS.fulfilled,
      PROCUREMENT_STATUS.completed,
      PROCUREMENT_STATUS.refunded,
      PROCUREMENT_STATUS.canceled,
    ].includes(current as any);
  }
  return true;
}

async function notifyProcurementFailure(c: Ctx, procOrder: ProcurementRow, errMsg: string): Promise<void> {
  console.error('[procurement] failure', procOrder.id, errMsg);
  await enqueueNotificationEvent(c, {
    eventType: 'exception_alert',
    bizType: 'procurement',
    bizId: procOrder.id,
    data: {
      procurement_order_id: procOrder.id,
      local_order_no: procOrder.local_order_no,
      error: errMsg,
    },
  });
}

async function rollbackLocalOrderOnProcurementFailure(c: Ctx, procOrder: ProcurementRow, errMsg: string): Promise<void> {
  const localOrder = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE deleted_at IS NULL AND id = ?', [
    procOrder.local_order_id,
  ]);
  if (localOrder && rowString(localOrder.status) === ORDER_STATUS.fulfilling) {
    const now = nowIso();
    await c.db.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [ORDER_STATUS.paid, now, procOrder.local_order_id]);
    const parentId = rowIntOrNull(localOrder.parent_id);
    if (parentId) await syncParentStatus(c, parentId, now);
  }
  await notifyProcurementFailure(c, procOrder, errMsg);
}

export async function handleUpstreamCallback(
  c: Ctx,
  procOrderId: number,
  upstreamStatusRaw: string,
  fulfillment: UpstreamFulfillment | null,
): Promise<void> {
  const procOrder = await getProcurementRowByID(c.db, procOrderId);
  if (!procOrder) throw new ApiError(404, 'error.procurement_not_found');
  const now = nowIso();
  const upstreamStatus = normalizeUpstreamStatus(upstreamStatusRaw);
  if (!isUpstreamTransitionAllowed(procOrder.status, upstreamStatus)) return;

  if (['delivered', 'completed', 'fulfilled'].includes(upstreamStatus)) {
    const delivered = await deliverUpstreamOrder(c, procOrder.local_order_id, fulfillment, now);
    const payload = fulfillment?.payload ?? procOrder.upstream_payload;
    const res = await c.db.run(
      `UPDATE procurement_orders SET status = ?, upstream_payload = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [PROCUREMENT_STATUS.fulfilled, payload, now, procOrder.id, procOrder.status],
    );
    if (res.changes !== 1) return;
    if (!delivered) {
      console.error('[procurement] upstream delivered after local order refunded/canceled', procOrder.id, procOrder.local_order_id);
      await notifyProcurementFailure(c, procOrder, 'upstream delivered after local order was refunded or canceled');
      return;
    }
    const localOrder = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE deleted_at IS NULL AND id = ?', [
      procOrder.local_order_id,
    ]);
    const parentId = localOrder ? rowIntOrNull(localOrder.parent_id) : null;
    if (parentId) {
      const parentStatus = await syncParentStatus(c, parentId, now);
      const status = parentStatus || ORDER_STATUS.delivered;
      if (status !== ORDER_STATUS.canceled) await sendOrderStatusEmailForOrder(c, parentId, status);
    } else if (localOrder) {
      await sendOrderStatusEmailForOrder(c, rowInt(localOrder.id), ORDER_STATUS.delivered);
    }
    await enqueueDownstreamCallback(c.db, procOrder.local_order_id, c);
    if (parentId) await enqueueDownstreamCallback(c.db, parentId, c);
    if (localOrder) {
      const notifyOrderId = parentId ?? rowInt(localOrder.id);
      await notifyBotOrderFulfilled(c, { id: notifyOrderId, user_id: rowInt(localOrder.user_id) });
    }
    return;
  }

  if (upstreamStatus === 'canceled') {
    const res = await c.db.run(
      `UPDATE procurement_orders SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [PROCUREMENT_STATUS.canceled, now, procOrder.id, procOrder.status],
    );
    if (res.changes !== 1) return;
    await rollbackLocalOrderOnProcurementFailure(c, procOrder, 'upstream canceled order');
    return;
  }

  if (upstreamStatus === 'refunded' || upstreamStatus === 'partially_refunded') {
    const target = upstreamStatus === 'refunded' ? PROCUREMENT_STATUS.refunded : PROCUREMENT_STATUS.partiallyRefunded;
    const payload = fulfillment?.payload ?? procOrder.upstream_payload;
    await c.db.run(
      `UPDATE procurement_orders SET status = ?, upstream_payload = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [target, payload, now, procOrder.id, procOrder.status],
    );
  }
}

// ---------- submission ----------

function parseRetryIntervals(raw: string): number[] {
  const cleaned = String(raw ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
  const fallback = [30, 60, 300];
  if (!cleaned) return fallback;
  const intervals = cleaned
    .split(',')
    .map((p) => Number(p.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  return intervals.length ? intervals : fallback;
}

function isRetryableErrorCode(code: string): boolean {
  const nonRetryable = new Set([
    'insufficient_balance',
    'payment_failed',
    'product_unavailable',
    'sku_unavailable',
    'invalid_request',
    'unauthorized',
    'forbidden',
    'duplicate_order',
    'product_out_of_stock',
  ]);
  return !nonRetryable.has(String(code ?? '').trim().toLowerCase());
}

async function handleSubmitFailure(
  c: Ctx,
  procOrder: ProcurementRow,
  conn: SiteConnection,
  errMsg: string,
  retryable: boolean,
): Promise<void> {
  const now = nowIso();
  if (retryable && procOrder.retry_count < conn.retry_max) {
    const intervals = parseRetryIntervals(conn.retry_intervals);
    const idx = Math.min(procOrder.retry_count, intervals.length - 1);
    const nextRetry = new Date(Date.now() + intervals[idx] * 1000).toISOString();
    await c.db.run(
      `UPDATE procurement_orders SET status = ?, retry_count = ?, next_retry_at = ?, error_message = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [PROCUREMENT_STATUS.failed, procOrder.retry_count + 1, nextRetry, errMsg, now, procOrder.id, procOrder.status],
    );
    return;
  }
  const res = await c.db.run(
    `UPDATE procurement_orders SET status = ?, error_message = ?, updated_at = ?
     WHERE id = ? AND deleted_at IS NULL AND status = ?`,
    [PROCUREMENT_STATUS.rejected, errMsg, now, procOrder.id, procOrder.status],
  );
  if (res.changes === 1) {
    await rollbackLocalOrderOnProcurementFailure(c, procOrder, errMsg);
  }
}

export async function submitProcurementOrder(c: Ctx, procOrderId: number): Promise<void> {
  const procOrder = await getProcurementRowByID(c.db, procOrderId);
  if (!procOrder) throw new ApiError(404, 'error.procurement_not_found');
  if (procOrder.status !== PROCUREMENT_STATUS.pending && procOrder.status !== PROCUREMENT_STATUS.failed) {
    throw new ApiError(400, 'procurement order status invalid');
  }
  const conn = await getConnectionByID(c.db, procOrder.connection_id);
  if (!conn) {
    const now = nowIso();
    const res = await c.db.run(
      `UPDATE procurement_orders SET status = ?, error_message = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [PROCUREMENT_STATUS.rejected, `connection ${procOrder.connection_id} not found`, now, procOrder.id, procOrder.status],
    );
    if (res.changes === 1) await rollbackLocalOrderOnProcurementFailure(c, procOrder, 'connection not found');
    return;
  }
  const localOrder = await getOrderById(c.db, procOrder.local_order_id);
  if (!localOrder) {
    const now = nowIso();
    const res = await c.db.run(
      `UPDATE procurement_orders SET status = ?, error_message = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [PROCUREMENT_STATUS.rejected, `local order ${procOrder.local_order_id} not found`, now, procOrder.id, procOrder.status],
    );
    if (res.changes === 1) await rollbackLocalOrderOnProcurementFailure(c, procOrder, 'local order not found');
    return;
  }
  if (localOrder.status !== ORDER_STATUS.paid && localOrder.status !== ORDER_STATUS.fulfilling) {
    const now = nowIso();
    const msg = `local order ${localOrder.id} status ${localOrder.status} no longer needs procurement`;
    const res = await c.db.run(
      `UPDATE procurement_orders SET status = ?, error_message = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [PROCUREMENT_STATUS.rejected, msg, now, procOrder.id, procOrder.status],
    );
    if (res.changes === 1) await rollbackLocalOrderOnProcurementFailure(c, procOrder, msg);
    return;
  }
  const item = localOrder.items[0];
  if (!item) {
    const now = nowIso();
    const msg = `local order ${localOrder.id} has no items`;
    const res = await c.db.run(
      `UPDATE procurement_orders SET status = ?, error_message = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [PROCUREMENT_STATUS.rejected, msg, now, procOrder.id, procOrder.status],
    );
    if (res.changes === 1) await rollbackLocalOrderOnProcurementFailure(c, procOrder, msg);
    return;
  }
  const skuMapping = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM sku_mappings WHERE deleted_at IS NULL AND local_sku_id = ? LIMIT 1',
    [item.sku_id],
  );
  if (!skuMapping) {
    const now = nowIso();
    const msg = `no sku mapping for local sku ${item.sku_id}`;
    const res = await c.db.run(
      `UPDATE procurement_orders SET status = ?, error_message = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [PROCUREMENT_STATUS.rejected, msg, now, procOrder.id, procOrder.status],
    );
    if (res.changes === 1) await rollbackLocalOrderOnProcurementFailure(c, procOrder, msg);
    return;
  }

  let adapter;
  try {
    adapter = await getAdapterForConnection(c, conn);
  } catch (err) {
    const msg = `load connection failed: ${err instanceof Error ? err.message : String(err)}`;
    await c.db.run('UPDATE procurement_orders SET error_message = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
      msg,
      nowIso(),
      procOrder.id,
    ]);
    return;
  }

  let resp;
  try {
    resp = await adapter.createOrder({
      sku_id: rowInt(skuMapping.upstream_sku_id),
      quantity: item.quantity,
      ...(Object.keys(item.manual_form_submission_json ?? {}).length
        ? { manual_form_data: item.manual_form_submission_json }
        : {}),
      downstream_order_no: localOrder.order_no,
      trace_id: procOrder.trace_id,
      callback_url: conn.callback_url,
    });
  } catch (err) {
    const msg = `upstream request error: ${err instanceof Error ? err.message : String(err)}`;
    await handleSubmitFailure(c, procOrder, conn, msg, true);
    return;
  }

  if (!resp || !resp.ok) {
    const code = resp?.error_code ?? '';
    const msg = resp?.error_message || code || 'upstream rejected order';
    await handleSubmitFailure(c, procOrder, conn, msg, isRetryableErrorCode(code));
    return;
  }

  const now = nowIso();
  const res = await c.db.run(
    `UPDATE procurement_orders
     SET status = ?, upstream_order_id = ?, upstream_order_no = ?, upstream_amount = ?, upstream_currency = ?,
         error_message = '', retry_count = 0, next_retry_at = NULL, updated_at = ?
     WHERE id = ? AND deleted_at IS NULL AND status = ?`,
    [
      PROCUREMENT_STATUS.accepted,
      rowInt(resp.order_id),
      rowString(resp.order_no),
      formatMoney(parseMoney(resp.amount ?? '0')),
      rowString(resp.currency),
      now,
      procOrder.id,
      procOrder.status,
    ],
  );
  if (res.changes !== 1) {
    // Status changed while submitting (callback or manual cancel): only record upstream order info.
    await c.db.run(
      `UPDATE procurement_orders SET upstream_order_id = ?, upstream_order_no = ?, upstream_amount = ?, upstream_currency = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
      [
        rowInt(resp.order_id),
        rowString(resp.order_no),
        formatMoney(parseMoney(resp.amount ?? '0')),
        rowString(resp.currency),
        now,
        procOrder.id,
      ],
    );
    const current = await getProcurementRowByID(c.db, procOrder.id);
    if (current && current.status === PROCUREMENT_STATUS.canceled) {
      await notifyProcurementFailure(
        c,
        current,
        `procurement canceled locally but upstream order ${rowString(resp.order_no)} was created and paid`,
      );
    }
    return;
  }
  await c.db.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?', [
    ORDER_STATUS.fulfilling,
    now,
    localOrder.id,
    ORDER_STATUS.paid,
  ]);
}

function formatAcceptedDuration(ms: number): string {
  const hours = Math.max(1, Math.round(ms / 3600000));
  return `${hours}h0m0s`;
}

async function maybeAlertAcceptedTimeout(c: Ctx, procOrder: ProcurementRow, upstreamStatus: string): Promise<void> {
  const updatedAt = new Date(procOrder.updated_at || '').getTime();
  if (!Number.isFinite(updatedAt)) return;
  const elapsed = Date.now() - updatedAt;
  if (elapsed <= 24 * 3600 * 1000) return;
  const alertKey = `procurement:accepted_timeout_alert:${procOrder.id}`;
  try {
    const existing = await c.cache.get(alertKey);
    if (existing) return;
    await c.cache.set(alertKey, '1', 24 * 3600);
  } catch {
    /* cache unavailable: still alert */
  }
  console.warn('[procurement] accepted timeout', procOrder.id, procOrder.upstream_order_id, upstreamStatus);
  await notifyProcurementFailure(
    c,
    procOrder,
    `procurement order stuck in accepted for ${formatAcceptedDuration(elapsed)}, upstream status: ${upstreamStatus}`,
  );
}

export async function pollProcurementOrder(c: Ctx, procOrderId: number): Promise<void> {
  const procOrder = await getProcurementRowByID(c.db, procOrderId);
  if (!procOrder) return;
  if (procOrder.status !== PROCUREMENT_STATUS.accepted) return;
  if (!procOrder.upstream_order_id) return;
  const conn = await getConnectionByID(c.db, procOrder.connection_id);
  if (!conn) return;
  let detail: UpstreamOrderDetail;
  try {
    const adapter = await getAdapterForConnection(c, conn);
    detail = await adapter.getOrder(procOrder.upstream_order_id);
  } catch (err) {
    console.error('[procurement] poll failed', procOrder.id, err);
    return;
  }
  const mapped = mapProcurementUpstreamStatus(detail.status);
  if (['delivered', 'canceled', 'refunded', 'partially_refunded'].includes(mapped)) {
    await handleUpstreamCallback(c, procOrder.id, mapped, mapped === 'canceled' ? null : detail.fulfillment ?? null);
    return;
  }
  await maybeAlertAcceptedTimeout(c, procOrder, detail.status);
}

export function mapProcurementUpstreamStatus(status: string): string {
  const normalized = String(status ?? '').trim().toLowerCase();
  if (['delivered', 'completed', 'fulfilled'].includes(normalized)) return 'delivered';
  if (normalized === 'canceled' || normalized === 'cancelled') return 'canceled';
  if (normalized === 'refunded' || normalized === 'partially_refunded') return normalized;
  return normalized;
}

// ---------- creation ----------

function hasUpstreamItems(order: OrderEntity): boolean {
  return order.items.some((item) => String(item.fulfillment_type ?? '').trim() === 'upstream');
}

async function createProcurementForSingleOrder(c: Ctx, order: OrderEntity): Promise<void> {
  const existing = await c.db.get('SELECT id FROM procurement_orders WHERE deleted_at IS NULL AND local_order_id = ? LIMIT 1', [
    order.id,
  ]);
  if (existing) return;
  const item = order.items[0];
  if (!item) throw new Error(`order ${order.id} has no items`);
  const mapping = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM product_mappings WHERE deleted_at IS NULL AND local_product_id = ? LIMIT 1',
    [item.product_id],
  );
  if (!mapping) throw new Error(`no product mapping for product ${item.product_id}`);
  const id = await c.db.nextId('procurement_orders');
  const now = nowIso();
  await c.db.run(
    `INSERT INTO procurement_orders
       (id, connection_id, local_order_id, local_order_no, upstream_order_id, upstream_order_no, status,
        upstream_amount, upstream_currency, local_sell_amount, currency, error_message, retry_count, next_retry_at,
        upstream_payload, trace_id, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, 0, '', 'pending', 0, '', ?, ?, '', 0, NULL, '', ?, ?, ?, NULL)`,
    [
      id,
      rowInt(mapping.connection_id),
      order.id,
      order.order_no,
      order.total_amount,
      order.currency,
      uuid(),
      now,
      now,
    ],
  );
  try {
    await submitProcurementOrder(c, id);
    await pollProcurementOrder(c, id);
  } catch (err) {
    console.error('[procurement] submit after create failed', id, err);
  }
}

export async function createProcurementForOrder(c: Ctx, orderId: number): Promise<void> {
  const order = await getOrderById(c.db, orderId);
  if (!order) return;
  if (order.parent_id === null && order.children.length > 0) {
    for (const child of order.children) {
      if (!hasUpstreamItems(child)) continue;
      try {
        await createProcurementForSingleOrder(c, child);
      } catch (err) {
        console.error('[procurement] create child failed', orderId, child.id, err);
      }
    }
    return;
  }
  if (!hasUpstreamItems(order)) return;
  await createProcurementForSingleOrder(c, order);
}

// ---------- manual admin actions ----------

export async function retryProcurementManual(c: Ctx, id: number): Promise<void> {
  const procOrder = await getProcurementRowByID(c.db, id);
  if (!procOrder) throw new ApiError(404, 'error.procurement_not_found');
  if (procOrder.status !== PROCUREMENT_STATUS.failed && procOrder.status !== PROCUREMENT_STATUS.rejected) {
    throw new ApiError(400, 'procurement order status invalid');
  }
  const now = nowIso();
  const res = await c.db.run(
    `UPDATE procurement_orders SET status = ?, retry_count = 0, next_retry_at = NULL, error_message = '', updated_at = ?
     WHERE id = ? AND deleted_at IS NULL AND status = ?`,
    [PROCUREMENT_STATUS.pending, now, id, procOrder.status],
  );
  if (res.changes !== 1) throw new ApiError(400, 'procurement order status invalid');
  await submitProcurementOrder(c, id);
  await pollProcurementOrder(c, id);
}

export async function cancelProcurementManual(c: Ctx, id: number): Promise<void> {
  const procOrder = await getProcurementRowByID(c.db, id);
  if (!procOrder) throw new ApiError(404, 'error.procurement_not_found');
  const status = procOrder.status;
  if (status === PROCUREMENT_STATUS.accepted) {
    const conn = await getConnectionByID(c.db, procOrder.connection_id);
    if (!conn) throw new ApiError(500, 'error.procurement_cancel_failed');
    try {
      const adapter = await getAdapterForConnection(c, conn);
      await adapter.cancelOrder(procOrder.upstream_order_id);
    } catch (err) {
      if (isUpstreamCancelNotAllowed(err)) throw new ApiError(400, 'error.procurement_upstream_cancel_refused');
      throw new ApiError(500, 'error.procurement_cancel_failed');
    }
  } else if (![PROCUREMENT_STATUS.pending, PROCUREMENT_STATUS.failed, PROCUREMENT_STATUS.rejected].includes(status as any)) {
    throw new ApiError(400, 'procurement order status invalid');
  }
  const now = nowIso();
  const res = await c.db.run(
    `UPDATE procurement_orders SET status = ?, error_message = 'manually canceled', updated_at = ?
     WHERE id = ? AND deleted_at IS NULL AND status = ?`,
    [PROCUREMENT_STATUS.canceled, now, id, status],
  );
  if (res.changes !== 1) throw new ApiError(400, 'procurement order status invalid');
}

// ---------- scheduled sync ----------

export async function syncAcceptedProcurementOrders(c: Ctx): Promise<void> {
  try {
    const lockKey = 'procurement:sync_accepted_period';
    const locked = await c.cache.get(lockKey);
    if (locked) return;
    await c.cache.set(lockKey, '1', 25 * 60);
  } catch {
    /* cache unavailable: continue */
  }
  // Requeue stalled pending/failed submissions
  const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const pageSize = 200;
  for (const status of [PROCUREMENT_STATUS.pending, PROCUREMENT_STATUS.failed]) {
    for (let page = 1; ; page++) {
      const countRow = await c.db.get<{ total: unknown }>(
        'SELECT COUNT(*) AS total FROM procurement_orders WHERE deleted_at IS NULL AND status = ?',
        [status],
      );
      const total = rowInt(countRow?.total);
      const rows = await c.db.all(
        `SELECT * FROM procurement_orders WHERE deleted_at IS NULL AND status = ? ORDER BY id ASC LIMIT ? OFFSET ?`,
        [status, pageSize, (page - 1) * pageSize],
      );
      for (const row of rows) {
        const order = toProcurement(row);
        const dueAt = order.next_retry_at || order.updated_at || '';
        if (dueAt && dueAt > cutoff) continue;
        try {
          await submitProcurementOrder(c, order.id);
          await pollProcurementOrder(c, order.id);
        } catch (err) {
          console.error('[procurement] requeue stalled failed', order.id, err);
        }
      }
      if (rows.length < pageSize || page * pageSize >= total) break;
    }
  }
  // Poll accepted orders
  for (let page = 1; ; page++) {
    const countRow = await c.db.get<{ total: unknown }>(
      'SELECT COUNT(*) AS total FROM procurement_orders WHERE deleted_at IS NULL AND status = ?',
      [PROCUREMENT_STATUS.accepted],
    );
    const total = rowInt(countRow?.total);
    const accepted = await c.db.all(
      `SELECT * FROM procurement_orders WHERE deleted_at IS NULL AND status = ? ORDER BY id ASC LIMIT ? OFFSET ?`,
      [PROCUREMENT_STATUS.accepted, pageSize, (page - 1) * pageSize],
    );
    for (const row of accepted) {
      const order = toProcurement(row);
      try {
        await pollProcurementOrder(c, order.id);
      } catch (err) {
        console.error('[procurement] poll accepted failed', order.id, err);
      }
    }
    if (accepted.length < pageSize || page * pageSize >= total) break;
  }
}

export { rowJson };
