import type { Cache } from '../../core/cache';
import { hmacSha256Hex } from '../../core/crypto';
import {
  isTxGuardError,
  jsonParam,
  rowBool,
  rowInt,
  rowIntOrNull,
  rowJson,
  rowJsonOrNull,
  rowString,
  rowStringOrNull,
  rowTime,
  type Db,
  type Tx,
} from '../../core/db';
import { ApiError, type Ctx } from '../../core/http';
import { isValidEmailAddress } from '../../core/mailer';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import { serverConfig } from '../../core/runtime';
import { getOrderConfig, getSiteConfig, getWalletConfig } from '../../core/settings';
import { handleOrderCanceled, resolveOrderAffiliateSnapshot } from '../affiliate/service';
import {
  checkOrderAllowed,
  checkPendingOrderAllowed,
  defaultOrderRiskControlConfig,
  normalizeRiskIp,
  type RiskCheckResult,
} from '../orderrisk/service';
import {
  applyPromotion,
  decodePaymentChannelIds,
  loadActivePromotions,
  resolveMemberPrice,
  type ProductRow,
  type SkuRow,
} from '../catalog/public';
import {
  firstProductImage,
  loadProductById,
  loadUserPriceBook,
  manualSkuAvailable,
  productFulfillmentType,
  resolveProductSku,
  resolveUserPrice,
  resolveWholesaleUnitPriceForSku,
  shouldEnforceManualSkuStock,
  validatePurchaseQuantity,
  type UserPriceBook,
} from '../catalog/repo';
import {
  applyCoupon,
  applyCouponDiscountToItems,
  couponDiscountTotal,
  type CouponRow,
} from './coupon';
import { validateAndNormalizeManualForm } from './manualform';
import {
  applyResellerPricingToOrderBuildResult,
  bindCreatedOrderItem,
  buildOrderSnapshotRow,
  type ResellerPricingContext,
} from '../reseller/pricing';
import { isResellerTenant, type TenantContext } from '../reseller/tenant';
import { releaseOrderWalletBalanceInTx } from '../wallet/helpers';
import { ensureUpstreamStockForOrder } from '../catalog/mapping/service';

export const ORDER_STATUS = {
  pendingPayment: 'pending_payment',
  paid: 'paid',
  fulfilling: 'fulfilling',
  partiallyDelivered: 'partially_delivered',
  partiallyRefunded: 'partially_refunded',
  delivered: 'delivered',
  completed: 'completed',
  canceled: 'canceled',
  refunded: 'refunded',
} as const;

