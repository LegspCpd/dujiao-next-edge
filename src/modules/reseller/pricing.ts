import { rowInt, type Db } from '../../core/db';
import { ApiError } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import {
  PROFILE_STATUS,
  ResellerError,
  toProductSetting,
  type ResellerProductSettingRow,
  type ResellerProfileRow,
} from './common';
import { getProfileByID } from './management';
import { resolveUnitAmount, validateUnitAmount, type PricingRule } from './productsettings';
import { isResellerTenant, snapshotDomain, type TenantContext } from './tenant';

export const PROFIT_BLOCK_OWNER = 'self_dealing_owner';
export const PROFIT_BLOCK_RELATED_ACCOUNT = 'self_dealing_related_account';

export interface ResellerPricingItem {
  productId: number;
  skuId: number;
  quantity: number;
  childOrderId: number;
  baseUnitAmount: bigint;
  resellerUnitAmount: bigint;
  baseTotalAmount: bigint;
  resellerTotalAmount: bigint;
  profitAmount: bigint;
  pricingMode: string;
  ruleSource: string;
  settingId: number | null;
  orderId: number;
  orderItemId: number;
}

export interface ResellerPricingContext {
  resellerId: number;
  domain: string;
  currency: string;
  resellerUserId: number;
  buyerUserId: number;
  baseAmount: bigint;
  resellerAmount: bigint;
  profitAmount: bigint;
  effectiveProfit: bigint;
  profitEligible: boolean;
  profitBlockReason: string;
  items: ResellerPricingItem[];
  pricingSnapshot: Record<string, unknown>;
  riskSnapshot: Record<string, unknown>;
}

export interface ResellerPricingPlan {
  product: { id: number };
  sku: { id: number; price_amount: string; cost_price_amount: string };
  item: {
    quantity: number;
    originalUnitPrice: bigint;
    unitPrice: bigint;
    originalTotalPrice: bigint;
    totalPrice: bigint;
    couponDiscount: bigint;
    memberDiscount: bigint;
    promotionDiscount: bigint;
    wholesaleDiscount: bigint;
    promotionId: number | null;
  };
  totalAmount: bigint;
  memberDiscount: bigint;
  promotionDiscount: bigint;
  wholesaleDiscount: bigint;
  couponDiscount: bigint;
}

export interface ResellerPricingBuildResult {
  plans: ResellerPricingPlan[];
  originalAmount: bigint;
  memberDiscountAmount: bigint;
  promotionDiscountAmount: bigint;
  wholesaleDiscountAmount: bigint;
  discountAmount: bigint;
  totalAmount: bigint;
  currency: string;
  orderPromotionId: number | null;
  memberLevelId: number | null;
  appliedCoupon: unknown | null;
}

function pricingApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof ResellerError) {
    switch (err.code) {
      case 'price_below_base':
      case 'pricing_mode_invalid':
        return new ApiError(400, 'error.reseller_price_invalid');
      case 'markup_exceeded':
        return new ApiError(400, 'error.reseller_markup_exceeded');
      case 'product_sku_invalid':
        return new ApiError(400, 'error.order_item_invalid');
      default:
        return new ApiError(400, 'error.reseller_product_not_listed');
    }
  }
  return new ApiError(400, 'error.reseller_product_not_listed');
}

export interface SettingIndexes {
  byProduct: Map<number, ResellerProductSettingRow>;
  bySku: Map<string, ResellerProductSettingRow>;
}

export function buildSettingIndexes(settings: ResellerProductSettingRow[]): SettingIndexes {
  const byProduct = new Map<number, ResellerProductSettingRow>();
  const bySku = new Map<string, ResellerProductSettingRow>();
  for (const setting of settings) {
    if (!setting.product_id) continue;
    if (setting.sku_id === 0) {
      byProduct.set(setting.product_id, setting);
    } else {
      bySku.set(`${setting.product_id}:${setting.sku_id}`, setting);
    }
  }
  return { byProduct, bySku };
}

export async function listProductSettingsForPricing(
  db: Db,
  resellerId: number,
  productIds: number[],
  skuIds: number[],
): Promise<ResellerProductSettingRow[]> {
  const pids = [...new Set(productIds.filter((id) => id > 0))].sort((a, b) => a - b);
  const sids = [...new Set(skuIds.filter((id) => id > 0))].sort((a, b) => a - b);
  if (!resellerId || !pids.length) return [];
  const params: unknown[] = [resellerId, ...pids];
  let skuClause = 'sku_id = 0';
  if (sids.length) {
    skuClause = `(sku_id = 0 OR sku_id IN (${sids.map(() => '?').join(', ')}))`;
    params.push(...sids);
  }
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM reseller_product_settings
      WHERE reseller_id = ? AND product_id IN (${pids.map(() => '?').join(', ')}) AND deleted_at IS NULL
        AND ${skuClause}
      ORDER BY product_id ASC, sku_id ASC, id ASC`,
    params,
  );
  return rows.map(toProductSetting);
}

export async function isActiveRelatedAccount(db: Db, resellerId: number, userId: number): Promise<boolean> {
  if (!resellerId || !userId) return false;
  const row = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total FROM reseller_related_accounts
      WHERE reseller_id = ? AND user_id = ? AND status = 'active' AND deleted_at IS NULL`,
    [resellerId, userId],
  );
  return rowInt(row?.total) > 0;
}

