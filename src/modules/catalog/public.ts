import { localizedLikeCondition, rowBool, rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, buildPagination, notFound, ok, okPage, pageParams, q, qInt, type Ctx, type Router } from '../../core/http';
import { cmpMoney, formatMoney, moneyStr, parseMoney, percentOf, subMoney } from '../../core/money';
import {
  listHiddenProductIds,
  loadDisplayPricingBatch,
  resolveDisplayPrices,
  type DisplayPriceResult,
} from '../reseller/pricing';
import { isResellerTenant, tenantFromCtx } from '../reseller/tenant';

export const STOCK_UNLIMITED = -1;
const LOW_STOCK_THRESHOLD = 5;

export interface CategoryRow {
  id: number;
  parent_id: number;
  slug: string;
  name: Record<string, string>;
  icon: string;
  sort_order: number;
  is_active: boolean;
}

export function mapCategory(row: Record<string, unknown>): CategoryRow {
  return {
    id: rowInt(row.id),
    parent_id: rowInt(row.parent_id),
    slug: rowString(row.slug),
    name: rowJson<Record<string, string>>(row.name_json, {}),
    icon: rowString(row.icon),
    sort_order: rowInt(row.sort_order),
    is_active: rowBool(row.is_active),
  };
}

export function categoryPresenter(cat: CategoryRow) {
  return {
    id: cat.id,
    parent_id: cat.parent_id,
    slug: cat.slug,
    name: cat.name,
    ...(cat.icon ? { icon: cat.icon } : {}),
    sort_order: cat.sort_order,
  };
}

export interface SkuRow {
  id: number;
  product_id: number;
  sku_code: string;
  spec_values: Record<string, unknown>;
  price_amount: string;
  cost_price_amount: string;
  manual_stock_total: number;
  manual_stock_locked: number;
  manual_stock_sold: number;
  affiliate_rate_percent: string | null;
  is_active: boolean;
  sort_order: number;
  auto_stock_available: number;
  upstream_stock: number;
}

export interface ProductRow {
  id: number;
  category_id: number;
  slug: string;
  seo_meta: Record<string, unknown>;
  title: Record<string, string>;
  description: Record<string, string>;
  content: Record<string, string>;
  instructions: Record<string, string>;
  price_amount: string;
  cost_price_amount: string;
  wholesale_prices: any[];
  images: string[];
  tags: string[];
  purchase_type: string;
  min_purchase_quantity: number;
  max_purchase_quantity: number;
  stock_display_mode: string;
  fulfillment_type: string;
  manual_form_schema: Record<string, unknown>;
  manual_stock_total: number;
  manual_stock_locked: number;
  manual_stock_sold: number;
  payment_channel_ids: string;
  affiliate_rate_percent: string | null;
  is_mapped: boolean;
  is_active: boolean;
  sort_order: number;
  auto_stock_available: number;
  upstream_stock: number;
  created_at: string | null;
  updated_at: string | null;
  category?: CategoryRow;
  skus: SkuRow[];
}

export function mapSku(row: Record<string, unknown>): SkuRow {
  return {
    id: rowInt(row.id),
    product_id: rowInt(row.product_id),
    sku_code: rowString(row.sku_code),
    spec_values: rowJson<Record<string, unknown>>(row.spec_values_json, {}),
    price_amount: moneyStr(row.price_amount),
    cost_price_amount: moneyStr(row.cost_price_amount),
    manual_stock_total: rowInt(row.manual_stock_total),
    manual_stock_locked: rowInt(row.manual_stock_locked),
    manual_stock_sold: rowInt(row.manual_stock_sold),
    affiliate_rate_percent: row.affiliate_rate_percent === null || row.affiliate_rate_percent === undefined ? null : moneyStr(row.affiliate_rate_percent),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
    auto_stock_available: 0,
    upstream_stock: 0,
  };
}

export function mapProduct(row: Record<string, unknown>, skus: SkuRow[] = []): ProductRow {
  const images = rowJson<unknown>(row.images, []);
  const tags = rowJson<unknown>(row.tags, []);
  const wholesale = rowJson<unknown>(row.wholesale_prices, []);
  return {
    id: rowInt(row.id),
    category_id: rowInt(row.category_id),
    slug: rowString(row.slug),
    seo_meta: rowJson<Record<string, unknown>>(row.seo_meta_json, {}),
    title: rowJson<Record<string, string>>(row.title_json, {}),
    description: rowJson<Record<string, string>>(row.description_json, {}),
    content: rowJson<Record<string, string>>(row.content_json, {}),
    instructions: rowJson<Record<string, string>>(row.instructions_json, {}),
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
    manual_form_schema: rowJson<Record<string, unknown>>(row.manual_form_schema_json, {}),
    manual_stock_total: rowInt(row.manual_stock_total),
    manual_stock_locked: rowInt(row.manual_stock_locked),
    manual_stock_sold: rowInt(row.manual_stock_sold),
    payment_channel_ids: rowString(row.payment_channel_ids),
    affiliate_rate_percent: row.affiliate_rate_percent === null || row.affiliate_rate_percent === undefined ? null : moneyStr(row.affiliate_rate_percent),
    is_mapped: rowBool(row.is_mapped),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
    auto_stock_available: 0,
    upstream_stock: 0,
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
    skus,
  };
}

