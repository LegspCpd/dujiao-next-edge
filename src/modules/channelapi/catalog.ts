import { rowBool, rowInt, rowString, type Db } from '../../core/db';
import { channelFail, channelOk, q, type Ctx } from '../../core/http';
import { t } from '../../core/i18n';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import { getSiteConfig } from '../../core/settings';
import {
  applyAutoStockCounts,
  loadActiveCategories,
  loadProductsWithRelations,
  loadUserPriceBook,
  resolveCatalogPrice,
  resolveLocalizedJson,
  stockDisplay,
  stockStatusOf,
  stripHtml,
  truncateText,
  STOCK_UNLIMITED,
  type ProductRow,
  type SkuRow,
  type UserPriceBook,
} from '../catalog/public';
import { channelIdentityErrorResponse, resolveTelegramChannelIdentity } from './identity';

export function channelLocale(c: Ctx, explicit?: string): string {
  const value = (explicit ?? '').trim();
  return value || c.locale || 'zh-CN';
}

export function channelUserIdFromQuery(c: Ctx): string {
  const primary = q(c, 'channel_user_id').trim();
  if (primary) return primary;
  return q(c, 'telegram_user_id').trim();
}

export function channelUserIdValue(primary: unknown, legacy: unknown): string {
  const a = String(primary ?? '').trim();
  if (a) return a;
  return String(legacy ?? '').trim();
}

export function channelError(c: Ctx, httpStatus: number, statusCode: number, errorCode: string, key: string): Response {
  return channelFail(c, httpStatus, statusCode, t(c.locale, key), errorCode);
}

function stockQuantity(fulfillmentType: string, autoAvailable: number, manualTotal: number): number {
  if ((fulfillmentType || '').trim() === 'auto') return autoAvailable;
  return manualTotal;
}

function normalizeWholesalePrices(tiers: any[]): Array<Record<string, unknown>> | null {
  if (!Array.isArray(tiers) || !tiers.length) return null;
  const items: Array<Record<string, unknown>> = [];
  for (const tier of tiers) {
    const minQuantity = Number(tier?.min_quantity ?? 0);
    const unitPrice = parseMoney(tier?.unit_price);
    if (!Number.isFinite(minQuantity) || minQuantity <= 0 || unitPrice <= 0n) continue;
    const item: Record<string, unknown> = { min_quantity: minQuantity, unit_price: formatMoney(unitPrice) };
    const skuId = Number(tier?.sku_id ?? 0);
    if (skuId > 0) item.sku_id = skuId;
    if (tier?.sku_code) item.sku_code = String(tier.sku_code);
    items.push(item);
  }
  return items;
}

interface UpstreamMappingInfo {
  fulfillmentType: string;
  hasMapping: boolean;
  skuStock: Map<number, { isActive: boolean; stock: number }>;
}

async function loadUpstreamMappings(db: Db, products: ProductRow[]): Promise<Map<number, UpstreamMappingInfo>> {
  const out = new Map<number, UpstreamMappingInfo>();
  const mappedIds = products.filter((p) => p.is_mapped && p.fulfillment_type === 'upstream').map((p) => p.id);
  if (!mappedIds.length) return out;
  const placeholders = mappedIds.map(() => '?').join(',');
  const mappingRows = await db.all<Record<string, unknown>>(
    `SELECT * FROM product_mappings WHERE deleted_at IS NULL AND local_product_id IN (${placeholders})`,
    mappedIds,
  );
  const byProduct = new Map<number, Record<string, unknown>>();
  for (const row of mappingRows) byProduct.set(rowInt(row.local_product_id), row);
  for (const id of mappedIds) {
    const mapping = byProduct.get(id);
    if (!mapping) {
      out.set(id, { fulfillmentType: 'manual', hasMapping: false, skuStock: new Map() });
      continue;
    }
    const ft = rowString(mapping.upstream_fulfillment_type) === 'auto' ? 'auto' : 'manual';
    const skuStock = new Map<number, { isActive: boolean; stock: number }>();
    const skuRows = await db.all<Record<string, unknown>>(
      'SELECT * FROM sku_mappings WHERE deleted_at IS NULL AND product_mapping_id = ?',
      [rowInt(mapping.id)],
    );
    for (const sm of skuRows) {
      skuStock.set(rowInt(sm.local_sku_id), {
        isActive: rowInt(sm.upstream_is_active) === 1 || sm.upstream_is_active === true,
        stock: rowInt(sm.upstream_stock),
      });
    }
    out.set(id, { fulfillmentType: ft, hasMapping: true, skuStock });
  }
  return out;
}

