import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { ApiError, badRequest, buildPagination, ok, okPage, q, qInt, readJson, type Ctx, type Router } from '../../core/http';
import { getJob, getJobItems, listJobs, resolveItem, runReconciliationJob, type JobListFilter } from './service';

function normalizePagination(page: number, pageSize: number): { page: number; pageSize: number } {
  let p = Number.isFinite(page) ? Math.trunc(page) : 1;
  if (p < 1) p = 1;
  let ps = Number.isFinite(pageSize) ? Math.trunc(pageSize) : 20;
  if (ps <= 0) ps = 20;
  if (ps > 200) ps = 200;
  return { page: p, pageSize: ps };
}

function parsePositiveId(raw: unknown): number {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n)) return 0;
  const id = Math.trunc(n);
  return id > 0 ? id : 0;
}

export async function adminRunReconciliation(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  const connectionRaw = body.connection_id;
  if (typeof connectionRaw !== 'number' || !Number.isInteger(connectionRaw) || connectionRaw <= 0) {
    throw badRequest('error.bad_request');
  }
  const connectionId = connectionRaw;
  if (body.type !== undefined && body.type !== null && typeof body.type !== 'string') throw badRequest('error.bad_request');
  const type = typeof body.type === 'string' ? body.type.trim() : '';
  if (body.time_range_start !== undefined && body.time_range_start !== null && typeof body.time_range_start !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.time_range_end !== undefined && body.time_range_end !== null && typeof body.time_range_end !== 'string') {
    throw badRequest('error.bad_request');
  }
  const startRaw = typeof body.time_range_start === 'string' ? body.time_range_start.trim() : '';
  const endRaw = typeof body.time_range_end === 'string' ? body.time_range_end.trim() : '';
  if (!connectionId || !type || !startRaw || !endRaw) throw badRequest('error.bad_request');
  const rfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
  if (!rfc3339.test(startRaw) || !rfc3339.test(endRaw)) throw badRequest('error.bad_request');
  const start = new Date(startRaw);
  const end = new Date(endRaw);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw badRequest('error.bad_request');
  try {
    const job = await runReconciliationJob(c, {
      connection_id: connectionId,
      type,
      time_range_start: start.toISOString(),
      time_range_end: end.toISOString(),
    });
    return ok(c, job);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[reconciliation] create failed', err);
    throw new ApiError(500, 'error.reconciliation_create_failed');
  }
}

export async function adminListReconciliationJobs(c: Ctx): Promise<Response> {
  const { page, pageSize } = normalizePagination(qInt(c, 'page', 1), qInt(c, 'page_size', 20));
  const filter: JobListFilter = { page, pageSize };
  const connRaw = q(c, 'connection_id').trim();
  if (connRaw) {
    const id = parsePositiveId(connRaw);
    if (id) filter.connectionId = id;
  }
  const status = q(c, 'status').trim();
  if (status) filter.status = status;
  const type = q(c, 'type').trim();
  if (type) filter.type = type;
  try {
    const { rows, total } = await listJobs(c, filter);
    return okPage(c, rows, buildPagination(page, pageSize, total));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[reconciliation] list jobs failed', err);
    throw new ApiError(500, 'error.reconciliation_fetch_failed');
  }
}

export async function adminGetReconciliationJob(c: Ctx): Promise<Response> {
  const id = parsePositiveId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  try {
    const job = await getJob(c, id);
    if (!job) throw new ApiError(500, 'error.reconciliation_fetch_failed');
    const { page: itemPage, pageSize: itemPageSize } = normalizePagination(
      qInt(c, 'items_page', 1),
      qInt(c, 'items_page_size', 20),
    );
    const { items, total } = await getJobItems(c, id, itemPage, itemPageSize);
    return ok(c, { job, items, items_total: total });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[reconciliation] get job failed', err);
    throw new ApiError(500, 'error.reconciliation_fetch_failed');
  }
}

export async function adminResolveReconciliationItem(c: Ctx): Promise<Response> {
  const id = parsePositiveId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (body.remark !== undefined && body.remark !== null && typeof body.remark !== 'string') {
    throw badRequest('error.bad_request');
  }
  const remark = typeof body.remark === 'string' ? body.remark : '';
  const adminId = c.admin?.adminId ?? 0;
  if (!adminId) throw new ApiError(401, 'error.unauthorized');
  try {
    const found = await resolveItem(c, id, adminId, remark);
    if (!found) throw new ApiError(404, 'error.reconciliation_item_not_found');
    return ok(c, { ok: true });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[reconciliation] resolve item failed', err);
    throw new ApiError(500, 'error.reconciliation_resolve_failed');
  }
}

export function registerReconciliationRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  const A = '/api/v1/admin';
  router.post(`${A}/reconciliation/run`, adminRunReconciliation, admin);
  router.get(`${A}/reconciliation/jobs`, adminListReconciliationJobs, admin);
  router.get(`${A}/reconciliation/jobs/:id`, adminGetReconciliationJob, admin);
  router.put(`${A}/reconciliation/items/:id/resolve`, adminResolveReconciliationItem, admin);
}
