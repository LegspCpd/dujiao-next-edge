import { requireAdmin, requireAdminRbac } from '../../../core/auth';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx, type Router } from '../../../core/http';
import {
  batchImportByCategory,
  batchImportUpstreamProducts,
  deleteMapping,
  getMappedUpstreamIds,
  getMappingDetail,
  importUpstreamProduct,
  listMappings,
  listUpstreamCategories,
  listUpstreamCategoryCounts,
  listUpstreamProducts,
  setMappingActive,
  syncProduct,
} from './service';

function parseIds(body: any): number[] {
  if (!Array.isArray(body?.ids)) throw badRequest('error.bad_request');
  const ids = body.ids.map((x: unknown) => Number(x) || 0).filter((n: number) => n > 0);
  if (!ids.length) throw badRequest('error.bad_request');
  return ids;
}

function parseAtoi(raw: string): number {
  if (!/^[+-]?\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : 0;
}

function parseLooseQueryUint(raw: string): number {
  const s = raw.trim();
  if (!s || !/^\d+$/.test(s)) return 0;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : 0;
}

function parseStrictQueryUint(c: Ctx, key: string): number {
  const raw = q(c, key).trim();
  if (!raw || !/^\d+$/.test(raw)) throw badRequest('error.bad_request');
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw badRequest('error.bad_request');
  return n;
}

function mapImportError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  return new ApiError(500, 'error.mapping_import_failed');
}

export async function adminListProductMappings(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  const upstreamStatus = q(c, 'upstream_status').trim();
  if (upstreamStatus && !['active', 'inactive', 'deleted'].includes(upstreamStatus)) {
    throw new ApiError(400, 'error.invalid_upstream_status');
  }
  const productStatus = q(c, 'product_status').trim();
  if (productStatus && productStatus !== 'active' && productStatus !== 'inactive') {
    throw new ApiError(400, 'error.invalid_product_status');
  }
  const { rows, total } = await listMappings(c, {
    connectionId: parseLooseQueryUint(q(c, 'connection_id')),
    upstreamStatus,
    productStatus,
    search: q(c, 'search').trim(),
    page,
    pageSize,
  });
  return okPage(c, rows, buildPagination(page, pageSize, total));
}

export async function adminGetProductMapping(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const detail = await getMappingDetail(c, id);
  if (!detail) throw new ApiError(404, 'error.mapping_not_found');
  return ok(c, detail);
}

export async function adminImportUpstreamProduct(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const connectionId = Number(body.connection_id ?? 0) || 0;
  const upstreamProductId = Number(body.upstream_product_id ?? 0) || 0;
  if (!connectionId || !upstreamProductId) throw badRequest('error.bad_request');
  try {
    const mapping = await importUpstreamProduct(
      c,
      connectionId,
      upstreamProductId,
      Number(body.category_id ?? 0) || 0,
      String(body.slug ?? ''),
      Boolean(body.auto_create_category),
    );
    return ok(c, mapping);
  } catch (err) {
    throw mapImportError(err);
  }
}

export async function adminBatchImportUpstreamProducts(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const connectionId = Number(body.connection_id ?? 0) || 0;
  const rawIds = Array.isArray(body.upstream_product_ids) ? body.upstream_product_ids : [];
  const ids = rawIds.map((x: unknown) => Number(x) || 0).filter((n: number) => n > 0);
  if (!connectionId || !ids.length) throw badRequest('error.bad_request');
  try {
    const result = await batchImportUpstreamProducts(
      c,
      connectionId,
      ids,
      Number(body.category_id ?? 0) || 0,
      Boolean(body.auto_create_category),
    );
    return ok(c, result);
  } catch (err) {
    throw mapImportError(err);
  }
}

export async function adminSyncProductMapping(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  try {
    await syncProduct(c, id);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.mapping_sync_failed');
  }
  return ok(c, { synced: true });
}

export async function adminUpdateProductMappingStatus(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  try {
    await setMappingActive(c, id, Boolean(body.is_active));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.mapping_update_failed');
  }
  return ok(c, { updated: true });
}

export async function adminDeleteProductMapping(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  try {
    await deleteMapping(c, id);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.mapping_delete_failed');
  }
  return ok(c, { deleted: true });
}