function applyUpstreamStock(products: ProductRow[], mappings: Map<number, UpstreamMappingInfo>): Map<number, string> {
  const ftMap = new Map<number, string>();
  for (const product of products) {
    const info = mappings.get(product.id);
    if (!info) continue;
    ftMap.set(product.id, info.fulfillmentType);
    const writeProduct = (stock: number) => {
      if (info.fulfillmentType === 'auto') product.auto_stock_available = stock < 0 ? -1 : stock;
      else product.manual_stock_total = stock < 0 ? STOCK_UNLIMITED : stock;
    };
    if (!info.hasMapping) {
      writeProduct(-1);
      continue;
    }
    if (!info.skuStock.size) {
      writeProduct(0);
      for (const sku of product.skus) {
        if (info.fulfillmentType === 'auto') sku.auto_stock_available = 0;
        else sku.manual_stock_total = 0;
      }
      continue;
    }
    let hasUnlimited = false;
    let hasActive = false;
    let total = 0;
    for (const sku of product.skus) {
      const sm = info.skuStock.get(sku.id);
      if (!sm || !sm.isActive) {
        if (info.fulfillmentType === 'auto') sku.auto_stock_available = 0;
        else sku.manual_stock_total = 0;
        continue;
      }
      hasActive = true;
      if (info.fulfillmentType === 'auto') sku.auto_stock_available = sm.stock < 0 ? -1 : sm.stock;
      else sku.manual_stock_total = sm.stock < 0 ? STOCK_UNLIMITED : sm.stock;
      if (sm.stock < 0) hasUnlimited = true;
      else total += sm.stock;
    }
    if (!hasActive) writeProduct(0);
    else if (hasUnlimited) writeProduct(-1);
    else writeProduct(total);
  }
  return ftMap;
}

async function resolveChannelUser(c: Ctx): Promise<{ userId: number; memberLevelId: number }> {
  const cuid = channelUserIdFromQuery(c);
  if (!cuid) return { userId: 0, memberLevelId: 0 };
  try {
    const resolved = await resolveTelegramChannelIdentity(c, {
      channelUserId: cuid,
      username: '',
      firstName: '',
      lastName: '',
      avatarUrl: '',
    });
    if (!resolved) return { userId: 0, memberLevelId: 0 };
    return { userId: rowInt(resolved.user.id), memberLevelId: rowInt(resolved.user.member_level_id) };
  } catch {
    return { userId: 0, memberLevelId: 0 };
  }
}

async function channelCurrency(c: Ctx): Promise<string> {
  try {
    const site = await getSiteConfig(c.db);
    return site.currency || 'CNY';
  } catch {
    return 'CNY';
  }
}

export async function channelListCategories(c: Ctx): Promise<Response> {
  const locale = channelLocale(c, q(c, 'locale') || 'zh-CN');
  const categories = await loadActiveCategories(c.db);
  const directCounts = new Map<number, number>();
  const hasChildren = new Set<number>();
  for (const cat of categories) {
    const row = await c.db.get<{ total: unknown }>(
      `SELECT COUNT(*) AS total FROM products WHERE deleted_at IS NULL AND is_active = ? AND category_id = ?`,
      [true, cat.id],
    );
    directCounts.set(cat.id, rowInt(row?.total));
    if (cat.parent_id !== 0) hasChildren.add(cat.parent_id);
  }
  const visibleParents = new Set<number>();
  for (const cat of categories) {
    if (cat.parent_id === 0 && ((directCounts.get(cat.id) ?? 0) > 0 || hasChildren.has(cat.id))) {
      visibleParents.add(cat.id);
    }
  }
  const items: Array<Record<string, unknown>> = [];
  for (const cat of categories) {
    if (cat.parent_id === 0) {
      if (!visibleParents.has(cat.id)) continue;
    } else if (!visibleParents.has(cat.parent_id)) {
      continue;
    }
    items.push({
      id: cat.id,
      parent_id: cat.parent_id,
      name: resolveLocalizedJson(cat.name, locale, 'zh-CN'),
      icon: cat.icon,
      slug: cat.slug,
      product_count: directCounts.get(cat.id) ?? 0,
    });
  }
  return channelOk(c, { items });
}