export function decodePaymentChannelIds(raw: string): number[] {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed === '[]') return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.trunc(n));
  } catch {
    return [];
  }
}

export function normalizeStockDisplayMode(raw: string): string {
  const mode = (raw || '').trim();
  if (['status', 'range', 'hidden'].includes(mode)) return mode;
  return 'exact';
}

export function stockStatusOf(quantity: number): string {
  if (quantity < 0) return 'unlimited';
  if (quantity === 0) return 'out_of_stock';
  if (quantity <= LOW_STOCK_THRESHOLD) return 'low_stock';
  return 'in_stock';
}

export function stockRange(quantity: number): { display: string; min: number; max?: number } {
  if (quantity <= 5) return { display: 'range_1_5', min: 1, max: 5 };
  if (quantity <= 20) return { display: 'range_6_20', min: 6, max: 20 };
  if (quantity <= 50) return { display: 'range_21_50', min: 21, max: 50 };
  if (quantity <= 100) return { display: 'range_51_100', min: 51, max: 100 };
  return { display: 'range_100_plus', min: 100 };
}

export function stockDisplay(modeRaw: string, statusRaw: string, quantity: number) {
  const mode = normalizeStockDisplayMode(modeRaw);
  let status = statusRaw;
  if (quantity < 0) status = 'unlimited';
  else if (!['unlimited', 'out_of_stock', 'low_stock', 'in_stock'].includes(status)) status = stockStatusOf(quantity);
  const view: {
    mode: string;
    status: string;
    display: string;
    rangeMin?: number;
    rangeMax?: number;
    quantityHidden: boolean;
  } = { mode, status, display: status, quantityHidden: mode !== 'exact' };
  if (mode === 'range' && (status === 'in_stock' || status === 'low_stock')) {
    const r = stockRange(quantity);
    view.display = r.display;
    view.rangeMin = r.min;
    view.rangeMax = r.max;
  } else if (mode === 'hidden' && (status === 'in_stock' || status === 'low_stock')) {
    view.display = 'hidden';
  } else if (mode === 'exact') {
    view.display = 'exact';
  }
  return view;
}

export function maskStockInt(modeRaw: string, value: number): number {
  if (normalizeStockDisplayMode(modeRaw) === 'exact') return value;
  if (value === STOCK_UNLIMITED) return STOCK_UNLIMITED;
  if (value <= 0) return 0;
  return 1;
}

export function maskSoldCount(modeRaw: string, value: number): number {
  return normalizeStockDisplayMode(modeRaw) === 'exact' ? value : 0;
}

export async function loadActiveCategories(db: Db): Promise<CategoryRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM categories WHERE deleted_at IS NULL AND is_active = ? ORDER BY sort_order DESC, id ASC',
    [true],
  );
  return rows.map(mapCategory);
}

export async function loadAllCategories(db: Db): Promise<CategoryRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM categories WHERE deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
  );
  return rows.map(mapCategory);
}