export interface OrderRow {
  id: number;
  order_no: string;
  parent_id: number | null;
  user_id: number;
  guest_email: string;
  guest_password: string;
  guest_locale: string;
  status: string;
  currency: string;
  original_amount: string;
  discount_amount: string;
  member_discount_amount: string;
  promotion_discount_amount: string;
  wholesale_discount_amount: string;
  total_amount: string;
  wallet_paid_amount: string;
  online_paid_amount: string;
  refunded_amount: string;
  member_level_id: number | null;
  coupon_id: number | null;
  promotion_id: number | null;
  affiliate_profile_id: number | null;
  affiliate_code: string;
  reseller_id: number | null;
  reseller_domain: string;
  reseller_profit_amount: string;
  client_ip: string;
  risk_ip: string;
  expires_at: string | null;
  paid_at: string | null;
  canceled_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface OrderItemRow {
  id: number;
  order_id: number;
  product_id: number;
  sku_id: number;
  title_json: Record<string, unknown>;
  sku_snapshot_json: Record<string, unknown>;
  tags: string[];
  original_unit_price: string;
  unit_price: string;
  cost_price: string;
  quantity: number;
  original_total_price: string;
  total_price: string;
  coupon_discount: string;
  member_discount: string;
  promotion_discount: string;
  wholesale_discount: string;
  promotion_id: number | null;
  fulfillment_type: string;
  manual_form_schema_snapshot_json: Record<string, unknown>;
  manual_form_submission_json: Record<string, unknown>;
  instructions_json: Record<string, unknown>;
  created_at: string | null;
  updated_at: string | null;
}

export interface FulfillmentRow {
  id: number;
  order_id: number;
  type: string;
  status: string;
  payload: string;
  logistics_json: Record<string, unknown> | null;
  delivered_by: number | null;
  delivered_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface OrderEntity extends OrderRow {
  items: OrderItemRow[];
  children: OrderEntity[];
  fulfillment: FulfillmentRow | null;
}

export function mapOrderRow(row: Record<string, unknown>): OrderRow {
  return {
    id: rowInt(row.id),
    order_no: rowString(row.order_no),
    parent_id: rowIntOrNull(row.parent_id),
    user_id: rowInt(row.user_id),
    guest_email: rowString(row.guest_email),
    guest_password: rowString(row.guest_password),
    guest_locale: rowString(row.guest_locale),
    status: rowString(row.status),
    currency: rowString(row.currency),
    original_amount: moneyStr(row.original_amount),
    discount_amount: moneyStr(row.discount_amount),
    member_discount_amount: moneyStr(row.member_discount_amount),
    promotion_discount_amount: moneyStr(row.promotion_discount_amount),
    wholesale_discount_amount: moneyStr(row.wholesale_discount_amount),
    total_amount: moneyStr(row.total_amount),
    wallet_paid_amount: moneyStr(row.wallet_paid_amount),
    online_paid_amount: moneyStr(row.online_paid_amount),
    refunded_amount: moneyStr(row.refunded_amount),
    member_level_id: rowIntOrNull(row.member_level_id),
    coupon_id: rowIntOrNull(row.coupon_id),
    promotion_id: rowIntOrNull(row.promotion_id),
    affiliate_profile_id: rowIntOrNull(row.affiliate_profile_id),
    affiliate_code: rowString(row.affiliate_code),
    reseller_id: rowIntOrNull(row.reseller_id),
    reseller_domain: rowString(row.reseller_domain),
    reseller_profit_amount: moneyStr(row.reseller_profit_amount),
    client_ip: rowString(row.client_ip),
    risk_ip: rowString(row.risk_ip),
    expires_at: rowTime(row.expires_at),
    paid_at: rowTime(row.paid_at),
    canceled_at: rowTime(row.canceled_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function mapOrderItemRow(row: Record<string, unknown>): OrderItemRow {
  const tags = rowJson<unknown>(row.tags, []);
  return {
    id: rowInt(row.id),
    order_id: rowInt(row.order_id),
    product_id: rowInt(row.product_id),
    sku_id: rowInt(row.sku_id),
    title_json: rowJson<Record<string, unknown>>(row.title_json, {}),
    sku_snapshot_json: rowJson<Record<string, unknown>>(row.sku_snapshot_json, {}),
    tags: Array.isArray(tags) ? tags.map(String) : [],
    original_unit_price: moneyStr(row.original_unit_price),
    unit_price: moneyStr(row.unit_price),
    cost_price: moneyStr(row.cost_price),
    quantity: rowInt(row.quantity),
    original_total_price: moneyStr(row.original_total_price),
    total_price: moneyStr(row.total_price),
    coupon_discount: moneyStr(row.coupon_discount),
    member_discount: moneyStr(row.member_discount),
    promotion_discount: moneyStr(row.promotion_discount),
    wholesale_discount: moneyStr(row.wholesale_discount),
    promotion_id: rowIntOrNull(row.promotion_id),
    fulfillment_type: rowString(row.fulfillment_type),
    manual_form_schema_snapshot_json: rowJson<Record<string, unknown>>(row.manual_form_schema_snapshot_json, {}),
    manual_form_submission_json: rowJson<Record<string, unknown>>(row.manual_form_submission_json, {}),
    instructions_json: rowJson<Record<string, unknown>>(row.instructions_json, {}),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function mapFulfillmentRow(row: Record<string, unknown>): FulfillmentRow {
  return {
    id: rowInt(row.id),
    order_id: rowInt(row.order_id),
    type: rowString(row.type),
    status: rowString(row.status),
    payload: rowString(row.payload),
    logistics_json: rowJsonOrNull<Record<string, unknown>>(row.logistics_json),
    delivered_by: rowIntOrNull(row.delivered_by),
    delivered_at: rowTime(row.delivered_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

async function loadItemsForOrder(db: Db, orderId: number): Promise<OrderItemRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM order_items WHERE order_id = ? AND deleted_at IS NULL ORDER BY id ASC',
    [orderId],
  );
  return rows.map(mapOrderItemRow);
}

async function loadFulfillmentForOrder(db: Db, orderId: number): Promise<FulfillmentRow | null> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM fulfillments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
    [orderId],
  );
  return row ? mapFulfillmentRow(row) : null;
}

export async function attachOrderRelations(db: Db, order: OrderEntity): Promise<OrderEntity> {
  order.items = await loadItemsForOrder(db, order.id);
  order.fulfillment = await loadFulfillmentForOrder(db, order.id);
  const childRows = await db.all<Record<string, unknown>>(
    'SELECT * FROM orders WHERE parent_id = ? AND deleted_at IS NULL ORDER BY id ASC',
    [order.id],
  );
  order.children = [];
  for (const childRow of childRows) {
    const child = mapOrderRow(childRow) as OrderEntity;
    child.items = await loadItemsForOrder(db, child.id);
    child.fulfillment = await loadFulfillmentForOrder(db, child.id);
    child.children = [];
    order.children.push(child);
  }
  fillItemsFromChildren(order);
  return order;
}

export function fillItemsFromChildren(order: OrderEntity): void {
  if (order.items.length > 0 || order.children.length === 0) return;
  const items: OrderItemRow[] = [];
  for (const child of order.children) {
    for (const item of child.items) items.push({ ...item, order_id: order.id });
  }
  order.items = items;
}

export async function getOrderById(db: Db, id: number): Promise<OrderEntity | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) return null;
  return attachOrderRelations(db, mapOrderRow(row) as OrderEntity);
}

export async function getOrderByOrderNo(db: Db, orderNo: string): Promise<OrderEntity | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM orders WHERE order_no = ? AND deleted_at IS NULL', [orderNo]);
  if (!row) return null;
  return attachOrderRelations(db, mapOrderRow(row) as OrderEntity);
}

// ---------- Guest credentials ----------

export function guestCredentialSecret(env: Record<string, unknown>): string {
  const cfg = serverConfig(env as any);
  return cfg.appSecretKey || cfg.jwtSecret || 'dujiao-next-edge';
}

export async function hashGuestCredential(secret: string, email: string, password: string): Promise<string> {
  const msg = `${email.trim().toLowerCase()}\u0000${password}`;
  return 'hmac-sha256:' + (await hmacSha256Hex(secret, msg));
}

// ---------- Order number ----------

function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0');
}

export function generateOrderNo(): string {
  const d = new Date();
  const ts = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  let rand = '';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  for (let i = 0; i < 6; i++) rand += String(bytes[i] % 10);
  return `DJ${ts}${rand}`;
}

export function buildChildOrderNo(parentOrderNo: string, seq: number): string {
  if (seq <= 0) return parentOrderNo;
  return `${parentOrderNo}-${pad(seq)}`;
}

// ---------- Pricing / build ----------

export interface OrderCreateItem {
  productId: number;
  skuId: number;
  quantity: number;
}

export interface BuildOrderParams {
  userId: number;
  isGuest: boolean;
  guestEmail?: string;
  guestPassword?: string;
  guestLocale?: string;
  items: OrderCreateItem[];
  couponCode?: string;
  clientIp?: string;
  manualFormData?: Record<string, unknown>;
  skipManualFormCheck?: boolean;
  affiliateCode?: string;
  affiliateVisitorKey?: string;
  tenant?: TenantContext;
  cache?: Cache;
  ctx?: Ctx;
  skipRiskControl?: boolean;
  skipIpRiskControl?: boolean;
}

interface OrderItemDraft {
  productId: number;
  skuId: number;
  titleJson: Record<string, unknown>;
  skuSnapshotJson: Record<string, unknown>;
  tags: string[];
  originalUnitPrice: bigint;
  unitPrice: bigint;
  costPrice: bigint;
  quantity: number;
  originalTotalPrice: bigint;
  totalPrice: bigint;
  couponDiscount: bigint;
  memberDiscount: bigint;
  promotionDiscount: bigint;
  wholesaleDiscount: bigint;
  promotionId: number | null;
  fulfillmentType: string;
  manualFormSchemaSnapshot: Record<string, unknown>;
  manualFormSubmission: Record<string, unknown>;
  instructionsJson: Record<string, unknown>;
}

interface ChildOrderPlan {
  product: ProductRow;
  sku: SkuRow;
  item: OrderItemDraft;
  totalAmount: bigint;
  memberDiscount: bigint;
  promotionDiscount: bigint;
  wholesaleDiscount: bigint;
  couponDiscount: bigint;
  currency: string;
}

export interface OrderBuildResult {
  plans: ChildOrderPlan[];
  originalAmount: bigint;
  memberDiscountAmount: bigint;
  promotionDiscountAmount: bigint;
  wholesaleDiscountAmount: bigint;
  discountAmount: bigint;
  totalAmount: bigint;
  currency: string;
  orderPromotionId: number | null;
  memberLevelId: number | null;
  appliedCoupon: CouponRow | null;
  resellerPricing?: ResellerPricingContext | null;
}

function mergeItems(items: OrderCreateItem[]): OrderCreateItem[] {
  if (!items.length) throw new ApiError(400, 'error.order_item_invalid');
  const merged: OrderCreateItem[] = [];
  const index = new Map<string, number>();
  for (const item of items) {
    const productId = Number(item.productId ?? 0) || 0;
    const skuId = Number(item.skuId ?? 0) || 0;
    const quantity = Number(item.quantity ?? 0) || 0;
    if (!productId || quantity <= 0) throw new ApiError(400, 'error.order_item_invalid');
    const key = `${productId}:${skuId}`;
    const existing = index.get(key);
    if (existing !== undefined) {
      merged[existing].quantity += quantity;
      continue;
    }
    index.set(key, merged.length);
    merged.push({ productId, skuId, quantity });
  }
  return merged;
}

function resolveManualFormSubmission(
  manualFormData: Record<string, unknown> | undefined,
  productId: number,
  skuId: number,
): Record<string, unknown> {
  if (!manualFormData || typeof manualFormData !== 'object') return {};
  const itemKey = `${productId}:${skuId}`;
  const direct = manualFormData[itemKey];
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct as Record<string, unknown>;
  const legacy = manualFormData[String(productId)];
  if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) return legacy as Record<string, unknown>;
  return {};
}

export async function buildOrderResult(db: Db, input: BuildOrderParams): Promise<OrderBuildResult> {
  if (!input.items.length) throw new ApiError(400, 'error.order_item_invalid');
  if (input.isGuest && !input.guestEmail) throw new ApiError(400, 'error.guest_email_required');
  if (input.isGuest) validateGuestPassword(input.guestPassword);
  const merged = mergeItems(input.items);
  const resellerOrder = isResellerTenant(input.tenant);
  if (resellerOrder && (input.couponCode || '').trim() !== '') {
    throw new ApiError(400, 'error.reseller_coupon_not_allowed');
  }

  const site = await getSiteConfig(db);
  const currency = site.currency || 'CNY';

  let memberLevelId = 0;
  if (!resellerOrder && !input.isGuest && input.userId > 0) {
    const user = await db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [input.userId]);
    if (user && rowInt(user.member_level_id) > 0) memberLevelId = rowInt(user.member_level_id);
  }
  const userPriceBook: UserPriceBook = !resellerOrder && !input.isGuest && input.userId > 0 ? await loadUserPriceBook(db, input.userId) : new Map();

  const productQuantityTotals = new Map<number, number>();
  for (const item of merged) {
    productQuantityTotals.set(item.productId, (productQuantityTotals.get(item.productId) ?? 0) + item.quantity);
  }

  const plans: ChildOrderPlan[] = [];
  let originalAmount = 0n;
  let memberDiscountAmount = 0n;
  let promotionDiscountAmount = 0n;
  let wholesaleDiscountAmount = 0n;
  let promotionIdValue = 0;
  let promotionSeen = false;
  let promotionSame = true;
  let noPromotionSeen = false;