function parseBoundedPagination(c: Ctx, defaultSize: number, maxSize: number): { page: number; pageSize: number } {
  let page = Number(q(c, 'page') || 1);
  if (!Number.isFinite(page) || page < 1) page = 1;
  page = Math.trunc(page);
  let pageSize = Number(q(c, 'page_size') || defaultSize);
  if (!Number.isFinite(pageSize) || pageSize < 1 || pageSize > maxSize) pageSize = defaultSize;
  pageSize = Math.trunc(pageSize);
  return { page, pageSize };
}

async function queryChannelProducts(
  c: Ctx,
  opts: { categoryId: string; exact: boolean; page: number; pageSize: number },
): Promise<{ products: ProductRow[]; total: number }> {
  const where: string[] = [
    'products.deleted_at IS NULL',
    'products.is_active = ?',
    'EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.is_active = ? AND c.deleted_at IS NULL)',
  ];
  const params: unknown[] = [true, true];
  const catRaw = opts.categoryId.trim();
  if (catRaw) {
    const catId = Number(catRaw);
    if (Number.isFinite(catId) && catId > 0 && Number.isInteger(catId)) {
      if (opts.exact) {
        where.push('products.category_id = ?');
        params.push(catId);
      } else {
        const category = await c.db.get<Record<string, unknown>>(
          'SELECT id, parent_id, is_active FROM categories WHERE id = ? AND deleted_at IS NULL',
          [catId],
        );
        if (!category) {
          where.push('products.category_id = ?');
          params.push(catId);
        } else if (!rowBool(category.is_active)) {
          where.push('1 = 0');
        } else if (rowInt(category.parent_id) > 0) {
          where.push('products.category_id = ?');
          params.push(catId);
        } else {
          const children = await c.db.all<{ id: unknown }>(
            'SELECT id FROM categories WHERE parent_id = ? AND is_active = TRUE AND deleted_at IS NULL',
            [catId],
          );
          const ids = [catId, ...children.map((r) => rowInt(r.id))];
          where.push(`products.category_id IN (${ids.map(() => '?').join(',')})`);
          params.push(...ids);
        }
      }
    }
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM products WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const offset = (opts.page - 1) * opts.pageSize;
  const products = await loadProductsWithRelations(
    c.db,
    whereSql,
    params,
    'products.sort_order DESC, products.created_at DESC',
    `LIMIT ${opts.pageSize} OFFSET ${offset}`,
    true,
  );
  return { products, total };
}

export async function channelListProducts(c: Ctx): Promise<Response> {
  const locale = channelLocale(c, q(c, 'locale') || 'zh-CN');
  const { page, pageSize } = parseBoundedPagination(c, 5, 20);
  const exact = q(c, 'exact') === '1';
  const { products, total } = await queryChannelProducts(c, {
    categoryId: q(c, 'category_id'),
    exact,
    page,
    pageSize,
  });
  await applyAutoStockCounts(c.db, products);
  const mappings = await loadUpstreamMappings(c.db, products);
  const ftMap = applyUpstreamStock(products, mappings);
  const currency = await channelCurrency(c);
  const { userId, memberLevelId } = await resolveChannelUser(c);
  const priceBook: UserPriceBook = await loadUserPriceBook(c.db, userId);

  const items: Array<Record<string, unknown>> = [];
  for (const p of products) {
    const title = resolveLocalizedJson(p.title, locale, 'zh-CN');
    const desc = resolveLocalizedJson(p.description, locale, 'zh-CN');
    const summary = truncateText(stripHtml(desc), 100);
    const ft = ftMap.get(p.id) ?? p.fulfillment_type;
    const stockCount = stockQuantity(ft, p.auto_stock_available, p.manual_stock_total);
    const status = stockStatusOf(stockCount);
    const display = stockDisplay(p.stock_display_mode, status, stockCount);
    const item: Record<string, unknown> = {
      id: p.id,
      title,
      summary,
      image_url: p.images.length ? p.images[0] : '',
      price_from: moneyStr(p.price_amount),
      currency,
      stock_status: status,
      stock_count: stockCount,
      stock_display_mode: display.mode,
      stock_display: display.display,
      stock_range_min: display.rangeMin ?? null,
      stock_range_max: display.rangeMax ?? null,
      stock_quantity_hidden: display.quantityHidden,
      category_name: p.category ? resolveLocalizedJson(p.category.name, locale, 'zh-CN') : '',
    };
    const wholesale = normalizeWholesalePrices(p.wholesale_prices);
    if (wholesale && wholesale.length) item.wholesale_prices = wholesale;
    if (userId > 0 || memberLevelId > 0) {
      const resolved = await resolveCatalogPrice(c.db, priceBook, memberLevelId, p.id, 0, p.price_amount);
      if (resolved.hit && parseMoney(resolved.price) < parseMoney(p.price_amount)) {
        item.member_price_from = resolved.price;
      }
    }
    items.push(item);
  }
  return channelOk(c, {
    items,
    total,
    page,
    page_size: pageSize,
    total_page: Math.ceil(total / pageSize),
  });
}

function normalizeManualFormSchema(schema: Record<string, unknown>, locale: string, defaultLocale: string): Record<string, unknown> {
  const fieldsRaw = schema?.fields;
  if (!Array.isArray(fieldsRaw)) return { fields: [] };
  const fields: Array<Record<string, unknown>> = [];
  for (const rawField of fieldsRaw) {
    if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) continue;
    const fieldMap = rawField as Record<string, unknown>;
    const field: Record<string, unknown> = {};
    if (typeof fieldMap.key === 'string') field.key = fieldMap.key;
    if (typeof fieldMap.type === 'string') field.type = fieldMap.type;
    if (typeof fieldMap.required === 'boolean') field.required = fieldMap.required;
    const label = localizedFieldText(fieldMap.label, locale, defaultLocale);
    if (label) field.label = label;
    const placeholder = localizedFieldText(fieldMap.placeholder, locale, defaultLocale);
    if (placeholder) field.placeholder = placeholder;
    if (typeof fieldMap.regex === 'string' && fieldMap.regex.trim()) field.regex = fieldMap.regex;
    if (fieldMap.min !== undefined) field.min = fieldMap.min;
    if (fieldMap.max !== undefined) field.max = fieldMap.max;
    if (fieldMap.max_len !== undefined) field.max_len = fieldMap.max_len;
    if (Array.isArray(fieldMap.options)) {
      const options = fieldMap.options
        .map((o) => String(o ?? '').trim())
        .filter((o) => o && o !== '<nil>');
      if (options.length) field.options = options;
    }
    fields.push(field);
  }
  return { fields };
}