export async function loadSkusForProducts(db: Db, productIds: number[], onlyActive: boolean): Promise<Map<number, SkuRow[]>> {
  const out = new Map<number, SkuRow[]>();
  if (!productIds.length) return out;
  const placeholders = productIds.map(() => '?').join(',');
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM product_skus WHERE product_id IN (${placeholders}) AND deleted_at IS NULL${onlyActive ? ' AND is_active = ?' : ''} ORDER BY sort_order DESC, id ASC`,
    onlyActive ? [...productIds, true] : productIds,
  );
  for (const row of rows) {
    const sku = mapSku(row);
    const list = out.get(sku.product_id) ?? [];
    list.push(sku);
    out.set(sku.product_id, list);
  }
  return out;
}

export function resolveLegacyStockTargetSkuIndex(skus: SkuRow[]): number {
  if (!skus.length) return -1;
  let firstActiveIdx = -1;
  for (let idx = 0; idx < skus.length; idx++) {
    if (!skus[idx].is_active) continue;
    if (firstActiveIdx < 0) firstActiveIdx = idx;
    if (skus[idx].sku_code.trim().toUpperCase() === 'DEFAULT') return idx;
  }
  if (firstActiveIdx >= 0) return firstActiveIdx;
  for (let idx = 0; idx < skus.length; idx++) {
    if (skus[idx].sku_code.trim().toUpperCase() === 'DEFAULT') return idx;
  }
  return 0;
}

export async function applyAutoStockCounts(db: Db, products: ProductRow[]): Promise<void> {
  const autoIds = products.filter((p) => p.fulfillment_type === 'auto').map((p) => p.id);
  if (!autoIds.length) return;
  const placeholders = autoIds.map(() => '?').join(',');
  const rows = await db.all<{ product_id: unknown; sku_id: unknown; total: unknown }>(
    `SELECT product_id, sku_id, COUNT(*) AS total FROM card_secrets
     WHERE product_id IN (${placeholders}) AND status = 'available' AND deleted_at IS NULL
     GROUP BY product_id, sku_id`,
    autoIds,
  );
  const byProduct = new Map<number, Map<number, number>>();
  for (const row of rows) {
    const pid = rowInt(row.product_id);
    const sid = rowInt(row.sku_id);
    const map = byProduct.get(pid) ?? new Map<number, number>();
    map.set(sid, rowInt(row.total));
    byProduct.set(pid, map);
  }
  for (const product of products) {
    if (product.fulfillment_type !== 'auto') continue;
    const map = byProduct.get(product.id) ?? new Map<number, number>();
    let total = 0;
    for (const [sid, count] of map) {
      if (sid !== 0) total += count;
    }
    const legacy = map.get(0) ?? 0;
    total += legacy;
    product.auto_stock_available = total;
    const legacyIdx = resolveLegacyStockTargetSkuIndex(product.skus);
    product.skus.forEach((sku, idx) => {
      let available = map.get(sku.id) ?? 0;
      if (idx === legacyIdx) available += legacy;
      sku.auto_stock_available = available;
    });
  }
}

export interface PromotionRow {
  id: number;
  name: string;
  scope_type: string;
  scope_ref_id: number;
  type: string;
  value: string;
  min_amount: string;
  starts_at: string | null;
  ends_at: string | null;
  is_active: boolean;
}

export async function loadActivePromotions(db: Db, productId: number): Promise<PromotionRow[]> {
  const now = new Date().toISOString();
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM promotions WHERE deleted_at IS NULL AND scope_type = 'product' AND scope_ref_id = ? AND is_active = ?
     AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at >= ?) ORDER BY min_amount ASC`,
    [productId, true, now, now],
  );
  return rows.map((row) => ({
    id: rowInt(row.id),
    name: rowString(row.name),
    scope_type: rowString(row.scope_type),
    scope_ref_id: rowInt(row.scope_ref_id),
    type: rowString(row.type),
    value: moneyStr(row.value),
    min_amount: moneyStr(row.min_amount),
    starts_at: rowTime(row.starts_at),
    ends_at: rowTime(row.ends_at),
    is_active: rowBool(row.is_active),
  }));
}

export function applyPromotion(basePrice: string, quantity: number, promotions: PromotionRow[]): { promotion: PromotionRow | null; price: string } {
  if (!promotions.length) return { promotion: null, price: moneyStr(basePrice) };
  const subtotal = parseMoney(basePrice) * BigInt(quantity);
  let matched: PromotionRow | null = null;
  for (let i = promotions.length - 1; i >= 0; i--) {
    const p = promotions[i];
    if (p.scope_type.toLowerCase() !== 'product') continue;
    const min = parseMoney(p.min_amount);
    if (min <= 0n || subtotal >= min) {
      matched = p;
      break;
    }
  }
  if (!matched) return { promotion: null, price: moneyStr(basePrice) };
  const value = parseMoney(matched.value);
  if (value <= 0n) throw new ApiError(400, 'error.promotion_invalid');
  const base = parseMoney(basePrice);
  let discounted = base;
  const type = matched.type.toLowerCase();
  if (type === 'fixed') {
    discounted = base - value;
    if (discounted < 0n) discounted = 0n;
  } else if (type === 'percent') {
    let percent = 10000n - value;
    if (percent < 0n) percent = 0n;
    discounted = (base * percent + 5000n) / 10000n;
  } else if (type === 'special_price') {
    discounted = value;
  } else {
    throw new ApiError(400, 'error.promotion_invalid');
  }
  return { promotion: matched, price: formatMoney(discounted) };
}

export interface MemberLevelRow {
  id: number;
  name: Record<string, string>;
  slug: string;
  icon: string;
  discount_rate: string;
  recharge_threshold: string;
  spend_threshold: string;
  is_default: boolean;
  is_active: boolean;
  sort_order: number;
}

export async function loadMemberLevels(db: Db): Promise<MemberLevelRow[]> {
  const rows = await db.all<Record<string, unknown>>('SELECT * FROM member_levels WHERE deleted_at IS NULL ORDER BY sort_order DESC, id ASC');
  return rows.map((row) => ({
    id: rowInt(row.id),
    name: rowJson<Record<string, string>>(row.name_json, {}),
    slug: rowString(row.slug),
    icon: rowString(row.icon),
    discount_rate: moneyStr(row.discount_rate),
    recharge_threshold: moneyStr(row.recharge_threshold),
    spend_threshold: moneyStr(row.spend_threshold),
    is_default: rowBool(row.is_default),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
  }));
}

