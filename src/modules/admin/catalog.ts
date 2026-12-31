import {
  jsonArrayLengthExpr,
  localizedLikeCondition,
  rowBool,
  rowInt,
  rowJson,
  rowString,
  rowTime,
  type Db,
  type Queryable,
  type Tx,
} from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { t } from '../../core/i18n';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import { getSetting, invalidatePublicConfigCache, SETTING_KEYS } from '../../core/settings';
import { normalizeManualFormSchema } from '../order/manualform';
import { applyAutoStockCounts, mapProduct, mapSku, resolveLegacyStockTargetSkuIndex, type ProductRow } from '../catalog/public';

const DEFAULT_SKU_CODE = 'DEFAULT';
const MANUAL_STOCK_UNLIMITED = -1;

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function adminCategory(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    parent_id: rowInt(row.parent_id),
    slug: rowString(row.slug),
    name: rowJson(row.name_json, {}),
    icon: rowString(row.icon),
    sort_order: rowInt(row.sort_order),
    is_active: rowBool(row.is_active),
    created_at: rowTime(row.created_at),
  };
}

function emptyAdminCategory(): Record<string, unknown> {
  return { id: 0, parent_id: 0, slug: '', name: {}, icon: '', sort_order: 0, is_active: false, created_at: null };
}

export function adminSku(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    product_id: rowInt(row.product_id),
    sku_code: rowString(row.sku_code),
    spec_values: rowJson(row.spec_values_json, {}),
    price_amount: moneyStr(row.price_amount),
    cost_price_amount: moneyStr(row.cost_price_amount),
    manual_stock_total: rowInt(row.manual_stock_total),
    manual_stock_locked: rowInt(row.manual_stock_locked),
    manual_stock_sold: rowInt(row.manual_stock_sold),
    auto_stock_available: 0,
    auto_stock_total: 0,
    auto_stock_locked: 0,
    auto_stock_sold: 0,
    upstream_stock: 0,
    ...(row.affiliate_rate_percent !== null && row.affiliate_rate_percent !== undefined
      ? { affiliate_rate_percent: moneyStr(row.affiliate_rate_percent) }
      : {}),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function adminProduct(row: Record<string, unknown>, skus: Array<Record<string, unknown>>, category?: Record<string, unknown>): Record<string, unknown> {
  const wholesale = rowJson<unknown>(row.wholesale_prices, []);
  const images = rowJson<unknown>(row.images, []);
  const tags = rowJson<unknown>(row.tags, []);
  return {
    id: rowInt(row.id),
    category_id: rowInt(row.category_id),
    slug: rowString(row.slug),
    seo_meta: rowJson(row.seo_meta_json, {}),
    title: rowJson(row.title_json, {}),
    description: rowJson(row.description_json, {}),
    content: rowJson(row.content_json, {}),
    instructions: rowJson(row.instructions_json, {}),
    price_amount: moneyStr(row.price_amount),
    cost_price_amount: moneyStr(row.cost_price_amount),
    wholesale_prices: Array.isArray(wholesale) ? wholesale : [],
    images: Array.isArray(images) ? images.map(String) : [],
    tags: Array.isArray(tags) ? tags.map(String) : [],
    purchase_type: rowString(row.purchase_type) || 'member',
    min_purchase_quantity: rowInt(row.min_purchase_quantity),
    max_purchase_quantity: rowInt(row.max_purchase_quantity),
    stock_display_mode: rowString(row.stock_display_mode) || 'exact',
    fulfillment_type: rowString(row.fulfillment_type) || 'manual',
    manual_form_schema: rowJson(row.manual_form_schema_json, {}),
    manual_stock_total: rowInt(row.manual_stock_total),
    manual_stock_locked: rowInt(row.manual_stock_locked),
    manual_stock_sold: rowInt(row.manual_stock_sold),
    payment_channel_ids: rowString(row.payment_channel_ids),
    ...(row.affiliate_rate_percent !== null && row.affiliate_rate_percent !== undefined
      ? { affiliate_rate_percent: moneyStr(row.affiliate_rate_percent) }
      : {}),
    auto_stock_available: 0,
    auto_stock_total: 0,
    auto_stock_locked: 0,
    auto_stock_sold: 0,
    is_mapped: rowBool(row.is_mapped),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
    category: category ?? emptyAdminCategory(),
    skus,
  };
}

async function applyAutoStockCountsAdmin(db: Db, products: Array<Record<string, unknown>>): Promise<void> {
  const autoProducts = products.filter((p) => rowString(p.fulfillment_type) === 'auto');
  if (!autoProducts.length) return;
  const ids = autoProducts.map((p) => rowInt(p.id));
  const rows = await db.all<Record<string, unknown>>(
    `SELECT product_id, sku_id, status, COUNT(*) AS total FROM card_secrets
     WHERE product_id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL
     GROUP BY product_id, sku_id, status`,
    ids,
  );
  const byProduct = new Map<number, Map<number, { available: number; reserved: number; used: number }>>();
  for (const r of rows) {
    const pid = rowInt(r.product_id);
    const sid = rowInt(r.sku_id);
    const status = rowString(r.status);
    const total = rowInt(r.total);
    let skuMap = byProduct.get(pid);
    if (!skuMap) {
      skuMap = new Map();
      byProduct.set(pid, skuMap);
    }
    let entry = skuMap.get(sid);
    if (!entry) {
      entry = { available: 0, reserved: 0, used: 0 };
      skuMap.set(sid, entry);
    }
    if (status === 'available') entry.available += total;
    else if (status === 'reserved') entry.reserved += total;
    else if (status === 'used') entry.used += total;
  }
  for (const product of autoProducts) {
    const skuMap = byProduct.get(rowInt(product.id));
    if (!skuMap) continue;
    let pAvailable = 0;
    let pLocked = 0;
    let pUsed = 0;
    for (const entry of skuMap.values()) {
      pAvailable += entry.available;
      pLocked += entry.reserved;
      pUsed += entry.used;
    }
    product.auto_stock_available = pAvailable;
    product.auto_stock_total = pAvailable + pLocked;
    product.auto_stock_locked = pLocked;
    product.auto_stock_sold = pUsed;
    const skus = Array.isArray(product.skus) ? (product.skus as Array<Record<string, unknown>>) : [];
    const legacyTargetIdx = resolveLegacyStockTargetSkuIndex(skus as any);
    const legacy = skuMap.get(0);
    skus.forEach((sku, idx) => {
      const entry = skuMap.get(rowInt(sku.id)) ?? { available: 0, reserved: 0, used: 0 };
      let available = entry.available;
      let locked = entry.reserved;
      let used = entry.used;
      if (idx === legacyTargetIdx && legacy) {
        available += legacy.available;
        locked += legacy.reserved;
        used += legacy.used;
      }
      sku.auto_stock_available = available;
      sku.auto_stock_total = available + locked;
      sku.auto_stock_locked = locked;
      sku.auto_stock_sold = used;
    });
  }
}

async function applyUpstreamDisplayTypes(db: Db, products: Array<Record<string, unknown>>): Promise<void> {
  const upstream = products.filter((p) => rowString(p.fulfillment_type) === 'upstream');
  if (!upstream.length) return;
  const ids = upstream.map((p) => rowInt(p.id));
  const mappings = await db.all<Record<string, unknown>>(
    `SELECT * FROM product_mappings WHERE deleted_at IS NULL AND local_product_id IN (${ids.map(() => '?').join(',')})`,
    ids,
  );
  if (!mappings.length) return;
  const mappingByLocal = new Map<number, Record<string, unknown>>();
  for (const m of mappings) mappingByLocal.set(rowInt(m.local_product_id), m);
  const mappingIds = mappings.map((m) => rowInt(m.id));
  const skuMappings = await db.all<Record<string, unknown>>(
    `SELECT * FROM sku_mappings WHERE deleted_at IS NULL AND product_mapping_id IN (${mappingIds.map(() => '?').join(',')})`,
    mappingIds,
  );
  const skuByMapping = new Map<number, Map<number, Record<string, unknown>>>();
  for (const sm of skuMappings) {
    const pmId = rowInt(sm.product_mapping_id);
    let map = skuByMapping.get(pmId);
    if (!map) {
      map = new Map();
      skuByMapping.set(pmId, map);
    }
    map.set(rowInt(sm.local_sku_id), sm);
  }
  for (const product of upstream) {
    const mapping = mappingByLocal.get(rowInt(product.id));
    if (!mapping) continue;
    const displayType = rowString(mapping.upstream_fulfillment_type) === 'auto' ? 'auto' : 'manual';
    product.fulfillment_type = displayType;
    const skuMap = skuByMapping.get(rowInt(mapping.id));
    if (!skuMap || !skuMap.size) continue;
    const skus = Array.isArray(product.skus) ? (product.skus as Array<Record<string, unknown>>) : [];
    let totalStock = 0;
    let hasUnlimited = false;
    for (const sku of skus) {
      const sm = skuMap.get(rowInt(sku.id));
      if (!sm || !rowBool(sm.upstream_is_active)) continue;
      const stock = rowInt(sm.upstream_stock);
      if (stock === -1) hasUnlimited = true;
      else totalStock += stock;
      if (displayType === 'auto') {
        sku.auto_stock_available = stock;
        if (stock > 0) sku.auto_stock_total = stock;
      } else {
        sku.manual_stock_total = stock;
      }
    }
    if (displayType === 'auto') {
      if (hasUnlimited) {
        product.auto_stock_available = -1;
      } else {
        product.auto_stock_available = totalStock;
        product.auto_stock_total = totalStock;
      }
    } else {
      product.manual_stock_total = hasUnlimited ? MANUAL_STOCK_UNLIMITED : totalStock;
    }
  }
}

async function loadAdminProduct(db: Db, id: number): Promise<Record<string, unknown> | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) return null;
  const skuRows = await db.all<Record<string, unknown>>(
    'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
    [id],
  );
  const catRow = await db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [rowInt(row.category_id)]);
  const skus = skuRows.map(adminSku);
  const product = adminProduct(row, skus, catRow ? adminCategory(catRow) : undefined);
  await applyAutoStockCountsAdmin(db, [product]);
  await applyUpstreamDisplayTypes(db, [product]);
  return product;
}