  for (const item of merged) {
    const product = await loadProductById(db, item.productId);
    if (!product || !product.is_active) throw new ApiError(400, 'error.product_not_available');
    validatePurchaseQuantity(product, item.quantity);
    const purchaseType = (product.purchase_type || 'member').trim() || 'member';
    if (input.isGuest && purchaseType === 'member') throw new ApiError(400, 'error.product_purchase_not_allowed');
    let sku: SkuRow;
    try {
      sku = resolveProductSku(product, item.skuId);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(400, 'error.order_item_invalid');
    }

    const basePrice = parseMoney(sku.price_amount);
    const userPrice = resolveUserPrice(userPriceBook, product.id, sku.id, basePrice);

    const promotions = resellerOrder ? [] : await loadActivePromotions(db, product.id);
    const applied = applyPromotion(sku.price_amount, item.quantity, promotions);
    let promotion = applied.promotion;
    let promoUnitPrice = parseMoney(applied.price);
    let promotionDiscount = 0n;
    if (promotion && basePrice > promoUnitPrice) {
      promotionDiscount = (basePrice - promoUnitPrice) * BigInt(item.quantity);
    }

    let unitPrice = promoUnitPrice;
    let wholesaleDiscount = 0n;
    if (!resellerOrder) {
      const matchQuantity = productQuantityTotals.get(product.id) ?? item.quantity;
      const wholesale = resolveWholesaleUnitPriceForSku(
        product,
        sku.price_amount,
        sku.id,
        sku.sku_code,
        matchQuantity,
        item.quantity,
      );
      if (wholesale.matched && parseMoney(wholesale.unitPrice) < unitPrice) {
        unitPrice = parseMoney(wholesale.unitPrice);
        wholesaleDiscount = parseMoney(wholesale.discount);
        promotion = null;
        promotionDiscount = 0n;
      }
    }

    let itemMemberDiscount = 0n;
    if (!resellerOrder && memberLevelId > 0) {
      const mp = parseMoney(await resolveMemberPrice(db, memberLevelId, product.id, sku.id, formatMoney(unitPrice)));
      if (mp < unitPrice) {
        itemMemberDiscount = (unitPrice - mp) * BigInt(item.quantity);
        unitPrice = mp;
      }
    }

    if (!resellerOrder && userPrice.hit && userPrice.price < unitPrice) {
      unitPrice = userPrice.price;
      promotion = null;
      promotionDiscount = 0n;
      wholesaleDiscount = 0n;
      itemMemberDiscount = (basePrice - userPrice.price) * BigInt(item.quantity);
    }

    promotionDiscountAmount += promotionDiscount;
    wholesaleDiscountAmount += wholesaleDiscount;
    memberDiscountAmount += itemMemberDiscount;

    if (promotion && promotionDiscount === 0n && !(basePrice > promoUnitPrice)) {
      promotion = null;
    }
    if (unitPrice <= 0n || !currency) throw new ApiError(400, 'error.product_price_invalid');

    const baseTotal = basePrice * BigInt(item.quantity);
    const total = unitPrice * BigInt(item.quantity);
    originalAmount += baseTotal;

    const fulfillmentType = productFulfillmentType(product);
    if (!['manual', 'auto', 'upstream'].includes(fulfillmentType)) {
      throw new ApiError(400, 'error.fulfillment_invalid');
    }
    if (fulfillmentType === 'manual' && shouldEnforceManualSkuStock(product, sku) && manualSkuAvailable(sku) < item.quantity) {
      throw new ApiError(400, 'error.manual_stock_insufficient');
    }
    if (fulfillmentType === 'upstream' && input.ctx) {
      await ensureUpstreamStockForOrder(input.ctx, sku.id, item.quantity);
      const refreshed = await loadProductById(db, product.id);
      if (refreshed) product.manual_form_schema = refreshed.manual_form_schema ?? {};
    }

    let manualSchemaSnapshot: Record<string, unknown> = {};
    let manualSubmission: Record<string, unknown> = {};
    const schema = product.manual_form_schema ?? {};
    const schemaHasContent = schema && typeof schema === 'object' ? Object.keys(schema as Record<string, unknown>).length > 0 : false;
    if (!input.skipManualFormCheck && (fulfillmentType === 'manual' || (fulfillmentType === 'upstream' && schemaHasContent))) {
      const submission = resolveManualFormSubmission(input.manualFormData, product.id, sku.id);
      const validated = validateAndNormalizeManualForm(schema, submission);
      manualSchemaSnapshot = validated.schema;
      manualSubmission = validated.submission;
    }

    let promotionId: number | null = null;
    if (promotion) {
      promotionId = promotion.id;
      if (!promotionSeen) {
        promotionSeen = true;
        promotionIdValue = promotion.id;
      } else if (promotionIdValue !== promotion.id) {
        promotionSame = false;
      }
    } else {
      noPromotionSeen = true;
    }

    const draft: OrderItemDraft = {
      productId: product.id,
      skuId: sku.id,
      titleJson: product.title,
      skuSnapshotJson: {
        sku_id: sku.id,
        sku_code: sku.sku_code,
        spec_values: sku.spec_values,
        image: firstProductImage(product.images),
      },
      tags: product.tags,
      originalUnitPrice: basePrice,
      unitPrice,
      costPrice: parseMoney(sku.cost_price_amount),
      quantity: item.quantity,
      originalTotalPrice: baseTotal,
      totalPrice: total,
      couponDiscount: 0n,
      memberDiscount: itemMemberDiscount,
      promotionDiscount,
      wholesaleDiscount,
      promotionId,
      fulfillmentType,
      manualFormSchemaSnapshot: manualSchemaSnapshot,
      manualFormSubmission: manualSubmission,
      instructionsJson: product.instructions ?? {},
    };
    plans.push({
      product,
      sku,
      item: draft,
      totalAmount: total,
      memberDiscount: itemMemberDiscount,
      promotionDiscount,
      wholesaleDiscount,
      couponDiscount: 0n,
      currency,
    });
  }

  if (!currency) throw new ApiError(400, 'error.order_amount_invalid');
  const orderPromotionId = promotionSeen && promotionSame && !noPromotionSeen ? promotionIdValue : null;

  let discountAmount = 0n;
  let appliedCoupon: CouponRow | null = null;
  const couponCode = (input.couponCode || '').trim();
  if (!resellerOrder && couponCode) {
    const eligibilityItems = plans.map((p) => ({
      productId: p.item.productId,
      skuId: p.item.skuId,
      quantity: p.item.quantity,
      totalPrice: p.item.totalPrice,
      wholesaleDiscount: p.wholesaleDiscount,
    }));
    const res = await applyCoupon(db, couponCode, input.userId, eligibilityItems, input.isGuest, memberLevelId);
    discountAmount = res.discount;
    appliedCoupon = res.coupon;
  }

  if (appliedCoupon && discountAmount > 0n) {
    const allocPlans = plans.map((p) => ({
      item: { productId: p.item.productId, skuId: p.item.skuId },
      totalAmount: p.totalAmount,
      wholesaleDiscount: p.wholesaleDiscount,
      couponDiscount: 0n,
    }));
    applyCouponDiscountToItems(allocPlans, appliedCoupon, discountAmount);
    for (let i = 0; i < plans.length; i++) {
      plans[i].couponDiscount = allocPlans[i].couponDiscount;
      plans[i].item.couponDiscount = allocPlans[i].couponDiscount;
    }
    discountAmount = couponDiscountTotal(allocPlans);
  }

  let totalAmount = 0n;
  for (const plan of plans) {
    let planTotal = plan.totalAmount - plan.couponDiscount;
    if (planTotal < 0n) planTotal = 0n;
    totalAmount += planTotal;
  }
  if (totalAmount <= 0n) throw new ApiError(400, 'error.order_amount_invalid');

  const result: OrderBuildResult = {
    plans,
    originalAmount,
    memberDiscountAmount,
    promotionDiscountAmount,
    wholesaleDiscountAmount,
    discountAmount,
    totalAmount,
    currency,
    orderPromotionId,
    memberLevelId: memberLevelId > 0 ? memberLevelId : null,
    appliedCoupon,
    resellerPricing: null,
  };
  if (resellerOrder) {
    result.resellerPricing = await applyResellerPricingToOrderBuildResult(db, input.tenant, input.userId, result);
    if (result.totalAmount <= 0n) throw new ApiError(400, 'error.order_amount_invalid');
  }
  return result;
}