async function loadActiveProfile(db: Db, resellerId: number): Promise<ResellerProfileRow> {
  const profile = await getProfileByID(db, resellerId);
  if (!profile || profile.status !== PROFILE_STATUS.active) {
    throw new ApiError(400, 'error.reseller_product_not_listed');
  }
  return profile;
}

export function buildPricingSnapshotJSON(ctx: ResellerPricingContext): Record<string, unknown> {
  return {
    currency: ctx.currency,
    base_amount: formatMoney(ctx.baseAmount),
    reseller_amount: formatMoney(ctx.resellerAmount),
    profit_amount: formatMoney(ctx.profitAmount),
    items: ctx.items.map((item) => ({
      product_id: item.productId,
      sku_id: item.skuId,
      quantity: item.quantity,
      child_order_id: item.childOrderId,
      base_unit_amount: formatMoney(item.baseUnitAmount),
      reseller_unit_amount: formatMoney(item.resellerUnitAmount),
      base_total_amount: formatMoney(item.baseTotalAmount),
      reseller_total_amount: formatMoney(item.resellerTotalAmount),
      profit_amount: formatMoney(item.profitAmount),
      pricing_mode: item.pricingMode,
      rule_source: item.ruleSource,
      order_id: item.orderId,
      order_item_id: item.orderItemId,
      setting_id: item.settingId,
    })),
  };
}

export function bindCreatedOrderItem(
  ctx: ResellerPricingContext,
  index: number,
  childOrderId: number,
  orderItemId: number,
): void {
  if (index < 0 || index >= ctx.items.length) return;
  ctx.items[index].childOrderId = childOrderId;
  ctx.items[index].orderId = childOrderId;
  ctx.items[index].orderItemId = orderItemId;
  ctx.pricingSnapshot = buildPricingSnapshotJSON(ctx);
}

export function buildOrderSnapshotRow(ctx: ResellerPricingContext, orderId: number, now: string) {
  for (const item of ctx.items) {
    if (!item.orderId) item.orderId = item.childOrderId;
  }
  ctx.pricingSnapshot = buildPricingSnapshotJSON(ctx);
  return {
    orderId,
    resellerId: ctx.resellerId,
    domain: ctx.domain,
    currency: ctx.currency,
    resellerUserId: ctx.resellerUserId,
    buyerUserId: ctx.buyerUserId,
    baseAmount: formatMoney(ctx.baseAmount),
    resellerAmount: formatMoney(ctx.resellerAmount),
    profitAmount: formatMoney(ctx.profitAmount),
    profitEligible: ctx.profitEligible,
    profitBlockReason: ctx.profitBlockReason,
    pricingSnapshotJson: ctx.pricingSnapshot,
    riskSnapshotJson: ctx.riskSnapshot,
    createdAt: now,
    updatedAt: now,
  };
}

