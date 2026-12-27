import { rowBool, rowInt, rowString, type Db } from '../../core/db';
import { ApiError } from '../../core/http';
import { cmpMoney, formatMoney, moneyStr, parseMoney } from '../../core/money';
import { mapProduct, mapSku, type ProductRow, type SkuRow, STOCK_UNLIMITED } from './public';

export const DEFAULT_SKU_CODE = 'DEFAULT';

export async function loadProductById(db: Db, id: number, onlyActiveSkus = false): Promise<ProductRow | null> {
  if (!id) return null;
  const row = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) return null;
  const product = mapProduct(row);
  const skuRows = await db.all<Record<string, unknown>>(
    `SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL${onlyActiveSkus ? ' AND is_active = ?' : ''} ORDER BY sort_order DESC, id ASC`,
    onlyActiveSkus ? [id, true] : [id],
  );
  product.skus = skuRows.map(mapSku);
  return product;
}

export async function loadProductBySlug(db: Db, slug: string): Promise<ProductRow | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE slug = ? AND deleted_at IS NULL', [slug]);
  if (!row) return null;
  const product = mapProduct(row);
  const skuRows = await db.all<Record<string, unknown>>(
    'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
    [product.id],
  );
  product.skus = skuRows.map(mapSku);
  return product;
}

export async function loadSkuById(db: Db, id: number): Promise<SkuRow | null> {
  if (!id) return null;
  const row = await db.get<Record<string, unknown>>('SELECT * FROM product_skus WHERE id = ? AND deleted_at IS NULL', [id]);
  return row ? mapSku(row) : null;
}

export function validatePurchaseQuantity(product: ProductRow, quantity: number): void {
  if (!Number.isFinite(quantity) || quantity <= 0) throw new ApiError(400, 'error.order_item_invalid');
  const min = product.min_purchase_quantity > 0 ? product.min_purchase_quantity : 0;
  const max = product.max_purchase_quantity > 0 ? product.max_purchase_quantity : 0;
  if (min > 0 && quantity < min) throw new ApiError(400, 'error.product_min_purchase_not_met');
  if (max > 0 && quantity > max) throw new ApiError(400, 'error.product_max_purchase_exceeded');
}

export function resolveProductSku(product: ProductRow, rawSkuId: number, skus?: SkuRow[]): SkuRow {
  const list = skus ?? product.skus;
  if (rawSkuId > 0) {
    const sku = list.find((s) => s.id === rawSkuId);
    if (!sku || sku.product_id !== product.id || !sku.is_active) {
      throw new ApiError(400, 'error.order_item_invalid', 200, { sku_error: 'invalid' });
    }
    return sku;
  }
  const active = list.filter((s) => s.is_active);
  if (active.length === 1) return active[0];
  if (active.length === 0) throw new ApiError(400, 'error.order_item_invalid', 200, { sku_error: 'invalid' });
  throw new ApiError(400, 'error.order_item_invalid', 200, { sku_error: 'required' });
}

export function manualSkuAvailable(sku: SkuRow): number {
  if (sku.manual_stock_total === STOCK_UNLIMITED) return Number.MAX_SAFE_INTEGER;
  if (sku.manual_stock_total < 0) return 0;
  return sku.manual_stock_total;
}

export function shouldEnforceManualSkuStock(product: ProductRow, sku: SkuRow): boolean {
  if (sku.manual_stock_total === STOCK_UNLIMITED) return false;
  if (sku.manual_stock_total >= 0) return true;
  if (sku.sku_code.trim().toUpperCase() !== DEFAULT_SKU_CODE) return true;
  const activeCount = product.skus.filter((s) => s.is_active).length;
  return activeCount > 1;
}

export interface WholesaleTier {
  sku_id?: number;
  sku_code?: string;
  min_quantity?: number;
  unit_price?: string | number;
}

function tierPriority(tier: WholesaleTier, skuId: number, skuCode: string): number {
  const tierSkuId = Number(tier.sku_id ?? 0) || 0;
  const tierCode = String(tier.sku_code ?? '').trim().toLowerCase();
  if (tierSkuId <= 0 && !tierCode) return 1;
  const code = skuCode.trim().toLowerCase();
  if (tierSkuId > 0) {
    if (skuId <= 0 || tierSkuId !== skuId) return 0;
    if (tierCode && code && tierCode !== code) return 0;
    return 2;
  }
  if (tierCode && code && tierCode === code) return 2;
  return 0;
}

