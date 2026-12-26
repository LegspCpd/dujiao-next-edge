import { rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import type { Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import {
  LEDGER_TYPE,
  LEDGER_STATUS,
  PROFIT_STATUS,
  PROFILE_STATUS,
  ResellerError,
  toLedgerEntry,
  toOrderSnapshot,
  type ResellerLedgerEntryRow,
  type ResellerOrderSnapshotRow,
  type ResellerProfileRow,
} from './common';
import { getProfileByID, getProfileByUserID } from './management';

const PAID_STATUSES = ['paid', 'fulfilling', 'partially_delivered', 'partially_refunded', 'delivered', 'completed'];

export interface OrderListInput {
  page: number;
  pageSize: number;
  status?: string;
  orderNo?: string;
  createdFrom?: string | null;
  createdTo?: string | null;
  paidFrom?: string | null;
  paidTo?: string | null;
}

interface OrderRowLite {
  id: number;
  order_no: string;
  parent_id: number | null;
  user_id: number;
  guest_email: string;
  status: string;
  currency: string;
  total_amount: string;
  paid_at: string | null;
  created_at: string | null;
}

interface OrderItemLite {
  id: number;
  order_id: number;
  title_json: Record<string, unknown>;
  sku_snapshot_json: Record<string, unknown>;
  quantity: number;
  unit_price: string;
  total_price: string;
}

function toOrderLite(row: Record<string, unknown>): OrderRowLite {
  return {
    id: rowInt(row.id),
    order_no: rowString(row.order_no),
    parent_id: row.parent_id === null || row.parent_id === undefined ? null : rowInt(row.parent_id),
    user_id: rowInt(row.user_id),
    guest_email: rowString(row.guest_email),
    status: rowString(row.status),
    currency: rowString(row.currency),
    total_amount: formatMoney(parseMoney(row.total_amount)),
    paid_at: rowTime(row.paid_at),
    created_at: rowTime(row.created_at),
  };
}

function toOrderItemLite(row: Record<string, unknown>): OrderItemLite {
  return {
    id: rowInt(row.id),
    order_id: rowInt(row.order_id),
    title_json: rowJson<Record<string, unknown>>(row.title_json, {}),
    sku_snapshot_json: rowJson<Record<string, unknown>>(row.sku_snapshot_json, {}),
    quantity: rowInt(row.quantity),
    unit_price: formatMoney(parseMoney(row.unit_price)),
    total_price: formatMoney(parseMoney(row.total_price)),
  };
}

function maskBuyerEmail(email: string): string {
  const value = (email || '').trim();
  if (!value) return '';
  const idx = value.indexOf('@');
  if (idx <= 0) return '';
  const prefix = value.slice(0, 1);
  return `${prefix}***@${value.slice(idx + 1)}`;
}

function maskBuyerLabel(order: OrderRowLite, buyerEmail: string): string {
  if (order.user_id > 0) {
    const label = maskBuyerEmail(buyerEmail);
    if (label) return label;
    return `user#${order.user_id}`;
  }
  const label = maskBuyerEmail(order.guest_email);
  if (label) return label;
  return 'guest';
}

function neutralProfitStatus(
  snapshot: ResellerOrderSnapshotRow,
  order: OrderRowLite,
  ledgerEntries: ResellerLedgerEntryRow[],
): string {
  if (!snapshot.profit_eligible || parseMoney(snapshot.profit_amount) <= 0n) return PROFIT_STATUS.unavailable;
  if (order.status === 'canceled' || order.status === 'refunded' || order.status === 'partially_refunded') {
    return PROFIT_STATUS.unavailable;
  }
  if (!order.paid_at || order.status === 'pending_payment') return PROFIT_STATUS.pending;
  for (const entry of ledgerEntries) {
    if (entry.type !== LEDGER_TYPE.orderProfit) continue;
    if (
      entry.status === LEDGER_STATUS.available ||
      entry.status === LEDGER_STATUS.locked ||
      entry.status === LEDGER_STATUS.withdrawn
    ) {
      return PROFIT_STATUS.credited;
    }
    if (entry.status === LEDGER_STATUS.pendingConfirm) return PROFIT_STATUS.pending;
    if (entry.status === LEDGER_STATUS.canceled) return PROFIT_STATUS.unavailable;
  }
  return PROFIT_STATUS.pending;
}

interface SnapshotRowBundle {
  snapshot: ResellerOrderSnapshotRow;
  order: OrderRowLite;
  items: OrderItemLite[];
  ledgerEntries: ResellerLedgerEntryRow[];
  buyerEmail: string;
}

function buildOrderListItem(bundle: SnapshotRowBundle): Record<string, unknown> {
  const { order, snapshot } = bundle;
  const out: Record<string, unknown> = {
    order_no: order.order_no,
    status: order.status,
    currency: snapshot.currency,
    total_amount: order.total_amount,
    base_amount: snapshot.base_amount,
    profit_amount: snapshot.profit_amount,
    profit_status: neutralProfitStatus(snapshot, order, bundle.ledgerEntries),
    domain: snapshot.domain,
    buyer_label: maskBuyerLabel(order, bundle.buyerEmail),
    items_count: bundle.items.length,
    created_at: order.created_at,
  };
  if (order.paid_at) out.paid_at = order.paid_at;
  return out;
}

function snapshotStringValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return formatMoney(parseMoney(value));
  return '';
}

function snapshotUintValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return 0;
}