function localizedFieldText(raw: unknown, locale: string, defaultLocale: string): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return resolveLocalizedJson(raw as Record<string, unknown>, locale, defaultLocale).trim();
  }
  const text = String(raw).trim();
  return text === '<nil>' ? '' : text;
}

export async function channelGetProduct(c: Ctx): Promise<Response> {
  const locale = channelLocale(c, q(c, 'locale') || 'zh-CN');
  const idRaw = (c.params.id || '').trim();
  const id = Number(idRaw);
  if (!idRaw || !Number.isFinite(id) || id <= 0 || !Number.isInteger(id)) {
    return channelError(c, 404, 404, 'product_not_found', 'error.product_not_found');
  }
  const rows = await loadProductsWithRelations(
    c.db,
    'products.deleted_at IS NULL AND products.id = ? AND products.is_active = ? AND EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.is_active = ? AND c.deleted_at IS NULL)',
    [id, true, true],
    'products.id DESC',
    'LIMIT 1',
    true,
  );
  if (!rows.length) {
    return channelError(c, 404, 404, 'product_not_found', 'error.product_not_found');
  }
  const product = rows[0];
  await applyAutoStockCounts(c.db, [product]);
  const mappings = await loadUpstreamMappings(c.db, [product]);
  const ftMap = applyUpstreamStock([product], mappings);
  const currency = await channelCurrency(c);
  const { userId, memberLevelId } = await resolveChannelUser(c);
  const priceBook: UserPriceBook = await loadUserPriceBook(c.db, userId);
  const effectiveFT = ftMap.get(product.id) ?? product.fulfillment_type;

  const title = resolveLocalizedJson(product.title, locale, 'zh-CN');
  const description = stripHtml(resolveLocalizedJson(product.content, locale, 'zh-CN'));

  const skus: Array<Record<string, unknown>> = [];
  for (const sku of product.skus) {
    if (!sku.is_active) continue;
    const specValues = resolveLocalizedJson(sku.spec_values, locale, 'zh-CN');
    const stockCount = stockQuantity(effectiveFT, sku.auto_stock_available, sku.manual_stock_total);
    const status = stockStatusOf(stockCount);
    const display = stockDisplay(product.stock_display_mode, status, stockCount);
    const si: Record<string, unknown> = {
      id: sku.id,
      sku_code: sku.sku_code,
      spec_values: specValues,
      price: moneyStr(sku.price_amount),
      stock_status: status,
      stock_count: stockCount,
      stock_display_mode: display.mode,
      stock_display: display.display,
      stock_range_min: display.rangeMin ?? null,
      stock_range_max: display.rangeMax ?? null,
      stock_quantity_hidden: display.quantityHidden,
    };
    if (userId > 0 || memberLevelId > 0) {
      const resolved = await resolveCatalogPrice(c.db, priceBook, memberLevelId, product.id, sku.id, sku.price_amount);
      if (resolved.hit && parseMoney(resolved.price) < parseMoney(sku.price_amount)) {
        si.member_price = resolved.price;
      }
    }
    skus.push(si);
  }

  let memberPriceFrom = '';
  if (userId > 0 || memberLevelId > 0) {
    const resolved = await resolveCatalogPrice(c.db, priceBook, memberLevelId, product.id, 0, product.price_amount);
    if (resolved.hit && parseMoney(resolved.price) < parseMoney(product.price_amount)) {
      memberPriceFrom = resolved.price;
    }
  }

  const stockCount = stockQuantity(effectiveFT, product.auto_stock_available, product.manual_stock_total);
  const status = stockStatusOf(stockCount);
  const display = stockDisplay(product.stock_display_mode, status, stockCount);
  const resp: Record<string, unknown> = {
    id: product.id,
    title,
    description,
    image_url: product.images.length ? product.images[0] : '',
    price_from: moneyStr(product.price_amount),
    member_price_from: memberPriceFrom,
    wholesale_prices: normalizeWholesalePrices(product.wholesale_prices),
    currency,
    stock_status: status,
    stock_count: stockCount,
    stock_display_mode: display.mode,
    stock_display: display.display,
    stock_range_min: display.rangeMin ?? null,
    stock_range_max: display.rangeMax ?? null,
    stock_quantity_hidden: display.quantityHidden,
    category_name: product.category ? resolveLocalizedJson(product.category.name, locale, 'zh-CN') : '',
    fulfillment_type: effectiveFT,
    min_purchase_quantity: product.min_purchase_quantity > 0 ? product.min_purchase_quantity : 0,
    max_purchase_quantity: product.max_purchase_quantity > 0 ? product.max_purchase_quantity : 0,
    manual_form_schema: normalizeManualFormSchema(product.manual_form_schema, locale, 'zh-CN'),
    purchase_note: '',
    skus,
  };
  return channelOk(c, resp);
}

export { channelIdentityErrorResponse };
