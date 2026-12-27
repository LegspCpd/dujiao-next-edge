import { rowInt, rowJson, rowString, type Db } from '../../core/db';
import { q, qInt, type Ctx } from '../../core/http';
import { moneyStr } from '../../core/money';
import { getSiteConfig } from '../../core/settings';
import {
  applyAutoStockCounts,
  loadProductsWithRelations,
  loadUserPriceBook,
  resolveCatalogPrice,
  type ProductRow,
  type SkuRow,
  type UserPriceBook,
} from '../catalog/public';
import { ensureWalletAccount } from '../wallet/service';
import { upstreamError, upstreamOk } from './auth';

const UPSTREAM_LOW_STOCK_THRESHOLD = 20;

function upstreamStockStatus(quantity: number): string {
  if (quantity < 0) return 'unlimited';
  if (quantity === 0) return 'out_of_stock';
  if (quantity <= UPSTREAM_LOW_STOCK_THRESHOLD) return 'low_stock';
  return 'in_stock';
}

async function siteCurrency(db: Db): Promise<string> {
  try {
    const site = await getSiteConfig(db);
    return site.currency || 'CNY';
  } catch {
    return 'CNY';
  }
}

// ---------- ping ----------

export async function upstreamPing(c: Ctx): Promise<Response> {
  const userID = c.upstream?.userId ?? 0;
  if (!userID) return upstreamError(c, 401, 'unauthorized', 'invalid credentials');

  let siteName = '';
  try {
    const site = await getSiteConfig(c.db);
    siteName = String(site.brand?.site_name ?? site.site_name ?? '');
  } catch {
    siteName = '';
  }

  let balance = '0.00';
  try {
    const account = await ensureWalletAccount(c.db, userID);
    balance = moneyStr(account.balance);
  } catch {
    balance = '0.00';
  }

  const currency = await siteCurrency(c.db);

  let memberLevel: Record<string, unknown> | null = null;
  const user = await c.db.get<Record<string, unknown>>('SELECT id, member_level_id FROM users WHERE id = ? AND deleted_at IS NULL', [userID]);
  const levelId = user ? rowInt(user.member_level_id) : 0;
  if (levelId > 0) {
    const level = await c.db.get<Record<string, unknown>>('SELECT * FROM member_levels WHERE id = ? AND deleted_at IS NULL', [levelId]);
    if (level) {
      memberLevel = {
        id: rowInt(level.id),
        name: rowJson(level.name_json, {}),
        slug: rowString(level.slug),
        icon: rowString(level.icon),
      };
    }
  }

  return upstreamOk(c, {
    site_name: siteName,
    protocol_version: '1.0',
    user_id: userID,
    balance,
    currency,
    member_level: memberLevel,
  });
}

// ---------- categories ----------

export async function upstreamListCategories(c: Ctx): Promise<Response> {
  try {
    const rows = await c.db.all<Record<string, unknown>>(
      'SELECT * FROM categories WHERE deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
    );
    const items = rows.map((row) => ({
      id: rowInt(row.id),
      parent_id: rowInt(row.parent_id),
      slug: rowString(row.slug),
      name: rowJson(row.name_json, {}),
      icon: rowString(row.icon),
      sort_order: rowInt(row.sort_order),
    }));
    return upstreamOk(c, {
      categories: items,
      product_category_filter: true,
      product_updated_after_filter: true,
    });
  } catch (err) {
    console.error('[upstream] list categories failed', err);
    return upstreamError(c, 500, 'internal_error', 'failed to list categories');
  }
}

// ---------- products ----------

async function applyUpstreamStockToProducts(db: Db, products: ProductRow[]): Promise<void> {
  const upstreamProducts = products.filter((p) => p.fulfillment_type === 'upstream');
  if (!upstreamProducts.length) return;
  const skuIds = upstreamProducts.flatMap((p) => p.skus.map((s) => s.id));
  if (!skuIds.length) return;
  const placeholders = skuIds.map(() => '?').join(',');
  const rows = await db.all<Record<string, unknown>>(
    `SELECT local_sku_id, upstream_stock FROM sku_mappings WHERE deleted_at IS NULL AND local_sku_id IN (${placeholders})`,
    skuIds,
  );
  const stockMap = new Map<number, number>();
  for (const row of rows) stockMap.set(rowInt(row.local_sku_id), rowInt(row.upstream_stock));
  for (const product of upstreamProducts) {
    for (const sku of product.skus) sku.upstream_stock = stockMap.get(sku.id) ?? 0;
  }
}