function pricingSnapshotByOrderItemID(snapshot: Record<string, unknown> | null): Map<number, Record<string, string>> {
  const out = new Map<number, Record<string, string>>();
  if (!snapshot) return out;
  const rawItems = snapshot.items;
  if (!Array.isArray(rawItems)) return out;
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const itemId = snapshotUintValue(item.order_item_id);
    if (!itemId) continue;
    out.set(itemId, {
      base_unit_amount: snapshotStringValue(item.base_unit_amount),
      reseller_unit_amount: snapshotStringValue(item.reseller_unit_amount),
      base_total_amount: snapshotStringValue(item.base_total_amount),
      reseller_total_amount: snapshotStringValue(item.reseller_total_amount),
      profit_amount: snapshotStringValue(item.profit_amount),
    });
  }
  return out;
}

function buildOrderItemDetails(bundle: SnapshotRowBundle): Array<Record<string, unknown>> {
  const pricing = pricingSnapshotByOrderItemID(bundle.snapshot.pricing_snapshot_json);
  return bundle.items.map((item) => {
    const p = pricing.get(item.id) || {
      base_unit_amount: '',
      reseller_unit_amount: '',
      base_total_amount: '',
      reseller_total_amount: '',
      profit_amount: '',
    };
    const out: Record<string, unknown> = {
      title: item.title_json,
      sku_snapshot: item.sku_snapshot_json,
      quantity: item.quantity,
      unit_price: item.unit_price,
      total_price: item.total_price,
    };
    if (p.base_unit_amount) out.base_unit_amount = p.base_unit_amount;
    if (p.reseller_unit_amount) out.reseller_unit_amount = p.reseller_unit_amount;
    if (p.base_total_amount) out.base_total_amount = p.base_total_amount;
    if (p.reseller_total_amount) out.reseller_total_amount = p.reseller_total_amount;
    if (p.profit_amount) out.profit_amount = p.profit_amount;
    return out;
  });
}