export async function applyResellerPricingToOrderBuildResult<T extends ResellerPricingBuildResult>(
  db: Db,
  tenant: TenantContext | undefined | null,
  buyerUserId: number,
  result: T,
): Promise<ResellerPricingContext | null> {
  if (!isResellerTenant(tenant)) return null;
  const resellerId = tenant!.resellerId!;
  const profile = await loadActiveProfile(db, resellerId);
  const productIds: number[] = [];
  const skuIds: number[] = [];
  for (const plan of result.plans) {
    if (!plan || !plan.product || !plan.sku) throw new ApiError(400, 'error.order_item_invalid');
    productIds.push(plan.product.id);
    skuIds.push(plan.sku.id);
  }
  const settings = await listProductSettingsForPricing(db, resellerId, productIds, skuIds);
  const { byProduct, bySku } = buildSettingIndexes(settings);

  const ctx: ResellerPricingContext = {
    resellerId,
    domain: snapshotDomain(tenant!),
    currency: result.currency,
    resellerUserId: profile.user_id,
    buyerUserId,
    baseAmount: 0n,
    resellerAmount: 0n,
    profitAmount: 0n,
    effectiveProfit: 0n,
    profitEligible: true,
    profitBlockReason: '',
    items: [],
    pricingSnapshot: {},
    riskSnapshot: {},
  };

  for (const plan of result.plans) {
    const productSetting = byProduct.get(plan.product.id) ?? null;
    const skuSetting = bySku.get(`${plan.product.id}:${plan.sku.id}`) ?? null;
    if (productSetting && !productSetting.is_listed) throw new ApiError(400, 'error.reseller_product_not_listed');
    if (skuSetting && !skuSetting.is_listed) throw new ApiError(400, 'error.reseller_product_not_listed');

    const baseUnit = parseMoney(plan.sku.price_amount);
    let resolved: { price: bigint; rule: PricingRule };
    try {
      resolved = resolveUnitAmount(profile, productSetting, skuSetting, baseUnit);
      validateUnitAmount(profile, plan.sku, baseUnit, resolved.price);
    } catch (err) {
      throw pricingApiError(err);
    }
    const resellerUnit = resolved.price;
    const rule = resolved.rule;
    const quantity = BigInt(plan.item.quantity ?? 0);
    const baseTotal = baseUnit * quantity;
    const resellerTotal = resellerUnit * quantity;
    const profit = resellerTotal - baseTotal;

    plan.totalAmount = resellerTotal;
    plan.couponDiscount = 0n;
    plan.memberDiscount = 0n;
    plan.promotionDiscount = 0n;
    plan.wholesaleDiscount = 0n;
    plan.item.originalUnitPrice = resellerUnit;
    plan.item.unitPrice = resellerUnit;
    plan.item.originalTotalPrice = resellerTotal;
    plan.item.totalPrice = resellerTotal;
    plan.item.memberDiscount = 0n;
    plan.item.couponDiscount = 0n;
    plan.item.promotionDiscount = 0n;
    plan.item.wholesaleDiscount = 0n;
    plan.item.promotionId = null;

    ctx.baseAmount += baseTotal;
    ctx.resellerAmount += resellerTotal;
    ctx.profitAmount += profit;
    ctx.items.push({
      productId: plan.product.id,
      skuId: plan.sku.id,
      quantity: plan.item.quantity ?? 0,
      childOrderId: 0,
      baseUnitAmount: baseUnit,
      resellerUnitAmount: resellerUnit,
      baseTotalAmount: baseTotal,
      resellerTotalAmount: resellerTotal,
      profitAmount: profit,
      pricingMode: rule.mode,
      ruleSource: rule.source,
      settingId: rule.settingId,
      orderId: 0,
      orderItemId: 0,
    });
  }

  let originalAmount = 0n;
  let totalAmount = 0n;
  for (const plan of result.plans) {
    originalAmount += plan.totalAmount;
    totalAmount += plan.totalAmount - plan.couponDiscount;
  }
  result.originalAmount = originalAmount;
  result.totalAmount = totalAmount;
  result.discountAmount = 0n;
  result.memberDiscountAmount = 0n;
  result.promotionDiscountAmount = 0n;
  result.wholesaleDiscountAmount = 0n;
  result.appliedCoupon = null;
  result.orderPromotionId = null;
  result.memberLevelId = null;

  let ownerMatch = false;
  let relatedMatch = false;
  if (buyerUserId > 0 && buyerUserId === profile.user_id) {
    ownerMatch = true;
    ctx.profitEligible = false;
    ctx.profitBlockReason = PROFIT_BLOCK_OWNER;
  } else if (buyerUserId > 0) {
    relatedMatch = await isActiveRelatedAccount(db, resellerId, buyerUserId);
    if (relatedMatch) {
      ctx.profitEligible = false;
      ctx.profitBlockReason = PROFIT_BLOCK_RELATED_ACCOUNT;
    }
  }
  ctx.effectiveProfit = ctx.profitEligible ? ctx.profitAmount : 0n;
  ctx.pricingSnapshot = buildPricingSnapshotJSON(ctx);
  ctx.riskSnapshot = {
    buyer_user_id: ctx.buyerUserId,
    reseller_user_id: ctx.resellerUserId,
    profit_eligible: ctx.profitEligible,
    profit_block_reason: ctx.profitBlockReason,
    guest_buyer: ctx.buyerUserId === 0,
    self_dealing_deferred: 'same_contact_and_risk_detected_account_linking',
    self_dealing: {
      owner_match: ownerMatch,
      related_account_match: relatedMatch,
    },
  };
  return ctx;
}

// ---------- display pricing (public catalog) ----------

export interface DisplayPricingBatch {
  tenant: TenantContext;
  profile: ResellerProfileRow;
  settingsByProduct: Map<number, ResellerProductSettingRow[]>;
}

export interface DisplayPriceResult {
  visible: boolean;
  productId: number;
  displaySkuId: number;
  displayPrice: bigint;
  skuPrices: Map<number, bigint>;
  hiddenSkuIds: Set<number>;
}