// ---------- Categories ----------

async function validateCategoryParent(db: Db, categoryId: number, parentId: number): Promise<void> {
  if (parentId === 0) return;
  if (categoryId > 0 && categoryId === parentId) throw new ApiError(400, 'error.category_parent_invalid');
  const parent = await db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [parentId]);
  if (!parent || rowInt(parent.parent_id) !== 0) throw new ApiError(400, 'error.category_parent_invalid');
  if (categoryId > 0) {
    const existing = await db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [categoryId]);
    if (existing && rowInt(existing.parent_id) === 0) {
      const child = await db.get<{ total: unknown }>(
        'SELECT COUNT(*) AS total FROM categories WHERE parent_id = ? AND deleted_at IS NULL',
        [categoryId],
      );
      if (rowInt(child?.total) > 0) throw new ApiError(400, 'error.category_parent_invalid');
    }
  }
}

export async function adminListCategories(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM categories WHERE deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
  );
  return ok(c, rows.map(adminCategory));
}

export async function adminCreateCategory(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const slug = typeof body?.slug === 'string' ? body.slug.trim() : '';
  const name = isPlainObject(body?.name) ? body.name : null;
  if (!slug || !name) throw badRequest('error.bad_request');
  const parentId = parseOptionalUintField(body.parent_id) ?? 0;
  const icon = typeof body.icon === 'string' ? body.icon : '';
  const sortOrder = parseOptionalIntField(body.sort_order) ?? 0;
  await validateCategoryParent(c.db, 0, parentId);
  const dup = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM categories WHERE deleted_at IS NULL AND slug = ?', [slug]);
  if (rowInt(dup?.total) > 0) throw new ApiError(400, 'error.slug_exists');
  const now = new Date().toISOString();
  const id = await c.db.nextId('categories');
  await c.db.run(
    `INSERT INTO categories (id, parent_id, slug, name_json, icon, sort_order, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, TRUE, ?)`,
    [id, parentId, slug, JSON.stringify(name), icon, sortOrder, now],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', [id]);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, adminCategory(row!));
}

export async function adminUpdateCategory(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.category_not_found');
  const body = await readJson<any>(c);
  const slug = typeof body?.slug === 'string' ? body.slug.trim() : '';
  const name = isPlainObject(body?.name) ? body.name : null;
  if (!slug || !name) throw badRequest('error.bad_request');
  const parentId = parseOptionalUintField(body.parent_id) ?? 0;
  const icon = typeof body.icon === 'string' ? body.icon : '';
  const sortOrder = parseOptionalIntField(body.sort_order) ?? 0;
  await validateCategoryParent(c.db, id, parentId);
  const dup = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM categories WHERE deleted_at IS NULL AND slug = ? AND id <> ?',
    [slug, id],
  );
  if (rowInt(dup?.total) > 0) throw new ApiError(400, 'error.slug_used');
  await c.db.run(
    `UPDATE categories SET parent_id = ?, slug = ?, name_json = ?, icon = ?, sort_order = ? WHERE id = ?`,
    [parentId, slug, JSON.stringify(name), icon, sortOrder, id],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', [id]);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, adminCategory(row!));
}

export async function adminPatchCategoryActive(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.category_not_found');
  const body = await readJson<any>(c);
  const active = parseOptionalBoolField(body?.is_active) ?? false;
  if (rowBool(existing.is_active) === active) return ok(c, adminCategory(existing));
  await c.db.run('UPDATE categories SET is_active = ? WHERE id = ?', [active, id]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', [id]);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, adminCategory(row!));
}

export async function adminDeleteCategory(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM categories WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.category_not_found');
  const children = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM categories WHERE parent_id = ? AND deleted_at IS NULL',
    [id],
  );
  if (rowInt(children?.total) > 0) throw new ApiError(400, 'error.category_in_use');
  const used = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM products WHERE category_id = ? AND deleted_at IS NULL',
    [id],
  );
  if (rowInt(used?.total) > 0) throw new ApiError(400, 'error.category_in_use');
  await c.db.run('UPDATE categories SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [new Date().toISOString(), id]);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, null);
}

// ---------- Products ----------

function parseTriStateBoolFilter(raw: string): boolean | null {
  const value = (raw || '').trim().toLowerCase();
  if (value === '' || value === 'all') return null;
  if (['1', 'true', 'yes', 'on', 'enabled', 'has', 't'].includes(value)) return true;
  if (['0', 'false', 'no', 'off', 'disabled', 'none', 'f'].includes(value)) return false;
  throw badRequest('error.bad_request');
}

function normalizeStockStatus(raw: string): string {
  const value = (raw || '').trim().toLowerCase();
  if (value === 'low' || value === 'normal' || value === 'unlimited') return value;
  return '';
}

async function loadLowStockThreshold(db: Db): Promise<number> {
  const stored = await getSetting(db, SETTING_KEYS.dashboardConfig);
  const alert = stored && typeof stored.alert === 'object' && stored.alert ? (stored.alert as Record<string, unknown>) : {};
  const n = Number(alert.low_stock_threshold);
  if (!Number.isFinite(n) || n < 1 || n > 500) return 5;
  return Math.trunc(n);
}

function stockStatusCondition(status: string, lowStockThreshold: number): string {
  const manualActive = 'EXISTS (SELECT 1 FROM product_skus ps WHERE ps.product_id = products.id AND ps.is_active = TRUE AND ps.deleted_at IS NULL)';
  const manualUnlimited =
    'EXISTS (SELECT 1 FROM product_skus ps WHERE ps.product_id = products.id AND ps.is_active = TRUE AND ps.deleted_at IS NULL AND ps.manual_stock_total = -1)';
  const manualRemaining =
    'COALESCE((SELECT SUM(CASE WHEN ps.manual_stock_total > 0 THEN ps.manual_stock_total ELSE 0 END) FROM product_skus ps WHERE ps.product_id = products.id AND ps.is_active = TRUE AND ps.deleted_at IS NULL), 0)';
  const autoCount =
    "COALESCE((SELECT COUNT(*) FROM card_secrets cs WHERE cs.product_id = products.id AND cs.status = 'available' AND cs.deleted_at IS NULL), 0)";
  const upstreamUnlimited =
    'EXISTS (SELECT 1 FROM product_mappings pm JOIN sku_mappings sm ON sm.product_mapping_id = pm.id AND sm.deleted_at IS NULL WHERE pm.local_product_id = products.id AND pm.deleted_at IS NULL AND sm.upstream_stock = -1)';
  const upstreamSum =
    'COALESCE((SELECT SUM(CASE WHEN sm.upstream_stock > 0 THEN sm.upstream_stock ELSE 0 END) FROM product_mappings pm JOIN sku_mappings sm ON sm.product_mapping_id = pm.id AND sm.deleted_at IS NULL WHERE pm.local_product_id = products.id AND pm.deleted_at IS NULL), 0)';
  const threshold = Math.max(0, Math.trunc(lowStockThreshold));
  if (status === 'low') {
    return `((fulfillment_type = 'manual' AND (((${manualActive}) AND NOT (${manualUnlimited}) AND (${manualRemaining}) <= 0) OR (NOT (${manualActive}) AND manual_stock_total = 0)))
      OR (fulfillment_type = 'auto' AND (${autoCount}) >= 0 AND (${autoCount}) <= ${threshold})
      OR (fulfillment_type = 'upstream' AND NOT (${upstreamUnlimited}) AND (${upstreamSum}) = 0))`;
  }
  if (status === 'normal') {
    return `((fulfillment_type = 'manual' AND (((${manualActive}) AND NOT (${manualUnlimited}) AND (${manualRemaining}) > 0) OR (NOT (${manualActive}) AND manual_stock_total > 0)))
      OR (fulfillment_type = 'auto' AND (${autoCount}) > ${threshold})
      OR (fulfillment_type = 'upstream' AND NOT (${upstreamUnlimited}) AND (${upstreamSum}) > 0))`;
  }
  if (status === 'unlimited') {
    return `((fulfillment_type = 'manual' AND ((${manualUnlimited}) OR (NOT (${manualActive}) AND manual_stock_total = -1)))
      OR (fulfillment_type = 'upstream' AND (${upstreamUnlimited})))`;
  }
  return '';
}

export async function adminListProducts(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where = ['products.deleted_at IS NULL'];
  const params: unknown[] = [];
  const categoryIdRaw = q(c, 'category_id').trim();
  if (categoryIdRaw) {
    where.push('products.category_id = ?');
    params.push(/^\d+$/.test(categoryIdRaw) ? Number(categoryIdRaw) : categoryIdRaw);
  }
  const search = q(c, 'search').trim();
  if (search) {
    const like = `%${search}%`;
    const cond = localizedLikeCondition(c.db.dialect, ['products.slug'], ['products.title_json', 'products.description_json'], like);
    const skuCond = localizedLikeCondition(c.db.dialect, ['ps.sku_code'], [], like);
    let sql = `((${cond.sql}) OR EXISTS (SELECT 1 FROM product_skus ps WHERE ps.product_id = products.id AND ps.deleted_at IS NULL AND (${skuCond.sql}))`;
    params.push(...cond.params, ...skuCond.params);
    if (/^\d+$/.test(search) && Number(search) > 0) {
      sql += ' OR products.id = ?';
      params.push(Number(search));
    }
    sql += ')';
    where.push(sql);
  }
  const fulfillmentType = q(c, 'fulfillment_type').trim();
  if (fulfillmentType) {
    where.push('products.fulfillment_type = ?');
    params.push(fulfillmentType);
  }
  const isActive = parseTriStateBoolFilter(q(c, 'is_active'));
  if (isActive !== null) {
    where.push(isActive ? 'products.is_active = TRUE' : 'products.is_active = FALSE');
  }
  let hasWholesale = parseTriStateBoolFilter(q(c, 'wholesale'));
  if (hasWholesale === null) hasWholesale = parseTriStateBoolFilter(q(c, 'has_wholesale_prices'));
  if (hasWholesale !== null) {
    const expr = jsonArrayLengthExpr(c.db.dialect, 'wholesale_prices');
    where.push(hasWholesale ? `${expr} > 0` : `${expr} = 0`);
  }
  const stockStatusRaw = q(c, 'stock_status') || q(c, 'stock_staus');
  const stockStatus = normalizeStockStatus(stockStatusRaw);
  if (stockStatus) {
    const threshold = await loadLowStockThreshold(c.db);
    where.push(stockStatusCondition(stockStatus, threshold));
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM products WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM products WHERE ${whereSql} ORDER BY sort_order DESC, created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items: Array<Record<string, unknown>> = [];
  if (rows.length) {
    const ids = rows.map((r) => rowInt(r.id));
    const skuRows = await c.db.all<Record<string, unknown>>(
      `SELECT * FROM product_skus WHERE product_id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC`,
      ids,
    );
    const skuMap = new Map<number, Array<Record<string, unknown>>>();
    for (const skuRow of skuRows) {
      const pid = rowInt(skuRow.product_id);
      const list = skuMap.get(pid) ?? [];
      list.push(adminSku(skuRow));
      skuMap.set(pid, list);
    }
    const catIds = [...new Set(rows.map((r) => rowInt(r.category_id)))];
    const catRows = catIds.length
      ? await c.db.all<Record<string, unknown>>(
          `SELECT * FROM categories WHERE id IN (${catIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
          catIds,
        )
      : [];
    const catMap = new Map<number, Record<string, unknown>>();
    for (const cat of catRows) catMap.set(rowInt(cat.id), adminCategory(cat));
    for (const row of rows) {
      const id = rowInt(row.id);
      const product = adminProduct(row, skuMap.get(id) ?? [], catMap.get(rowInt(row.category_id)));
      items.push(product);
    }
    await applyAutoStockCountsAdmin(c.db, items);
    await applyUpstreamDisplayTypes(c.db, items);
  }
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminGetProduct(c: Ctx): Promise<Response> {
  const rawId = String(c.params.id ?? '').trim();
  if (!rawId) throw badRequest('error.bad_request');
  const id = Number(rawId) || 0;
  const product = await loadAdminProduct(c.db, id);
  if (!product) throw new ApiError(404, 'error.product_not_found');
  return ok(c, product);
}

// ---------- Product write helpers ----------

function parseOptionalIntField(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) throw badRequest('error.bad_request');
    return raw;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return Number(raw.trim());
  throw badRequest('error.bad_request');
}

function parseOptionalUintField(raw: unknown): number | null {
  const value = parseOptionalIntField(raw);
  if (value === null) return null;
  if (value < 0) throw badRequest('error.bad_request');
  return value;
}

function parseOptionalBoolField(raw: unknown): boolean | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw;
  throw badRequest('error.bad_request');
}

function parseMoneyField(raw: unknown): bigint {
  if (raw === undefined || raw === null) return 0n;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw badRequest('error.bad_request');
    return parseMoney(raw);
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s === '') return 0n;
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) throw badRequest('error.bad_request');
    return parseMoney(s);
  }
  throw badRequest('error.bad_request');
}

function parseOptionalRateField(body: Record<string, any>, key: string): string | null | undefined {
  if (!(key in body) || body[key] === undefined) return undefined;
  if (body[key] === null) return null;
  return formatMoney(parseMoneyField(body[key]));
}

function parseStringField(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw badRequest('error.bad_request');
  return raw.trim();
}

function normalizePurchaseType(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'member') return 'member';
  if (value === 'guest') return 'guest';
  return '';
}

function normalizeFulfillmentType(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'manual') return 'manual';
  if (value === 'auto' || value === 'upstream') return value;
  return '';
}

function normalizeStockDisplayModeStrict(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'exact') return 'exact';
  if (value === 'status' || value === 'range' || value === 'hidden') return value;
  return '';
}

function normalizePurchaseQuantityLimit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const n = Math.trunc(value);
  return n > 0 ? n : 0;
}

function validateAffiliateRate(rate: string): void {
  const cents = parseMoney(rate);
  if (cents < 0n || cents > 10000n) throw new ApiError(400, 'error.product_affiliate_rate_invalid');
}

interface SkuInput {
  id: number;
  sku_code: string;
  spec_values: Record<string, unknown>;
  price_amount: bigint;
  cost_price_amount: bigint;
  manual_stock_total: number | null;
  affiliate_rate_percent: string | null | undefined;
  is_active: boolean;
  sort_order: number;
}

interface WholesaleInput {
  sku_id: number;
  sku_code: string;
  min_quantity: number;
  unit_price: bigint;
}

interface ProductInput {
  category_id: number;
  slug: string;
  seo_meta: Record<string, unknown>;
  title: Record<string, unknown>;
  description: Record<string, unknown>;
  content: Record<string, unknown>;
  instructions: Record<string, unknown>;
  manual_form_schema: Record<string, unknown>;
  price_amount: bigint;
  cost_price_amount: bigint;
  wholesale_prices: WholesaleInput[] | undefined;
  images: string[];
  tags: string[];
  purchase_type: string;
  min_purchase_quantity: number | null;
  max_purchase_quantity: number | null;
  stock_display_mode: string;
  fulfillment_type: string;
  manual_stock_total: number | null;
  skus: SkuInput[];
  payment_channel_ids: number[];
  affiliate_rate_percent: string | null | undefined;
  is_active: boolean | undefined;
  sort_order: number;
}

function parseWholesaleInputs(raw: unknown[]): WholesaleInput[] {
  const out: WholesaleInput[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) throw badRequest('error.bad_request');
    out.push({
      sku_id: parseOptionalUintField(item.sku_id) ?? 0,
      sku_code: parseStringField(item.sku_code),
      min_quantity: parseOptionalIntField(item.min_quantity) ?? 0,
      unit_price: parseMoneyField(item.unit_price),
    });
  }
  return out;
}

function parseProductBody(body: any): ProductInput {
  if (!isPlainObject(body)) throw badRequest('error.bad_request');
  const categoryId = parseOptionalUintField(body.category_id) ?? 0;
  if (!categoryId) throw badRequest('error.bad_request');
  const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
  if (!slug) throw badRequest('error.bad_request');
  const title = isPlainObject(body.title) ? body.title : null;
  if (!title) throw badRequest('error.bad_request');
  if (body.price_amount === undefined || body.price_amount === null) throw badRequest('error.bad_request');
  const price = parseMoneyField(body.price_amount);
  if (price === 0n) throw badRequest('error.bad_request');

  const skusRaw = Array.isArray(body.skus) ? body.skus : [];
  const skus: SkuInput[] = skusRaw.map((s: any) => {
    if (!isPlainObject(s)) throw badRequest('error.bad_request');
    const skuCode = typeof s.sku_code === 'string' ? s.sku_code.trim() : '';
    if (!skuCode) throw badRequest('error.bad_request');
    if (s.price_amount === undefined || s.price_amount === null) throw badRequest('error.bad_request');
    const skuPrice = parseMoneyField(s.price_amount);
    if (skuPrice === 0n) throw badRequest('error.bad_request');
    return {
      id: parseOptionalUintField(s.id) ?? 0,
      sku_code: skuCode,
      spec_values: isPlainObject(s.spec_values) ? s.spec_values : {},
      price_amount: skuPrice,
      cost_price_amount: parseMoneyField(s.cost_price_amount),
      manual_stock_total: parseOptionalIntField(s.manual_stock_total),
      affiliate_rate_percent: parseOptionalRateField(s, 'affiliate_rate_percent'),
      is_active: parseOptionalBoolField(s.is_active) ?? true,
      sort_order: parseOptionalIntField(s.sort_order) ?? 0,
    };
  });

  let wholesale: WholesaleInput[] | undefined;
  if (body.wholesale_prices !== undefined && body.wholesale_prices !== null) {
    if (!Array.isArray(body.wholesale_prices)) throw badRequest('error.bad_request');
    wholesale = parseWholesaleInputs(body.wholesale_prices);
  }

  let paymentChannelIds: number[] = [];
  if (body.payment_channel_ids !== undefined && body.payment_channel_ids !== null) {
    if (!Array.isArray(body.payment_channel_ids)) throw badRequest('error.bad_request');
    paymentChannelIds = body.payment_channel_ids.map((x: unknown) => parseOptionalUintField(x) ?? 0);
  }

  let affiliate = parseOptionalRateField(body, 'affiliate_rate_percent');
  if (affiliate === undefined && body.is_affiliate_enabled !== undefined && body.is_affiliate_enabled !== null) {
    const enabled = parseOptionalBoolField(body.is_affiliate_enabled);
    affiliate = enabled ? null : '0.00';
  }

  return {
    category_id: categoryId,
    slug,
    seo_meta: isPlainObject(body.seo_meta) ? body.seo_meta : {},
    title,
    description: isPlainObject(body.description) ? body.description : {},
    content: isPlainObject(body.content) ? body.content : {},
    instructions: isPlainObject(body.instructions) ? body.instructions : {},
    manual_form_schema: isPlainObject(body.manual_form_schema) ? body.manual_form_schema : {},
    price_amount: price,
    cost_price_amount: parseMoneyField(body.cost_price_amount),
    wholesale_prices: wholesale,
    images: Array.isArray(body.images) ? body.images.map(String) : [],
    tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
    purchase_type: parseStringField(body.purchase_type),
    min_purchase_quantity: parseOptionalIntField(body.min_purchase_quantity),
    max_purchase_quantity: parseOptionalIntField(body.max_purchase_quantity),
    stock_display_mode: parseStringField(body.stock_display_mode),
    fulfillment_type: parseStringField(body.fulfillment_type),
    manual_stock_total: parseOptionalIntField(body.manual_stock_total),
    skus,
    payment_channel_ids: paymentChannelIds,
    affiliate_rate_percent: affiliate,
    is_active: parseOptionalBoolField(body.is_active) ?? undefined,
    sort_order: parseOptionalIntField(body.sort_order) ?? 0,
  };
}

async function validateCategoryAssignment(db: Db, categoryId: number, currentCategoryId: number): Promise<void> {
  if (!categoryId) return;
  const category = await db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [categoryId]);
  if (!category) throw new ApiError(400, 'error.product_category_invalid');
  const children = await db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM categories WHERE parent_id = ? AND deleted_at IS NULL',
    [categoryId],
  );
  if (rowInt(children?.total) > 0 && categoryId !== currentCategoryId) {
    throw new ApiError(400, 'error.product_category_invalid');
  }
}

async function validateActivationCategory(db: Db, categoryId: number): Promise<void> {
  if (!categoryId) throw new ApiError(400, 'error.product_category_invalid');
  const category = await db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [categoryId]);
  if (!category || !rowBool(category.is_active)) throw new ApiError(400, 'error.product_category_invalid');
  const children = await db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM categories WHERE parent_id = ? AND deleted_at IS NULL',
    [categoryId],
  );
  if (rowInt(children?.total) > 0) throw new ApiError(400, 'error.product_category_invalid');
}

async function filterAvailablePaymentChannelIds(db: Db, ids: number[]): Promise<number[]> {
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    if (!id || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  if (!unique.length) return [];
  const rows = await db.all<{ id: unknown }>(
    `SELECT id FROM payment_channels WHERE id IN (${unique.map(() => '?').join(',')}) AND deleted_at IS NULL AND is_active = TRUE`,
    unique,
  );
  const active = new Set(rows.map((r) => rowInt(r.id)));
  return unique.filter((id) => active.has(id));
}

interface ExistingSku {
  id: number;
  sku_code: string;
  is_active: boolean;
  manual_stock_total: number;
  cost_price_amount: string;
  affiliate_rate_percent: string | null;
}

async function loadExistingSkus(q: Queryable, productId: number): Promise<ExistingSku[]> {
  const rows = await q.all<Record<string, unknown>>(
    'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
    [productId],
  );
  return rows.map((r) => ({
    id: rowInt(r.id),
    sku_code: rowString(r.sku_code),
    is_active: rowBool(r.is_active),
    manual_stock_total: rowInt(r.manual_stock_total),
    cost_price_amount: formatMoney(parseMoney(r.cost_price_amount)),
    affiliate_rate_percent:
      r.affiliate_rate_percent === null || r.affiliate_rate_percent === undefined ? null : moneyStr(r.affiliate_rate_percent),
  }));
}

interface NormalizedSku {
  id: number;
  sku_code: string;
  spec_values: Record<string, unknown>;
  price_amount: string;
  cost_price_amount: string;
  manual_stock_total: number;
  keep_manual_stock: boolean;
  affiliate_rate_percent: string | null | undefined;
  is_active: boolean;
  sort_order: number;
}

function normalizeProductSkuInputs(
  inputs: SkuInput[],
  fulfillmentType: string,
  existingById: Map<number, ExistingSku> | null,
  preserveCostPrice = false,
): { skus: NormalizedSku[]; minActivePrice: bigint; manualStockTotal: number } {
  if (!inputs.length) throw badRequest('error.bad_request');
  const seen = new Set<string>();
  const normalized: NormalizedSku[] = [];
  let hasActive = false;
  let minActivePrice = 0n;
  let manualStockTotal = 0;
  let hasUnlimited = false;
  for (const input of inputs) {
    const skuCode = input.sku_code.trim();
    if (!skuCode) throw badRequest('error.bad_request');
    const codeKey = skuCode.toLowerCase();
    if (seen.has(codeKey)) throw badRequest('error.bad_request');
    seen.add(codeKey);
    if (input.price_amount <= 0n) throw new ApiError(400, 'error.product_price_invalid');
    if (input.cost_price_amount < 0n) throw new ApiError(400, 'error.product_price_invalid');
    let existing: ExistingSku | undefined;
    if (existingById && input.id > 0) {
      existing = existingById.get(input.id);
      if (!existing) throw badRequest('error.bad_request');
    }
    let costPriceAmount = input.cost_price_amount;
    if (preserveCostPrice && existing) {
      costPriceAmount = parseMoney(existing.cost_price_amount);
    }
    const keepManualStock = input.manual_stock_total === null && fulfillmentType === 'manual';
    let manualTotal = 0;
    if (input.manual_stock_total !== null) manualTotal = input.manual_stock_total;
    else if (existing) manualTotal = existing.manual_stock_total;
    if (manualTotal < MANUAL_STOCK_UNLIMITED) throw new ApiError(400, 'error.manual_stock_invalid');
    if (fulfillmentType !== 'manual') manualTotal = 0;
    if (input.affiliate_rate_percent !== undefined && input.affiliate_rate_percent !== null) {
      validateAffiliateRate(input.affiliate_rate_percent);
    }
    normalized.push({
      id: input.id,
      sku_code: skuCode,
      spec_values: input.spec_values,
      price_amount: formatMoney(input.price_amount),
      cost_price_amount: formatMoney(costPriceAmount),
      manual_stock_total: manualTotal,
      keep_manual_stock: keepManualStock,
      affiliate_rate_percent: input.affiliate_rate_percent,
      is_active: input.is_active,
      sort_order: input.sort_order,
    });
    if (input.is_active) {
      if (!hasActive || input.price_amount < minActivePrice) minActivePrice = input.price_amount;
      hasActive = true;
      if (fulfillmentType === 'manual') {
        if (manualTotal === MANUAL_STOCK_UNLIMITED) hasUnlimited = true;
        else manualStockTotal += manualTotal;
      }
    }
  }
  if (!hasActive) throw badRequest('error.bad_request');
  if (fulfillmentType !== 'manual') manualStockTotal = 0;
  else if (hasUnlimited) manualStockTotal = MANUAL_STOCK_UNLIMITED;
  return { skus: normalized, minActivePrice, manualStockTotal };
}

function minActiveCostPrice(skus: NormalizedSku[]): bigint {
  let first = true;
  let min = 0n;
  for (const sku of skus) {
    if (!sku.is_active) continue;
    const cost = parseMoney(sku.cost_price_amount);
    if (first || cost < min) {
      min = cost;
      first = false;
    }
  }
  return min;
}

function minActiveStoredSkuCostPrice(rows: Array<Record<string, unknown>>): bigint | null {
  let first = true;
  let min = 0n;
  for (const row of rows) {
    if (!rowBool(row.is_active)) continue;
    const cost = parseMoney(row.cost_price_amount);
    if (first || cost < min) {
      min = cost;
      first = false;
    }
  }
  return first ? null : min;
}

function wholesaleScopeKey(skuId: number, skuCode: string): string {
  const code = skuCode.trim().toLowerCase();
  if (code) return `code:${code}`;
  if (skuId > 0) return `id:${skuId}`;
  return 'all';
}

function normalizeWholesalePrices(inputs: WholesaleInput[]): Array<Record<string, unknown>> {
  if (!inputs.length) return [];
  const seen = new Set<string>();
  const tiers: WholesaleInput[] = [];
  for (const input of inputs) {
    const skuCode = input.sku_code.trim();
    if (input.min_quantity <= 0 || input.unit_price <= 0n) throw new ApiError(400, 'error.wholesale_price_invalid');
    const key = `${wholesaleScopeKey(input.sku_id, skuCode)}:${input.min_quantity}`;
    if (seen.has(key)) throw new ApiError(400, 'error.wholesale_price_invalid');
    seen.add(key);
    tiers.push({ sku_id: input.sku_id, sku_code: skuCode, min_quantity: input.min_quantity, unit_price: input.unit_price });
  }
  tiers.sort((a, b) => {
    const sa = wholesaleScopeKey(a.sku_id, a.sku_code);
    const sb = wholesaleScopeKey(b.sku_id, b.sku_code);
    if (sa !== sb) return sa < sb ? -1 : 1;
    return a.min_quantity - b.min_quantity;
  });
  let lastKey = '';
  let lastPrice = 0n;
  for (let i = 0; i < tiers.length; i++) {
    const key = wholesaleScopeKey(tiers[i].sku_id, tiers[i].sku_code);
    if (i === 0 || key !== lastKey) {
      lastKey = key;
      lastPrice = tiers[i].unit_price;
      continue;
    }
    if (tiers[i].unit_price >= lastPrice) throw new ApiError(400, 'error.wholesale_price_invalid');
    lastPrice = tiers[i].unit_price;
  }
  return tiers.map((tier) => ({
    ...(tier.sku_id > 0 ? { sku_id: tier.sku_id } : {}),
    ...(tier.sku_code ? { sku_code: tier.sku_code } : {}),
    min_quantity: tier.min_quantity,
    unit_price: formatMoney(tier.unit_price),
  }));
}

function normalizeWholesalePricesForSkus(
  inputs: WholesaleInput[],
  skus: Array<{ id: number; sku_code: string }>,
): Array<Record<string, unknown>> {
  if (!inputs.length) return [];
  const byId = new Map<number, { id: number; sku_code: string }>();
  const byCode = new Map<string, { id: number; sku_code: string }>();
  for (const sku of skus) {
    const code = sku.sku_code.trim();
    if (sku.id > 0) byId.set(sku.id, sku);
    if (code) byCode.set(code.toLowerCase(), sku);
  }
  const normalized: WholesaleInput[] = [];
  for (const input of inputs) {
    let skuId = input.sku_id;
    let skuCode = input.sku_code.trim();
    if (skuId > 0) {
      const sku = byId.get(skuId);
      if (!sku) throw new ApiError(400, 'error.wholesale_price_invalid');
      if (skuCode && skuCode.toLowerCase() !== sku.sku_code.trim().toLowerCase()) {
        throw new ApiError(400, 'error.wholesale_price_invalid');
      }
      skuCode = sku.sku_code.trim();
    } else if (skuCode) {
      const sku = byCode.get(skuCode.toLowerCase());
      if (!sku) throw new ApiError(400, 'error.wholesale_price_invalid');
      skuId = sku.id;
      skuCode = sku.sku_code.trim();
    } else {
      skuCode = '';
    }
    normalized.push({ sku_id: skuId, sku_code: skuCode, min_quantity: input.min_quantity, unit_price: input.unit_price });
  }
  return normalizeWholesalePrices(normalized);
}

function pruneWholesalePricesForSkus(
  tiers: unknown[],
  skus: Array<{ id: number; sku_code: string }>,
): Array<Record<string, unknown>> {
  if (!tiers.length) return [];
  const liveById = new Map<number, { id: number; sku_code: string }>();
  const liveCodes = new Set<string>();
  for (const sku of skus) {
    if (sku.id > 0) liveById.set(sku.id, sku);
    const code = sku.sku_code.trim().toLowerCase();
    if (code) liveCodes.add(code);
  }
  const kept: Array<Record<string, unknown>> = [];
  for (const raw of tiers) {
    if (!isPlainObject(raw)) continue;
    const skuId = Number(raw.sku_id ?? 0) || 0;
    let skuCode = String(raw.sku_code ?? '').trim();
    if (skuId > 0) {
      const sku = liveById.get(skuId);
      if (!sku) continue;
      skuCode = sku.sku_code.trim();
    } else if (skuCode) {
      if (!liveCodes.has(skuCode.toLowerCase())) continue;
    }
    kept.push({
      ...(skuId > 0 ? { sku_id: skuId } : {}),
      ...(skuCode ? { sku_code: skuCode } : {}),
      min_quantity: Number(raw.min_quantity ?? 0) || 0,
      unit_price: moneyStr(raw.unit_price),
    });
  }
  return kept;
}

async function ensureSkuRemovable(q: Queryable, productId: number, fulfillmentType: string, skuId: number): Promise<void> {
  if (fulfillmentType !== 'auto' || !productId) return;
  const row = await q.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total,
       COALESCE(SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END), 0) AS available,
       COALESCE(SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END), 0) AS used
     FROM card_secrets WHERE product_id = ? AND sku_id = ? AND deleted_at IS NULL`,
    [productId, skuId],
  );
  const total = rowInt(row?.total);
  const available = rowInt(row?.available);
  const used = rowInt(row?.used);
  if (available > 0 || total - used > 0) throw new ApiError(400, 'error.product_sku_has_card_secret_stock');
}

function pickSingleModeTargetIndex(skus: ExistingSku[]): number {
  if (!skus.length) return -1;
  const defaultCode = DEFAULT_SKU_CODE.toUpperCase();
  for (let i = 0; i < skus.length; i++) {
    if (skus[i].sku_code.trim().toUpperCase() === defaultCode) return i;
  }
  for (let i = 0; i < skus.length; i++) {
    if (skus[i].is_active) return i;
  }
  return 0;
}

function computeFinalSkus(
  normalizedSkus: NormalizedSku[],
  existingSkus: ExistingSku[],
  newSkuIds: number[],
): Array<{ id: number; sku_code: string }> {
  if (!normalizedSkus.length) {
    if (!existingSkus.length) return [{ id: newSkuIds[0] ?? 0, sku_code: DEFAULT_SKU_CODE }];
    const targetIndex = pickSingleModeTargetIndex(existingSkus);
    return [{ id: existingSkus[targetIndex].id, sku_code: DEFAULT_SKU_CODE }];
  }
  const byId = new Map(existingSkus.map((s) => [s.id, s]));
  const byCode = new Map(existingSkus.map((s) => [s.sku_code.trim().toLowerCase(), s]));
  const out: Array<{ id: number; sku_code: string }> = [];
  let newIdx = 0;
  for (const row of normalizedSkus) {
    if (row.id > 0) {
      const existing = byId.get(row.id);
      if (!existing) throw badRequest('error.bad_request');
      out.push({ id: existing.id, sku_code: row.sku_code });
      continue;
    }
    const existing = byCode.get(row.sku_code.trim().toLowerCase());
    if (existing) {
      out.push({ id: existing.id, sku_code: row.sku_code });
      continue;
    }
    out.push({ id: newSkuIds[newIdx++] ?? 0, sku_code: row.sku_code });
  }
  return out;
}

function countSkuInserts(normalizedSkus: NormalizedSku[], existingSkus: ExistingSku[]): number {
  if (!normalizedSkus.length) return existingSkus.length ? 0 : 1;
  const byCode = new Map(existingSkus.map((s) => [s.sku_code.trim().toLowerCase(), s]));
  let count = 0;
  for (const row of normalizedSkus) {
    if (row.id > 0) continue;
    if (byCode.has(row.sku_code.trim().toLowerCase())) continue;
    count++;
  }
  return count;
}

async function applyProductSkusWithStockGuard(
  tx: Tx,
  productId: number,
  fulfillmentType: string,
  rows: NormalizedSku[],
  existingRows: ExistingSku[],
  newIds: number[],
  now: string,
  preserveCostPrice = false,
): Promise<void> {
  const existingById = new Map<number, ExistingSku>();
  const existingByCode = new Map<string, ExistingSku>();
  for (const row of existingRows) {
    existingById.set(row.id, row);
    existingByCode.set(row.sku_code.trim().toLowerCase(), row);
  }
  if (fulfillmentType === 'auto') {
    const nextActive = new Map<number, boolean>();
    for (const row of rows) {
      if (row.id > 0) {
        const existing = existingById.get(row.id);
        if (!existing) throw badRequest('error.bad_request');
        nextActive.set(existing.id, row.is_active);
      } else {
        const existing = existingByCode.get(row.sku_code.trim().toLowerCase());
        if (existing) nextActive.set(existing.id, row.is_active);
      }
    }
    for (const existing of existingRows) {
      const kept = nextActive.has(existing.id);
      if (kept && (!existing.is_active || nextActive.get(existing.id))) continue;
      await ensureSkuRemovable(tx, productId, fulfillmentType, existing.id);
    }
  }
  const kept = new Set<number>();
  let newIdx = 0;
  for (const row of rows) {
    if (row.id > 0) {
      const existing = existingById.get(row.id);
      if (!existing) throw badRequest('error.bad_request');
      const affiliate = row.affiliate_rate_percent === undefined ? existing.affiliate_rate_percent : row.affiliate_rate_percent;
      const stock = row.keep_manual_stock ? existing.manual_stock_total : row.manual_stock_total;
      const costPrice = preserveCostPrice ? existing.cost_price_amount : row.cost_price_amount;
      await tx.run(
        `UPDATE product_skus SET sku_code = ?, spec_values_json = ?, price_amount = ?, cost_price_amount = ?,
           manual_stock_total = ?, affiliate_rate_percent = ?, is_active = ?, sort_order = ?, updated_at = ?, deleted_at = NULL
         WHERE id = ?`,
        [
          row.sku_code,
          JSON.stringify(row.spec_values),
          row.price_amount,
          costPrice,
          stock,
          affiliate,
          row.is_active,
          row.sort_order,
          now,
          existing.id,
        ],
      );
      kept.add(existing.id);
      existingByCode.set(row.sku_code.trim().toLowerCase(), { ...existing, sku_code: row.sku_code });
      continue;
    }
    const codeKey = row.sku_code.trim().toLowerCase();
    const existing = existingByCode.get(codeKey);
    if (existing) {
      const affiliate = row.affiliate_rate_percent === undefined ? existing.affiliate_rate_percent : row.affiliate_rate_percent;
      const stock = row.keep_manual_stock ? existing.manual_stock_total : row.manual_stock_total;
      const costPrice = preserveCostPrice ? existing.cost_price_amount : row.cost_price_amount;
      await tx.run(
        `UPDATE product_skus SET sku_code = ?, spec_values_json = ?, price_amount = ?, cost_price_amount = ?,
           manual_stock_total = ?, affiliate_rate_percent = ?, is_active = ?, sort_order = ?, updated_at = ?, deleted_at = NULL
         WHERE id = ?`,
        [
          row.sku_code,
          JSON.stringify(row.spec_values),
          row.price_amount,
          costPrice,
          stock,
          affiliate,
          row.is_active,
          row.sort_order,
          now,
          existing.id,
        ],
      );
      kept.add(existing.id);
      continue;
    }
    await tx.run('DELETE FROM product_skus WHERE product_id = ? AND sku_code = ? AND deleted_at IS NOT NULL', [productId, row.sku_code]);
    const id = newIds[newIdx++];
    if (!id) throw new Error('sku id allocation mismatch');
    await tx.run(
      `INSERT INTO product_skus (id, product_id, sku_code, spec_values_json, price_amount, cost_price_amount,
         manual_stock_total, manual_stock_locked, manual_stock_sold, affiliate_rate_percent, is_active, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?)`,
      [
        id,
        productId,
        row.sku_code,
        JSON.stringify(row.spec_values),
        row.price_amount,
        row.cost_price_amount,
        row.manual_stock_total,
        row.affiliate_rate_percent === undefined ? null : row.affiliate_rate_percent,
        row.is_active,
        row.sort_order,
        now,
        now,
      ],
    );
    kept.add(id);
  }
  for (const existing of existingRows) {
    if (kept.has(existing.id)) continue;
    await tx.run('DELETE FROM product_skus WHERE id = ?', [existing.id]);
  }
}

async function syncSingleProductSku(
  tx: Tx,
  productId: number,
  fulfillmentType: string,
  priceAmount: string,
  costPriceAmount: string,
  manualStockTotal: number | null,
  existingRows: ExistingSku[],
  newId: number,
  now: string,
  preserveCostPrice = false,
): Promise<void> {
  if (!existingRows.length) {
    await tx.run(
      `INSERT INTO product_skus (id, product_id, sku_code, spec_values_json, price_amount, cost_price_amount,
         manual_stock_total, manual_stock_locked, manual_stock_sold, affiliate_rate_percent, is_active, sort_order, created_at, updated_at)
       VALUES (?, ?, 'DEFAULT', '{}', ?, ?, ?, 0, 0, NULL, TRUE, 0, ?, ?)`,
      [newId, productId, priceAmount, costPriceAmount, manualStockTotal ?? 0, now, now],
    );
    return;
  }
  const targetIndex = pickSingleModeTargetIndex(existingRows);
  if (targetIndex < 0 || targetIndex >= existingRows.length) throw badRequest('error.bad_request');
  for (let i = 0; i < existingRows.length; i++) {
    if (i === targetIndex) continue;
    await ensureSkuRemovable(tx, productId, fulfillmentType, existingRows[i].id);
  }
  const target = existingRows[targetIndex];
  const stock = manualStockTotal === null ? target.manual_stock_total : manualStockTotal;
  const costPrice = preserveCostPrice ? target.cost_price_amount : costPriceAmount;
  let skuCode = target.sku_code;
  if (skuCode.trim().toUpperCase() !== DEFAULT_SKU_CODE) {
    await tx.run('DELETE FROM product_skus WHERE product_id = ? AND sku_code = ? AND deleted_at IS NOT NULL', [productId, DEFAULT_SKU_CODE]);
    skuCode = DEFAULT_SKU_CODE;
  }
  await tx.run(
    `UPDATE product_skus SET sku_code = ?, spec_values_json = '{}', price_amount = ?, cost_price_amount = ?,
       manual_stock_total = ?, affiliate_rate_percent = NULL, is_active = TRUE, updated_at = ?, deleted_at = NULL
     WHERE id = ?`,
    [skuCode, priceAmount, costPrice, stock, now, target.id],
  );
  for (let i = 0; i < existingRows.length; i++) {
    if (i === targetIndex) continue;
    await tx.run('DELETE FROM product_skus WHERE id = ?', [existingRows[i].id]);
  }
}

export async function adminCreateProduct(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parseProductBody(body);
  await validateCategoryAssignment(c.db, input.category_id, 0);
  const dup = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM products WHERE slug = ?', [input.slug]);
  if (rowInt(dup?.total) > 0) throw new ApiError(400, 'error.slug_exists');

  let affiliate: string | null;
  if (input.affiliate_rate_percent === undefined) affiliate = '0.00';
  else if (input.affiliate_rate_percent === null) affiliate = null;
  else {
    validateAffiliateRate(input.affiliate_rate_percent);
    affiliate = input.affiliate_rate_percent;
  }

  const purchaseType = normalizePurchaseType(input.purchase_type);
  if (!purchaseType) throw new ApiError(400, 'error.product_purchase_invalid');
  const fulfillmentType = normalizeFulfillmentType(input.fulfillment_type);
  if (!fulfillmentType) throw new ApiError(400, 'error.fulfillment_invalid');

  let priceAmount = input.price_amount;
  if (!input.skus.length && priceAmount <= 0n) throw new ApiError(400, 'error.product_price_invalid');
  let manualStockTotal = input.manual_stock_total ?? 0;
  if (manualStockTotal < MANUAL_STOCK_UNLIMITED) throw new ApiError(400, 'error.manual_stock_invalid');
  const maxPurchase = input.max_purchase_quantity !== null ? normalizePurchaseQuantityLimit(input.max_purchase_quantity) : 0;
  const minPurchase = input.min_purchase_quantity !== null ? normalizePurchaseQuantityLimit(input.min_purchase_quantity) : 0;
  if (minPurchase > 0 && maxPurchase > 0 && minPurchase > maxPurchase) {
    throw new ApiError(400, 'error.product_purchase_limit_invalid');
  }
  const stockDisplayMode = normalizeStockDisplayModeStrict(input.stock_display_mode);
  if (!stockDisplayMode) throw badRequest('error.bad_request');

  let costPriceAmount = input.cost_price_amount;
  let normalizedSkus: NormalizedSku[] = [];
  if (input.skus.length) {
    const normalized = normalizeProductSkuInputs(input.skus, fulfillmentType, null, false);
    normalizedSkus = normalized.skus;
    priceAmount = normalized.minActivePrice;
    manualStockTotal = normalized.manualStockTotal;
    costPriceAmount = minActiveCostPrice(normalizedSkus);
  }
  const paymentChannelIds = await filterAvailablePaymentChannelIds(c.db, input.payment_channel_ids);
  let manualFormSchema: Record<string, unknown> = {};
  if (fulfillmentType === 'manual') manualFormSchema = normalizeManualFormSchema(input.manual_form_schema);
  const isActive = input.is_active === undefined ? true : input.is_active;

  let wholesaleJson = '[]';
  if (input.wholesale_prices !== undefined) {
    const finalSkus = normalizedSkus.length
      ? normalizedSkus.map((row, idx) => ({ id: idx + 1, sku_code: row.sku_code }))
      : [{ id: 1, sku_code: DEFAULT_SKU_CODE }];
    wholesaleJson = JSON.stringify(normalizeWholesalePricesForSkus(input.wholesale_prices, finalSkus));
  }

  const now = new Date().toISOString();
  const productId = await c.db.nextId('products');
  const newSkuIds: number[] = [];
  const insertCount = normalizedSkus.length ? normalizedSkus.length : 1;
  for (let i = 0; i < insertCount; i++) newSkuIds.push(await c.db.nextId('product_skus'));

  await c.db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO products (id, category_id, slug, seo_meta_json, title_json, description_json, content_json, instructions_json,
        price_amount, cost_price_amount, wholesale_prices, images, tags, purchase_type, min_purchase_quantity, max_purchase_quantity,
        stock_display_mode, fulfillment_type, manual_form_schema_json, manual_stock_total, manual_stock_locked, manual_stock_sold,
        payment_channel_ids, affiliate_rate_percent, is_mapped, is_active, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, ?, ?, ?)`,
      [
        productId,
        input.category_id,
        input.slug,
        JSON.stringify(input.seo_meta),
        JSON.stringify(input.title),
        JSON.stringify(input.description),
        JSON.stringify(input.content),
        JSON.stringify(input.instructions),
        formatMoney(priceAmount),
        formatMoney(costPriceAmount),
        wholesaleJson,
        JSON.stringify(input.images),
        JSON.stringify(input.tags),
        purchaseType,
        minPurchase,
        maxPurchase,
        stockDisplayMode,
        fulfillmentType,
        JSON.stringify(manualFormSchema),
        manualStockTotal,
        paymentChannelIds.length ? JSON.stringify(paymentChannelIds) : '',
        affiliate,
        isActive,
        input.sort_order,
        now,
        now,
      ],
    );
    if (normalizedSkus.length) {
      await applyProductSkusWithStockGuard(tx, productId, fulfillmentType, normalizedSkus, [], newSkuIds, now, false);
    } else {
      await syncSingleProductSku(
        tx,
        productId,
        fulfillmentType,
        formatMoney(priceAmount),
        formatMoney(costPriceAmount),
        manualStockTotal,
        [],
        newSkuIds[0],
        now,
        false,
      );
    }
  });
  const product = await loadAdminProduct(c.db, productId);
  return ok(c, product);
}

export async function adminUpdateProduct(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.product_not_found');
  const body = await readJson<any>(c);
  const input = parseProductBody(body);
  await validateCategoryAssignment(c.db, input.category_id, rowInt(existing.category_id));
  const dup = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM products WHERE slug = ? AND id <> ?', [input.slug, id]);
  if (rowInt(dup?.total) > 0) throw new ApiError(400, 'error.slug_used');

  const isMapped = rowBool(existing.is_mapped);
  let affiliate: string | null;
  if (input.affiliate_rate_percent === undefined) {
    affiliate =
      existing.affiliate_rate_percent === null || existing.affiliate_rate_percent === undefined
        ? null
        : moneyStr(existing.affiliate_rate_percent);
  } else {
    if (input.affiliate_rate_percent !== null) validateAffiliateRate(input.affiliate_rate_percent);
    affiliate = input.affiliate_rate_percent;
  }

  const rawPurchaseType = input.purchase_type || rowString(existing.purchase_type);
  const purchaseType = normalizePurchaseType(rawPurchaseType);
  if (!purchaseType) throw new ApiError(400, 'error.product_purchase_invalid');
  const maxPurchase =
    input.max_purchase_quantity !== null
      ? normalizePurchaseQuantityLimit(input.max_purchase_quantity)
      : normalizePurchaseQuantityLimit(rowInt(existing.max_purchase_quantity));
  const minPurchase =
    input.min_purchase_quantity !== null
      ? normalizePurchaseQuantityLimit(input.min_purchase_quantity)
      : normalizePurchaseQuantityLimit(rowInt(existing.min_purchase_quantity));
  if (minPurchase > 0 && maxPurchase > 0 && minPurchase > maxPurchase) {
    throw new ApiError(400, 'error.product_purchase_limit_invalid');
  }
  const stockDisplayMode = normalizeStockDisplayModeStrict(input.stock_display_mode);
  if (!stockDisplayMode) throw badRequest('error.bad_request');
  const rawFulfillment = input.fulfillment_type || rowString(existing.fulfillment_type);
  let fulfillmentType = normalizeFulfillmentType(rawFulfillment);
  if (!fulfillmentType) throw new ApiError(400, 'error.fulfillment_invalid');
  if (isMapped) fulfillmentType = 'upstream';

  let manualFormSchema: Record<string, unknown>;
  if (isMapped) {
    manualFormSchema = rowJson<Record<string, unknown>>(existing.manual_form_schema_json, {});
  } else if (fulfillmentType === 'manual') {
    manualFormSchema = normalizeManualFormSchema(input.manual_form_schema);
  } else {
    manualFormSchema = {};
  }

  let manualStockTotal = input.manual_stock_total !== null ? input.manual_stock_total : rowInt(existing.manual_stock_total);
  if (manualStockTotal < MANUAL_STOCK_UNLIMITED) throw new ApiError(400, 'error.manual_stock_invalid');

  const existingSkus = await loadExistingSkus(c.db, id);
  let priceAmount = input.price_amount;
  let costPriceAmount = isMapped ? parseMoney(rowString(existing.cost_price_amount)) : input.cost_price_amount;
  let normalizedSkus: NormalizedSku[] = [];
  if (input.skus.length) {
    const existingById = new Map(existingSkus.map((s) => [s.id, s]));
    const normalized = normalizeProductSkuInputs(input.skus, fulfillmentType, existingById, isMapped);
    normalizedSkus = normalized.skus;
    priceAmount = normalized.minActivePrice;
    manualStockTotal = normalized.manualStockTotal;
    costPriceAmount = minActiveCostPrice(normalizedSkus);
  }
  const paymentChannelIds = await filterAvailablePaymentChannelIds(c.db, input.payment_channel_ids);
  const isActive = input.is_active === undefined ? rowBool(existing.is_active) : input.is_active;

  const now = new Date().toISOString();
  const insertCount = countSkuInserts(normalizedSkus, existingSkus);
  const newSkuIds: number[] = [];
  for (let i = 0; i < insertCount; i++) newSkuIds.push(await c.db.nextId('product_skus'));
  const finalSkus = computeFinalSkus(normalizedSkus, existingSkus, newSkuIds);
  let wholesaleJson: string;
  if (input.wholesale_prices !== undefined) {
    wholesaleJson = JSON.stringify(normalizeWholesalePricesForSkus(input.wholesale_prices, finalSkus));
  } else {
    const existingTiers = rowJson<unknown>(existing.wholesale_prices, []);
    wholesaleJson = JSON.stringify(pruneWholesalePricesForSkus(Array.isArray(existingTiers) ? existingTiers : [], finalSkus));
  }

  await c.db.tx(async (tx) => {
    await tx.run(
      `UPDATE products SET category_id = ?, slug = ?, seo_meta_json = ?, title_json = ?, description_json = ?, content_json = ?,
        instructions_json = ?, price_amount = ?, cost_price_amount = ?, wholesale_prices = ?, images = ?, tags = ?, purchase_type = ?,
        min_purchase_quantity = ?, max_purchase_quantity = ?, stock_display_mode = ?, fulfillment_type = ?, manual_form_schema_json = ?,
        manual_stock_total = ?, payment_channel_ids = ?, affiliate_rate_percent = ?, is_active = ?, sort_order = ?, updated_at = ?
       WHERE id = ? AND deleted_at IS NULL`,
      [
        input.category_id,
        input.slug,
        JSON.stringify(input.seo_meta),
        JSON.stringify(input.title),
        JSON.stringify(input.description),
        JSON.stringify(input.content),
        JSON.stringify(input.instructions),
        formatMoney(priceAmount),
        formatMoney(costPriceAmount),
        wholesaleJson,
        JSON.stringify(input.images),
        JSON.stringify(input.tags),
        purchaseType,
        minPurchase,
        maxPurchase,
        stockDisplayMode,
        fulfillmentType,
        JSON.stringify(manualFormSchema),
        manualStockTotal,
        paymentChannelIds.length ? JSON.stringify(paymentChannelIds) : '',
        affiliate,
        isActive,
        input.sort_order,
        now,
        id,
      ],
    );
    if (normalizedSkus.length) {
      await applyProductSkusWithStockGuard(tx, id, fulfillmentType, normalizedSkus, existingSkus, newSkuIds, now, isMapped);
    } else {
      const singleStock = input.manual_stock_total !== null || fulfillmentType !== 'manual' ? manualStockTotal : null;
      await syncSingleProductSku(
        tx,
        id,
        fulfillmentType,
        formatMoney(priceAmount),
        formatMoney(costPriceAmount),
        singleStock,
        existingSkus,
        newSkuIds[0] ?? 0,
        now,
        isMapped,
      );
    }
    if (isMapped) {
      const storedSkus = await tx.all<Record<string, unknown>>(
        'SELECT cost_price_amount, is_active FROM product_skus WHERE deleted_at IS NULL AND product_id = ?',
        [id],
      );
      const minCost = minActiveStoredSkuCostPrice(storedSkus);
      if (minCost !== null) {
        await tx.run('UPDATE products SET cost_price_amount = ? WHERE id = ? AND deleted_at IS NULL', [formatMoney(minCost), id]);
      }
    }
  });
  const product = await loadAdminProduct(c.db, id);
  return ok(c, product);
}

interface QuickUpdateFields {
  is_active?: boolean;
  sort_order?: number;
  category_id?: number;
  stock_display_mode?: string;
  purchase_type?: string;
}

async function quickUpdateProduct(db: Db, id: number, fields: QuickUpdateFields): Promise<void> {
  const existing = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.product_not_found');
  if (fields.is_active === true) {
    const categoryId = fields.category_id !== undefined ? fields.category_id : rowInt(existing.category_id);
    await validateActivationCategory(db, categoryId);
  }
  const sets: string[] = [];
  const params: unknown[] = [];
  if (fields.is_active !== undefined) {
    sets.push('is_active = ?');
    params.push(fields.is_active);
  }
  if (fields.sort_order !== undefined) {
    sets.push('sort_order = ?');
    params.push(fields.sort_order);
  }
  if (fields.category_id !== undefined) {
    sets.push('category_id = ?');
    params.push(fields.category_id);
  }
  if (fields.stock_display_mode !== undefined) {
    sets.push('stock_display_mode = ?');
    params.push(fields.stock_display_mode);
  }
  if (fields.purchase_type !== undefined) {
    sets.push('purchase_type = ?');
    params.push(fields.purchase_type);
  }
  if (!sets.length) return;
  sets.push('updated_at = ?');
  params.push(new Date().toISOString());
  params.push(id);
  await db.run(`UPDATE products SET ${sets.join(', ')} WHERE id = ? AND deleted_at IS NULL`, params);
}

export async function adminQuickUpdateProduct(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.product_not_found');
  const body = await readJson<any>(c);
  const fields: QuickUpdateFields = {};
  const isActive = parseOptionalBoolField(body?.is_active);
  if (isActive !== null) fields.is_active = isActive;
  const sortOrder = parseOptionalIntField(body?.sort_order);
  if (sortOrder !== null) fields.sort_order = sortOrder;
  const categoryId = parseOptionalUintField(body?.category_id);
  if (categoryId !== null) fields.category_id = categoryId;
  if (fields.is_active === undefined && fields.sort_order === undefined && fields.category_id === undefined) {
    throw badRequest('error.bad_request');
  }
  await quickUpdateProduct(c.db, id, fields);
  return ok(c, await loadAdminProduct(c.db, id));
}

export async function adminUpdateWholesalePrices(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.product_not_found');
  const body = await readJson<any>(c);
  if (!Array.isArray(body?.wholesale_prices)) throw badRequest('error.bad_request');
  const inputs = parseWholesaleInputs(body.wholesale_prices);
  const skuRows = await c.db.all<{ id: unknown; sku_code: unknown }>(
    'SELECT id, sku_code FROM product_skus WHERE product_id = ? AND deleted_at IS NULL',
    [id],
  );
  const tiers = normalizeWholesalePricesForSkus(
    inputs,
    skuRows.map((r) => ({ id: rowInt(r.id), sku_code: rowString(r.sku_code) })),
  );
  await c.db.run('UPDATE products SET wholesale_prices = ?, updated_at = ? WHERE id = ?', [
    JSON.stringify(tiers),
    new Date().toISOString(),
    id,
  ]);
  return ok(c, await loadAdminProduct(c.db, id));
}

async function deleteProduct(db: Db, id: number): Promise<void> {
  const product = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!product) throw new ApiError(404, 'error.product_not_found');
  const available = await db.get<{ total: unknown }>(
    "SELECT COUNT(*) AS total FROM card_secrets WHERE product_id = ? AND status = 'available' AND deleted_at IS NULL",
    [id],
  );
  if (rowInt(available?.total) > 0) throw new ApiError(400, 'error.product_has_stock');
  const reserved = await db.get<{ total: unknown }>(
    "SELECT COUNT(*) AS total FROM card_secrets WHERE product_id = ? AND status = 'reserved' AND deleted_at IS NULL",
    [id],
  );
  if (rowInt(reserved?.total) > 0) throw new ApiError(400, 'error.product_has_stock');
  const orderCount = await db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM order_items WHERE deleted_at IS NULL AND product_id = ?',
    [id],
  );
  if (rowInt(orderCount?.total) > 0) throw new ApiError(400, 'error.product_has_order_record');
  const now = new Date().toISOString();
  await db.tx(async (tx) => {
    await tx.run('UPDATE card_secrets SET deleted_at = ?, updated_at = ? WHERE product_id = ? AND deleted_at IS NULL', [now, now, id]);
    await tx.run('UPDATE card_secret_batches SET deleted_at = ?, updated_at = ? WHERE product_id = ? AND deleted_at IS NULL', [now, now, id]);
    await tx.run('UPDATE product_skus SET deleted_at = ? WHERE product_id = ? AND deleted_at IS NULL', [now, id]);
    await tx.run('UPDATE member_level_prices SET deleted_at = ? WHERE product_id = ? AND deleted_at IS NULL', [now, id]);
    await tx.run('UPDATE user_product_prices SET deleted_at = ? WHERE product_id = ? AND deleted_at IS NULL', [now, id]);
    await tx.run('UPDATE cart_items SET deleted_at = ?, updated_at = ? WHERE product_id = ? AND deleted_at IS NULL', [now, now, id]);
    await tx.run(
      'UPDATE sku_mappings SET deleted_at = ? WHERE deleted_at IS NULL AND product_mapping_id IN (SELECT id FROM product_mappings WHERE deleted_at IS NULL AND local_product_id = ?)',
      [now, id],
    );
    await tx.run('UPDATE product_mappings SET deleted_at = ? WHERE deleted_at IS NULL AND local_product_id = ?', [now, id]);
    await tx.run('UPDATE products SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', [now, id]);
  });
}

export async function adminDeleteProduct(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  await deleteProduct(c.db, id);
  return ok(c, null);
}

function parseIds(body: any): number[] {
  const raw = Array.isArray(body?.ids) ? body.ids : Array.isArray(body?.product_ids) ? body.product_ids : null;
  if (!raw || !raw.length) throw badRequest('error.bad_request');
  const ids: number[] = [];
  for (const item of raw) {
    const value = parseOptionalUintField(item);
    if (value === null) throw badRequest('error.bad_request');
    ids.push(value);
  }
  return ids;
}

function batchFailureItem(c: Ctx, id: number, err: unknown): Record<string, unknown> {
  let errorCode = 'product_update_failed';
  if (err instanceof ApiError) {
    if (err.message === 'error.product_category_invalid') errorCode = 'product_category_invalid';
    else if (err.message === 'error.product_not_found') errorCode = 'product_not_found';
  }
  return { id, error_code: errorCode, message: t(c.locale, `error.${errorCode}`) };
}

async function batchQuickUpdate(c: Ctx, ids: number[], fields: QuickUpdateFields): Promise<Response> {
  let successCount = 0;
  const failedItems: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    try {
      await quickUpdateProduct(c.db, id, fields);
      successCount++;
    } catch (err) {
      failedItems.push(batchFailureItem(c, id, err));
    }
  }
  return ok(c, { total: ids.length, success_count: successCount, failed_items: failedItems });
}

export async function adminBatchProductStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const active = parseOptionalBoolField(body?.is_active) ?? false;
  return batchQuickUpdate(c, ids, { is_active: active });
}

export async function adminBatchProductCategory(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const categoryId = parseOptionalUintField(body?.category_id) ?? 0;
  return batchQuickUpdate(c, ids, { category_id: categoryId });
}

export async function adminBatchProductStockDisplay(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const rawMode = typeof body?.stock_display_mode === 'string' ? body.stock_display_mode : '';
  if (!rawMode.trim()) throw badRequest('error.bad_request');
  const mode = normalizeStockDisplayModeStrict(rawMode);
  if (!mode) throw badRequest('error.bad_request');
  return batchQuickUpdate(c, ids, { stock_display_mode: mode });
}

export async function adminBatchProductPurchaseType(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  const rawType = typeof body?.purchase_type === 'string' ? body.purchase_type : '';
  if (!rawType.trim()) throw badRequest('error.bad_request');
  const purchaseType = normalizePurchaseType(rawType);
  if (!purchaseType) throw badRequest('error.bad_request');
  return batchQuickUpdate(c, ids, { purchase_type: purchaseType });
}

export async function adminBatchDeleteProducts(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIds(body);
  let successCount = 0;
  const failedIds: number[] = [];
  for (const id of ids) {
    try {
      await deleteProduct(c.db, id);
      successCount++;
    } catch {
      failedIds.push(id);
    }
  }
  return ok(c, { total: ids.length, success_count: successCount, failed_ids: failedIds });
}

export { applyAutoStockCounts, mapProduct, mapSku, type ProductRow };