// ---------- Risk control ----------

async function resolveOrderRisk(db: Db, input: BuildOrderParams, consumeRateLimit: boolean): Promise<RiskCheckResult> {
  const clientIp = (input.clientIp || '').trim();
  if (input.skipRiskControl) {
    return { riskIp: normalizeRiskIp(clientIp), paymentExpireMinutes: 0, config: defaultOrderRiskControlConfig() };
  }
  return checkOrderAllowed(db, {
    userId: input.isGuest ? 0 : input.userId,
    clientIp,
    isGuest: input.isGuest,
    skipIpCheck: Boolean(input.skipIpRiskControl),
    consumeRateLimit,
    items: input.items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
    cache: input.cache,
  });
}

function buildRiskInput(input: BuildOrderParams, risk: RiskCheckResult) {
  return {
    userId: input.isGuest ? 0 : input.userId,
    clientIp: (input.clientIp || '').trim(),
    riskIp: risk.riskIp,
    isGuest: input.isGuest,
    skipIpCheck: Boolean(input.skipIpRiskControl),
    consumeRateLimit: false,
    items: input.items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
  };
}

// ---------- Preview ----------

export async function previewOrder(db: Db, input: BuildOrderParams): Promise<Record<string, unknown>> {
  await resolveOrderRisk(db, input, false);
  const result = await buildOrderResult(db, { ...input, skipManualFormCheck: true });
  return {
    currency: result.currency,
    original_amount: formatMoney(result.originalAmount),
    member_discount_amount: formatMoney(result.memberDiscountAmount),
    discount_amount: formatMoney(result.discountAmount),
    promotion_discount_amount: formatMoney(result.promotionDiscountAmount),
    wholesale_discount_amount: formatMoney(result.wholesaleDiscountAmount),
    total_amount: formatMoney(result.totalAmount),
    items: result.plans.map((plan) => ({
      product_id: plan.item.productId,
      sku_id: plan.item.skuId,
      title: plan.item.titleJson,
      sku_snapshot: plan.item.skuSnapshotJson,
      tags: plan.item.tags,
      original_unit_price: formatMoney(plan.item.originalUnitPrice),
      unit_price: formatMoney(plan.item.unitPrice),
      quantity: plan.item.quantity,
      original_total_price: formatMoney(plan.item.originalTotalPrice),
      total_price: formatMoney(plan.item.totalPrice),
      member_discount_amount: formatMoney(plan.item.memberDiscount),
      coupon_discount_amount: formatMoney(plan.item.couponDiscount),
      promotion_discount_amount: formatMoney(plan.item.promotionDiscount),
      wholesale_discount_amount: formatMoney(plan.item.wholesaleDiscount),
      fulfillment_type: plan.item.fulfillmentType,
    })),
  };
}

// ---------- Create ----------

export function normalizeGuestEmail(raw: unknown): string {
  const email = String(raw ?? '').trim().toLowerCase();
  if (!email) throw new ApiError(400, 'error.guest_email_required');
  if (!isValidEmailAddress(email)) throw new ApiError(400, 'error.email_invalid');
  return email;
}

export function validateGuestPassword(raw: unknown): string {
  const password = String(raw ?? '').trim();
  if (!password) throw new ApiError(400, 'error.guest_password_required');
  if (Array.from(password).length < 6) throw new ApiError(400, 'error.guest_password_too_short');
  return password;
}

export interface CreateOrderResult {
  order: OrderEntity;
}

