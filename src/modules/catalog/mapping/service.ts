import { randomHex } from '../../../core/crypto';
import { localizedLikeCondition, nowIso, rowBool, rowInt, rowJson, rowString, rowTime, type Db } from '../../../core/db';
import { ApiError, type Ctx } from '../../../core/http';
import { acquireRuntimeLock, releaseRuntimeLock } from '../../../core/locks';
import { formatMoney, parseMoney } from '../../../core/money';
import { getSetting, parseBool, SETTING_KEYS } from '../../../core/settings';
import { adminProduct, adminSku } from '../../admin/catalog';
import {
  categoryMarkupsEqual,
  connectionPresenter,
  getAdapterForConnection,
  getConnectionByID,
  type SiteConnection,
} from '../../siteconnection/service';
import {
  isUpstreamProductDeleted,
  isUpstreamProductUnavailable,
  listAllUpstreamProducts,
  listUpstreamProductsByCategory,
  type DujiaoNextAdapter,
  type UpstreamCategory,
  type UpstreamProduct,
  type UpstreamSKU,
  type UpstreamWholesaleTier,
} from '../../upstream/adapter';

export const UPSTREAM_STATUS = {
  active: 'active',
  inactive: 'inactive',
  deleted: 'deleted',
} as const;

export interface MappingRow {
  id: number;
  connection_id: number;
  local_product_id: number;
  upstream_product_id: number;
  upstream_category_id: number;
  upstream_fulfillment_type: string;
  upstream_status: string;
  is_active: boolean;
  last_synced_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SkuMappingRow {
  id: number;
  product_mapping_id: number;
  local_sku_id: number;
  upstream_sku_id: number;
  upstream_price: string;
  upstream_stock: number;
  upstream_is_active: boolean;
  stock_synced_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

const MAPPING_IMPORT_ERROR_TEXT: Record<string, string> = {
  'error.mapping_not_found': 'product mapping not found',
  'error.mapping_already_exists': 'product mapping already exists for this upstream product',
  'error.upstream_product_not_found': 'upstream product not found',
  'error.mapping_inactive': 'product mapping is inactive',
  'error.upstream_stock_insufficient': 'upstream stock insufficient',
  'error.mapping_batch_import_in_progress': 'batch import already running for this connection',
  'error.mapping_upstream_no_category': 'upstream product has no category, select a local category manually',
  'error.upstream_category_unavailable': 'upstream category tree unavailable, prices not recalculated',
};

function mappingImportErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    const mapped = MAPPING_IMPORT_ERROR_TEXT[err.message];
    if (mapped) return mapped;
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

function toMapping(row: Record<string, unknown>): MappingRow {
  return {
    id: rowInt(row.id),
    connection_id: rowInt(row.connection_id),
    local_product_id: rowInt(row.local_product_id),
    upstream_product_id: rowInt(row.upstream_product_id),
    upstream_category_id: rowInt(row.upstream_category_id),
    upstream_fulfillment_type: rowString(row.upstream_fulfillment_type) || 'manual',
    upstream_status: rowString(row.upstream_status) || 'active',
    is_active: rowBool(row.is_active),
    last_synced_at: rowTime(row.last_synced_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function toSkuMapping(row: Record<string, unknown>): SkuMappingRow {
  return {
    id: rowInt(row.id),
    product_mapping_id: rowInt(row.product_mapping_id),
    local_sku_id: rowInt(row.local_sku_id),
    upstream_sku_id: rowInt(row.upstream_sku_id),
    upstream_price: formatMoney(parseMoney(row.upstream_price)),
    upstream_stock: rowInt(row.upstream_stock),
    upstream_is_active: rowBool(row.upstream_is_active),
    stock_synced_at: rowTime(row.stock_synced_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function mappingPresenter(
  m: MappingRow,
  connection?: Record<string, unknown> | null,
  product?: Record<string, unknown> | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: m.id,
    connection_id: m.connection_id,
    local_product_id: m.local_product_id,
    upstream_product_id: m.upstream_product_id,
    upstream_category_id: m.upstream_category_id,
    upstream_fulfillment_type: m.upstream_fulfillment_type,
    upstream_status: m.upstream_status,
    is_active: m.is_active,
  };
  if (m.last_synced_at) out.last_synced_at = m.last_synced_at;
  out.created_at = m.created_at;
  out.updated_at = m.updated_at;
  if (connection) out.connection = connection;
  if (product) out.product = product;
  return out;
}

export function skuMappingPresenter(sm: SkuMappingRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: sm.id,
    product_mapping_id: sm.product_mapping_id,
    local_sku_id: sm.local_sku_id,
    upstream_sku_id: sm.upstream_sku_id,
    upstream_price: sm.upstream_price,
    upstream_stock: sm.upstream_stock,
    upstream_is_active: sm.upstream_is_active,
  };
  if (sm.stock_synced_at) out.stock_synced_at = sm.stock_synced_at;
  out.created_at = sm.created_at;
  out.updated_at = sm.updated_at;
  return out;
}

// ---------- pricing ----------

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  const abs = Math.abs(n);
  return sign * (Math.floor(abs * 100 + 0.5 + 1e-7) / 100);
}

function round1(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  const abs = Math.abs(n);
  return sign * (Math.floor(abs * 10 + 0.5 + 1e-7) / 10);
}

export function convertCurrency(upstreamPrice: number, exchangeRate: number): number {
  const rate = exchangeRate > 0 ? exchangeRate : 1;
  return upstreamPrice * rate;
}

export function calculateMarkedUpPrice(upstreamPrice: number, markupPercent: number, roundingMode: string): number {
  if (!markupPercent) return round2(upstreamPrice);
  const result = upstreamPrice * (1 + markupPercent / 100);
  if (result < 0) return 0;
  if (roundingMode === 'ceil_int') {
    return Number.isInteger(result) ? result : Math.ceil(result - 1e-9);
  }
  if (roundingMode === 'ceil_tenth') {
    const scaled = result / 0.1;
    if (Number.isInteger(scaled)) return round1(result);
    return Math.ceil(scaled - 1e-9) * 0.1;
  }
  return round2(result);
}

export function calculateLocalPrice(
  upstreamPrice: number,
  exchangeRate: number,
  markupPercent: number,
  roundingMode: string,
): number {
  const rate = exchangeRate > 0 ? exchangeRate : 1;
  return calculateMarkedUpPrice(upstreamPrice * rate, markupPercent, roundingMode);
}

function parseCategoryMarkup(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

export function resolveCategoryMarkup(
  defaultPercent: number,
  markups: Record<string, unknown> | null,
  upstreamCategoryId: number,
  parents: Map<number, number> | null,
): number {
  if (!markups || !Object.keys(markups).length || !upstreamCategoryId) return defaultPercent;
  let current = upstreamCategoryId;
  for (let depth = 0; depth < 16 && current; depth++) {
    const raw = markups[String(current)];
    if (raw !== undefined) {
      const percent = parseCategoryMarkup(raw);
      if (percent !== null) return percent;
    }
    current = parents?.get(current) ?? 0;
  }
  return defaultPercent;
}

export function categoryMarkupsNeedParents(markups: Record<string, unknown> | null, upstreamCategoryId: number): boolean {
  if (!markups || !Object.keys(markups).length || !upstreamCategoryId) return false;
  return !(String(upstreamCategoryId) in markups);
}

function moneyOut(n: number): string {
  return formatMoney(parseMoney(round2(n)));
}

function connExchangeRate(conn: SiteConnection): number {
  const n = Number(conn.exchange_rate);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function connMarkupPercent(conn: SiteConnection): number {
  const n = Number(conn.price_markup_percent);
  return Number.isFinite(n) ? n : 0;
}

// ---------- queries ----------

async function loadConnectionMap(c: Ctx, ids: number[]): Promise<Map<number, Record<string, unknown>>> {
  const map = new Map<number, Record<string, unknown>>();
  const unique = Array.from(new Set(ids.filter((x) => x > 0)));
  if (!unique.length) return map;
  const placeholders = unique.map(() => '?').join(', ');
  const rows = await c.db.all(
    `SELECT * FROM site_connections WHERE deleted_at IS NULL AND id IN (${placeholders})`,
    unique,
  );
  for (const row of rows) {
    const conn = await getConnectionByID(c.db, rowInt(row.id));
    if (conn) map.set(conn.id, connectionPresenter(conn));
  }
  return map;
}

async function loadProductMap(c: Ctx, ids: number[]): Promise<Map<number, Record<string, unknown>>> {
  const map = new Map<number, Record<string, unknown>>();
  const unique = Array.from(new Set(ids.filter((x) => x > 0)));
  if (!unique.length) return map;
  const placeholders = unique.map(() => '?').join(', ');
  const rows = await c.db.all(
    `SELECT * FROM products WHERE deleted_at IS NULL AND id IN (${placeholders})`,
    unique,
  );
  for (const row of rows) {
    const productId = rowInt(row.id);
    const skuRows = await c.db.all(
      'SELECT * FROM product_skus WHERE deleted_at IS NULL AND product_id = ? ORDER BY sort_order ASC, id ASC',
      [productId],
    );
    map.set(productId, adminProduct(row, skuRows.map(adminSku)));
  }
  return map;
}

export interface MappingListFilter {
  connectionId?: number;
  upstreamStatus?: string;
  productStatus?: string;
  search?: string;
  page: number;
  pageSize: number;
}

export async function listMappings(c: Ctx, filter: MappingListFilter): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (filter.connectionId && filter.connectionId > 0) {
    where.push('connection_id = ?');
    params.push(filter.connectionId);
  }
  if (filter.upstreamStatus) {
    where.push('upstream_status = ?');
    params.push(filter.upstreamStatus);
  }
  if (filter.productStatus === 'active') {
    where.push('is_active = ?');
    params.push(1);
  } else if (filter.productStatus === 'inactive') {
    where.push('is_active = ?');
    params.push(0);
  }
  if (filter.search) {
    const cond = localizedLikeCondition(c.db.dialect, [], ['title_json'], `%${filter.search}%`);
    where.push(
      `local_product_id IN (SELECT id FROM products WHERE deleted_at IS NULL AND (${cond.sql}))`,
    );
    params.push(...cond.params);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM product_mappings WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const offset = (filter.page - 1) * filter.pageSize;
  const rows = await c.db.all(
    `SELECT * FROM product_mappings WHERE ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...params, filter.pageSize, offset],
  );
  const mappings = rows.map(toMapping);
  const connMap = await loadConnectionMap(c, mappings.map((m) => m.connection_id));
  const productMap = await loadProductMap(c, mappings.map((m) => m.local_product_id));
  return {
    rows: mappings.map((m) => mappingPresenter(m, connMap.get(m.connection_id) ?? null, productMap.get(m.local_product_id) ?? null)),
    total,
  };
}

export async function getMappingRowByID(db: Db, id: number): Promise<MappingRow | null> {
  const row = await db.get('SELECT * FROM product_mappings WHERE deleted_at IS NULL AND id = ? LIMIT 1', [id]);
  return row ? toMapping(row) : null;
}

export async function getMappingDetail(c: Ctx, id: number): Promise<{ mapping: Record<string, unknown>; sku_mappings: Array<Record<string, unknown>> } | null> {
  const mapping = await getMappingRowByID(c.db, id);
  if (!mapping) return null;
  const connMap = await loadConnectionMap(c, [mapping.connection_id]);
  const productMap = await loadProductMap(c, [mapping.local_product_id]);
  const skuMappings = await listSkuMappings(c.db, mapping.id);
  return {
    mapping: mappingPresenter(mapping, connMap.get(mapping.connection_id) ?? null, productMap.get(mapping.local_product_id) ?? null),
    sku_mappings: skuMappings.map(skuMappingPresenter),
  };
}

export async function listSkuMappings(db: Db, mappingId: number): Promise<SkuMappingRow[]> {
  const rows = await db.all(
    'SELECT * FROM sku_mappings WHERE deleted_at IS NULL AND product_mapping_id = ? ORDER BY id ASC',
    [mappingId],
  );
  return rows.map(toSkuMapping);
}

export async function getMappedUpstreamIds(db: Db, connectionId: number): Promise<number[]> {
  const rows = await db.all<{ upstream_product_id: unknown }>(
    'SELECT upstream_product_id FROM product_mappings WHERE deleted_at IS NULL AND connection_id = ?',
    [connectionId],
  );
  return rows.map((r) => rowInt(r.upstream_product_id));
}

export async function setMappingActive(c: Ctx, id: number, active: boolean): Promise<void> {
  const mapping = await getMappingRowByID(c.db, id);
  if (!mapping) throw new ApiError(404, 'error.mapping_not_found');
  await c.db.run('UPDATE product_mappings SET is_active = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
    active,
    nowIso(),
    id,
  ]);
}

export async function deleteMapping(c: Ctx, id: number): Promise<void> {
  const mapping = await getMappingRowByID(c.db, id);
  if (!mapping) throw new ApiError(404, 'error.mapping_not_found');
  const now = nowIso();
  await c.db.run('UPDATE sku_mappings SET deleted_at = ?, updated_at = ? WHERE product_mapping_id = ? AND deleted_at IS NULL', [
    now,
    now,
    id,
  ]);
  if (mapping.local_product_id > 0) {
    const product = await c.db.get<Record<string, unknown>>('SELECT * FROM products WHERE deleted_at IS NULL AND id = ?', [
      mapping.local_product_id,
    ]);
    if (product) {
      let fulfillmentType = rowString(product.fulfillment_type);
      let isActive = rowBool(product.is_active);
      if (fulfillmentType === 'upstream') {
        fulfillmentType = 'manual';
        isActive = false;
      }
      await c.db.run(
        'UPDATE products SET is_mapped = FALSE, fulfillment_type = ?, is_active = ?, updated_at = ? WHERE id = ?',
        [fulfillmentType, isActive, now, mapping.local_product_id],
      );
    }
  }
  await c.db.run('UPDATE product_mappings SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, id]);
}

// ---------- upstream metadata ----------

export async function listUpstreamProducts(c: Ctx, connectionId: number, page: number, pageSize: number) {
  const conn = await getConnectionByID(c.db, connectionId);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  const adapter = await getAdapterForConnection(c, conn);
  return adapter.listProducts({ page, pageSize });
}

export async function listUpstreamCategories(c: Ctx, connectionId: number): Promise<{ categories: UpstreamCategory[]; supported: boolean }> {
  const conn = await getConnectionByID(c.db, connectionId);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  const adapter = await getAdapterForConnection(c, conn);
  const result = await adapter.listCategories();
  return { categories: result.categories, supported: result.supported };
}

export async function listUpstreamCategoryCounts(c: Ctx, connectionId: number): Promise<{ counts: Record<string, number>; total: number }> {
  const conn = await getConnectionByID(c.db, connectionId);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  const adapter = await getAdapterForConnection(c, conn);
  const products = await listAllUpstreamProducts(adapter);
  const counts: Record<string, number> = {};
  for (const p of products) {
    const key = String(rowInt(p.category_id));
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return { counts, total: products.length };
}

// ---------- category helpers ----------

async function fetchUpstreamCategoryMap(adapter: DujiaoNextAdapter): Promise<Map<number, UpstreamCategory>> {
  const result = await adapter.listCategories();
  if (!result.supported) throw new Error('upstream does not support categories');
  const map = new Map<number, UpstreamCategory>();
  for (const cat of result.categories) map.set(rowInt(cat.id), cat);
  return map;
}

async function upstreamCategoryParents(
  adapter: DujiaoNextAdapter,
  conn: SiteConnection,
): Promise<{ parents: Map<number, number> | null; ok: boolean }> {
  if (!conn.category_markups || !Object.keys(conn.category_markups).length) return { parents: null, ok: true };
  try {
    const catMap = await fetchUpstreamCategoryMap(adapter);
    const parents = new Map<number, number>();
    for (const [id, cat] of catMap) parents.set(id, rowInt(cat.parent_id));
    return { parents, ok: true };
  } catch (err) {
    console.error('[mapping] fetch upstream category parents failed', err);
    return { parents: null, ok: false };
  }
}

async function findOrCreateLocalCategory(
  c: Ctx,
  slug: string,
  nameJson: Record<string, unknown>,
  parentId: number,
): Promise<{ id: number; slug: string; name: Record<string, unknown> }> {
  const existing = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM categories WHERE deleted_at IS NULL AND slug = ? LIMIT 1',
    [slug],
  );
  if (existing) {
    return { id: rowInt(existing.id), slug: rowString(existing.slug), name: rowJson(existing.name_json, {}) };
  }
  const deleted = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE slug = ? LIMIT 1', [slug]);
  if (deleted) {
    const now = nowIso();
    await c.db.run(
      'UPDATE categories SET parent_id = ?, name_json = ?, is_active = TRUE, deleted_at = NULL WHERE id = ?',
      [parentId, JSON.stringify(nameJson), rowInt(deleted.id)],
    );
    return { id: rowInt(deleted.id), slug, name: nameJson };
  }
  for (let attempt = 0; attempt <= 9; attempt++) {
    const candidateSlug = attempt === 0 ? slug : `${slug}-${attempt + 1}`;
    const dup = await c.db.get('SELECT id FROM categories WHERE slug = ? LIMIT 1', [candidateSlug]);
    if (dup) continue;
    const id = await c.db.nextId('categories');
    await c.db.run(
      'INSERT INTO categories (id, parent_id, slug, name_json, icon, sort_order, is_active, created_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?)',
      [id, parentId, candidateSlug, JSON.stringify(nameJson), '', nowIso()],
    );
    return { id, slug: candidateSlug, name: nameJson };
  }
  throw new Error(`slug conflict after retries: ${slug}`);
}

async function findOrCreateCategoryFromUpstream(
  c: Ctx,
  upstreamCategoryId: number,
  catMap: Map<number, UpstreamCategory>,
): Promise<{ id: number; slug: string; name: Record<string, unknown> }> {
  const target = catMap.get(upstreamCategoryId);
  if (!target) throw new Error(`upstream category ${upstreamCategoryId} not found`);
  let localParentId = 0;
  if (rowInt(target.parent_id) > 0) {
    const parent = catMap.get(rowInt(target.parent_id));
    if (parent) {
      const parentCat = await findOrCreateLocalCategory(c, rowString(parent.slug), parent.name ?? {}, 0);
      localParentId = parentCat.id;
    }
  }
  return findOrCreateLocalCategory(c, rowString(target.slug), target.name ?? {}, localParentId);
}

async function validateCategoryAssignment(c: Ctx, categoryId: number): Promise<void> {
  if (!categoryId) return;
  const category = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE deleted_at IS NULL AND id = ?', [
    categoryId,
  ]);
  if (!category) throw new ApiError(400, 'error.product_category_invalid');
  const childRow = await c.db.get<{ cnt: unknown }>(
    'SELECT COUNT(*) AS cnt FROM categories WHERE deleted_at IS NULL AND parent_id = ?',
    [categoryId],
  );
  if (rowInt(childRow?.cnt) > 0) throw new ApiError(400, 'error.product_category_invalid');
}

// ---------- import ----------

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function pickImportSlug(db: Db, upstreamSlug: string, connectionId: number, upstreamProductId: number): Promise<string> {
  const slug = String(upstreamSlug ?? '').trim().toLowerCase();
  if (slug.length <= 100 && SLUG_PATTERN.test(slug)) {
    for (const candidate of [slug, `${slug}-${upstreamProductId}`]) {
      const row = await db.get<{ cnt: unknown }>('SELECT COUNT(*) AS cnt FROM products WHERE deleted_at IS NULL AND slug = ?', [
        candidate,
      ]);
      if (rowInt(row?.cnt) === 0) return candidate;
    }
  }
  return `upstream-${connectionId}-${upstreamProductId}-${Date.now()}`;
}

async function ensureNoMapping(db: Db, connectionId: number, upstreamProductId: number): Promise<void> {
  const existing = await db.get(
    'SELECT id FROM product_mappings WHERE deleted_at IS NULL AND connection_id = ? AND upstream_product_id = ? LIMIT 1',
    [connectionId, upstreamProductId],
  );
  if (existing) throw new ApiError(400, 'error.mapping_already_exists');
}

interface ImportedSku {
  id: number;
  sku_code: string;
  spec_values: Record<string, unknown>;
  price_amount: string;
  cost_price_amount: string;
  is_active: boolean;
}

function normalizeWholesaleTiers(
  inputs: Array<{ sku_id: number; sku_code: string; min_quantity: number; unit_price: number }>,
): Array<Record<string, unknown>> {
  if (!inputs.length) return [];
  const seen = new Set<string>();
  const tiers: Array<{ sku_id: number; sku_code: string; min_quantity: number; unit_price: number }> = [];
  for (const input of inputs) {
    const skuCode = String(input.sku_code ?? '').trim();
    const unitPrice = round2(input.unit_price);
    if (input.min_quantity <= 0 || unitPrice <= 0) return [];
    const key = `${input.sku_id}|${skuCode.toLowerCase()}|${input.min_quantity}`;
    if (seen.has(key)) return [];
    seen.add(key);
    tiers.push({ sku_id: input.sku_id, sku_code: skuCode, min_quantity: input.min_quantity, unit_price: unitPrice });
  }
  tiers.sort((a, b) => {
    const sa = `${a.sku_id}|${a.sku_code.toLowerCase()}`;
    const sb = `${b.sku_id}|${b.sku_code.toLowerCase()}`;
    if (sa !== sb) return sa < sb ? -1 : 1;
    return a.min_quantity - b.min_quantity;
  });
  const out: Array<Record<string, unknown>> = [];
  let lastKey = '';
  let lastPrice = 0;
  for (let i = 0; i < tiers.length; i++) {
    const tier = tiers[i];
    const key = `${tier.sku_id}|${tier.sku_code.toLowerCase()}`;
    if (i > 0 && key === lastKey && tier.unit_price > lastPrice) return [];
    lastKey = key;
    lastPrice = tier.unit_price;
    out.push({
      sku_id: tier.sku_id,
      sku_code: tier.sku_code,
      min_quantity: tier.min_quantity,
      unit_price: formatMoney(parseMoney(tier.unit_price)),
    });
  }
  return out;
}

interface WholesaleSkuIndex {
  byUpstreamId: Map<number, { id: number; skuCode: string }>;
  byCode: Map<string, { id: number; skuCode: string }>;
}

function buildWholesaleSkuIndex(
  localSkus: ImportedSku[],
  upstreamSkus: UpstreamSKU[],
  skuMappings: Array<{ local_sku_id: number; upstream_sku_id: number }>,
): WholesaleSkuIndex {
  const index: WholesaleSkuIndex = { byUpstreamId: new Map(), byCode: new Map() };
  const localById = new Map<number, ImportedSku>();
  const localByCode = new Map<string, ImportedSku>();
  for (const sku of localSkus) {
    const code = String(sku.sku_code ?? '').trim();
    if (sku.id > 0) localById.set(sku.id, sku);
    if (code) {
      localByCode.set(code.toLowerCase(), sku);
      index.byCode.set(code.toLowerCase(), { id: sku.id, skuCode: code });
    }
  }
  for (const m of skuMappings) {
    const localSku = localById.get(m.local_sku_id);
    if (!localSku) continue;
    index.byUpstreamId.set(m.upstream_sku_id, { id: localSku.id, skuCode: String(localSku.sku_code ?? '').trim() });
  }
  for (const upSku of upstreamSkus) {
    if (index.byUpstreamId.has(rowInt(upSku.id))) continue;
    const localSku = localByCode.get(String(upSku.sku_code ?? '').trim().toLowerCase());
    if (localSku) {
      index.byUpstreamId.set(rowInt(upSku.id), { id: localSku.id, skuCode: String(localSku.sku_code ?? '').trim() });
      continue;
    }
    if (localSkus.length === 1 && upstreamSkus.length === 1) {
      const only = localSkus[0];
      index.byUpstreamId.set(rowInt(upSku.id), { id: only.id, skuCode: String(only.sku_code ?? '').trim() });
    }
  }
  return index;
}

function convertUpstreamWholesalePrices(
  tiers: UpstreamWholesaleTier[],
  exchangeRate: number,
  markupPercent: number,
  roundingMode: string,
  index: WholesaleSkuIndex,
): Array<Record<string, unknown>> {
  if (!tiers || !tiers.length) return [];
  const converted: Array<{ sku_id: number; sku_code: string; min_quantity: number; unit_price: number }> = [];
  for (const tier of tiers) {
    const minQty = rowInt(tier.min_quantity);
    const unitPrice = Number(tier.unit_price ?? 0);
    if (minQty <= 0 || !Number.isFinite(unitPrice) || unitPrice <= 0) continue;
    const localPrice = calculateLocalPrice(unitPrice, exchangeRate, markupPercent, roundingMode);
    if (localPrice <= 0) continue;
    const skuCode = String(tier.sku_code ?? '').trim();
    const skuId = rowInt(tier.sku_id);
    const hasIndex = index.byCode.size > 0 || index.byUpstreamId.size > 0;
    let scope: { id: number; skuCode: string } | null = null;
    if (skuCode) {
      const ref = index.byCode.get(skuCode.toLowerCase());
      if (ref) {
        if (skuId > 0) {
          const idRef = index.byUpstreamId.get(skuId);
          if (idRef && idRef.id !== ref.id) continue;
        }
        scope = ref;
      } else if (!hasIndex) {
        scope = { id: 0, skuCode };
      } else {
        continue;
      }
    } else if (skuId > 0) {
      const ref = index.byUpstreamId.get(skuId);
      if (!ref) continue;
      scope = ref;
    } else {
      scope = { id: 0, skuCode: '' };
    }
    converted.push({ sku_id: scope.id, sku_code: scope.skuCode, min_quantity: minQty, unit_price: localPrice });
  }
  return normalizeWholesaleTiers(converted);
}

async function downloadImages(c: Ctx, adapter: DujiaoNextAdapter, images: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const img of images ?? []) {
    if (!String(img ?? '').trim()) continue;
    try {
      out.push(await adapter.downloadImage(img));
    } catch {
      out.push(img);
    }
  }
  return out;
}

async function downloadContentImages(
  c: Ctx,
  adapter: DujiaoNextAdapter,
  content: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!content || typeof content !== 'object') return content;
  const imgRegex = /!\[[^\]]*\]\(([^)]+)\)|<img[^>]+src=["']([^"']+)["']/g;
  const urls = new Set<string>();
  for (const val of Object.values(content)) {
    if (typeof val !== 'string' || !val) continue;
    let m: RegExpExecArray | null;
    imgRegex.lastIndex = 0;
    while ((m = imgRegex.exec(val))) {
      const url = m[1] || m[2];
      if (!url || url.startsWith('/uploads/')) continue;
      urls.add(url);
    }
  }
  if (!urls.size) return content;
  const mapping = new Map<string, string>();
  for (const url of urls) {
    try {
      mapping.set(url, await adapter.downloadImage(url));
    } catch {
      mapping.set(url, url);
    }
  }
  const result: Record<string, unknown> = {};
  for (const [lang, val] of Object.entries(content)) {
    if (typeof val !== 'string') {
      result[lang] = val;
      continue;
    }
    let text = val;
    for (const [original, local] of mapping) {
      if (original !== local) text = text.split(original).join(local);
    }
    result[lang] = text;
  }
  return result;
}

async function importUpstreamProductData(
  c: Ctx,
  connectionId: number,
  conn: SiteConnection,
  adapter: DujiaoNextAdapter,
  upProduct: UpstreamProduct,
  categoryId: number,
  slug: string,
  autoCreateCategory: boolean,
  catMap: Map<number, UpstreamCategory> | null,
): Promise<MappingRow> {
  let resolvedCategoryId = categoryId;
  const upstreamCategoryId = rowInt(upProduct.category_id);
  if (autoCreateCategory && resolvedCategoryId === 0 && upstreamCategoryId > 0) {
    let map = catMap;
    if (!map) map = await fetchUpstreamCategoryMap(adapter);
    const cat = await findOrCreateCategoryFromUpstream(c, upstreamCategoryId, map);
    resolvedCategoryId = cat.id;
  }
  if (autoCreateCategory && resolvedCategoryId === 0 && upstreamCategoryId === 0) {
    throw new ApiError(400, 'error.mapping_upstream_no_category');
  }
  await validateCategoryAssignment(c, resolvedCategoryId);

  const localImages = await downloadImages(c, adapter, upProduct.images ?? []);
  const localContent = await downloadContentImages(c, adapter, upProduct.content ?? {});

  const exchangeRate = connExchangeRate(conn);
  let categoryParents: Map<number, number> | null = null;
  if (conn.category_markups && Object.keys(conn.category_markups).length) {
    if (catMap) {
      categoryParents = new Map();
      for (const [id, cat] of catMap) categoryParents.set(id, rowInt(cat.parent_id));
    } else {
      const res = await upstreamCategoryParents(adapter, conn);
      if (!res.ok) throw new ApiError(500, 'error.mapping_import_failed');
      categoryParents = res.parents;
    }
  }
  const markupPercent = resolveCategoryMarkup(connMarkupPercent(conn), conn.category_markups, upstreamCategoryId, categoryParents);
  const roundingMode = conn.price_rounding_mode;

  let priceAmount = Number(upProduct.price_amount ?? 0);
  if (!Number.isFinite(priceAmount)) priceAmount = 0;
  let costPriceAmount = convertCurrency(priceAmount, exchangeRate);
  priceAmount = calculateLocalPrice(priceAmount, exchangeRate, markupPercent, roundingMode);
  const upSkus = Array.isArray(upProduct.skus) ? upProduct.skus : [];
  if (priceAmount <= 0 && upSkus.length > 0) {
    for (const sku of upSkus) {
      const skuPrice = Number(sku.price_amount ?? 0);
      if (!Number.isFinite(skuPrice)) continue;
      const localPrice = calculateLocalPrice(skuPrice, exchangeRate, markupPercent, roundingMode);
      if (localPrice > 0 && (priceAmount === 0 || localPrice < priceAmount)) {
        priceAmount = localPrice;
        costPriceAmount = convertCurrency(skuPrice, exchangeRate);
      }
    }
  }

  let finalSlug = String(slug ?? '').trim();
  if (!finalSlug) finalSlug = await pickImportSlug(c.db, upProduct.slug, connectionId, rowInt(upProduct.id));
  const existingSlug = await c.db.get<Record<string, unknown>>('SELECT id FROM products WHERE slug = ? LIMIT 1', [finalSlug]);
  if (existingSlug) throw new ApiError(400, 'error.slug_exists');

  const now = nowIso();
  const productId = await c.db.nextId('products');
  const localSkus: ImportedSku[] = [];
  const skuIds: number[] = [];
  for (let i = 0; i < upSkus.length; i++) skuIds.push(await c.db.nextId('product_skus'));
  const defaultSkuId = upSkus.length === 0 ? await c.db.nextId('product_skus') : 0;
  const mappingId = await c.db.nextId('product_mappings');
  const skuMappingIds: number[] = [];
  for (let i = 0; i < Math.max(upSkus.length, 1); i++) skuMappingIds.push(await c.db.nextId('sku_mappings'));

  const productTitle = upProduct.title ?? {};
  const productDescription = upProduct.description ?? {};
  const productSeo = upProduct.seo_meta ?? {};
  const manualFormSchema = upProduct.manual_form_schema ?? {};
  const tags = Array.isArray(upProduct.tags) ? upProduct.tags : [];

  const skuRows: Array<{
    id: number;
    sku_code: string;
    spec_values: Record<string, unknown>;
    price_amount: string;
    cost_price_amount: string;
    is_active: boolean;
  }> = [];
  for (let i = 0; i < upSkus.length; i++) {
    const upSku = upSkus[i];
    let skuPrice = Number(upSku.price_amount ?? 0);
    if (!Number.isFinite(skuPrice)) skuPrice = 0;
    const localPrice = calculateLocalPrice(skuPrice, exchangeRate, markupPercent, roundingMode);
    skuRows.push({
      id: skuIds[i],
      sku_code: rowString(upSku.sku_code),
      spec_values: upSku.spec_values ?? {},
      price_amount: moneyOut(localPrice),
      cost_price_amount: moneyOut(convertCurrency(skuPrice, exchangeRate)),
      is_active: Boolean(upSku.is_active),
    });
  }
  if (upSkus.length === 0) {
    skuRows.push({
      id: defaultSkuId,
      sku_code: 'DEFAULT',
      spec_values: {},
      price_amount: moneyOut(priceAmount),
      cost_price_amount: moneyOut(costPriceAmount),
      is_active: true,
    });
  }

  const upstreamFulfillmentType = upProduct.fulfillment_type === 'auto' ? 'auto' : 'manual';

  const skuMappingsToCreate: Array<{ id: number; local_sku_id: number; upstream_sku_id: number; upstream_price: string; upstream_is_active: boolean; upstream_stock: number }> = [];
  if (upSkus.length > 0) {
    const byCode = new Map<string, UpstreamSKU>();
    for (const us of upSkus) byCode.set(String(us.sku_code ?? '').trim().toLowerCase(), us);
    for (const localSku of skuRows) {
      const code = localSku.sku_code.trim().toLowerCase();
      let upSku = byCode.get(code);
      if (!upSku) {
        if (skuRows.length === 1 && upSkus.length === 1) upSku = upSkus[0];
        else continue;
      }
      const upPrice = Number(upSku.price_amount ?? 0);
      skuMappingsToCreate.push({
        id: skuMappingIds[skuMappingsToCreate.length],
        local_sku_id: localSku.id,
        upstream_sku_id: rowInt(upSku.id),
        upstream_price: moneyOut(Number.isFinite(upPrice) ? upPrice : 0),
        upstream_is_active: Boolean(upSku.is_active),
        upstream_stock: rowInt(upSku.stock_quantity),
      });
    }
  }

  let wholesalePrices: Array<Record<string, unknown>> = [];
  if (Array.isArray(upProduct.wholesale_prices) && upProduct.wholesale_prices.length > 0) {
    const index = buildWholesaleSkuIndex(
      skuRows.map((s) => ({ ...s })),
      upSkus,
      skuMappingsToCreate.map((m) => ({ local_sku_id: m.local_sku_id, upstream_sku_id: m.upstream_sku_id })),
    );
    wholesalePrices = convertUpstreamWholesalePrices(
      upProduct.wholesale_prices,
      exchangeRate,
      markupPercent,
      roundingMode,
      index,
    );
  }

  try {
    await c.db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO products (id, category_id, slug, seo_meta_json, title_json, description_json, content_json, instructions_json,
        price_amount, cost_price_amount, wholesale_prices, images, tags, purchase_type, min_purchase_quantity, max_purchase_quantity,
        stock_display_mode, fulfillment_type, manual_form_schema_json, manual_stock_total, manual_stock_locked, manual_stock_sold,
        payment_channel_ids, affiliate_rate_percent, is_mapped, is_active, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'member', 0, 0, 'exact', 'upstream', ?, 0, 0, 0, '', '0.00', 1, 0, 0, ?, ?)`,
      [
        productId,
        resolvedCategoryId,
        finalSlug,
        JSON.stringify(productSeo),
        JSON.stringify(productTitle),
        JSON.stringify(productDescription),
        JSON.stringify(localContent),
        JSON.stringify({}),
        moneyOut(priceAmount),
        moneyOut(costPriceAmount),
        JSON.stringify(wholesalePrices),
        JSON.stringify(localImages),
        JSON.stringify(tags),
        JSON.stringify(manualFormSchema),
        now,
        now,
      ],
    );
    for (const sku of skuRows) {
      await tx.run(
        `INSERT INTO product_skus (id, product_id, sku_code, spec_values_json, price_amount, cost_price_amount,
          manual_stock_total, manual_stock_locked, manual_stock_sold, affiliate_rate_percent, is_active, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, NULL, ?, 0, ?, ?)`,
        [sku.id, productId, sku.sku_code, JSON.stringify(sku.spec_values), sku.price_amount, sku.cost_price_amount, sku.is_active, now, now],
      );
    }
    await tx.run(
      `INSERT INTO product_mappings (id, connection_id, local_product_id, upstream_product_id, upstream_category_id,
        upstream_fulfillment_type, upstream_status, is_active, last_synced_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
      [mappingId, connectionId, productId, rowInt(upProduct.id), upstreamCategoryId, upstreamFulfillmentType, now, now, now],
    );
    for (const sm of skuMappingsToCreate) {
      await tx.run(
        `INSERT INTO sku_mappings (id, product_mapping_id, local_sku_id, upstream_sku_id, upstream_price, upstream_stock,
          upstream_is_active, stock_synced_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sm.id, mappingId, sm.local_sku_id, sm.upstream_sku_id, sm.upstream_price, sm.upstream_stock, sm.upstream_is_active, now, now, now],
      );
    }
    await tx.guard(`(SELECT COUNT(*) FROM product_mappings WHERE id = ${mappingId}) = 1`);
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err ?? '');
    if (/uq_products_slug|products\.slug|UNIQUE constraint failed: products\.slug/i.test(message)) {
      throw new ApiError(400, 'error.slug_exists');
    }
    throw err;
  }

  const created = await getMappingRowByID(c.db, mappingId);
  return created!;
}

export async function importUpstreamProduct(
  c: Ctx,
  connectionId: number,
  upstreamProductId: number,
  categoryId: number,
  slug: string,
  autoCreateCategory: boolean,
): Promise<Record<string, unknown>> {
  await ensureNoMapping(c.db, connectionId, upstreamProductId);
  const conn = await getConnectionByID(c.db, connectionId);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  const adapter = await getAdapterForConnection(c, conn);
  let upProduct: UpstreamProduct;
  try {
    upProduct = await adapter.getProduct(upstreamProductId);
  } catch (err) {
    if (isUpstreamProductDeleted(err) || isUpstreamProductUnavailable(err)) {
      throw new ApiError(404, 'error.upstream_product_not_found');
    }
    throw new ApiError(500, 'error.mapping_import_failed');
  }
  if (!upProduct || !upProduct.is_active) throw new ApiError(404, 'error.upstream_product_not_found');
  const mapping = await importUpstreamProductData(c, connectionId, conn, adapter, upProduct, categoryId, slug, autoCreateCategory, null);
  return mappingPresenter(mapping);
}

async function acquireBatchImportLock(c: Ctx, connectionId: number): Promise<() => Promise<void>> {
  const key = `mapping:batch_import:${connectionId}`;
  let acquired = false;
  try {
    acquired = await acquireRuntimeLock(c.db, key, 7200);
  } catch (err) {
    console.warn('[mapping] acquire batch import lock failed', connectionId, err);
    return async () => {};
  }
  if (!acquired) throw new ApiError(400, 'error.mapping_batch_import_in_progress');
  return async () => {
    try {
      await releaseRuntimeLock(c.db, key);
    } catch {
      /* ignore */
    }
  };
}

const UPSTREAM_BATCH_SCAN_MIN_IDS = 50;

async function shouldScanUpstreamProducts(adapter: DujiaoNextAdapter, selected: number): Promise<boolean> {
  try {
    const result = await adapter.listProducts({ page: 1, pageSize: 200 });
    if (!result || result.total <= 0) return true;
    const pageSize = result.page_size && result.page_size > 0 ? result.page_size : 200;
    const pagesNeeded = Math.ceil(result.total / pageSize);
    return pagesNeeded < selected;
  } catch {
    return true;
  }
}

export async function batchImportUpstreamProducts(
  c: Ctx,
  connectionId: number,
  upstreamProductIds: number[],
  categoryId: number,
  autoCreateCategory: boolean,
): Promise<{ results: Array<{ upstream_product_id: number; success: boolean; error?: string }>; total: number; success_count: number }> {
  if (!upstreamProductIds.length) return { results: [], total: 0, success_count: 0 };
  const release = await acquireBatchImportLock(c, connectionId);
  try {
    const conn = await getConnectionByID(c.db, connectionId);
    if (!conn) throw new ApiError(404, 'error.connection_not_found');
    const adapter = await getAdapterForConnection(c, conn);
    const needCatMap = (autoCreateCategory && categoryId === 0) || Boolean(conn.category_markups && Object.keys(conn.category_markups).length);
    let catMap: Map<number, UpstreamCategory> | null = null;
    if (needCatMap) {
      try {
        catMap = await fetchUpstreamCategoryMap(adapter);
      } catch {
        throw new ApiError(500, 'error.mapping_import_failed');
      }
    }
    const scanned = new Map<number, UpstreamProduct>();
    if (upstreamProductIds.length >= UPSTREAM_BATCH_SCAN_MIN_IDS && (await shouldScanUpstreamProducts(adapter, upstreamProductIds.length))) {
      try {
        const allProducts = await listAllUpstreamProducts(adapter);
        for (const product of allProducts) scanned.set(rowInt(product.id), product);
      } catch {
        /* fallback to per-id fetch */
      }
    }
    const results: Array<{ upstream_product_id: number; success: boolean; error?: string }> = [];
    let successCount = 0;
    for (const id of upstreamProductIds) {
      try {
        await ensureNoMapping(c.db, connectionId, id);
        const upProduct = scanned.get(id) ?? (await adapter.getProduct(id));
        if (!upProduct || !upProduct.is_active) throw new ApiError(404, 'error.upstream_product_not_found');
        await importUpstreamProductData(c, connectionId, conn, adapter, upProduct, categoryId, '', autoCreateCategory, catMap);
        results.push({ upstream_product_id: id, success: true });
        successCount++;
      } catch (err) {
        results.push({ upstream_product_id: id, success: false, error: mappingImportErrorText(err) });
      }
    }
    return { results, total: upstreamProductIds.length, success_count: successCount };
  } finally {
    await release();
  }
}

export async function batchImportByCategory(
  c: Ctx,
  connectionId: number,
  upstreamCategoryId: number,
  autoCreateCategory: boolean,
  localCategoryId: number,
): Promise<Record<string, unknown>> {
  const release = await acquireBatchImportLock(c, connectionId);
  try {
    const conn = await getConnectionByID(c.db, connectionId);
    if (!conn) throw new ApiError(404, 'error.connection_not_found');
    const adapter = await getAdapterForConnection(c, conn);
    if (autoCreateCategory && localCategoryId === 0 && upstreamCategoryId === 0) {
      throw new ApiError(400, 'error.mapping_upstream_no_category');
    }
    let categoryId = localCategoryId;
    let categoryName = '';
    const needCatMap = (autoCreateCategory && categoryId === 0) || Boolean(conn.category_markups && Object.keys(conn.category_markups).length);
    let catResult: { categories: UpstreamCategory[]; supported: boolean; product_category_filter: boolean } | null = null;
    let catErr: unknown = null;
    if (upstreamCategoryId > 0) {
      try {
        catResult = await adapter.listCategories();
      } catch (err) {
        catErr = err;
      }
      if (needCatMap) {
        if (catErr || !catResult || !catResult.supported) throw new ApiError(500, 'error.category_import_failed');
      }
    }
    let products: UpstreamProduct[];
    if (upstreamCategoryId > 0 && !catErr && catResult && catResult.product_category_filter) {
      products = await listUpstreamProductsByCategory(adapter, upstreamCategoryId);
    } else {
      products = await listAllUpstreamProducts(adapter);
    }
    const targetProducts = products.filter((p) => rowInt(p.category_id) === upstreamCategoryId);
    if (!targetProducts.length) return { total: 0, success_count: 0 };

    let catMap: Map<number, UpstreamCategory> | null = null;
    if (needCatMap) {
      if (upstreamCategoryId === 0) {
        try {
          catResult = await adapter.listCategories();
        } catch {
          throw new ApiError(500, 'error.category_import_failed');
        }
        if (!catResult || !catResult.supported) throw new ApiError(500, 'error.category_import_failed');
      }
      catMap = new Map();
      for (const cat of catResult?.categories ?? []) catMap.set(rowInt(cat.id), cat);
    }
    if (autoCreateCategory && categoryId === 0) {
      if (!catMap) throw new ApiError(500, 'error.category_import_failed');
      const cat = await findOrCreateCategoryFromUpstream(c, upstreamCategoryId, catMap);
      categoryId = cat.id;
      const zh = cat.name?.['zh-CN'];
      if (typeof zh === 'string') categoryName = zh;
    }
    const errors: Array<{ upstream_product_id: number; error: string }> = [];
    let successCount = 0;
    for (const p of targetProducts) {
      try {
        await ensureNoMapping(c.db, connectionId, rowInt(p.id));
        await importUpstreamProductData(c, connectionId, conn, adapter, p, categoryId, '', autoCreateCategory, catMap);
        successCount++;
      } catch (err) {
        if (err instanceof ApiError && err.message === 'error.mapping_already_exists') {
          successCount++;
          continue;
        }
        errors.push({
          upstream_product_id: rowInt(p.id),
          error: mappingImportErrorText(err),
        });
      }
    }
    const out: Record<string, unknown> = { total: targetProducts.length, success_count: successCount, category_id: categoryId };
    if (categoryName) out.category_name = categoryName;
    if (errors.length) out.errors = errors;
    return out;
  } finally {
    await release();
  }
}

// ---------- sync ----------

async function markUpstreamUnavailable(c: Ctx, mapping: MappingRow, status: string, now: string): Promise<void> {
  try {
    const product = await c.db.get<Record<string, unknown>>('SELECT * FROM products WHERE deleted_at IS NULL AND id = ?', [
      mapping.local_product_id,
    ]);
    if (product && rowBool(product.is_active)) {
      await c.db.run('UPDATE products SET is_active = FALSE, updated_at = ? WHERE id = ?', [now, mapping.local_product_id]);
    }
  } catch (err) {
    console.warn('[mapping] mark product unavailable failed', mapping.local_product_id, err);
  }
  try {
    const skuMappings = await listSkuMappings(c.db, mapping.id);
    for (const sm of skuMappings) {
      await c.db.run(
        'UPDATE sku_mappings SET upstream_is_active = FALSE, upstream_stock = 0, stock_synced_at = ?, updated_at = ? WHERE id = ?',
        [now, now, sm.id],
      );
      const localSku = await c.db.get<Record<string, unknown>>('SELECT * FROM product_skus WHERE deleted_at IS NULL AND id = ?', [
        sm.local_sku_id,
      ]);
      if (localSku && rowBool(localSku.is_active)) {
        await c.db.run('UPDATE product_skus SET is_active = FALSE, updated_at = ? WHERE id = ?', [now, sm.local_sku_id]);
      }
    }
  } catch (err) {
    console.warn('[mapping] mark skus unavailable failed', mapping.id, err);
  }
  const isActive = status === UPSTREAM_STATUS.deleted ? false : mapping.is_active;
  await c.db.run(
    'UPDATE product_mappings SET upstream_status = ?, last_synced_at = ?, is_active = ?, updated_at = ? WHERE id = ?',
    [status, now, isActive, now, mapping.id],
  );
}

function parseUpstreamPrice(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

async function recalcProductPrice(c: Ctx, productId: number, now: string, updateSalePrice = true): Promise<void> {
  const skus = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM product_skus WHERE deleted_at IS NULL AND product_id = ? AND is_active = TRUE ORDER BY sort_order ASC, id ASC',
    [productId],
  );
  if (!skus.length) return;
  let minPrice = parseMoney(skus[0].price_amount);
  let minCost = parseMoney(skus[0].cost_price_amount);
  for (const sku of skus.slice(1)) {
    const p = parseMoney(sku.price_amount);
    const cp = parseMoney(sku.cost_price_amount);
    if (p < minPrice) minPrice = p;
    if (cp < minCost) minCost = cp;
  }
  if (updateSalePrice) {
    await c.db.run('UPDATE products SET price_amount = ?, cost_price_amount = ?, updated_at = ? WHERE id = ?', [
      formatMoney(minPrice),
      formatMoney(minCost),
      now,
      productId,
    ]);
  } else {
    await c.db.run('UPDATE products SET cost_price_amount = ?, updated_at = ? WHERE id = ?', [
      formatMoney(minCost),
      now,
      productId,
    ]);
  }
}

async function syncUpstreamWholesalePrices(
  c: Ctx,
  mapping: MappingRow,
  conn: SiteConnection,
  upProduct: UpstreamProduct,
  markupPercent: number,
): Promise<void> {
  if (!Array.isArray(upProduct.wholesale_prices) || !upProduct.wholesale_prices.length) return;
  const skuRows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM product_skus WHERE deleted_at IS NULL AND product_id = ? ORDER BY id ASC',
    [mapping.local_product_id],
  );
  const localSkus: ImportedSku[] = skuRows.map((r) => ({
    id: rowInt(r.id),
    sku_code: rowString(r.sku_code),
    spec_values: rowJson(r.spec_values_json, {}),
    price_amount: formatMoney(parseMoney(r.price_amount)),
    cost_price_amount: formatMoney(parseMoney(r.cost_price_amount)),
    is_active: rowBool(r.is_active),
  }));
  const skuMappings = await listSkuMappings(c.db, mapping.id);
  const index = buildWholesaleSkuIndex(
    localSkus,
    upProduct.skus ?? [],
    skuMappings.map((m) => ({ local_sku_id: m.local_sku_id, upstream_sku_id: m.upstream_sku_id })),
  );
  const wholesale = convertUpstreamWholesalePrices(
    upProduct.wholesale_prices,
    connExchangeRate(conn),
    markupPercent,
    conn.price_rounding_mode,
    index,
  );
  if (!wholesale.length) return;
  await c.db.run('UPDATE products SET wholesale_prices = ?, updated_at = ? WHERE id = ?', [
    JSON.stringify(wholesale),
    nowIso(),
    mapping.local_product_id,
  ]);
}

async function syncProductFromData(
  c: Ctx,
  mapping: MappingRow,
  conn: SiteConnection,
  upProduct: UpstreamProduct,
  now: string,
  categoryParents: Map<number, number> | null,
  applyPrice: boolean,
  singleSync = false,
): Promise<void> {
  const upstreamCategoryId = rowInt(upProduct.category_id);
  const markupPercent = resolveCategoryMarkup(connMarkupPercent(conn), conn.category_markups, upstreamCategoryId, categoryParents);
  const exchangeRate = connExchangeRate(conn);
  const roundingMode = conn.price_rounding_mode;

  const localProduct = await c.db.get<Record<string, unknown>>('SELECT * FROM products WHERE deleted_at IS NULL AND id = ?', [
    mapping.local_product_id,
  ]);
  if (!localProduct) return;

  if (
    upProduct.manual_form_schema !== undefined &&
    upProduct.manual_form_schema !== null &&
    typeof upProduct.manual_form_schema === 'object' &&
    !Array.isArray(upProduct.manual_form_schema)
  ) {
    await c.db.run('UPDATE products SET manual_form_schema_json = ?, updated_at = ? WHERE id = ?', [
      JSON.stringify(upProduct.manual_form_schema),
      now,
      mapping.local_product_id,
    ]);
  }

  const skuMappings = await listSkuMappings(c.db, mapping.id);
  const upSkus = Array.isArray(upProduct.skus) ? upProduct.skus : [];
  const upstreamSkuMap = new Map<number, UpstreamSKU>();
  for (const us of upSkus) upstreamSkuMap.set(rowInt(us.id), us);
  const existingByUpstreamId = new Set(skuMappings.map((sm) => sm.upstream_sku_id));

  for (const sm of skuMappings) {
    const upSku = upstreamSkuMap.get(sm.upstream_sku_id);
    if (!upSku) {
      await c.db.run(
        'UPDATE sku_mappings SET upstream_is_active = FALSE, upstream_stock = 0, stock_synced_at = ?, updated_at = ? WHERE id = ?',
        [now, now, sm.id],
      );
      const localSku = await c.db.get<Record<string, unknown>>('SELECT * FROM product_skus WHERE deleted_at IS NULL AND id = ?', [
        sm.local_sku_id,
      ]);
      if (localSku && rowBool(localSku.is_active)) {
        await c.db.run('UPDATE product_skus SET is_active = FALSE, updated_at = ? WHERE id = ?', [now, sm.local_sku_id]);
      }
      continue;
    }
    const parsedPrice = parseUpstreamPrice(upSku.price_amount);
    const priceValid = parsedPrice !== null;
    const upPrice = parsedPrice ?? 0;
    if (priceValid) {
      await c.db.run(
        'UPDATE sku_mappings SET upstream_price = ?, upstream_is_active = ?, upstream_stock = ?, stock_synced_at = ?, updated_at = ? WHERE id = ?',
        [moneyOut(upPrice), upSku.is_active, rowInt(upSku.stock_quantity), now, now, sm.id],
      );
    } else {
      console.warn('[mapping] sync sku price parse error', rowInt(upSku.id), upSku.price_amount);
      await c.db.run(
        'UPDATE sku_mappings SET upstream_is_active = ?, upstream_stock = ?, stock_synced_at = ?, updated_at = ? WHERE id = ?',
        [upSku.is_active, rowInt(upSku.stock_quantity), now, now, sm.id],
      );
      if (!singleSync) continue;
    }
    const localSku = await c.db.get<Record<string, unknown>>('SELECT * FROM product_skus WHERE deleted_at IS NULL AND id = ?', [
      sm.local_sku_id,
    ]);
    if (localSku) {
      let priceAmount = formatMoney(parseMoney(localSku.price_amount));
      let costPriceAmount = formatMoney(parseMoney(localSku.cost_price_amount));
      if (priceValid) {
        costPriceAmount = moneyOut(convertCurrency(upPrice, exchangeRate));
        if (conn.auto_sync_price && applyPrice) {
          priceAmount = moneyOut(calculateLocalPrice(upPrice, exchangeRate, markupPercent, roundingMode));
        }
      }
      await c.db.run(
        'UPDATE product_skus SET spec_values_json = ?, is_active = ?, price_amount = ?, cost_price_amount = ?, updated_at = ? WHERE id = ?',
        [JSON.stringify(upSku.spec_values ?? {}), upSku.is_active, priceAmount, costPriceAmount, now, sm.local_sku_id],
      );
    }
  }

  if (applyPrice) {
    for (const upSku of upSkus) {
      if (existingByUpstreamId.has(rowInt(upSku.id))) continue;
      const skuPrice = parseUpstreamPrice(upSku.price_amount);
      if (skuPrice === null) continue;
      const localPrice = calculateLocalPrice(skuPrice, exchangeRate, markupPercent, roundingMode);
      const newSkuId = await c.db.nextId('product_skus');
      await c.db.run(
        `INSERT INTO product_skus (id, product_id, sku_code, spec_values_json, price_amount, cost_price_amount,
          manual_stock_total, manual_stock_locked, manual_stock_sold, affiliate_rate_percent, is_active, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, NULL, ?, 0, ?, ?)`,
        [
          newSkuId,
          mapping.local_product_id,
          rowString(upSku.sku_code),
          JSON.stringify(upSku.spec_values ?? {}),
          moneyOut(localPrice),
          moneyOut(convertCurrency(skuPrice, exchangeRate)),
          upSku.is_active,
          now,
          now,
        ],
      );
      const newMappingId = await c.db.nextId('sku_mappings');
      await c.db.run(
        `INSERT INTO sku_mappings (id, product_mapping_id, local_sku_id, upstream_sku_id, upstream_price, upstream_stock,
          upstream_is_active, stock_synced_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newMappingId,
          mapping.id,
          newSkuId,
          rowInt(upSku.id),
          moneyOut(skuPrice),
          rowInt(upSku.stock_quantity),
          upSku.is_active,
          now,
          now,
          now,
        ],
      );
    }
  }

  await recalcProductPrice(c, mapping.local_product_id, now, conn.auto_sync_price && applyPrice);
  if (conn.auto_sync_price && applyPrice && Array.isArray(upProduct.wholesale_prices) && upProduct.wholesale_prices.length) {
    try {
      await syncUpstreamWholesalePrices(c, mapping, conn, upProduct, markupPercent);
    } catch (err) {
      console.error('[mapping] sync wholesale prices failed', err);
    }
  }

  const upFulfillment = upProduct.fulfillment_type === 'auto' ? 'auto' : 'manual';
  await c.db.run(
    `UPDATE product_mappings
     SET upstream_category_id = ?, upstream_fulfillment_type = ?, upstream_status = 'active', last_synced_at = ?, updated_at = ?
     WHERE id = ?`,
    [upstreamCategoryId, upFulfillment, now, now, mapping.id],
  );
}

export async function syncProduct(c: Ctx, mappingId: number): Promise<void> {
  const mapping = await getMappingRowByID(c.db, mappingId);
  if (!mapping) throw new ApiError(404, 'error.mapping_not_found');
  const conn = await getConnectionByID(c.db, mapping.connection_id);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  const adapter = await getAdapterForConnection(c, conn);
  let upProduct: UpstreamProduct;
  try {
    upProduct = await adapter.getProduct(mapping.upstream_product_id);
  } catch (err) {
    const now = nowIso();
    if (isUpstreamProductDeleted(err)) {
      await markUpstreamUnavailable(c, mapping, UPSTREAM_STATUS.deleted, now);
      return;
    }
    if (isUpstreamProductUnavailable(err)) {
      await markUpstreamUnavailable(c, mapping, UPSTREAM_STATUS.inactive, now);
      return;
    }
    throw new ApiError(500, 'error.mapping_sync_failed');
  }
  const now = nowIso();
  if (!upProduct || !upProduct.is_active) {
    await markUpstreamUnavailable(c, mapping, UPSTREAM_STATUS.inactive, now);
    return;
  }
  const skuMappings = await listSkuMappings(c.db, mapping.id);
  const existingUpstream = new Set(skuMappings.map((sm) => sm.upstream_sku_id));
  const upSkus = Array.isArray(upProduct.skus) ? upProduct.skus : [];
  const hasNewSku = upSkus.some((s) => !existingUpstream.has(rowInt(s.id)));
  const needsPricing = conn.auto_sync_price || hasNewSku;
  let categoryParents: Map<number, number> | null = null;
  let markupReady = true;
  if (needsPricing && categoryMarkupsNeedParents(conn.category_markups, rowInt(upProduct.category_id))) {
    const res = await upstreamCategoryParents(adapter, conn);
    if (!res.ok) markupReady = false;
    else categoryParents = res.parents;
  }
  await syncProductFromData(c, mapping, conn, upProduct, now, categoryParents, markupReady, true);
}

// ---------- markup reapply ----------

async function reapplyMarkupPrices(
  c: Ctx,
  conn: SiteConnection,
  categoryParents: Map<number, number> | null,
): Promise<number> {
  const rows = await c.db.all(
    'SELECT * FROM product_mappings WHERE deleted_at IS NULL AND connection_id = ? AND is_active = TRUE',
    [conn.id],
  );
  const mappings = rows.map(toMapping);
  const hasCategoryMarkups = Boolean(conn.category_markups && Object.keys(conn.category_markups).length);
  const exchangeRate = connExchangeRate(conn);
  const roundingMode = conn.price_rounding_mode;
  let updated = 0;
  for (const mapping of mappings) {
    if (
      categoryParents === null &&
      hasCategoryMarkups &&
      (mapping.upstream_category_id === 0 || categoryMarkupsNeedParents(conn.category_markups, mapping.upstream_category_id))
    ) {
      continue;
    }
    const skuMappings = await listSkuMappings(c.db, mapping.id);
    const markupPercent = resolveCategoryMarkup(connMarkupPercent(conn), conn.category_markups, mapping.upstream_category_id, categoryParents);
    const now = nowIso();
    for (const sm of skuMappings) {
      const upPrice = Number(sm.upstream_price);
      if (!Number.isFinite(upPrice)) continue;
      const newLocalPrice = calculateLocalPrice(upPrice, exchangeRate, markupPercent, roundingMode);
      const localSku = await c.db.get<Record<string, unknown>>('SELECT * FROM product_skus WHERE deleted_at IS NULL AND id = ?', [
        sm.local_sku_id,
      ]);
      if (!localSku) continue;
      await c.db.run('UPDATE product_skus SET price_amount = ?, cost_price_amount = ?, updated_at = ? WHERE id = ?', [
        moneyOut(newLocalPrice),
        moneyOut(convertCurrency(upPrice, exchangeRate)),
        now,
        sm.local_sku_id,
      ]);
    }
    const product = await c.db.get('SELECT id FROM products WHERE deleted_at IS NULL AND id = ?', [mapping.local_product_id]);
    if (product) {
      await recalcProductPrice(c, mapping.local_product_id, now);
      updated++;
    }
  }
  return updated;
}

export async function reapplyMarkupLocal(c: Ctx, connectionId: number): Promise<number> {
  const conn = await getConnectionByID(c.db, connectionId);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  return reapplyMarkupPrices(c, conn, null);
}

export async function reapplyMarkup(c: Ctx, connectionId: number): Promise<number> {
  const conn = await getConnectionByID(c.db, connectionId);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  let categoryParents: Map<number, number> | null = null;
  if (conn.category_markups && Object.keys(conn.category_markups).length) {
    const adapter = await getAdapterForConnection(c, conn);
    const rows = await c.db.all(
      'SELECT * FROM product_mappings WHERE deleted_at IS NULL AND connection_id = ? AND is_active = TRUE',
      [connectionId],
    );
    const mappings = rows.map(toMapping);
    const needs = mappings.some((m) => m.upstream_category_id === 0);
    if (needs) {
      let products: UpstreamProduct[];
      try {
        products = await listAllUpstreamProducts(adapter);
      } catch {
        throw new ApiError(500, 'error.reapply_markup_failed');
      }
      const categoryByProduct = new Map<number, number>();
      for (const p of products) categoryByProduct.set(rowInt(p.id), rowInt(p.category_id));
      for (const m of mappings) {
        if (m.upstream_category_id !== 0) continue;
        const catId = categoryByProduct.get(m.upstream_product_id) ?? 0;
        if (!catId) continue;
        await c.db.run('UPDATE product_mappings SET upstream_category_id = ? WHERE id = ? AND deleted_at IS NULL', [catId, m.id]);
      }
    }
    const res = await upstreamCategoryParents(adapter, conn);
    if (!res.ok) throw new ApiError(500, 'error.reapply_markup_failed');
    categoryParents = res.parents;
  }
  return reapplyMarkupPrices(c, conn, categoryParents);
}

// ---------- pre-order stock check ----------

export async function ensureUpstreamStockForOrder(c: Ctx, localSkuId: number, requiredQty: number): Promise<void> {
  if (!localSkuId || requiredQty <= 0) return;
  const cfg = await getUpstreamSyncConfig(c.db);
  if (!cfg.preOrderStockCheckEnabled) return;
  const skuMapping = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM sku_mappings WHERE deleted_at IS NULL AND local_sku_id = ? LIMIT 1',
    [localSkuId],
  );
  if (!skuMapping) return;
  const stock = rowInt(skuMapping.upstream_stock);
  if (stock < 0 || stock >= requiredQty) return;
  try {
    await syncProduct(c, rowInt(skuMapping.product_mapping_id));
  } catch {
    return;
  }
  const refreshed = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM sku_mappings WHERE deleted_at IS NULL AND local_sku_id = ? LIMIT 1',
    [localSkuId],
  );
  if (!refreshed) return;
  const newStock = rowInt(refreshed.upstream_stock);
  if (newStock < 0 || newStock >= requiredQty) return;
  throw new ApiError(400, 'error.upstream_stock_insufficient');
}

// ---------- scheduled stock sync ----------

export interface UpstreamSyncConfig {
  intervalMinutes: number;
  preOrderStockCheckEnabled: boolean;
  syncPageSize: number;
  syncMaxPages: number;
  syncConnConcurrency: number;
}

function clampSyncInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const t = Math.trunc(n);
  if (t < min) return fallback;
  if (t > max) return max;
  return t;
}

export function normalizeUpstreamSyncConfig(raw: Record<string, unknown> | null | undefined): UpstreamSyncConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    intervalMinutes: clampSyncInt(src.interval_minutes, 5, 1440, 5),
    preOrderStockCheckEnabled:
      src.pre_order_stock_check_enabled === undefined ? true : parseBool(src.pre_order_stock_check_enabled, true),
    syncPageSize: clampSyncInt(src.sync_page_size, 10, 200, 50),
    syncMaxPages: clampSyncInt(src.sync_max_pages, 10, 500, 200),
    syncConnConcurrency: clampSyncInt(src.sync_conn_concurrency, 1, 10, 3),
  };
}

export async function getUpstreamSyncConfig(db: Db): Promise<UpstreamSyncConfig> {
  const stored = await getSetting(db, SETTING_KEYS.upstreamSyncConfig);
  return normalizeUpstreamSyncConfig(stored);
}

const FULL_SYNC_INTERVAL_FLOOR_MS = 24 * 60 * 60 * 1000;
const FULL_SYNC_INTERVAL_MULTIPLIER = 3;

function computeFullSyncIntervalMs(cfg: UpstreamSyncConfig): number {
  const scaled = cfg.intervalMinutes * 60 * 1000 * FULL_SYNC_INTERVAL_MULTIPLIER;
  return scaled > FULL_SYNC_INTERVAL_FLOOR_MS ? scaled : FULL_SYNC_INTERVAL_FLOOR_MS;
}

async function syncConnectionStock(
  c: Ctx,
  connectionId: number,
  connMappings: MappingRow[],
  pageSize: number,
  maxPages: number,
  fullSyncIntervalMs: number,
): Promise<void> {
  const conn = await getConnectionByID(c.db, connectionId);
  if (!conn) throw new Error(`get connection ${connectionId}: not found`);
  const adapter = await getAdapterForConnection(c, conn);

  const lastSyncKey = `upstream:last_sync:${connectionId}`;
  const lastFullSyncKey = `upstream:last_full_sync:${connectionId}`;
  let updatedAfter: string | null = null;
  const lastSyncRaw = await c.cache.get(lastSyncKey);
  if (lastSyncRaw) {
    const parsed = new Date(lastSyncRaw);
    if (!Number.isNaN(parsed.getTime())) {
      updatedAfter = new Date(parsed.getTime() - 60 * 1000).toISOString();
    }
  }
  if (updatedAfter !== null) {
    const lastFullRaw = await c.cache.get(lastFullSyncKey);
    if (lastFullRaw) {
      const parsedFull = new Date(lastFullRaw);
      if (!Number.isNaN(parsedFull.getTime())) {
        if (Date.now() - parsedFull.getTime() >= fullSyncIntervalMs) updatedAfter = null;
      } else {
        updatedAfter = null;
      }
    } else {
      updatedAfter = null;
    }
  }

  const syncStartTime = new Date().toISOString();
  const upstreamProducts = new Map<number, UpstreamProduct>();
  let includesInactive = false;
  let fetchComplete = false;
  let expectedTotal = 0;
  let page = 1;
  for (;;) {
    let result;
    try {
      result = await adapter.listProducts({
        page,
        pageSize,
        updatedAfter: updatedAfter ?? undefined,
        includeInactive: true,
      });
    } catch (err) {
      if (updatedAfter !== null) {
        console.warn('[mapping] incremental sync failed, fallback to full', connectionId, err);
        updatedAfter = null;
        page = 1;
        upstreamProducts.clear();
        expectedTotal = 0;
        continue;
      }
      throw new Error(`list upstream products page ${page}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (page === 1) {
      includesInactive = Boolean(result.includes_inactive);
      expectedTotal = rowInt(result.total);
    }
    for (const p of result.items ?? []) upstreamProducts.set(rowInt(p.id), p);
    if (upstreamProducts.size >= rowInt(result.total)) {
      fetchComplete = true;
      break;
    }
    if (!result.items || result.items.length === 0) break;
    page++;
    if (page > maxPages) break;
  }

  if (updatedAfter !== null && upstreamProducts.size === 0) {
    await c.cache.set(lastSyncKey, syncStartTime, 48 * 3600);
    return;
  }

  const now = nowIso();
  const isFullSync = updatedAfter === null;
  const catRes = await upstreamCategoryParents(adapter, conn);
  if (!catRes.ok) console.warn('[mapping] sync skip price recalc: category tree unavailable', connectionId);
  for (const mapping of connMappings) {
    const upProduct = upstreamProducts.get(mapping.upstream_product_id);
    if (!upProduct) {
      if (!isFullSync) continue;
      if (includesInactive && fetchComplete) {
        await markUpstreamUnavailable(c, mapping, UPSTREAM_STATUS.deleted, now);
        continue;
      }
      console.warn(
        '[mapping] sync upstream product missing skipped',
        connectionId,
        mapping.upstream_product_id,
        includesInactive,
        fetchComplete,
      );
      continue;
    }
    if (!upProduct.is_active) {
      await markUpstreamUnavailable(c, mapping, UPSTREAM_STATUS.inactive, now);
      continue;
    }
    await syncProductFromData(c, mapping, conn, upProduct, now, catRes.parents, catRes.ok);
  }

  await c.cache.set(lastSyncKey, syncStartTime, 48 * 3600);
  if (isFullSync) await c.cache.set(lastFullSyncKey, syncStartTime, 7 * 24 * 3600);
  console.log(
    '[mapping] sync connection stock done',
    connectionId,
    'mappings=' + connMappings.length,
    'upstream_fetched=' + upstreamProducts.size,
    'incremental=' + !isFullSync,
    'expected_total=' + expectedTotal,
  );
}

export async function syncAllStock(c: Ctx, cfg: UpstreamSyncConfig): Promise<void> {
  const lockKey = 'upstream:sync_stock_running';
  let acquired = false;
  let lockUnavailable = false;
  try {
    acquired = await acquireRuntimeLock(c.db, lockKey, 30 * 60);
  } catch (err) {
    lockUnavailable = true;
    console.warn('[mapping] acquire sync stock lock failed', err);
  }
  if (!lockUnavailable && !acquired) return;
  try {
    const rows = await c.db.all<Record<string, unknown>>(
      'SELECT * FROM product_mappings WHERE deleted_at IS NULL AND is_active = TRUE ORDER BY id ASC',
    );
    const mappings = rows.map(toMapping);
    if (!mappings.length) return;
    const byConn = new Map<number, MappingRow[]>();
    for (const m of mappings) {
      const list = byConn.get(m.connection_id) ?? [];
      list.push(m);
      byConn.set(m.connection_id, list);
    }
    const fullSyncIntervalMs = computeFullSyncIntervalMs(cfg);
    const entries = [...byConn.entries()];
    const concurrency = Math.max(1, cfg.syncConnConcurrency);
    let cursor = 0;
    const workers: Promise<void>[] = [];
    for (let i = 0; i < Math.min(concurrency, entries.length); i++) {
      workers.push(
        (async () => {
          for (;;) {
            const idx = cursor++;
            if (idx >= entries.length) return;
            const [connId, connMappings] = entries[idx];
            try {
              await syncConnectionStock(c, connId, connMappings, cfg.syncPageSize, cfg.syncMaxPages, fullSyncIntervalMs);
            } catch (err) {
              console.warn('[mapping] sync connection stock failed', connId, err);
            }
          }
        })(),
      );
    }
    await Promise.all(workers);
  } finally {
    if (acquired) await releaseRuntimeLock(c.db, lockKey).catch(() => undefined);
  }
}

export { categoryMarkupsEqual, randomHex };