export async function adminBatchSyncProductMappings(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  let successCount = 0;
  for (const id of ids) {
    try {
      await syncProduct(c, id);
      successCount++;
    } catch {
      /* ignore individual failures */
    }
  }
  return ok(c, { total: ids.length, success_count: successCount });
}

export async function adminBatchUpdateProductMappingStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const active = Boolean(body.is_active);
  let successCount = 0;
  for (const id of ids) {
    try {
      await setMappingActive(c, id, active);
      successCount++;
    } catch {
      /* ignore */
    }
  }
  return ok(c, { total: ids.length, success_count: successCount });
}

export async function adminBatchDeleteProductMappings(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  let successCount = 0;
  for (const id of ids) {
    try {
      await deleteMapping(c, id);
      successCount++;
    } catch {
      /* ignore */
    }
  }
  return ok(c, { total: ids.length, success_count: successCount });
}

export async function adminListUpstreamProducts(c: Ctx): Promise<Response> {
  const connectionId = parseStrictQueryUint(c, 'connection_id');
  let page = c.query.has('page') ? parseAtoi(q(c, 'page')) : 1;
  if (page < 1) page = 1;
  let pageSize = c.query.has('page_size') ? parseAtoi(q(c, 'page_size')) : 50;
  if (pageSize <= 0) pageSize = 20;
  if (pageSize > 200) pageSize = 200;
  try {
    const result = await listUpstreamProducts(c, connectionId, page, pageSize);
    const mappedIds = page === 1 ? await getMappedUpstreamIds(c.db, connectionId) : [];
    return ok(c, { items: result.items, total: result.total, mapped_ids: mappedIds });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.upstream_products_fetch_failed');
  }
}

export async function adminListUpstreamCategories(c: Ctx): Promise<Response> {
  const connectionId = parseStrictQueryUint(c, 'connection_id');
  try {
    const result = await listUpstreamCategories(c, connectionId);
    return ok(c, { supported: result.supported, categories: result.categories });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.upstream_categories_fetch_failed');
  }
}

export async function adminListUpstreamCategoryCounts(c: Ctx): Promise<Response> {
  const connectionId = parseStrictQueryUint(c, 'connection_id');
  try {
    const result = await listUpstreamCategoryCounts(c, connectionId);
    return ok(c, result);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.upstream_products_fetch_failed');
  }
}

export async function adminBatchImportByCategory(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const connectionId = Number(body.connection_id ?? 0) || 0;
  if (!connectionId) throw badRequest('error.bad_request');
  try {
    const result = await batchImportByCategory(
      c,
      connectionId,
      Number(body.upstream_category_id ?? 0) || 0,
      Boolean(body.auto_create_category),
      Number(body.local_category_id ?? 0) || 0,
    );
    return ok(c, result);
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.message === 'error.mapping_upstream_no_category' || err.message === 'error.mapping_batch_import_in_progress') throw err;
      if (err.message === 'error.connection_not_found') throw err;
      throw new ApiError(500, 'error.category_import_failed');
    }
    throw new ApiError(500, 'error.category_import_failed');
  }
}

export function registerMappingRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  const A = '/api/v1/admin';
  router.get(`${A}/product-mappings`, adminListProductMappings, admin);
  router.get(`${A}/product-mappings/:id`, adminGetProductMapping, admin);
  router.post(`${A}/product-mappings/import`, adminImportUpstreamProduct, admin);
  router.post(`${A}/product-mappings/batch-import`, adminBatchImportUpstreamProducts, admin);
  router.post(`${A}/product-mappings/batch-import-by-category`, adminBatchImportByCategory, admin);
  router.post(`${A}/product-mappings/:id/sync`, adminSyncProductMapping, admin);
  router.put(`${A}/product-mappings/:id/status`, adminUpdateProductMappingStatus, admin);
  router.delete(`${A}/product-mappings/:id`, adminDeleteProductMapping, admin);
  router.post(`${A}/product-mappings/batch-sync`, adminBatchSyncProductMappings, admin);
  router.post(`${A}/product-mappings/batch-status`, adminBatchUpdateProductMappingStatus, admin);
  router.post(`${A}/product-mappings/batch-delete`, adminBatchDeleteProductMappings, admin);
  router.get(`${A}/upstream-products`, adminListUpstreamProducts, admin);
  router.get(`${A}/upstream-categories`, adminListUpstreamCategories, admin);
  router.get(`${A}/upstream-category-counts`, adminListUpstreamCategoryCounts, admin);
}