export async function createOrder(
  db: Db,
  env: Record<string, unknown>,
  input: BuildOrderParams,
): Promise<OrderEntity> {
  if (!input.isGuest && !input.userId) throw new ApiError(400, 'error.order_item_invalid');
  if (input.isGuest) {
    input.guestEmail = normalizeGuestEmail(input.guestEmail);
    input.guestPassword = validateGuestPassword(input.guestPassword);
  }

  const risk = await resolveOrderRisk(db, input, true);
  const result = await buildOrderResult(db, input);
  const resellerPricing = result.resellerPricing ?? null;

  const walletCfg = await getWalletConfig(db);
  if (walletCfg.wallet_only_payment) {
    if (input.isGuest || !input.userId) throw new ApiError(400, 'error.wallet_only_payment_required');
    const account = await db.get<Record<string, unknown>>('SELECT * FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL', [input.userId]);
    if (!account || parseMoney(account.balance) < result.totalAmount) throw new ApiError(400, 'error.insufficient_balance');
  }

  const orderCfg = await getOrderConfig(db);
  const expireMinutes = risk.paymentExpireMinutes > 0 ? risk.paymentExpireMinutes : orderCfg.payment_expire_minutes > 0 ? orderCfg.payment_expire_minutes : 15;
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + expireMinutes * 60000).toISOString();
  const orderNo = generateOrderNo();
  const secret = guestCredentialSecret(env);
  const guestPasswordHash = input.isGuest
    ? await hashGuestCredential(secret, input.guestEmail!, input.guestPassword!)
    : '';

  const parentId = await db.nextId('orders');
  const childIds: number[] = [];
  for (let i = 0; i < result.plans.length; i++) childIds.push(await db.nextId('orders'));
  const itemIds: number[] = [];
  for (let i = 0; i < result.plans.length; i++) itemIds.push(await db.nextId('order_items'));
  const snapshotId = resellerPricing ? await db.nextId('reseller_order_snapshots') : 0;

  const couponId = result.appliedCoupon ? result.appliedCoupon.id : null;
  const couponUsageId = result.appliedCoupon ? await db.nextId('coupon_usages') : 0;

  const cardReservations: Array<{ childId: number; productId: number; skuId: number; quantity: number; ids: number[] }> = [];
  for (let i = 0; i < result.plans.length; i++) {
    const plan = result.plans[i];
    if (plan.item.fulfillmentType === 'auto') {
      const rows = await db.all<Record<string, unknown>>(
        `SELECT id FROM card_secrets WHERE product_id = ? AND status = 'available' AND deleted_at IS NULL${plan.item.skuId > 0 ? ' AND sku_id = ?' : ''} ORDER BY id ASC LIMIT ?`,
        plan.item.skuId > 0 ? [plan.item.productId, plan.item.skuId, plan.item.quantity] : [plan.item.productId, plan.item.quantity],
      );
      if (rows.length < plan.item.quantity) throw new ApiError(400, 'error.card_secret_insufficient');
      cardReservations.push({
        childId: childIds[i],
        productId: plan.item.productId,
        skuId: plan.item.skuId,
        quantity: plan.item.quantity,
        ids: rows.map((r) => rowInt(r.id)),
      });
    }
  }

  const manualReservations: Array<{ skuId: number; quantity: number; expectedTotal: number }> = [];
  for (const plan of result.plans) {
    if (plan.item.fulfillmentType === 'manual' && shouldEnforceManualSkuStock(plan.product, plan.sku)) {
      const skuRow = await db.get<Record<string, unknown>>('SELECT manual_stock_total FROM product_skus WHERE id = ? AND deleted_at IS NULL', [plan.item.skuId]);
      if (!skuRow) throw new ApiError(400, 'error.manual_stock_insufficient');
      const total = rowInt(skuRow.manual_stock_total);
      if (total < plan.item.quantity) throw new ApiError(400, 'error.manual_stock_insufficient');
      manualReservations.push({ skuId: plan.item.skuId, quantity: plan.item.quantity, expectedTotal: total - plan.item.quantity });
    }
  }

  const couponSnapshot = result.appliedCoupon;
  const userId = input.isGuest ? 0 : input.userId;
  const affiliateSnapshot = resellerPricing
    ? { profileId: null, code: '' }
    : await resolveOrderAffiliateSnapshot(db, userId, input.affiliateCode, input.affiliateVisitorKey);

  let couponGuardStage = '';
  let orderGuardStage = '';
  try {
    await db.tx(async (tx: Tx) => {
      if (!input.skipRiskControl) {
        await checkPendingOrderAllowed(tx, buildRiskInput(input, risk), risk);
      }
      await tx.run(
        `INSERT INTO orders (id, order_no, parent_id, user_id, guest_email, guest_password, guest_locale, status, currency,
          original_amount, discount_amount, member_discount_amount, promotion_discount_amount, wholesale_discount_amount,
          total_amount, wallet_paid_amount, online_paid_amount, refunded_amount, member_level_id, coupon_id, promotion_id,
          affiliate_profile_id, affiliate_code, reseller_id, reseller_domain, reseller_profit_amount, client_ip, risk_ip,
          expires_at, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          parentId,
          orderNo,
          userId,
          input.isGuest ? input.guestEmail! : '',
          guestPasswordHash,
          input.isGuest ? input.guestLocale || '' : '',
          ORDER_STATUS.pendingPayment,
          result.currency,
          formatMoney(result.originalAmount),
          formatMoney(result.discountAmount),
          formatMoney(result.memberDiscountAmount),
          formatMoney(result.promotionDiscountAmount),
          formatMoney(result.wholesaleDiscountAmount),
          formatMoney(result.totalAmount),
          '0.00',
          formatMoney(result.totalAmount),
          '0.00',
          result.memberLevelId,
          couponId,
          result.orderPromotionId,
          affiliateSnapshot.profileId,
          affiliateSnapshot.code,
          resellerPricing ? resellerPricing.resellerId : null,
          resellerPricing ? resellerPricing.domain : '',
          resellerPricing ? formatMoney(resellerPricing.effectiveProfit) : '0.00',
          (input.clientIp || '').trim(),
          risk.riskIp,
          expiresAt,
          nowIso,
          nowIso,
        ],
      );

      for (let i = 0; i < result.plans.length; i++) {
        const plan = result.plans[i];
        const childId = childIds[i];
        const childTotal = plan.totalAmount - plan.couponDiscount < 0n ? 0n : plan.totalAmount - plan.couponDiscount;
        await tx.run(
          `INSERT INTO orders (id, order_no, parent_id, user_id, guest_email, guest_password, guest_locale, status, currency,
            original_amount, discount_amount, member_discount_amount, promotion_discount_amount, wholesale_discount_amount,
            total_amount, wallet_paid_amount, online_paid_amount, refunded_amount, member_level_id, coupon_id, promotion_id,
            affiliate_profile_id, affiliate_code, reseller_id, reseller_domain, reseller_profit_amount, client_ip, risk_ip,
            expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            childId,
            buildChildOrderNo(orderNo, i + 1),
            parentId,
            userId,
            input.isGuest ? input.guestEmail! : '',
            guestPasswordHash,
            input.isGuest ? input.guestLocale || '' : '',
            ORDER_STATUS.pendingPayment,
            plan.currency,
            formatMoney(plan.totalAmount),
            formatMoney(plan.couponDiscount),
            formatMoney(plan.memberDiscount),
            formatMoney(plan.promotionDiscount),
            formatMoney(plan.wholesaleDiscount),
            formatMoney(childTotal),
            '0.00',
            formatMoney(childTotal),
            '0.00',
            couponId && plan.couponDiscount > 0n ? couponId : null,
            plan.item.promotionId,
            affiliateSnapshot.profileId,
            affiliateSnapshot.code,
            resellerPricing ? resellerPricing.resellerId : null,
            resellerPricing ? resellerPricing.domain : '',
            resellerPricing && resellerPricing.profitEligible ? formatMoney(resellerPricing.items[i]?.profitAmount ?? 0n) : '0.00',
            (input.clientIp || '').trim(),
            risk.riskIp,
            expiresAt,
            nowIso,
            nowIso,
          ],
        );
      const it = plan.item;
      await tx.run(
        `INSERT INTO order_items (id, order_id, product_id, sku_id, title_json, sku_snapshot_json, tags,
          original_unit_price, unit_price, cost_price, quantity, original_total_price, total_price,
          coupon_discount, member_discount, promotion_discount, wholesale_discount, promotion_id, fulfillment_type,
          manual_form_schema_snapshot_json, manual_form_submission_json, instructions_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          itemIds[i],
          childId,
          it.productId,
          it.skuId,
          jsonParam(it.titleJson),
          jsonParam(it.skuSnapshotJson),
          jsonParam(it.tags),
          formatMoney(it.originalUnitPrice),
          formatMoney(it.unitPrice),
          formatMoney(it.costPrice),
          it.quantity,
          formatMoney(it.originalTotalPrice),
          formatMoney(it.totalPrice),
          formatMoney(it.couponDiscount),
          formatMoney(it.memberDiscount),
          formatMoney(it.promotionDiscount),
          formatMoney(it.wholesaleDiscount),
          it.promotionId,
          it.fulfillmentType,
          jsonParam(it.manualFormSchemaSnapshot),
          jsonParam(it.manualFormSubmission),
          jsonParam(it.instructionsJson),
          nowIso,
          nowIso,
        ],
      );
      if (resellerPricing) bindCreatedOrderItem(resellerPricing, i, childId, itemIds[i]);
    }

    for (const res of cardReservations) {
      const placeholders = res.ids.map(() => '?').join(',');
      await tx.run(
        `UPDATE card_secrets SET status = 'reserved', order_id = ?, reserved_at = ?, updated_at = ?
         WHERE id IN (${placeholders}) AND status = 'available' AND deleted_at IS NULL`,
        [res.childId, nowIso, nowIso, ...res.ids],
      );
      orderGuardStage = 'card';
      await tx.guard(
        `(SELECT COUNT(*) FROM card_secrets WHERE order_id = ${res.childId} AND status = 'reserved') = ${res.ids.length}`,
      );
    }
    orderGuardStage = '';

    for (const res of manualReservations) {
      await tx.run(
        `UPDATE product_skus SET manual_stock_total = manual_stock_total - ?, manual_stock_locked = manual_stock_locked + ?
         WHERE id = ? AND deleted_at IS NULL AND manual_stock_total >= 0 AND manual_stock_total >= ?`,
        [res.quantity, res.quantity, res.skuId, res.quantity],
      );
      orderGuardStage = 'manual';
      await tx.guard(`(SELECT manual_stock_total FROM product_skus WHERE id = ${res.skuId}) = ${res.expectedTotal}`);
    }
    orderGuardStage = '';

    if (couponSnapshot) {
      const lockedCoupon = await tx.get<Record<string, unknown>>('SELECT * FROM coupons WHERE id = ? AND deleted_at IS NULL', [
        couponSnapshot.id,
      ]);
      if (!lockedCoupon) throw new ApiError(400, 'error.coupon_not_found');
      const usageLimit = rowInt(lockedCoupon.usage_limit);
      const usedCount = rowInt(lockedCoupon.used_count);
      const perUserLimit = rowInt(lockedCoupon.per_user_limit);
      if (usageLimit > 0 && usedCount >= usageLimit) throw new ApiError(400, 'error.coupon_usage_limit');
      if (perUserLimit > 0 && userId > 0) {
        const countRow = await tx.get<{ cnt: unknown }>(
          'SELECT COUNT(*) AS cnt FROM coupon_usages WHERE coupon_id = ? AND user_id = ? AND deleted_at IS NULL',
          [couponSnapshot.id, userId],
        );
        if (rowInt(countRow?.cnt) >= perUserLimit) throw new ApiError(400, 'error.coupon_per_user_limit');
      }
      await tx.run(
        `INSERT INTO coupon_usages (id, coupon_id, user_id, order_id, discount_amount, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [couponUsageId, couponSnapshot.id, userId, parentId, formatMoney(result.discountAmount), nowIso],
      );
      await tx.run(
        `UPDATE coupons SET used_count = used_count + 1, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL AND (usage_limit = 0 OR used_count < usage_limit)`,
        [nowIso, couponSnapshot.id],
      );
      couponGuardStage = 'usage';
      await tx.guard(
        `COALESCE((SELECT used_count FROM coupons WHERE id = ${couponSnapshot.id} AND deleted_at IS NULL), -1) >= (SELECT COUNT(*) FROM coupon_usages WHERE coupon_id = ${couponSnapshot.id} AND deleted_at IS NULL)`,
      );
      if (perUserLimit > 0 && userId > 0) {
        couponGuardStage = 'per_user';
        await tx.guard(
          `(SELECT COUNT(*) FROM coupon_usages WHERE coupon_id = ${couponSnapshot.id} AND user_id = ${userId} AND deleted_at IS NULL) <= ${perUserLimit}`,
        );
      }
      couponGuardStage = '';
    }

    if (resellerPricing) {
      const snap = buildOrderSnapshotRow(resellerPricing, parentId, nowIso);
      await tx.run(
        `INSERT INTO reseller_order_snapshots (id, order_id, reseller_id, domain, currency, reseller_user_id, buyer_user_id,
          base_amount, reseller_amount, profit_amount, profit_eligible, profit_block_reason, pricing_snapshot_json, risk_snapshot_json,
          created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          snapshotId,
          snap.orderId,
          snap.resellerId,
          snap.domain,
          snap.currency,
          snap.resellerUserId,
          snap.buyerUserId,
          snap.baseAmount,
          snap.resellerAmount,
          snap.profitAmount,
          snap.profitEligible,
          snap.profitBlockReason,
          jsonParam(snap.pricingSnapshotJson),
          jsonParam(snap.riskSnapshotJson),
          snap.createdAt,
          snap.updatedAt,
        ],
      );
    }
  });
  } catch (err) {
    if (isTxGuardError(err)) {
      if (couponGuardStage === 'usage') throw new ApiError(400, 'error.coupon_usage_limit');
      if (couponGuardStage === 'per_user') throw new ApiError(400, 'error.coupon_per_user_limit');
      if (orderGuardStage === 'card') throw new ApiError(400, 'error.card_secret_insufficient');
      if (orderGuardStage === 'manual') throw new ApiError(400, 'error.manual_stock_insufficient');
    }
    throw err;
  }

  const created = await getOrderById(db, parentId);
  if (!created) throw new ApiError(500, 'error.order_create_failed');
  return created;
}

// ---------- Parent status sync ----------

export function calculateParentStatus(children: Array<{ status: string }>, currentStatus: string): string {
  if (!children.length) return currentStatus;
  const counts: Record<string, number> = {};
  for (const child of children) {
    const st = String(child.status ?? '').trim().toLowerCase();
    counts[st] = (counts[st] ?? 0) + 1;
  }
  const size = children.length;
  if (counts[ORDER_STATUS.canceled] === size) return ORDER_STATUS.canceled;
  if (counts[ORDER_STATUS.refunded] === size) return ORDER_STATUS.refunded;
  if ((counts[ORDER_STATUS.refunded] ?? 0) > 0 || (counts[ORDER_STATUS.partiallyRefunded] ?? 0) > 0) {
    return ORDER_STATUS.partiallyRefunded;
  }
  if (counts[ORDER_STATUS.completed] === size) return ORDER_STATUS.completed;
  const delivered = (counts[ORDER_STATUS.delivered] ?? 0) + (counts[ORDER_STATUS.completed] ?? 0);
  if (delivered === size) return ORDER_STATUS.delivered;
  if (delivered > 0) return ORDER_STATUS.partiallyDelivered;
  if ((counts[ORDER_STATUS.fulfilling] ?? 0) > 0) return ORDER_STATUS.fulfilling;
  if ((counts[ORDER_STATUS.paid] ?? 0) > 0) return ORDER_STATUS.paid;
  if ((counts[ORDER_STATUS.pendingPayment] ?? 0) > 0) return ORDER_STATUS.pendingPayment;
  return currentStatus;
}

export async function syncParentStatusByDb(db: Db, parentId: number, now: string): Promise<string> {
  if (!parentId) return '';
  const parent = await db.get<Record<string, unknown>>('SELECT * FROM orders WHERE deleted_at IS NULL AND id = ?', [parentId]);
  if (!parent) return '';
  if (rowIntOrNull(parent.parent_id) !== null) return '';
  const currentStatus = rowString(parent.status);
  if (currentStatus === ORDER_STATUS.canceled) return currentStatus;
  const children = await db.all<{ status: unknown }>('SELECT status FROM orders WHERE deleted_at IS NULL AND parent_id = ?', [
    parentId,
  ]);
  const newStatus = calculateParentStatus(
    children.map((ch) => ({ status: rowString(ch.status) })),
    currentStatus,
  );
  if (!newStatus || newStatus === currentStatus) return currentStatus;
  await db.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [newStatus, now, parentId]);
  return newStatus;
}

export async function syncParentStatus(c: Ctx, parentId: number, now: string): Promise<string> {
  return syncParentStatusByDb(c.db, parentId, now);
}

// ---------- Cancel ----------

export async function cancelOrderWithChildren(
  db: Db,
  order: OrderEntity,
  rollbackCoupon: boolean,
  reason = 'order_canceled',
  notifyAffiliate = true,
): Promise<void> {
  const nowIso = new Date().toISOString();
  const childIds = order.children.map((c) => c.id);
  const allItems = order.children.length
    ? order.children.flatMap((c) => c.items)
    : order.items;
  const orderIds = [order.id, ...childIds];

  const manualReleases: Array<{ skuId: number; quantity: number }> = [];
  const legacyReleases: Array<{ productId: number; quantity: number }> = [];
  const bySku = new Map<number, number>();
  const byLegacyProduct = new Map<number, number>();
  for (const item of allItems) {
    if ((item.fulfillment_type || '').trim() !== 'manual') continue;
    if (!item.product_id || item.quantity <= 0) continue;
    if (item.sku_id > 0) bySku.set(item.sku_id, (bySku.get(item.sku_id) || 0) + item.quantity);
    else byLegacyProduct.set(item.product_id, (byLegacyProduct.get(item.product_id) || 0) + item.quantity);
  }
  for (const [skuId, quantity] of bySku) {
    const skuRow = await db.get<Record<string, unknown>>('SELECT manual_stock_total FROM product_skus WHERE id = ? AND deleted_at IS NULL', [skuId]);
    if (!skuRow) continue;
    if (rowInt(skuRow.manual_stock_total) < 0) continue;
    manualReleases.push({ skuId, quantity });
  }
  for (const [productId, quantity] of byLegacyProduct) {
    const productRow = await db.get<Record<string, unknown>>('SELECT manual_stock_total FROM products WHERE id = ? AND deleted_at IS NULL', [productId]);
    if (!productRow) continue;
    if (rowInt(productRow.manual_stock_total) < 0) continue;
    legacyReleases.push({ productId, quantity });
  }

  const couponUsages = rollbackCoupon
    ? await db.all<Record<string, unknown>>('SELECT * FROM coupon_usages WHERE order_id = ? AND deleted_at IS NULL', [order.id])
    : [];
  const walletTxnId =
    order.user_id > 0 && parseMoney(order.wallet_paid_amount) > 0n ? await db.nextId('wallet_transactions') : 0;

  let cancelStatusGuard = false;
  try {
    await db.tx(async (tx: Tx) => {
    await tx.run(
      `UPDATE orders SET status = ?, canceled_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND status = ?`,
      [ORDER_STATUS.canceled, nowIso, nowIso, order.id, ORDER_STATUS.pendingPayment],
    );
    cancelStatusGuard = true;
    await tx.guard(
      `(SELECT status FROM orders WHERE id = ${order.id}) = '${ORDER_STATUS.canceled}' AND (SELECT canceled_at FROM orders WHERE id = ${order.id}) = '${nowIso}'`,
    );
    cancelStatusGuard = false;
    for (const childId of childIds) {
      await tx.run(`UPDATE orders SET status = ?, canceled_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`, [
        ORDER_STATUS.canceled,
        nowIso,
        nowIso,
        childId,
      ]);
    }
    for (const oid of orderIds) {
      await tx.run(
        `UPDATE card_secrets SET status = 'available', order_id = NULL, reserved_at = NULL, updated_at = ?
         WHERE order_id = ? AND status = 'reserved' AND deleted_at IS NULL`,
        [nowIso, oid],
      );
    }
    for (const rel of manualReleases) {
      await tx.run(
        `UPDATE product_skus SET manual_stock_total = manual_stock_total + ?, manual_stock_locked = manual_stock_locked - ?
         WHERE id = ? AND deleted_at IS NULL AND manual_stock_total >= 0 AND manual_stock_locked >= ?`,
        [rel.quantity, rel.quantity, rel.skuId, rel.quantity],
      );
    }
    for (const rel of legacyReleases) {
      await tx.run(
        `UPDATE products SET manual_stock_total = manual_stock_total + ?, manual_stock_locked = manual_stock_locked - ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL AND manual_stock_total >= 0 AND manual_stock_locked >= ?`,
        [rel.quantity, rel.quantity, nowIso, rel.productId, rel.quantity],
      );
    }
    if (couponUsages.length) {
      await tx.run('UPDATE coupon_usages SET deleted_at = ? WHERE order_id = ? AND deleted_at IS NULL', [nowIso, order.id]);
      const counts = new Map<number, number>();
      for (const usage of couponUsages) {
        const cid = rowInt(usage.coupon_id);
        counts.set(cid, (counts.get(cid) || 0) + 1);
      }
      for (const [couponId, count] of counts) {
        await tx.run(
          `UPDATE coupons SET used_count = CASE WHEN used_count >= ? THEN used_count - ? ELSE 0 END, updated_at = ? WHERE id = ?`,
          [count, count, nowIso, couponId],
        );
      }
    }
    await tx.run(
      `UPDATE payments SET status = 'expired', updated_at = ? WHERE order_id IN (${orderIds.map(() => '?').join(',')}) AND status IN ('initiated', 'pending') AND deleted_at IS NULL`,
      [nowIso, ...orderIds],
    );
    if (walletTxnId) {
      await releaseOrderWalletBalanceInTx(tx, order, 'order_refund', '订单取消退回余额', nowIso, walletTxnId);
    }
  });
  } catch (err) {
    if (isTxGuardError(err) && cancelStatusGuard) throw new ApiError(400, 'error.order_cancel_not_allowed');
    throw err;
  }

  if (notifyAffiliate) {
    await handleOrderCanceled(db, order.id, reason).catch((err) => console.error('[affiliate] handleOrderCanceled failed', err));
  }
  order.status = ORDER_STATUS.canceled;
  order.canceled_at = nowIso;
  order.updated_at = nowIso;
  for (const child of order.children) {
    child.status = ORDER_STATUS.canceled;
    child.canceled_at = nowIso;
    child.updated_at = nowIso;
  }
}

export async function cancelOrder(db: Db, orderId: number, userId: number): Promise<OrderEntity> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM orders WHERE id = ? AND user_id = ? AND parent_id IS NULL AND deleted_at IS NULL',
    [orderId, userId],
  );
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(db, mapOrderRow(row) as OrderEntity);
  if (order.status !== ORDER_STATUS.pendingPayment) throw new ApiError(400, 'error.order_cancel_not_allowed');
  await cancelOrderWithChildren(db, order, true, 'order_canceled_by_user');
  return order;
}

// ---------- Lazy status sync ----------

export async function ensureOrderCanceledIfExpired(db: Db, order: OrderEntity): Promise<void> {
  if (order.status !== ORDER_STATUS.pendingPayment) return;
  if (!order.expires_at) return;
  if (new Date(order.expires_at).getTime() > Date.now()) return;
  try {
    await cancelOrderWithChildren(db, order, true, 'order_expired_canceled', false);
  } catch (err) {
    console.error('[order] lazy expire cancel failed', order.order_no, err);
  }
}

export async function ensureOrdersCanceledIfExpired(db: Db, orders: OrderEntity[]): Promise<void> {
  for (const order of orders) await ensureOrderCanceledIfExpired(db, order);
}

function expectedRefundStatus(order: OrderEntity): string {
  if (!order) return '';
  if (order.status.trim().toLowerCase() === ORDER_STATUS.canceled) return '';
  if (!order.paid_at) return '';
  const total = parseMoney(order.total_amount);
  if (total <= 0n) return '';
  const refunded = parseMoney(order.refunded_amount);
  if (refunded <= 0n) return '';
  if (refunded >= total) return ORDER_STATUS.refunded;
  return ORDER_STATUS.partiallyRefunded;
}

async function ensureSingleOrderRefundStatusSynced(db: Db, order: OrderEntity, now: string): Promise<boolean> {
  const target = expectedRefundStatus(order);
  if (!target || order.status.trim().toLowerCase() === target) return false;
  await db.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [target, now, order.id]);
  order.status = target;
  order.updated_at = now;
  return true;
}

export async function ensureOrderRefundStatusSynced(db: Db, order: OrderEntity): Promise<void> {
  if (!order) return;
  const now = new Date().toISOString();
  let orderChanged = await ensureSingleOrderRefundStatusSynced(db, order, now);
  for (const child of order.children) {
    const changed = await ensureSingleOrderRefundStatusSynced(db, child, now);
    if (changed) orderChanged = true;
  }
  if (order.children.length > 0) {
    const refundStatus = expectedRefundStatus(order);
    const parentStatus = refundStatus || calculateParentStatus(order.children.map((c) => ({ status: c.status })), order.status);
    if (parentStatus && parentStatus.trim().toLowerCase() !== order.status.trim().toLowerCase()) {
      await db.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [parentStatus, now, order.id]);
      order.status = parentStatus;
      order.updated_at = now;
    }
    return;
  }
  if (order.parent_id !== null && orderChanged) {
    await syncParentStatusByDb(db, order.parent_id, now);
  }
}

export async function ensureOrdersRefundStatusSynced(db: Db, orders: OrderEntity[]): Promise<void> {
  for (const order of orders) await ensureOrderRefundStatusSynced(db, order);
}

// ---------- Query ----------

export interface OrderListFilter {
  userId?: number;
  status?: string;
  orderNo?: string;
  page: number;
  pageSize: number;
  tenant?: TenantContext;
}

function tenantScope(tenant?: TenantContext | null): { sql: string; params: unknown[] } {
  if (!tenant) return { sql: '', params: [] };
  if (isResellerTenant(tenant)) return { sql: ' AND reseller_id = ?', params: [tenant.resellerId!] };
  return { sql: ' AND reseller_id IS NULL', params: [] };
}

export async function listOrdersByUser(db: Db, filter: OrderListFilter): Promise<{ orders: OrderEntity[]; total: number }> {
  const scope = tenantScope(filter.tenant);
  const where: string[] = ['deleted_at IS NULL', 'parent_id IS NULL', 'user_id = ?'];
  const params: unknown[] = [filter.userId ?? 0];
  if (scope.sql) {
    where.push(scope.sql.replace(/^ AND /, ''));
    params.push(...scope.params);
  }
  if (filter.status) {
    where.push('status = ?');
    params.push(filter.status);
  }
  if (filter.orderNo) {
    where.push('order_no LIKE ?');
    params.push(`%${filter.orderNo}%`);
  }
  const whereSql = where.join(' AND ');
  const countRow = await db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM orders WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const offset = (filter.page - 1) * filter.pageSize;
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM orders WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, filter.pageSize, offset],
  );
  const orders: OrderEntity[] = [];
  for (const row of rows) {
    orders.push(await attachOrderRelations(db, mapOrderRow(row) as OrderEntity));
  }
  await ensureOrdersCanceledIfExpired(db, orders);
  await ensureOrdersRefundStatusSynced(db, orders);
  return { orders, total };
}

export async function statsOrdersByUser(db: Db, userId: number, orderNo: string, tenant?: TenantContext): Promise<Record<string, number>> {
  const scope = tenantScope(tenant);
  const where = ['deleted_at IS NULL', 'parent_id IS NULL', 'user_id = ?'];
  const params: unknown[] = [userId];
  if (scope.sql) {
    where.push(scope.sql.replace(/^ AND /, ''));
    params.push(...scope.params);
  }
  if (orderNo) {
    where.push('order_no LIKE ?');
    params.push(`%${orderNo}%`);
  }
  const rows = await db.all<Record<string, unknown>>(
    `SELECT status, COUNT(*) AS total FROM orders WHERE ${where.join(' AND ')} GROUP BY status`,
    params,
  );
  const out: Record<string, number> = {};
  for (const row of rows) out[rowString(row.status)] = rowInt(row.total);
  return out;
}

export async function getOrderByUserOrderNo(db: Db, orderNo: string, userId: number, tenant?: TenantContext): Promise<OrderEntity> {
  const scope = tenantScope(tenant);
  const row = await db.get<Record<string, unknown>>(
    `SELECT * FROM orders WHERE order_no = ? AND user_id = ? AND parent_id IS NULL AND deleted_at IS NULL${scope.sql}`,
    [orderNo, userId, ...scope.params],
  );
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(db, mapOrderRow(row) as OrderEntity);
  await ensureOrderCanceledIfExpired(db, order);
  await ensureOrderRefundStatusSynced(db, order);
  return order;
}

export async function getAnyOrderByUserOrderNo(db: Db, orderNo: string, userId: number, tenant?: TenantContext): Promise<OrderEntity> {
  const scope = tenantScope(tenant);
  const row = await db.get<Record<string, unknown>>(
    `SELECT * FROM orders WHERE order_no = ? AND user_id = ? AND deleted_at IS NULL${scope.sql}`,
    [orderNo, userId, ...scope.params],
  );
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(db, mapOrderRow(row) as OrderEntity);
  await ensureOrderCanceledIfExpired(db, order);
  await ensureOrderRefundStatusSynced(db, order);
  return order;
}

export async function listOrdersByGuest(
  db: Db,
  env: Record<string, unknown>,
  email: string,
  password: string,
  page: number,
  pageSize: number,
  tenant?: TenantContext,
): Promise<{ orders: OrderEntity[]; total: number }> {
  const normalized = email.trim().toLowerCase();
  const hash = await hashGuestCredential(guestCredentialSecret(env), normalized, password);
  const scope = tenantScope(tenant);
  const where = `deleted_at IS NULL AND parent_id IS NULL AND user_id = 0 AND guest_email = ? AND guest_password = ?${scope.sql}`;
  const countRow = await db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM orders WHERE ${where}`, [normalized, hash, ...scope.params]);
  const total = rowInt(countRow?.total);
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM orders WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [normalized, hash, ...scope.params, pageSize, (page - 1) * pageSize],
  );
  const orders: OrderEntity[] = [];
  for (const row of rows) orders.push(await attachOrderRelations(db, mapOrderRow(row) as OrderEntity));
  await ensureOrdersCanceledIfExpired(db, orders);
  await ensureOrdersRefundStatusSynced(db, orders);
  return { orders, total };
}

export async function getGuestOrderByOrderNo(
  db: Db,
  env: Record<string, unknown>,
  orderNo: string,
  email: string,
  password: string,
  any = false,
  tenant?: TenantContext,
): Promise<OrderEntity> {
  const normalized = email.trim().toLowerCase();
  const hash = await hashGuestCredential(guestCredentialSecret(env), normalized, password);
  const parentClause = any ? '' : ' AND parent_id IS NULL';
  const scope = tenantScope(tenant);
  const row = await db.get<Record<string, unknown>>(
    `SELECT * FROM orders WHERE order_no = ? AND user_id = 0 AND guest_email = ? AND guest_password = ?${parentClause} AND deleted_at IS NULL${scope.sql}`,
    [orderNo, normalized, hash, ...scope.params],
  );
  if (!row) throw new ApiError(404, 'error.guest_order_not_found');
  const order = await attachOrderRelations(db, mapOrderRow(row) as OrderEntity);
  await ensureOrderCanceledIfExpired(db, order);
  await ensureOrderRefundStatusSynced(db, order);
  return order;
}

// ---------- Presenter ----------

function maskFulfillmentType(ft: string): string {
  return ft === 'upstream' ? 'manual' : ft;
}

export function orderItemResp(item: OrderItemRow, includeInstructions: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    title: item.title_json,
    sku_snapshot: item.sku_snapshot_json,
    tags: item.tags,
    quantity: item.quantity,
    original_unit_price: item.original_unit_price,
    unit_price: item.unit_price,
    original_total_price: item.original_total_price,
    total_price: item.total_price,
    coupon_discount_amount: item.coupon_discount,
    member_discount_amount: item.member_discount,
    promotion_discount_amount: item.promotion_discount,
    wholesale_discount_amount: item.wholesale_discount,
    fulfillment_type: maskFulfillmentType(item.fulfillment_type),
    manual_form_schema_snapshot: item.manual_form_schema_snapshot_json,
    manual_form_submission: item.manual_form_submission_json,
  };
  if (includeInstructions) out.instructions = item.instructions_json;
  return out;
}

export function orderSummary(order: OrderEntity): Record<string, unknown> {
  const out: Record<string, unknown> = {
    order_no: order.order_no,
    status: order.status,
    currency: order.currency,
    discount_amount: order.discount_amount,
    member_discount_amount: order.member_discount_amount,
    promotion_discount_amount: order.promotion_discount_amount,
    wholesale_discount_amount: order.wholesale_discount_amount,
    total_amount: order.total_amount,
    created_at: order.created_at,
  };
  if (order.items.length) out.items = order.items.map((item) => orderItemResp(item, false));
  if (order.children.length) out.children = order.children.map((child) => orderSummary(child));
  return out;
}

function fulfillmentResp(f: FulfillmentRow, truncatePayload = false): Record<string, unknown> {
  const lines = f.payload ? f.payload.split('\n') : [];
  let payload = f.payload;
  if (truncatePayload && lines.length > 100) payload = lines.slice(0, 100).join('\n');
  return {
    type: maskFulfillmentType(f.type),
    status: f.status,
    payload,
    payload_line_count: lines.length,
    delivery_data: f.logistics_json,
    ...(f.delivered_at ? { delivered_at: f.delivered_at } : {}),
  };
}

export function orderDetail(order: OrderEntity, truncatePayload = false): Record<string, unknown> {
  const paid = !!order.paid_at;
  const out: Record<string, unknown> = {
    order_no: order.order_no,
    status: order.status,
    currency: order.currency,
    original_amount: order.original_amount,
    discount_amount: order.discount_amount,
    member_discount_amount: order.member_discount_amount,
    promotion_discount_amount: order.promotion_discount_amount,
    wholesale_discount_amount: order.wholesale_discount_amount,
    total_amount: order.total_amount,
    wallet_paid_amount: order.wallet_paid_amount,
    online_paid_amount: order.online_paid_amount,
    refunded_amount: order.refunded_amount,
    expires_at: order.expires_at,
    paid_at: order.paid_at,
    canceled_at: order.canceled_at,
    created_at: order.created_at,
  };
  if (order.guest_email) out.guest_email = order.guest_email;
  if (order.guest_locale) out.guest_locale = order.guest_locale;
  if (order.items.length) out.items = order.items.map((item) => orderItemResp(item, paid));
  if (order.fulfillment) out.fulfillment = fulfillmentResp(order.fulfillment, truncatePayload);
  if (order.children.length) out.children = order.children.map((child) => orderDetail(child, truncatePayload));
  return out;
}

export function collectFulfillmentPayload(order: OrderEntity): string {
  if (order.fulfillment && order.fulfillment.payload) return order.fulfillment.payload;
  const parts: string[] = [];
  for (const child of order.children) {
    if (child.fulfillment && child.fulfillment.payload) parts.push(child.fulfillment.payload);
  }
  return parts.join('\n');
}

export async function allowedChannelIdsForItems(db: Db, items: OrderItemRow[]): Promise<number[] | null> {
  const productIds = [...new Set(items.map((i) => i.product_id).filter((id) => id > 0))];
  if (!productIds.length) return null;
  const rows = await db.all<Record<string, unknown>>(
    `SELECT id, payment_channel_ids FROM products WHERE id IN (${productIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
    productIds,
  );
  let intersection: Set<number> | null = null;
  let hasRestriction = false;
  for (const row of rows) {
    const allowed = decodePaymentChannelIds(rowString(row.payment_channel_ids));
    if (!allowed.length) continue;
    hasRestriction = true;
    const allowedSet = new Set(allowed);
    if (intersection === null) {
      intersection = allowedSet;
    } else {
      for (const id of [...intersection]) {
        if (!allowedSet.has(id)) intersection.delete(id);
      }
    }
  }
  if (!hasRestriction) return null;
  return [...(intersection ?? [])];
}

export { rowBool, rowStringOrNull };