export async function resolveMemberPrice(
  db: Db,
  levelId: number,
  productId: number,
  skuId: number,
  basePrice: string,
): Promise<string> {
  if (!levelId) return moneyStr(basePrice);
  const levelRow = await db.get<Record<string, unknown>>('SELECT * FROM member_levels WHERE id = ? AND deleted_at IS NULL', [levelId]);
  if (!levelRow || !rowBool(levelRow.is_active)) return moneyStr(basePrice);
  const base = parseMoney(basePrice);
  if (skuId > 0) {
    const skuPrice = await db.get<Record<string, unknown>>(
      'SELECT price_amount FROM member_level_prices WHERE member_level_id = ? AND product_id = ? AND sku_id = ? AND deleted_at IS NULL',
      [levelId, productId, skuId],
    );
    if (skuPrice && parseMoney(skuPrice.price_amount) > 0n) {
      const mp = parseMoney(skuPrice.price_amount);
      return mp < base ? formatMoney(mp) : moneyStr(basePrice);
    }
  }
  const productPrice = await db.get<Record<string, unknown>>(
    'SELECT price_amount FROM member_level_prices WHERE member_level_id = ? AND product_id = ? AND sku_id = 0 AND deleted_at IS NULL',
    [levelId, productId],
  );
  if (productPrice && parseMoney(productPrice.price_amount) > 0n) {
    const mp = parseMoney(productPrice.price_amount);
    return mp < base ? formatMoney(mp) : moneyStr(basePrice);
  }
  const rate = parseMoney(levelRow.discount_rate);
  if (rate <= 0n || rate >= 10000n) return moneyStr(basePrice);
  const mp = (base * rate + 5000n) / 10000n;
  return mp < base ? formatMoney(mp) : moneyStr(basePrice);
}

export interface DecorateOptions {
  memberLevelId?: number;
  includeRelatedPosts?: boolean;
  resellerDisplay?: boolean;
}

async function decorateUpstreamStock(
  db: Db,
  product: ProductRow,
): Promise<{ displayType: string; manualAvailable: number; autoAvailable: number; stockStatus: string }> {
  const mapping = await db.get<Record<string, unknown>>(
    'SELECT * FROM product_mappings WHERE local_product_id = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 1',
    [product.id],
  );
  if (!mapping) {
    return { displayType: 'manual', manualAvailable: 0, autoAvailable: 0, stockStatus: 'in_stock' };
  }
  const displayType = rowString(mapping.upstream_fulfillment_type) === 'auto' ? 'auto' : 'manual';
  const skuMappings = await db.all<Record<string, unknown>>(
    'SELECT * FROM sku_mappings WHERE product_mapping_id = ? AND deleted_at IS NULL',
    [rowInt(mapping.id)],
  );
  if (!skuMappings.length) {
    return { displayType, manualAvailable: 0, autoAvailable: 0, stockStatus: 'in_stock' };
  }
  const byLocal = new Map<number, Record<string, unknown>>();
  for (const sm of skuMappings) byLocal.set(rowInt(sm.local_sku_id), sm);
  let hasUnlimited = false;
  let totalStock = 0;
  let hasActiveMapping = false;
  for (const sku of product.skus) {
    const sm = byLocal.get(sku.id);
    if (!sm || !rowBool(sm.upstream_is_active)) {
      sku.upstream_stock = 0;
      continue;
    }
    hasActiveMapping = true;
    const stock = rowInt(sm.upstream_stock);
    sku.upstream_stock = stock;
    if (displayType === 'auto') {
      sku.auto_stock_available = stock === STOCK_UNLIMITED ? STOCK_UNLIMITED : stock;
    } else {
      sku.manual_stock_total = stock === STOCK_UNLIMITED ? STOCK_UNLIMITED : stock;
    }
    if (stock === STOCK_UNLIMITED) hasUnlimited = true;
    else totalStock += stock;
  }
  if (!hasActiveMapping) {
    return { displayType, manualAvailable: 0, autoAvailable: 0, stockStatus: 'out_of_stock' };
  }
  if (hasUnlimited) {
    return {
      displayType,
      manualAvailable: displayType === 'auto' ? 0 : STOCK_UNLIMITED,
      autoAvailable: displayType === 'auto' ? STOCK_UNLIMITED : 0,
      stockStatus: 'unlimited',
    };
  }
  return {
    displayType,
    manualAvailable: displayType === 'auto' ? 0 : totalStock,
    autoAvailable: displayType === 'auto' ? totalStock : 0,
    stockStatus: stockStatusOf(totalStock),
  };
}

