import { rowBool, rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { ApiError } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';

export interface CouponRow {
  id: number;
  code: string;
  type: string;
  value: string;
  min_amount: string;
  max_discount: string;
  usage_limit: number;
  used_count: number;
  per_user_limit: number;
  disabled_wholesale_price: boolean;
  per_item_discount: boolean;
  payment_roles: string[];
  member_levels: number[];
  scope_type: string;
  scope_ref_ids: string;
  scope_sku_ids: string;
  starts_at: string | null;
  ends_at: string | null;
  is_active: boolean;
}

export interface CouponEligibilityItem {
  productId: number;
  skuId: number;
  quantity: number;
  totalPrice: bigint;
  wholesaleDiscount: bigint;
}

export function mapCoupon(row: Record<string, unknown>): CouponRow {
  const roles = rowJson<unknown>(row.payment_roles, []);
  const levels = rowJson<unknown>(row.member_levels, []);
  return {
    id: rowInt(row.id),
    code: rowString(row.code),
    type: rowString(row.type),
    value: rowString(row.value),
    min_amount: rowString(row.min_amount),
    max_discount: rowString(row.max_discount),
    usage_limit: rowInt(row.usage_limit),
    used_count: rowInt(row.used_count),
    per_user_limit: rowInt(row.per_user_limit),
    disabled_wholesale_price: rowBool(row.disabled_wholesale_price),
    per_item_discount: rowBool(row.per_item_discount),
    payment_roles: Array.isArray(roles) ? roles.map((x) => String(x).trim().toLowerCase()).filter(Boolean) : [],
    member_levels: Array.isArray(levels) ? levels.map((x) => Number(x)).filter((n) => Number.isFinite(n)) : [],
    scope_type: rowString(row.scope_type),
    scope_ref_ids: rowString(row.scope_ref_ids),
    scope_sku_ids: rowString(row.scope_sku_ids),
    starts_at: rowTime(row.starts_at),
    ends_at: rowTime(row.ends_at),
    is_active: rowBool(row.is_active),
  };
}

export async function getCouponByCode(db: Db, code: string): Promise<CouponRow | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM coupons WHERE code = ? AND deleted_at IS NULL', [code]);
  return row ? mapCoupon(row) : null;
}

export function decodeScopeIds(raw: string): Set<number> | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return new Set();
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return null;
    const out = new Set<number>();
    for (const v of parsed) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.add(Math.trunc(n));
    }
    return out;
  } catch {
    return null;
  }
}

function roleError(coupon: CouponRow, isGuest: boolean): ApiError | null {
  if (!coupon.payment_roles.length) return null;
  const target = isGuest ? 'guest' : 'member';
  if (coupon.payment_roles.includes(target)) return null;
  const valid = new Set(coupon.payment_roles.filter((r) => r === 'guest' || r === 'member'));
  if (valid.size === 1) {
    if (valid.has('guest')) return new ApiError(400, 'error.coupon_payment_role_guest_only');
    if (valid.has('member')) return new ApiError(400, 'error.coupon_payment_role_member_only');
  }
  return new ApiError(400, 'error.coupon_payment_role_not_allowed');
}

export interface ApplyCouponResult {
  discount: bigint;
  coupon: CouponRow;
}