export function resolveWholesaleUnitPriceForSku(
  product: ProductRow,
  baseUnitPrice: string,
  skuId: number,
  skuCode: string,
  matchQuantity: number,
  quantity: number,
): { unitPrice: string; discount: string; matched: boolean } {
  const base = parseMoney(baseUnitPrice);
  const tiers = (product.wholesale_prices ?? []) as WholesaleTier[];
  if (matchQuantity <= 0 || quantity <= 0 || base <= 0n || !tiers.length) {
    return { unitPrice: moneyStr(baseUnitPrice), discount: '0.00', matched: false };
  }
  const hasSpecific = tiers.some((t) => tierPriority(t, skuId, skuCode) >= 2);
  let best: { price: bigint } | null = null;
  for (const tier of tiers) {
    const minQty = Number(tier.min_quantity ?? 0) || 0;
    const price = parseMoney(tier.unit_price);
    if (minQty <= 0 || price <= 0n) continue;
    const priority = tierPriority(tier, skuId, skuCode);
    if (priority <= 0) continue;
    if (hasSpecific && priority < 2) continue;
    if (!hasSpecific && priority !== 1) continue;
    const matchQty = priority >= 2 ? quantity : matchQuantity;
    if (matchQty < minQty) continue;
    if (!best || price < best.price) best = { price };
  }
  if (!best) return { unitPrice: moneyStr(baseUnitPrice), discount: '0.00', matched: false };
  if (best.price >= base) return { unitPrice: moneyStr(baseUnitPrice), discount: '0.00', matched: false };
  const discount = formatMoney((base - best.price) * BigInt(quantity));
  return { unitPrice: formatMoney(best.price), discount, matched: true };
}

export interface UserPriceRule {
  fixed: bigint;
  rate: bigint;
}

export type UserPriceBook = Map<string, UserPriceRule>;

function userPriceKey(productId: number, skuId: number): string {
  return `${productId}:${skuId}`;
}

export function normalizeUserPriceRule(fixedRaw: unknown, rateRaw: unknown): UserPriceRule | null {
  const fixed = parseMoney(fixedRaw);
  const rate = parseMoney(rateRaw);
  if (fixed > 0n) return { fixed, rate: 0n };
  if (rate >= 100n && rate < 10000n) return { fixed: 0n, rate };
  return null;
}

export function userPriceRulePrice(rule: UserPriceRule, base: bigint): { price: bigint; hit: boolean } {
  if (base <= 0n) return { price: base, hit: false };
  if (rule.fixed > 0n) {
    return rule.fixed < base ? { price: rule.fixed, hit: true } : { price: base, hit: false };
  }
  if (rule.rate > 0n && rule.rate < 10000n) {
    const price = (base * rule.rate + 5000n) / 10000n;
    if (price > 0n && price < base) return { price, hit: true };
  }
  return { price: base, hit: false };
}

export async function loadUserPriceBook(db: Db, userId: number): Promise<UserPriceBook> {
  const book: UserPriceBook = new Map();
  if (!userId) return book;
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM user_product_prices WHERE user_id = ? AND deleted_at IS NULL',
    [userId],
  );
  for (const row of rows) {
    const rule = normalizeUserPriceRule(row.price_amount, row.discount_rate);
    if (!rule) continue;
    book.set(userPriceKey(rowInt(row.product_id), rowInt(row.sku_id)), rule);
  }
  return book;
}

export function resolveUserPrice(
  book: UserPriceBook,
  productId: number,
  skuId: number,
  base: bigint,
): { price: bigint; hit: boolean; fixed: boolean } {
  if (!book.size) return { price: base, hit: false, fixed: false };
  let rule: UserPriceRule | undefined;
  if (skuId > 0) rule = book.get(userPriceKey(productId, skuId));
  if (!rule) rule = book.get(userPriceKey(productId, 0));
  if (!rule) return { price: base, hit: false, fixed: false };
  const res = userPriceRulePrice(rule, base);
  return { price: res.price, hit: res.hit, fixed: rule.fixed > 0n };
}

export function isProductActive(product: ProductRow): boolean {
  return rowBool(product.is_active);
}

export function productFulfillmentType(product: ProductRow): string {
  const ft = (product.fulfillment_type || '').trim();
  return ft || 'manual';
}

export function firstProductImage(images: string[]): string {
  for (const raw of images) {
    const img = String(raw ?? '').trim();
    if (img) return img;
  }
  return '';
}

export function rowId(row: Record<string, unknown>): number {
  return rowInt(row.id);
}

export function rowText(row: Record<string, unknown>, key: string): string {
  return rowString(row[key]);
}