export async function decorateProduct(db: Db, product: ProductRow, opts: DecorateOptions = {}) {
  const resellerDisplay = Boolean(opts.resellerDisplay);
  const mode = normalizeStockDisplayMode(product.stock_display_mode);
  const activeSkus = product.skus.filter((s) => s.is_active);
  let fulfillmentType = product.fulfillment_type || 'manual';

  let manualAvailable = 0;
  let autoAvailable = 0;
  let stockStatus = 'in_stock';

  if (fulfillmentType === 'upstream') {
    const upstream = await decorateUpstreamStock(db, product);
    fulfillmentType = upstream.displayType;
    manualAvailable = upstream.manualAvailable;
    autoAvailable = upstream.autoAvailable;
    stockStatus = upstream.stockStatus;
  } else if (fulfillmentType === 'manual') {
    let hasActiveSku = false;
    let hasUnlimitedSku = false;
    let skuRemaining = 0;
    for (const sku of activeSkus) {
      hasActiveSku = true;
      if (sku.manual_stock_total === STOCK_UNLIMITED) {
        hasUnlimitedSku = true;
        continue;
      }
      if (sku.manual_stock_total > 0) skuRemaining += sku.manual_stock_total;
    }
    if (hasActiveSku) {
      if (hasUnlimitedSku) {
        manualAvailable = STOCK_UNLIMITED;
        stockStatus = 'unlimited';
      } else {
        manualAvailable = skuRemaining;
        stockStatus = stockStatusOf(manualAvailable);
      }
    } else if (product.manual_stock_total === STOCK_UNLIMITED) {
      manualAvailable = STOCK_UNLIMITED;
      stockStatus = 'unlimited';
    } else {
      manualAvailable = Math.max(0, product.manual_stock_total);
      stockStatus = stockStatusOf(manualAvailable);
    }
  } else {
    for (const sku of activeSkus) autoAvailable += sku.auto_stock_available;
    stockStatus = stockStatusOf(autoAvailable);
  }

  const productQuantity = stockStatus === 'unlimited' ? STOCK_UNLIMITED : fulfillmentType === 'auto' ? autoAvailable : manualAvailable;
  const productDisplay = stockDisplay(mode, stockStatus, productQuantity);

  const promotions = resellerDisplay ? [] : await loadActivePromotions(db, product.id);
  const promotionRules = promotions.map((p) => ({
    id: p.id,
    name: p.name.trim(),
    type: p.type.trim(),
    value: moneyStr(p.value),
    min_amount: moneyStr(p.min_amount),
  }));

  const memberPricesRows = resellerDisplay
    ? []
    : await db.all<Record<string, unknown>>(
        'SELECT * FROM member_level_prices WHERE product_id = ? AND deleted_at IS NULL',
        [product.id],
      );
  const memberPrices = memberPricesRows.map((row) => ({
    member_level_id: rowInt(row.member_level_id),
    sku_id: rowInt(row.sku_id),
    price_amount: moneyStr(row.price_amount),
  }));

  const displaySku = activeSkus[0];
  const displayPrice = displaySku ? displaySku.price_amount : product.price_amount;

  let displayPromotion: PromotionRow | null = null;
  let displayPromotionPrice: string | null = null;

  const skuViews: Record<string, unknown>[] = [];
  for (const sku of product.skus) {
    let memberPriceAmount: string | null = null;
    if (!resellerDisplay && opts.memberLevelId && sku.is_active) {
      const mp = await resolveMemberPrice(db, opts.memberLevelId, product.id, sku.id, sku.price_amount);
      if (cmpMoney(mp, sku.price_amount) < 0) memberPriceAmount = mp;
    }
    let promotionPriceAmount: string | null = null;
    if (!resellerDisplay && sku.is_active) {
      let applied: { promotion: PromotionRow | null; price: string } | null = null;
      try {
        applied = applyPromotion(sku.price_amount, 1, promotions);
      } catch (err) {
        if (!(err instanceof ApiError) || err.message !== 'error.promotion_invalid') throw err;
      }
      if (applied && applied.promotion && cmpMoney(applied.price, sku.price_amount) < 0) {
        promotionPriceAmount = applied.price;
        if (displaySku && sku.id === displaySku.id) {
          displayPromotion = applied.promotion;
          displayPromotionPrice = applied.price;
        }
      }
    }
    const skuQuantity = fulfillmentType === 'auto' ? sku.auto_stock_available : sku.manual_stock_total;
    const skuStatus = stockStatusOf(skuQuantity);
    const skuDisp = stockDisplay(mode, skuStatus, skuQuantity);
    skuViews.push({
      id: sku.id,
      sku_code: sku.sku_code,
      spec_values: sku.spec_values,
      price_amount: sku.price_amount,
      manual_stock_total: maskStockInt(mode, sku.manual_stock_total),
      manual_stock_sold: maskSoldCount(mode, sku.manual_stock_sold),
      auto_stock_available: maskStockInt(mode, sku.auto_stock_available),
      upstream_stock: maskStockInt(mode, sku.upstream_stock),
      stock_status: skuStatus,
      stock_display_mode: skuDisp.mode,
      stock_display: skuDisp.display,
      ...(skuDisp.rangeMin !== undefined ? { stock_range_min: skuDisp.rangeMin } : {}),
      ...(skuDisp.rangeMax !== undefined ? { stock_range_max: skuDisp.rangeMax } : {}),
      stock_quantity_hidden: skuDisp.quantityHidden,
      is_sold_out: skuStatus === 'out_of_stock',
      is_active: sku.is_active,
      ...(promotionPriceAmount ? { promotion_price_amount: promotionPriceAmount } : {}),
      ...(memberPriceAmount ? { member_price_amount: memberPriceAmount } : {}),
    });
  }

  const channelIds = decodePaymentChannelIds(product.payment_channel_ids);
  const result: Record<string, unknown> = {
    id: product.id,
    category_id: product.category_id,
    slug: product.slug,
    seo_meta: product.seo_meta,
    title: product.title,
    description: product.description,
    content: product.content,
    price_amount: displayPrice,
    ...(!resellerDisplay && product.wholesale_prices.length
      ? {
          wholesale_prices: product.wholesale_prices
            .filter((t: any) => Number(t?.min_quantity) > 0 && parseMoney(t?.unit_price) > 0n)
            .map((t: any) => ({
              ...(Number(t.sku_id) > 0 ? { sku_id: Number(t.sku_id) } : {}),
              ...(t.sku_code ? { sku_code: String(t.sku_code) } : {}),
              min_quantity: Number(t.min_quantity),
              unit_price: moneyStr(t.unit_price),
            })),
        }
      : {}),
    images: product.images,
    tags: product.tags,
    purchase_type: product.purchase_type,
    min_purchase_quantity: product.min_purchase_quantity,
    max_purchase_quantity: product.max_purchase_quantity,
    stock_display_mode: productDisplay.mode,
    stock_display: productDisplay.display,
    ...(productDisplay.rangeMin !== undefined ? { stock_range_min: productDisplay.rangeMin } : {}),
    ...(productDisplay.rangeMax !== undefined ? { stock_range_max: productDisplay.rangeMax } : {}),
    stock_quantity_hidden: productDisplay.quantityHidden,
    fulfillment_type: fulfillmentType,
    manual_form_schema: product.manual_form_schema,
    manual_stock_available: maskStockInt(mode, manualAvailable),
    auto_stock_available: maskStockInt(mode, autoAvailable),
    stock_status: stockStatus,
    is_sold_out: stockStatus === 'out_of_stock',
    ...(channelIds.length ? { payment_channel_ids: channelIds } : {}),
    category: product.category
      ? categoryPresenter(product.category)
      : { id: 0, parent_id: 0, slug: '', name: {}, sort_order: 0 },
    skus: skuViews,
    ...(promotionRules.length ? { promotion_rules: promotionRules } : {}),
    ...(memberPrices.length ? { member_prices: memberPrices } : {}),
  };
  if (displayPromotion && displayPromotionPrice) {
    result.promotion_id = displayPromotion.id;
    result.promotion_name = displayPromotion.name.trim();
    result.promotion_type = displayPromotion.type.trim();
    result.promotion_price_amount = displayPromotionPrice;
  }
  return result;
}

