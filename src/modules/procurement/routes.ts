import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, type Ctx, type Router } from '../../core/http';
import { parseRfc3339Strict } from '../../core/reporting';
import {
  cancelProcurementManual,
  getProcurementOrderDetail,
  getProcurementPayload,
  listProcurementOrders,
  retryProcurementManual,
  statsProcurementByStatus,
  type ProcurementListFilter,
} from './service';

function parseFilter(c: Ctx, withStatus: boolean): ProcurementListFilter {
  const filter: ProcurementListFilter = { page: 1, pageSize: 20 };
  const connIdRaw = q(c, 'connection_id').trim();
  if (/^\d+$/.test(connIdRaw)) {
    const connId = Number(connIdRaw);
    if (Number.isSafeInteger(connId) && connId > 0) filter.connectionId = connId;
  }
  if (withStatus) {
    const status = q(c, 'status').trim();
    if (status) filter.status = status;
  }
  const orderNo = q(c, 'order_no').trim();
  if (orderNo) filter.localOrderNo = orderNo;
  const upstreamOrderNo = q(c, 'upstream_order_no').trim();
  if (upstreamOrderNo) filter.upstreamOrderNo = upstreamOrderNo;
  const createdFromRaw = q(c, 'created_from').trim();
  if (createdFromRaw) {
    const createdFrom = parseRfc3339Strict(createdFromRaw);
    if (!createdFrom) throw badRequest('error.bad_request');
    filter.createdFrom = createdFrom;
  }
  const createdToRaw = q(c, 'created_to').trim();
  if (createdToRaw) {
    const createdTo = parseRfc3339Strict(createdToRaw);
    if (!createdTo) throw badRequest('error.bad_request');
    filter.createdTo = createdTo;
  }
  return filter;
}

export async function adminListProcurementOrders(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  const filter = parseFilter(c, true);
  filter.page = page;
  filter.pageSize = pageSize;
  try {
    const { rows, total } = await listProcurementOrders(c, filter);
    return okPage(c, rows, buildPagination(page, pageSize, total));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.procurement_fetch_failed');
  }
}

export async function adminGetProcurementOrderStats(c: Ctx): Promise<Response> {
  const filter = parseFilter(c, false);
  try {
    const result = await statsProcurementByStatus(c, filter);
    return ok(c, result);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.procurement_fetch_failed');
  }
}

export async function adminGetProcurementOrder(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  try {
    return ok(c, await getProcurementOrderDetail(c, id));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.procurement_fetch_failed');
  }
}

export async function adminDownloadProcurementUpstreamPayload(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const { payload } = await getProcurementPayload(c, id);
  return new Response(payload, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="upstream-payload-${id}.txt"`,
    },
  });
}

export async function adminRetryProcurementOrder(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  try {
    await retryProcurementManual(c, id);
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.message === 'error.procurement_not_found' || err.message === 'procurement order status invalid') throw err;
      throw new ApiError(500, 'error.procurement_retry_failed');
    }
    throw new ApiError(500, 'error.procurement_retry_failed');
  }
  return ok(c, { ok: true });
}

export async function adminCancelProcurementOrder(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  try {
    await cancelProcurementManual(c, id);
  } catch (err) {
    if (err instanceof ApiError) {
      if (
        err.message === 'error.procurement_not_found' ||
        err.message === 'procurement order status invalid' ||
        err.message === 'error.procurement_upstream_cancel_refused'
      ) {
        throw err;
      }
      throw new ApiError(500, 'error.procurement_cancel_failed');
    }
    throw new ApiError(500, 'error.procurement_cancel_failed');
  }
  return ok(c, { ok: true });
}

export function registerProcurementRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  const A = '/api/v1/admin';
  router.get(`${A}/procurement-orders`, adminListProcurementOrders, admin);
  router.get(`${A}/procurement-orders/stats`, adminGetProcurementOrderStats, admin);
  router.get(`${A}/procurement-orders/:id`, adminGetProcurementOrder, admin);
  router.get(`${A}/procurement-orders/:id/upstream-payload/download`, adminDownloadProcurementUpstreamPayload, admin);
  router.post(`${A}/procurement-orders/:id/retry`, adminRetryProcurementOrder, admin);
  router.post(`${A}/procurement-orders/:id/cancel`, adminCancelProcurementOrder, admin);
}