async function resolveEffectiveFulfillmentTypes(db: Db, products: ProductRow[]): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  const mappedIds = products.filter((p) => p.is_mapped && p.fulfillment_type === 'upstream').map((p) => p.id);
  if (!mappedIds.length) return result;
  try {
    const placeholders = mappedIds.map(() => '?').join(',');
    const rows = await db.all<Record<string, unknown>>(
      `SELECT local_product_id, upstream_fulfillment_type FROM product_mappings WHERE deleted_at IS NULL AND local_product_id IN (${placeholders})`,
      mappedIds,
    );
    for (const row of rows) {
      const ft = rowString(row.upstream_fulfillment_type) === 'auto' ? 'auto' : 'manual';
      result.set(rowInt(row.local_product_id), ft);
    }
  } catch (err) {
    console.warn('[upstream] resolve effective fulfillment types failed', err);
  }
  return result;
}

function computeSkuAvailable(product: ProductRow, sku: SkuRow): number {
  if (product.fulfillment_type === 'manual') return sku.manual_stock_total;
  if (product.fulfillment_type === 'upstream') return sku.upstream_stock;
  return sku.auto_stock_available;
}

async function toUpstreamProduct(
  db: Db,
  product: ProductRow,
  priceBook: UserPriceBook,
  memberLevelId: number,
  fulfillmentTypeMap: Map<number, string>,
): Promise<Record<string, unknown>> {
  const priceEligible = memberLevelId > 0 || priceBook.size > 0;
  const skus: Array<Record<string, unknown>> = [];
  for (const sku of product.skus) {
    if (!sku.is_active) continue;
    const available = computeSkuAvailable(product, sku);
    const si: Record<string, unknown> = {
      id: sku.id,
      sku_code: sku.sku_code,
      spec_values: sku.spec_values,
      price_amount: moneyStr(sku.price_amount),
      stock_status: upstreamStockStatus(available),
      stock_quantity: available,
      is_active: sku.is_active,
    };
    if (priceEligible) {
      const resolved = await resolveCatalogPrice(db, priceBook, memberLevelId, product.id, sku.id, sku.price_amount);
      if (resolved.hit) {
        si.original_price = si.price_amount;
        si.member_price = resolved.price;
        si.price_amount = resolved.price;
      }
    }
    skus.push(si);
  }

  const effectiveFulfillmentType = fulfillmentTypeMap.get(product.id) ?? product.fulfillment_type;
  const result: Record<string, unknown> = {
    id: product.id,
    slug: product.slug,
    seo_meta: product.seo_meta,
    title: product.title,
    description: product.description,
    content: product.content,
    images: product.images,
    tags: product.tags,
    price_amount: moneyStr(product.price_amount),
    fulfillment_type: effectiveFulfillmentType,
    manual_form_schema: product.manual_form_schema,
    is_active: product.is_active,
    category_id: product.category_id,
    skus,
    created_at: product.created_at,
    updated_at: product.updated_at,
  };
  if (product.wholesale_prices.length) result.wholesale_prices = product.wholesale_prices;
  if (priceEligible) {
    const resolved = await resolveCatalogPrice(db, priceBook, memberLevelId, product.id, 0, product.price_amount);
    if (resolved.hit) {
      result.original_price = result.price_amount;
      result.member_price = resolved.price;
      result.price_amount = resolved.price;
    }
  }
  return result;
}

async function memberLevelIdOfUser(db: Db, userId: number): Promise<number> {
  if (!userId) return 0;
  const user = await db.get<Record<string, unknown>>('SELECT member_level_id FROM users WHERE id = ? AND deleted_at IS NULL', [userId]);
  return user ? rowInt(user.member_level_id) : 0;
}