export function resolveLocalizedJson(
  values: Record<string, unknown> | null | undefined,
  locale: string,
  defaultLocale = 'zh-CN',
): string {
  if (!values || typeof values !== 'object') return '';
  for (const key of [locale, defaultLocale]) {
    const v = values[key];
    if (v !== undefined && v !== null) {
      const text = String(v);
      if (text && text !== '<nil>') return text;
    }
  }
  for (const v of Object.values(values)) {
    if (v !== undefined && v !== null) {
      const text = String(v);
      if (text && text !== '<nil>') return text;
    }
  }
  return '';
}

export function stripHtml(value: string): string {
  const text = String(value ?? '').replace(/<[^>]*>/g, '');
  const lines = text.split('\n');
  const result: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) result.push(trimmed);
  }
  return result.join('\n');
}

export function truncateText(value: string, limit: number): string {
  const runes = Array.from(value);
  if (runes.length <= limit) return value;
  return runes.slice(0, limit).join('') + '...';
}

export interface UserPriceRule {
  fixed: bigint;
  rate: bigint;
}

export type UserPriceBook = Map<string, UserPriceRule>;

export async function loadUserPriceBook(db: Db, userId: number): Promise<UserPriceBook> {
  const book: UserPriceBook = new Map();
  if (!userId) return book;
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM user_product_prices WHERE user_id = ? AND deleted_at IS NULL',
    [userId],
  );
  for (const row of rows) {
    const fixed = parseMoney(row.price_amount);
    const rate = parseMoney(row.discount_rate);
    let rule: UserPriceRule | null = null;
    if (fixed > 0n) rule = { fixed, rate: 0n };
    else if (rate >= 100n && rate < 10000n) rule = { fixed: 0n, rate };
    if (rule) book.set(`${rowInt(row.product_id)}:${rowInt(row.sku_id)}`, rule);
  }
  return book;
}

