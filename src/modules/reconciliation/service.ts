import { enqueueNotificationEvent } from '../notification/service';
import { nowIso, rowBool, rowInt, rowIntOrNull, rowString, rowTime, type SqlStatement } from '../../core/db';
import type { Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { connectionPresenter, getAdapterForConnection, getConnectionByID, type SiteConnection } from '../siteconnection/service';
import type { UpstreamOrderDetail } from '../upstream/adapter';

export const RECONCILIATION_TYPE = {
  status: 'status',
  amount: 'amount',
  full: 'full',
} as const;

export const RECONCILIATION_JOB_STATUS = {
  pending: 'pending',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
} as const;

export const MISMATCH_TYPE = {
  status: 'status',
  amount: 'amount',
  both: 'both',
} as const;

/** Mirrors Go reconciliation/domain.IsStatusConsistent. */
export function isStatusConsistent(localStatusRaw: string, upstreamStatusRaw: string): boolean {
  const localStatus = (localStatusRaw || '').trim().toLowerCase();
  const upstreamStatus = (upstreamStatusRaw || '').trim().toLowerCase();
  switch (localStatus) {
    case 'completed':
    case 'fulfilled':
      return (
        upstreamStatus === 'completed' ||
        upstreamStatus === 'delivered' ||
        upstreamStatus === 'fulfilled' ||
        upstreamStatus === 'refunded' ||
        upstreamStatus === 'partially_refunded'
      );
    case 'canceled':
      return (
        upstreamStatus === 'canceled' ||
        upstreamStatus === 'cancelled' ||
        upstreamStatus === 'refunded' ||
        upstreamStatus === 'partially_refunded'
      );
    case 'pending':
      return upstreamStatus === 'pending' || upstreamStatus === 'paid';
    case 'submitted':
    case 'accepted':
      return upstreamStatus === 'paid' || upstreamStatus === 'processing' || upstreamStatus === 'accepted';
    case 'failed':
    case 'rejected':
      return upstreamStatus === 'failed' || upstreamStatus === 'rejected';
    case 'fulfilling':
      return upstreamStatus === 'fulfilling' || upstreamStatus === 'processing' || upstreamStatus === 'paid';
    default:
      return localStatus === upstreamStatus;
  }
}

export interface ReconciliationJobRow {
  id: number;
  connection_id: number;
  type: string;
  status: string;
  time_range_start: string | null;
  time_range_end: string | null;
  total_count: number;
  matched_count: number;
  mismatched_count: number;
  result_json: string;
  started_at: string | null;
  finished_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface ReconciliationItemRow {
  id: number;
  job_id: number;
  procurement_order_id: number;
  local_order_no: string;
  upstream_order_no: string;
  local_status: string;
  upstream_status: string;
  local_amount: string;
  upstream_amount: string;
  mismatch_type: string;
  resolved: boolean;
  resolved_by: number | null;
  resolved_at: string | null;
  remark: string;
  created_at: string | null;
}

function toJob(row: Record<string, unknown>): ReconciliationJobRow {
  return {
    id: rowInt(row.id),
    connection_id: rowInt(row.connection_id),
    type: rowString(row.type),
    status: rowString(row.status) || RECONCILIATION_JOB_STATUS.pending,
    time_range_start: rowTime(row.time_range_start),
    time_range_end: rowTime(row.time_range_end),
    total_count: rowInt(row.total_count),
    matched_count: rowInt(row.matched_count),
    mismatched_count: rowInt(row.mismatched_count),
    result_json: rowString(row.result_json),
    started_at: rowTime(row.started_at),
    finished_at: rowTime(row.finished_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function toItem(row: Record<string, unknown>): ReconciliationItemRow {
  return {
    id: rowInt(row.id),
    job_id: rowInt(row.job_id),
    procurement_order_id: rowInt(row.procurement_order_id),
    local_order_no: rowString(row.local_order_no),
    upstream_order_no: rowString(row.upstream_order_no),
    local_status: rowString(row.local_status),
    upstream_status: rowString(row.upstream_status),
    local_amount: formatMoney(parseMoney(row.local_amount)),
    upstream_amount: formatMoney(parseMoney(row.upstream_amount)),
    mismatch_type: rowString(row.mismatch_type),
    resolved: rowBool(row.resolved),
    resolved_by: rowIntOrNull(row.resolved_by),
    resolved_at: rowTime(row.resolved_at),
    remark: rowString(row.remark),
    created_at: rowTime(row.created_at),
  };
}

export function jobPresenter(job: ReconciliationJobRow, connection?: SiteConnection | null): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: job.id,
    connection_id: job.connection_id,
    type: job.type,
    status: job.status,
    time_range_start: job.time_range_start,
    time_range_end: job.time_range_end,
    total_count: job.total_count,
    matched_count: job.matched_count,
    mismatched_count: job.mismatched_count,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
  if (job.result_json) out.result_json = job.result_json;
  if (job.started_at) out.started_at = job.started_at;
  if (job.finished_at) out.finished_at = job.finished_at;
  if (connection) out.connection = connectionPresenter(connection);
  return out;
}

export function itemPresenter(item: ReconciliationItemRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: item.id,
    job_id: item.job_id,
    procurement_order_id: item.procurement_order_id,
    local_order_no: item.local_order_no,
    upstream_order_no: item.upstream_order_no,
    local_status: item.local_status,
    upstream_status: item.upstream_status,
    local_amount: item.local_amount,
    upstream_amount: item.upstream_amount,
    resolved: item.resolved,
    created_at: item.created_at,
  };
  if (item.mismatch_type) out.mismatch_type = item.mismatch_type;
  if (item.resolved_by !== null) out.resolved_by = item.resolved_by;
  if (item.resolved_at) out.resolved_at = item.resolved_at;
  if (item.remark) out.remark = item.remark;
  return out;
}

// ---------- decimal helpers (arbitrary precision string comparison) ----------

function normalizeDecimalString(raw: string): string | null {
  const s = raw.trim();
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  let negative = false;
  let body = s;
  if (body.startsWith('-')) {
    negative = true;
    body = body.slice(1);
  } else if (body.startsWith('+')) {
    body = body.slice(1);
  }
  const [intRaw = '0', fracRaw = ''] = body.split('.');
  const intPart = intRaw.replace(/^0+/, '') || '0';
  const fracPart = fracRaw.replace(/0+$/, '');
  if (intPart === '0' && fracPart === '') negative = false;
  return `${negative ? '-' : ''}${intPart}${fracPart ? `.${fracPart}` : ''}`;
}

function decimalIsPositive(normalized: string): boolean {
  return !normalized.startsWith('-') && normalized !== '0';
}

function decimalEquals(a: string, b: string): boolean {
  const na = normalizeDecimalString(a);
  const nb = normalizeDecimalString(b);
  if (na === null || nb === null) return false;
  return na === nb;
}

// ---------- job execution ----------

export interface RunInput {
  connection_id: number;
  type: string;
  time_range_start: string;
  time_range_end: string;
}

interface CompareResult {
  total: number;
  matched: number;
  mismatched: number;
  skipped: number;
  errors: number;
}

interface ProcurementSnapshot {
  id: number;
  upstream_order_id: number;
  local_order_no: string;
  upstream_order_no: string;
  status: string;
  upstream_amount: string;
}

function compareOrder(
  job: ReconciliationJobRow,
  order: ProcurementSnapshot,
  detail: UpstreamOrderDetail,
): Record<string, unknown> | null {
  const checkStatus = job.type === RECONCILIATION_TYPE.status || job.type === RECONCILIATION_TYPE.full;
  const checkAmount = job.type === RECONCILIATION_TYPE.amount || job.type === RECONCILIATION_TYPE.full;
  const statusMismatch = checkStatus && !isStatusConsistent(order.status, detail.status);

  let amountMismatch = false;
  let upstreamAmount = '0.00';
  const rawAmount = detail.amount === undefined || detail.amount === null ? '' : String(detail.amount);
  if (checkAmount && rawAmount !== '') {
    const normalized = normalizeDecimalString(rawAmount);
    if (normalized !== null && decimalIsPositive(normalized) && parseMoney(order.upstream_amount) > 0n) {
      upstreamAmount = formatMoney(parseMoney(normalized));
      amountMismatch = !decimalEquals(order.upstream_amount, normalized);
    }
  }

  let mismatchType = '';
  if (statusMismatch && amountMismatch) mismatchType = MISMATCH_TYPE.both;
  else if (statusMismatch) mismatchType = MISMATCH_TYPE.status;
  else if (amountMismatch) mismatchType = MISMATCH_TYPE.amount;
  if (!mismatchType) return null;

  return {
    job_id: job.id,
    procurement_order_id: order.id,
    local_order_no: order.local_order_no,
    upstream_order_no: order.upstream_order_no,
    local_status: order.status,
    upstream_status: detail.status ?? '',
    local_amount: order.upstream_amount,
    upstream_amount: upstreamAmount,
    mismatch_type: mismatchType,
  };
}

async function compareJob(c: Ctx, job: ReconciliationJobRow): Promise<CompareResult> {
  const conn = await getConnectionByID(c.db, job.connection_id);
  if (!conn) throw new Error('site connection not found');
  const adapter = await getAdapterForConnection(c, conn);
  const rawOrders = await c.db.all(
    `SELECT * FROM procurement_orders
      WHERE deleted_at IS NULL AND connection_id = ? AND created_at >= ? AND created_at <= ?
      ORDER BY id ASC`,
    [job.connection_id, job.time_range_start ?? '', job.time_range_end ?? ''],
  );

  const items: Array<Record<string, unknown>> = [];
  let skipped = 0;
  let errors = 0;
  for (const raw of rawOrders) {
    const order: ProcurementSnapshot = {
      id: rowInt(raw.id),
      upstream_order_id: rowInt(raw.upstream_order_id),
      local_order_no: rowString(raw.local_order_no),
      upstream_order_no: rowString(raw.upstream_order_no),
      status: rowString(raw.status),
      upstream_amount: formatMoney(parseMoney(raw.upstream_amount)),
    };
    if (order.upstream_order_id === 0) {
      skipped++;
      continue;
    }
    let detail: UpstreamOrderDetail;
    try {
      detail = await adapter.getOrder(order.upstream_order_id);
    } catch (err) {
      console.warn(
        '[reconciliation] get upstream order failed',
        job.id,
        order.id,
        order.upstream_order_id,
        err instanceof Error ? err.message : err,
      );
      errors++;
      continue;
    }
    const item = compareOrder(job, order, detail);
    if (item) items.push(item);
  }

  if (items.length > 0) {
    const now = nowIso();
    const statements: SqlStatement[] = [];
    for (const item of items) {
      const itemId = await c.db.nextId('reconciliation_items');
      statements.push({
        sql: `INSERT INTO reconciliation_items
                (id, job_id, procurement_order_id, local_order_no, upstream_order_no, local_status, upstream_status,
                 local_amount, upstream_amount, mismatch_type, resolved, resolved_by, resolved_at, remark, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, '', ?)`,
        params: [
          itemId,
          item.job_id,
          item.procurement_order_id,
          item.local_order_no,
          item.upstream_order_no,
          item.local_status,
          item.upstream_status,
          item.local_amount,
          item.upstream_amount,
          item.mismatch_type,
          now,
        ],
      });
    }
    await c.db.batch(statements);
  }

  const total = rawOrders.length - skipped - errors;
  const mismatched = items.length;
  return { total, matched: total - mismatched, mismatched, skipped, errors };
}

async function executeJob(c: Ctx, job: ReconciliationJobRow): Promise<ReconciliationJobRow> {
  if (job.status === RECONCILIATION_JOB_STATUS.completed) return job;
  const startedAt = nowIso();
  await c.db.run(
    `UPDATE reconciliation_jobs SET status = ?, started_at = ?, updated_at = ? WHERE id = ?`,
    [RECONCILIATION_JOB_STATUS.running, startedAt, startedAt, job.id],
  );
  const running: ReconciliationJobRow = {
    ...job,
    status: RECONCILIATION_JOB_STATUS.running,
    started_at: startedAt,
    updated_at: startedAt,
  };
  try {
    const result = await compareJob(c, running);
    const finishedAt = nowIso();
    const resultJson = JSON.stringify({
      errors: result.errors,
      matched: result.matched,
      mismatched: result.mismatched,
      skipped: result.skipped,
      total: result.total,
    });
    const completed: ReconciliationJobRow = {
      ...running,
      status: RECONCILIATION_JOB_STATUS.completed,
      total_count: result.total,
      matched_count: result.matched,
      mismatched_count: result.mismatched,
      result_json: resultJson,
      finished_at: finishedAt,
      updated_at: finishedAt,
    };
    await c.db.run(
      `UPDATE reconciliation_jobs
          SET status = ?, total_count = ?, matched_count = ?, mismatched_count = ?, result_json = ?,
              finished_at = ?, updated_at = ?
        WHERE id = ?`,
      [
        completed.status,
        completed.total_count,
        completed.matched_count,
        completed.mismatched_count,
        completed.result_json,
        finishedAt,
        finishedAt,
        job.id,
      ],
    );
    if (completed.mismatched_count > 0) {
      console.warn('[reconciliation] mismatches detected', job.id, completed.mismatched_count);
      await enqueueNotificationEvent(c, {
        eventType: 'exception_alert',
        bizType: 'reconciliation',
        bizId: job.id,
        data: {
          message: `对账任务 #${job.id} 完成，发现 ${completed.mismatched_count} 项差异`,
          job_id: job.id,
          connection_id: job.connection_id,
          total_count: completed.total_count,
          mismatched_count: completed.mismatched_count,
        },
      });
    }
    return completed;
  } catch (err) {
    const finishedAt = nowIso();
    const message = err instanceof Error ? err.message : String(err);
    const resultJson = JSON.stringify({ error: message });
    await c.db.run(
      `UPDATE reconciliation_jobs SET status = ?, result_json = ?, finished_at = ?, updated_at = ? WHERE id = ?`,
      [RECONCILIATION_JOB_STATUS.failed, resultJson, finishedAt, finishedAt, job.id],
    );
    return {
      ...running,
      status: RECONCILIATION_JOB_STATUS.failed,
      result_json: resultJson,
      finished_at: finishedAt,
      updated_at: finishedAt,
    };
  }
}

export async function runReconciliationJob(c: Ctx, input: RunInput): Promise<Record<string, unknown>> {
  const id = await c.db.nextId('reconciliation_jobs');
  const now = nowIso();
  await c.db.run(
    `INSERT INTO reconciliation_jobs
       (id, connection_id, type, status, time_range_start, time_range_end, total_count, matched_count, mismatched_count,
        result_json, started_at, finished_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, '', NULL, NULL, ?, ?)`,
    [
      id,
      input.connection_id,
      input.type,
      RECONCILIATION_JOB_STATUS.pending,
      input.time_range_start,
      input.time_range_end,
      now,
      now,
    ],
  );
  const row = await c.db.get('SELECT * FROM reconciliation_jobs WHERE id = ? LIMIT 1', [id]);
  if (!row) throw new Error('reconciliation job not found after create');
  const finished = await executeJob(c, toJob(row));
  const conn = await getConnectionByID(c.db, finished.connection_id);
  return jobPresenter(finished, conn);
}

// ---------- queries ----------

export interface JobListFilter {
  page: number;
  pageSize: number;
  connectionId?: number;
  status?: string;
  type?: string;
}

export async function listJobs(c: Ctx, filter: JobListFilter): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.connectionId && filter.connectionId > 0) {
    where.push('connection_id = ?');
    params.push(filter.connectionId);
  }
  if (filter.status) {
    where.push('status = ?');
    params.push(filter.status);
  }
  if (filter.type) {
    where.push('type = ?');
    params.push(filter.type);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM reconciliation_jobs ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const raw = await c.db.all(
    `SELECT * FROM reconciliation_jobs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const connCache = new Map<number, SiteConnection | null>();
  const rows: Array<Record<string, unknown>> = [];
  for (const row of raw) {
    const job = toJob(row);
    let conn = connCache.get(job.connection_id);
    if (conn === undefined) {
      conn = await getConnectionByID(c.db, job.connection_id);
      connCache.set(job.connection_id, conn);
    }
    rows.push(jobPresenter(job, conn));
  }
  return { rows, total };
}

export async function getJob(c: Ctx, id: number): Promise<Record<string, unknown> | null> {
  const row = await c.db.get('SELECT * FROM reconciliation_jobs WHERE id = ? LIMIT 1', [id]);
  if (!row) return null;
  const job = toJob(row);
  const conn = await getConnectionByID(c.db, job.connection_id);
  return jobPresenter(job, conn);
}

export async function getJobItems(
  c: Ctx,
  jobId: number,
  page: number,
  pageSize: number,
): Promise<{ items: Array<Record<string, unknown>>; total: number }> {
  const countRow = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM reconciliation_items WHERE job_id = ?', [
    jobId,
  ]);
  const total = rowInt(countRow?.total);
  const raw = await c.db.all(
    'SELECT * FROM reconciliation_items WHERE job_id = ? ORDER BY id ASC LIMIT ? OFFSET ?',
    [jobId, pageSize, (page - 1) * pageSize],
  );
  return { items: raw.map((row) => itemPresenter(toItem(row))), total };
}

export async function resolveItem(c: Ctx, itemId: number, adminId: number, remark: string): Promise<boolean> {
  const row = await c.db.get('SELECT id FROM reconciliation_items WHERE id = ? LIMIT 1', [itemId]);
  if (!row) return false;
  const now = nowIso();
  await c.db.run('UPDATE reconciliation_items SET resolved = 1, resolved_by = ?, resolved_at = ?, remark = ? WHERE id = ?', [
    adminId,
    now,
    remark,
    itemId,
  ]);
  return true;
}