function buildSnapshotFilterSql(resellerId: number, input: OrderListInput): { whereSql: string; params: unknown[] } {
  const where = [
    'reseller_order_snapshots.deleted_at IS NULL',
    'reseller_order_snapshots.reseller_id = ?',
    'orders.parent_id IS NULL',
    'orders.reseller_id = reseller_order_snapshots.reseller_id',
  ];
  const params: unknown[] = [resellerId];
  const status = (input.status || '').trim();
  if (status) {
    where.push('orders.status = ?');
    params.push(status);
  }
  const orderNo = (input.orderNo || '').trim();
  if (orderNo) {
    where.push('orders.order_no LIKE ?');
    params.push(`%${orderNo}%`);
  }
  if (input.createdFrom) {
    where.push('orders.created_at >= ?');
    params.push(input.createdFrom);
  }
  if (input.createdTo) {
    where.push('orders.created_at <= ?');
    params.push(input.createdTo);
  }
  if (input.paidFrom) {
    where.push('orders.paid_at >= ?');
    params.push(input.paidFrom);
  }
  if (input.paidTo) {
    where.push('orders.paid_at <= ?');
    params.push(input.paidTo);
  }
  return { whereSql: where.join(' AND '), params };
}

async function loadOrderItems(db: Db, order: OrderRowLite): Promise<OrderItemLite[]> {
  const rows = await db.all('SELECT * FROM order_items WHERE order_id = ? AND deleted_at IS NULL ORDER BY id ASC', [order.id]);
  if (rows.length) return rows.map(toOrderItemLite);
  const children = await db.all('SELECT id FROM orders WHERE parent_id = ? AND deleted_at IS NULL ORDER BY id ASC', [order.id]);
  const items: OrderItemLite[] = [];
  for (const child of children) {
    const childItems = await db.all('SELECT * FROM order_items WHERE order_id = ? AND deleted_at IS NULL ORDER BY id ASC', [rowInt(child.id)]);
    for (const row of childItems) items.push(toOrderItemLite(row));
  }
  return items;
}

async function buildBundles(db: Db, resellerId: number, snapshotRows: Array<Record<string, unknown>>): Promise<SnapshotRowBundle[]> {
  const out: SnapshotRowBundle[] = [];
  const ledgerCache = new Map<number, ResellerLedgerEntryRow[]>();
  const buyerEmailCache = new Map<number, string>();
  for (const row of snapshotRows) {
    const snapshot = toOrderSnapshot(row);
    const orderRow = await db.get('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1', [snapshot.order_id]);
    if (!orderRow) continue;
    const order = toOrderLite(orderRow);
    const items = await loadOrderItems(db, order);
    let ledgerEntries = ledgerCache.get(order.id);
    if (ledgerEntries === undefined) {
      const ledgerRows = await db.all(
        'SELECT * FROM reseller_ledger_entries WHERE reseller_id = ? AND order_id = ? AND deleted_at IS NULL ORDER BY id DESC',
        [resellerId, order.id],
      );
      ledgerEntries = ledgerRows.map(toLedgerEntry);
      ledgerCache.set(order.id, ledgerEntries);
    }
    let buyerEmail = buyerEmailCache.get(order.user_id);
    if (buyerEmail === undefined) {
      buyerEmail = '';
      if (order.user_id > 0) {
        const userRow = await db.get('SELECT email FROM users WHERE id = ? AND deleted_at IS NULL LIMIT 1', [order.user_id]);
        if (userRow) buyerEmail = rowString(userRow.email);
      }
      buyerEmailCache.set(order.user_id, buyerEmail);
    }
    out.push({ snapshot, order, items, ledgerEntries, buyerEmail });
  }
  return out;
}

async function requireActiveProfileByUser(c: Ctx, userId: number): Promise<ResellerProfileRow> {
  if (!userId) throw new ResellerError('not_opened');
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) throw new ResellerError('not_opened');
  if (profile.status !== PROFILE_STATUS.active) throw new ResellerError('profile_inactive');
  return profile;
}

export async function listUserOrders(
  c: Ctx,
  userId: number,
  input: OrderListInput,
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const profile = await requireActiveProfileByUser(c, userId);
  return listOrdersByReseller(c, profile.id, input);
}