export async function applyCoupon(
  db: Db,
  code: string,
  userId: number,
  items: CouponEligibilityItem[],
  isGuest: boolean,
  memberLevelId: number,
): Promise<ApplyCouponResult> {
  const trimmed = (code || '').trim();
  if (!trimmed) throw new ApiError(400, 'error.coupon_invalid');
  const coupon = await getCouponByCode(db, trimmed);
  if (!coupon) throw new ApiError(400, 'error.coupon_not_found');
  if (!coupon.is_active) throw new ApiError(400, 'error.coupon_inactive');
  const now = Date.now();
  if (coupon.starts_at && now < new Date(coupon.starts_at).getTime()) throw new ApiError(400, 'error.coupon_not_started');
  if (coupon.ends_at && now > new Date(coupon.ends_at).getTime()) throw new ApiError(400, 'error.coupon_expired');
  if (coupon.usage_limit > 0 && coupon.used_count >= coupon.usage_limit) throw new ApiError(400, 'error.coupon_usage_limit');
  const rErr = roleError(coupon, isGuest);
  if (rErr) throw rErr;
  if (coupon.member_levels.length > 0) {
    if (!memberLevelId || !coupon.member_levels.includes(memberLevelId)) {
      throw new ApiError(400, 'error.coupon_member_level_not_allowed');
    }
  }
  if (coupon.per_user_limit > 0 && userId !== 0) {
    const row = await db.get<{ total: unknown }>(
      'SELECT COUNT(*) AS total FROM coupon_usages WHERE coupon_id = ? AND user_id = ? AND deleted_at IS NULL',
      [coupon.id, userId],
    );
    if (rowInt(row?.total) >= coupon.per_user_limit) throw new ApiError(400, 'error.coupon_per_user_limit');
  }

  if (coupon.scope_type.trim().toLowerCase() !== 'product') throw new ApiError(400, 'error.coupon_scope_invalid');
  const ids = decodeScopeIds(coupon.scope_ref_ids);
  if (!ids || ids.size === 0) throw new ApiError(400, 'error.coupon_scope_invalid');
  const skuIds = decodeScopeIds(coupon.scope_sku_ids);
  if (!skuIds) throw new ApiError(400, 'error.coupon_scope_invalid');

  let eligible = 0n;
  let eligibleQuantity = 0;
  let scopeMatched = 0;
  let wholesaleExcluded = 0;
  for (const item of items) {
    if (!ids.has(item.productId)) continue;
    if (skuIds.size > 0 && !skuIds.has(item.skuId)) continue;
    scopeMatched++;
    if (coupon.disabled_wholesale_price && item.wholesaleDiscount > 0n) {
      wholesaleExcluded++;
      continue;
    }
    eligible += item.totalPrice;
    if (item.quantity > 0) eligibleQuantity += item.quantity;
  }
  if (eligible <= 0n) {
    if (scopeMatched > 0 && wholesaleExcluded === scopeMatched) throw new ApiError(400, 'error.coupon_wholesale_disabled');
    throw new ApiError(400, 'error.coupon_scope_invalid');
  }
  if (eligible < parseMoney(coupon.min_amount)) throw new ApiError(400, 'error.coupon_min_amount');

  const value = parseMoney(coupon.value);
  let discount = 0n;
  const type = coupon.type.trim().toLowerCase();
  if (type === 'fixed') {
    if (value <= 0n) throw new ApiError(400, 'error.coupon_invalid');
    if (coupon.per_item_discount) {
      if (eligibleQuantity <= 0) throw new ApiError(400, 'error.coupon_scope_invalid');
      discount = value * BigInt(eligibleQuantity);
    } else {
      discount = value;
    }
  } else if (type === 'percent') {
    if (value <= 0n) throw new ApiError(400, 'error.coupon_invalid');
    discount = (eligible * value + 5000n) / 10000n;
  } else {
    throw new ApiError(400, 'error.coupon_invalid');
  }
  const maxDiscount = parseMoney(coupon.max_discount);
  if (maxDiscount > 0n && discount > maxDiscount) discount = maxDiscount;
  if (discount > eligible) discount = eligible;
  return { discount, coupon };
}

export interface CouponAllocPlan {
  item: { productId: number; skuId: number };
  totalAmount: bigint;
  wholesaleDiscount: bigint;
  couponDiscount: bigint;
}

export function applyCouponDiscountToItems(plans: CouponAllocPlan[], coupon: CouponRow, discountAmount: bigint): void {
  if (!coupon || discountAmount <= 0n) return;
  if (coupon.scope_type.trim().toLowerCase() !== 'product') throw new ApiError(400, 'error.coupon_scope_invalid');
  const ids = decodeScopeIds(coupon.scope_ref_ids);
  if (!ids) throw new ApiError(400, 'error.coupon_scope_invalid');
  const skuIds = decodeScopeIds(coupon.scope_sku_ids);
  if (!skuIds) throw new ApiError(400, 'error.coupon_scope_invalid');
  const eligibleIndexes: number[] = [];
  let eligibleTotal = 0n;
  let scopeMatched = 0;
  let wholesaleExcluded = 0;
  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];
    if (!ids.has(plan.item.productId)) continue;
    if (skuIds.size > 0 && !skuIds.has(plan.item.skuId)) continue;
    scopeMatched++;
    if (coupon.disabled_wholesale_price && plan.wholesaleDiscount > 0n) {
      wholesaleExcluded++;
      continue;
    }
    eligibleIndexes.push(i);
    eligibleTotal += plan.totalAmount;
  }
  if (!eligibleIndexes.length || eligibleTotal <= 0n) {
    if (scopeMatched > 0 && wholesaleExcluded === scopeMatched) throw new ApiError(400, 'error.coupon_wholesale_disabled');
    throw new ApiError(400, 'error.coupon_scope_invalid');
  }
  let remaining = discountAmount;
  for (let k = 0; k < eligibleIndexes.length; k++) {
    const idx = eligibleIndexes[k];
    const plan = plans[idx];
    if (k === eligibleIndexes.length - 1) {
      let alloc = remaining;
      if (alloc < 0n) alloc = 0n;
      if (alloc > plan.totalAmount) alloc = plan.totalAmount;
      plan.couponDiscount = alloc;
      break;
    }
    let alloc = (discountAmount * plan.totalAmount + eligibleTotal / 2n) / eligibleTotal;
    if (alloc > remaining) alloc = remaining;
    if (alloc < 0n) alloc = 0n;
    if (alloc > plan.totalAmount) alloc = plan.totalAmount;
    plan.couponDiscount = alloc;
    remaining -= alloc;
  }
}

export function couponDiscountTotal(plans: CouponAllocPlan[]): bigint {
  let total = 0n;
  for (const p of plans) total += p.couponDiscount;
  return total;
}

export { formatMoney };