function userPriceRulePrice(rule: UserPriceRule, base: bigint): bigint | null {
  if (base <= 0n) return null;
  if (rule.fixed > 0n) return rule.fixed < base ? rule.fixed : null;
  if (rule.rate > 0n && rule.rate < 10000n) {
    const price = (base * rule.rate + 5000n) / 10000n;
    if (price > 0n && price < base) return price;
  }
  return null;
}

export async function resolveCatalogPrice(
  db: Db,
  book: UserPriceBook,
  levelId: number,
  productId: number,
  skuId: number,
  basePrice: string,
): Promise<{ price: string; hit: boolean }> {
  const base = parseMoney(basePrice);
  let best = base;
  let hit = false;
  if (levelId > 0) {
    const mp = parseMoney(await resolveMemberPrice(db, levelId, productId, skuId, basePrice));
    if (mp < best) {
      best = mp;
      hit = true;
    }
  }
  let rule: UserPriceRule | undefined;
  if (skuId > 0) rule = book.get(`${productId}:${skuId}`);
  if (!rule) rule = book.get(`${productId}:0`);
  if (rule) {
    const p = userPriceRulePrice(rule, base);
    if (p !== null && p < best) {
      best = p;
      hit = true;
    }
  }
  return { price: formatMoney(best), hit };
}

export async function loadProductsWithRelations(
  db: Db,
  whereSql: string,
  params: unknown[],
  orderSql: string,
  limitSql: string,
  onlyActiveSkus: boolean,
): Promise<ProductRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    `SELECT products.* FROM products WHERE ${whereSql} ORDER BY ${orderSql} ${limitSql}`,
    params,
  );
  if (!rows.length) return [];
  const products = rows.map((r) => mapProduct(r));
  const ids = products.map((p) => p.id);
  const skuMap = await loadSkusForProducts(db, ids, onlyActiveSkus);
  const categoryIds = [...new Set(products.map((p) => p.category_id))];
  const catRows = categoryIds.length
    ? await db.all<Record<string, unknown>>(
        `SELECT * FROM categories WHERE id IN (${categoryIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
        categoryIds,
      )
    : [];
  const catMap = new Map(catRows.map((r) => [rowInt(r.id), mapCategory(r)]));
  for (const p of products) {
    p.skus = skuMap.get(p.id) ?? [];
    p.category = catMap.get(p.category_id);
  }
  return products;
}

export function applyResellerDisplayToProduct(product: ProductRow, display: DisplayPriceResult): ProductRow {
  const skus: SkuRow[] = [];
  for (const sku of product.skus) {
    if (!sku.is_active || display.hiddenSkuIds.has(sku.id)) continue;
    const price = display.skuPrices.get(sku.id);
    skus.push(price !== undefined ? { ...sku, price_amount: formatMoney(price) } : { ...sku });
  }
  return {
    ...product,
    price_amount: formatMoney(display.displayPrice),
    wholesale_prices: [],
    skus,
  };
}

export async function listPublicProducts(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const categoryIdRaw = q(c, 'category_id');
  const search = q(c, 'search').trim();
  const tenant = tenantFromCtx(c);
  const resellerTenant = isResellerTenant(tenant);

  const where: string[] = [
    'products.deleted_at IS NULL',
    'products.is_active = ?',
    'EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.is_active = ? AND c.deleted_at IS NULL)',
  ];
  const params: unknown[] = [true, true];

  if (categoryIdRaw) {
    const catId = Number(categoryIdRaw);
    if (Number.isFinite(catId) && catId > 0) {
      const cat = await c.db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ? AND deleted_at IS NULL', [catId]);
      if (cat && !rowBool(cat.is_active)) {
        where.push('1 = 0');
      } else if (cat && rowInt(cat.parent_id) === 0) {
        const children = await c.db.all<{ id: unknown }>(
          'SELECT id FROM categories WHERE parent_id = ? AND deleted_at IS NULL AND is_active = TRUE',
          [catId],
        );
        const ids = [catId, ...children.map((r) => rowInt(r.id))];
        where.push(`products.category_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      } else {
        where.push('products.category_id = ?');
        params.push(catId);
      }
    }
  }
  if (search) {
    const like = `%${search}%`;
    const cond = localizedLikeCondition(c.db.dialect, ['products.slug'], ['products.title_json', 'products.description_json'], like);
    const skuCond = localizedLikeCondition(c.db.dialect, ['ps.sku_code'], [], like);
    let sql = `((${cond.sql}) OR EXISTS (SELECT 1 FROM product_skus ps WHERE ps.product_id = products.id AND ps.deleted_at IS NULL AND (${skuCond.sql}))`;
    params.push(...cond.params, ...skuCond.params);
    const numeric = Number(search);
    if (Number.isFinite(numeric) && numeric > 0 && Number.isInteger(numeric)) {
      sql += ' OR products.id = ?';
      params.push(numeric);
    }
    sql += ')';
    where.push(sql);
  }

  if (resellerTenant) {
    const hiddenIds = await listHiddenProductIds(c.db, tenant.resellerId!);
    if (hiddenIds.length) {
      where.push(`products.id NOT IN (${hiddenIds.map(() => '?').join(',')})`);
      params.push(...hiddenIds);
    }
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM products WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const products = await loadProductsWithRelations(
    c.db,
    whereSql,
    params,
    'products.sort_order DESC, products.created_at DESC',
    `LIMIT ${pageSize} OFFSET ${offset}`,
    true,
  );
  await applyAutoStockCounts(c.db, products);

  let memberLevelId = 0;
  if (c.user) {
    const u = await c.db.get<Record<string, unknown>>('SELECT member_level_id FROM users WHERE id = ?', [c.user.userId]);
    memberLevelId = rowInt(u?.member_level_id);
  }

  const decorated: Record<string, unknown>[] = [];
  if (resellerTenant) {
    const batch = await loadDisplayPricingBatch(c.db, tenant, products);
    for (const p of products) {
      const display = resolveDisplayPrices(tenant, p, batch);
      if (!display || !display.visible) continue;
      const copy = applyResellerDisplayToProduct(p, display);
      decorated.push(await decorateProduct(c.db, copy, { resellerDisplay: true }));
    }
  } else {
    for (const p of products) decorated.push(await decorateProduct(c.db, p, { memberLevelId }));
  }
  return okPage(c, decorated, buildPagination(page, pageSize, total));
}