export async function listAdminOrders(
  c: Ctx,
  resellerId: number,
  input: OrderListInput,
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  if (!resellerId) throw new ResellerError('not_found');
  const profile = await getProfileByID(c.db, resellerId);
  if (!profile) throw new ResellerError('not_found');
  return listOrdersByReseller(c, resellerId, input);
}

async function listOrdersByReseller(
  c: Ctx,
  resellerId: number,
  input: OrderListInput,
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  if (!resellerId) return { rows: [], total: 0 };
  const { whereSql, params } = buildSnapshotFilterSql(resellerId, input);
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_order_snapshots
       JOIN orders ON orders.id = reseller_order_snapshots.order_id AND orders.deleted_at IS NULL
      WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const page = input.page < 1 ? 1 : input.page;
  const pageSize = input.pageSize < 1 ? 20 : input.pageSize;
  const rows = await c.db.all(
    `SELECT reseller_order_snapshots.* FROM reseller_order_snapshots
       JOIN orders ON orders.id = reseller_order_snapshots.order_id AND orders.deleted_at IS NULL
      WHERE ${whereSql}
      ORDER BY orders.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const bundles = await buildBundles(c.db, resellerId, rows);
  return { rows: bundles.map(buildOrderListItem), total };
}

export async function getUserOrderDetail(c: Ctx, userId: number, orderNo: string): Promise<Record<string, unknown>> {
  const profile = await requireActiveProfileByUser(c, userId);
  const trimmed = (orderNo || '').trim();
  if (!trimmed) throw new ResellerError('order_not_found');
  const row = await c.db.get(
    `SELECT reseller_order_snapshots.* FROM reseller_order_snapshots
       JOIN orders ON orders.id = reseller_order_snapshots.order_id AND orders.deleted_at IS NULL
      WHERE reseller_order_snapshots.deleted_at IS NULL
        AND reseller_order_snapshots.reseller_id = ?
        AND orders.parent_id IS NULL
        AND orders.reseller_id = reseller_order_snapshots.reseller_id
        AND orders.order_no = ?
      LIMIT 1`,
    [profile.id, trimmed],
  );
  if (!row) throw new ResellerError('order_not_found');
  const bundles = await buildBundles(c.db, profile.id, [row]);
  if (!bundles.length) throw new ResellerError('order_not_found');
  const bundle = bundles[0];
  const out = buildOrderListItem(bundle);
  out.items = buildOrderItemDetails(bundle);
  return out;
}

export async function statsUserOrders(
  c: Ctx,
  userId: number,
  input: OrderListInput,
): Promise<{ total: number; byStatus: Record<string, number>; byCurrency: Record<string, number> }> {
  const profile = await requireActiveProfileByUser(c, userId);
  const { whereSql, params } = buildSnapshotFilterSql(profile.id, input);
  const statusRows = await c.db.all(
    `SELECT orders.status AS status, COUNT(1) AS count FROM reseller_order_snapshots
       JOIN orders ON orders.id = reseller_order_snapshots.order_id AND orders.deleted_at IS NULL
      WHERE ${whereSql}
      GROUP BY orders.status`,
    params,
  );
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of statusRows) {
    const count = rowInt(row.count);
    byStatus[rowString(row.status)] = count;
    total += count;
  }
  const currencyRows = await c.db.all(
    `SELECT reseller_order_snapshots.currency AS currency, COUNT(1) AS count FROM reseller_order_snapshots
       JOIN orders ON orders.id = reseller_order_snapshots.order_id AND orders.deleted_at IS NULL
      WHERE ${whereSql}
      GROUP BY reseller_order_snapshots.currency`,
    params,
  );
  const byCurrency: Record<string, number> = {};
  for (const row of currencyRows) {
    byCurrency[rowString(row.currency)] = rowInt(row.count);
  }
  return { total, byStatus, byCurrency };
}

export { PAID_STATUSES };