export async function loadDisplayPricingBatch(
  db: Db,
  tenant: TenantContext | undefined | null,
  products: Array<{ id: number; skus: Array<{ id: number }> }>,
): Promise<DisplayPricingBatch | null> {
  if (!isResellerTenant(tenant)) return null;
  const resellerId = tenant!.resellerId!;
  const profile = await loadActiveProfile(db, resellerId);
  const productIds: number[] = [];
  const skuIds: number[] = [];
  for (const product of products) {
    if (product.id > 0) productIds.push(product.id);
    for (const sku of product.skus) if (sku.id > 0) skuIds.push(sku.id);
  }
  const settings = await listProductSettingsForPricing(db, resellerId, productIds, skuIds);
  const settingsByProduct = new Map<number, ResellerProductSettingRow[]>();
  for (const setting of settings) {
    const list = settingsByProduct.get(setting.product_id) ?? [];
    list.push(setting);
    settingsByProduct.set(setting.product_id, list);
  }
  return { tenant: tenant!, profile, settingsByProduct };
}

export function resolveDisplayPrices(
  tenant: TenantContext | undefined | null,
  product: {
    id: number;
    price_amount: string;
    skus: Array<{ id: number; is_active: boolean; price_amount: string; cost_price_amount: string }>;
  },
  batch: DisplayPricingBatch | null,
): DisplayPriceResult | null {
  if (!isResellerTenant(tenant)) return null;
  if (!batch) throw new ApiError(400, 'error.reseller_product_not_listed');
  const { byProduct, bySku } = buildSettingIndexes(batch.settingsByProduct.get(product.id) ?? []);
  const productSetting = byProduct.get(product.id) ?? null;
  if (productSetting && !productSetting.is_listed) {
    return { visible: false, productId: product.id, displaySkuId: 0, displayPrice: 0n, skuPrices: new Map(), hiddenSkuIds: new Set() };
  }
  const result: DisplayPriceResult = {
    visible: false,
    productId: product.id,
    displaySkuId: 0,
    displayPrice: 0n,
    skuPrices: new Map(),
    hiddenSkuIds: new Set(),
  };
  for (const sku of product.skus) {
    if (!sku.is_active) continue;
    const skuSetting = bySku.get(`${product.id}:${sku.id}`) ?? null;
    if (skuSetting && !skuSetting.is_listed) {
      result.hiddenSkuIds.add(sku.id);
      continue;
    }
    const baseUnit = parseMoney(sku.price_amount);
    try {
      const { price } = resolveUnitAmount(batch.profile, productSetting, skuSetting, baseUnit);
      validateUnitAmount(batch.profile, sku, baseUnit, price);
      result.skuPrices.set(sku.id, price);
      if (!result.visible) {
        result.visible = true;
        result.displaySkuId = sku.id;
        result.displayPrice = price;
      }
    } catch (err) {
      if (!(err instanceof ResellerError)) throw err;
      result.hiddenSkuIds.add(sku.id);
    }
  }
  if (product.skus.length === 0) {
    const baseUnit = parseMoney(product.price_amount);
    try {
      const { price } = resolveUnitAmount(batch.profile, productSetting, null, baseUnit);
      result.visible = true;
      result.displayPrice = price;
    } catch (err) {
      if (!(err instanceof ResellerError)) throw err;
      return { visible: false, productId: product.id, displaySkuId: 0, displayPrice: 0n, skuPrices: new Map(), hiddenSkuIds: new Set() };
    }
  }
  return result;
}

export async function listHiddenProductIds(db: Db, resellerId: number): Promise<number[]> {
  if (!resellerId) return [];
  const hidden = new Set<number>();
  const productHidden = await db.all<Record<string, unknown>>(
    `SELECT product_id FROM reseller_product_settings
      WHERE reseller_id = ? AND sku_id = 0 AND is_listed = ? AND deleted_at IS NULL`,
    [resellerId, false],
  );
  for (const row of productHidden) {
    const id = rowInt(row.product_id);
    if (id) hidden.add(id);
  }
  const skuHidden = await db.all<Record<string, unknown>>(
    `SELECT product_skus.product_id AS product_id
       FROM product_skus
       JOIN reseller_product_settings rps
         ON rps.product_id = product_skus.product_id AND rps.sku_id = product_skus.id
        AND rps.reseller_id = ? AND rps.is_listed = ? AND rps.deleted_at IS NULL
      WHERE product_skus.is_active = ? AND product_skus.deleted_at IS NULL
      GROUP BY product_skus.product_id
     HAVING COUNT(product_skus.id) = (
       SELECT COUNT(1) FROM product_skus ps2
        WHERE ps2.product_id = product_skus.product_id AND ps2.is_active = ? AND ps2.deleted_at IS NULL
     )`,
    [resellerId, false, true, true],
  );
  for (const row of skuHidden) {
    const id = rowInt(row.product_id);
    if (id) hidden.add(id);
  }
  return [...hidden];
}