export async function upstreamListProducts(c: Ctx): Promise<Response> {
  let page = qInt(c, 'page', 1);
  if (page < 1) page = 1;
  let pageSize = qInt(c, 'page_size', 50);
  if (pageSize < 1 || pageSize > 200) pageSize = 50;

  let categoryID = 0;
  if (c.query.has('category_id')) {
    const raw = q(c, 'category_id').trim();
    const parsed = /^\d+$/.test(raw) ? Number(raw) : 0;
    if (!parsed || parsed <= 0) {
      return upstreamError(c, 400, 'invalid_argument', 'invalid category_id');
    }
    categoryID = parsed;
  }

  const includeInactive = q(c, 'include_inactive') === 'true';

  let updatedAfterIso = '';
  const updatedAfterRaw = q(c, 'updated_after').trim();
  if (updatedAfterRaw && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(updatedAfterRaw)) {
    const d = new Date(updatedAfterRaw);
    if (!Number.isNaN(d.getTime())) updatedAfterIso = d.toISOString();
  }

  const where: string[] = ['products.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (!includeInactive) {
    where.push('products.is_active = ?');
    params.push(true);
    where.push('EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.is_active = ? AND c.deleted_at IS NULL)');
    params.push(true);
  }
  if (categoryID) {
    where.push('products.category_id = ?');
    params.push(categoryID);
  }
  if (updatedAfterIso) {
    where.push(
      '(products.updated_at > ? OR EXISTS (SELECT 1 FROM product_skus ps WHERE ps.product_id = products.id AND ps.updated_at > ?) OR EXISTS (SELECT 1 FROM card_secrets cs WHERE cs.product_id = products.id AND cs.updated_at > ?))',
    );
    params.push(updatedAfterIso, updatedAfterIso, updatedAfterIso);
  }
  const whereSql = where.join(' AND ');

  try {
    const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM products WHERE ${whereSql}`, params);
    const total = rowInt(countRow?.total);
    const offset = (page - 1) * pageSize;
    const products = await loadProductsWithRelations(
      c.db,
      whereSql,
      params,
      'products.sort_order DESC, products.created_at DESC',
      `LIMIT ${pageSize} OFFSET ${offset}`,
      !includeInactive,
    );
    await applyAutoStockCounts(c.db, products);
    await applyUpstreamStockToProducts(c.db, products);

    const userId = c.upstream?.userId ?? 0;
    const memberLevelId = await memberLevelIdOfUser(c.db, userId);
    const fulfillmentTypeMap = await resolveEffectiveFulfillmentTypes(c.db, products);
    const priceBook = await loadUserPriceBook(c.db, userId);

    const items: Array<Record<string, unknown>> = [];
    for (const product of products) {
      items.push(await toUpstreamProduct(c.db, product, priceBook, memberLevelId, fulfillmentTypeMap));
    }

    const payload: Record<string, unknown> = {
      items,
      total,
      page,
      page_size: pageSize,
      includes_inactive: includeInactive,
    };
    if (categoryID) payload.category_id = categoryID;
    return upstreamOk(c, payload);
  } catch (err) {
    console.error('[upstream] list products failed', err);
    return upstreamError(c, 500, 'internal_error', 'failed to list products');
  }
}

export async function upstreamGetProduct(c: Ctx): Promise<Response> {
  const idRaw = String(c.params.id ?? '').trim();
  if (!idRaw) return upstreamError(c, 400, 'bad_request', 'product id is required');
  const id = /^\d+$/.test(idRaw) ? Number(idRaw) : 0;
  if (!id || id <= 0) return upstreamError(c, 404, 'product_not_found', 'product not found');

  try {
    const rows = await loadProductsWithRelations(
      c.db,
      'products.deleted_at IS NULL AND products.id = ?',
      [id],
      'products.id DESC',
      'LIMIT 1',
      false,
    );
    if (!rows.length) return upstreamError(c, 404, 'product_not_found', 'product not found');
    const products = rows;
    await applyAutoStockCounts(c.db, products);
    await applyUpstreamStockToProducts(c.db, products);

    const userId = c.upstream?.userId ?? 0;
    const memberLevelId = await memberLevelIdOfUser(c.db, userId);
    const fulfillmentTypeMap = await resolveEffectiveFulfillmentTypes(c.db, products);
    const priceBook = await loadUserPriceBook(c.db, userId);
    const product = await toUpstreamProduct(c.db, products[0], priceBook, memberLevelId, fulfillmentTypeMap);
    return upstreamOk(c, { product });
  } catch (err) {
    console.error('[upstream] get product failed', idRaw, err);
    return upstreamError(c, 500, 'internal_error', 'failed to get product');
  }
}