export async function getPublicProduct(c: Ctx): Promise<Response> {
  const slug = c.params.slug;
  const tenant = tenantFromCtx(c);
  const resellerTenant = isResellerTenant(tenant);
  const rows = await loadProductsWithRelations(
    c.db,
    'products.deleted_at IS NULL AND products.is_active = ? AND products.slug = ? AND EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.is_active = ? AND c.deleted_at IS NULL)',
    [true, slug, true],
    'products.id DESC',
    'LIMIT 1',
    true,
  );
  if (!rows.length) throw notFound('error.product_not_found');
  const product = rows[0];
  if (resellerTenant) {
    const hiddenIds = await listHiddenProductIds(c.db, tenant.resellerId!);
    if (hiddenIds.includes(product.id)) throw notFound('error.product_not_found');
  }
  await applyAutoStockCounts(c.db, [product]);
  let memberLevelId = 0;
  if (c.user) {
    const u = await c.db.get<Record<string, unknown>>('SELECT member_level_id FROM users WHERE id = ?', [c.user.userId]);
    memberLevelId = rowInt(u?.member_level_id);
  }
  let decorated: Record<string, unknown>;
  if (resellerTenant) {
    const batch = await loadDisplayPricingBatch(c.db, tenant, [product]);
    const display = resolveDisplayPrices(tenant, product, batch);
    if (!display || !display.visible) throw notFound('error.product_not_found');
    const copy = applyResellerDisplayToProduct(product, display);
    decorated = await decorateProduct(c.db, copy, { resellerDisplay: true });
  } else {
    decorated = await decorateProduct(c.db, product, { memberLevelId });
  }
  const posts = await c.db.all<Record<string, unknown>>(
    `SELECT p.* FROM posts p JOIN post_products pp ON pp.post_id = p.id
     WHERE pp.product_id = ? AND p.deleted_at IS NULL AND p.is_published = ? ORDER BY p.published_at DESC LIMIT 6`,
    [product.id, true],
  );
  if (posts.length) {
    decorated.related_posts = posts.map((p) => ({
      id: rowInt(p.id),
      slug: rowString(p.slug),
      type: rowString(p.type),
      title: rowJson(p.title_json, {}),
      summary: rowJson(p.summary_json, {}),
      ...(rowString(p.thumbnail) ? { thumbnail: rowString(p.thumbnail) } : {}),
      published_at: rowTime(p.published_at),
    }));
  }
  return ok(c, decorated);
}

export async function listPublicCategories(c: Ctx): Promise<Response> {
  const cats = await loadActiveCategories(c.db);
  return ok(c, cats.map(categoryPresenter));
}

export function registerPublicCatalogRoutes(router: Router): void {
  router.get('/api/v1/public/categories', listPublicCategories);
  router.get('/api/v1/public/products', listPublicProducts);
  router.get('/api/v1/public/products/:slug', getPublicProduct);
}
