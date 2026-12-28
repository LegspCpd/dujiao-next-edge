import { randomBytes } from '../../core/crypto';
import { isTxGuardError, rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db, type Queryable } from '../../core/db';
import { ApiError, badRequest, notFound } from '../../core/http';
import { cmpMoney, formatMoney, moneyStr, parseMoney } from '../../core/money';
import { getAffiliateConfig, parseBool, parseStringArray } from '../../core/settings';

export const AFFILIATE_PROFILE_STATUS = { active: 'active', disabled: 'disabled' } as const;
export const AFFILIATE_COMMISSION_STATUS = {
  pendingConfirm: 'pending_confirm',
  available: 'available',
  withdrawn: 'withdrawn',
  rejected: 'rejected',
} as const;
export const AFFILIATE_WITHDRAW_STATUS = {
  pendingReview: 'pending_review',
  rejected: 'rejected',
  paid: 'paid',
} as const;

const AFFILIATE_CODE_LENGTH = 8;
const AFFILIATE_ATTRIBUTION_WINDOW_MS = 30 * 24 * 3600 * 1000;
const AFFILIATE_CLICK_DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export interface AffiliateSetting {
  enabled: boolean;
  commission_rate: number;
  confirm_days: number;
  min_withdraw_amount: number;
  withdraw_channels: string[];
}

export async function getAffiliateSetting(db: Db): Promise<AffiliateSetting> {
  const raw = await getAffiliateConfig(db);
  const rate = Number(raw.commission_rate ?? 0);
  const confirmDays = Number(raw.confirm_days ?? 0);
  const minWithdraw = Number(raw.min_withdraw_amount ?? 0);
  return {
    enabled: parseBool(raw.enabled, false),
    commission_rate: Number.isFinite(rate) ? Math.min(Math.max(Math.round(rate * 100) / 100, 0), 100) : 0,
    confirm_days: Number.isFinite(confirmDays) ? Math.min(Math.max(Math.trunc(confirmDays), 0), 3650) : 0,
    min_withdraw_amount: Number.isFinite(minWithdraw) && minWithdraw > 0 ? Math.round(minWithdraw * 100) / 100 : 0,
    withdraw_channels: parseStringArray(raw.withdraw_channels),
  };
}

export function normalizeAffiliateCode(raw: unknown): string {
  const code = String(raw ?? '').trim();
  return code.length > 32 ? code.slice(0, 32) : code;
}

function generateAffiliateCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(AFFILIATE_CODE_LENGTH);
  let out = '';
  for (let i = 0; i < AFFILIATE_CODE_LENGTH; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

// ---------- rate resolution ----------

function clampRate(value: unknown): bigint {
  let cents = parseMoney(value);
  if (cents < 0n) cents = 0n;
  if (cents > 10000n) cents = 10000n;
  return cents;
}

/** Resolve effective affiliate rate percent (2-decimal string) with SKU -> product -> global priority. */
export function resolveAffiliateRate(skuRate: unknown, productRate: unknown, globalRate: unknown): string {
  const productCents = productRate === null || productRate === undefined || productRate === '' ? null : clampRate(productRate);
  if (productCents !== null && productCents === 0n) return '0.00';
  if (skuRate !== null && skuRate !== undefined && skuRate !== '') return formatMoney(clampRate(skuRate));
  if (productCents !== null) return formatMoney(productCents);
  return formatMoney(clampRate(globalRate));
}

// ---------- profiles ----------

export interface AffiliateProfileRow {
  id: number;
  user_id: number;
  affiliate_code: string;
  status: string;
  created_at: string | null;
  updated_at: string | null;
}

export function mapAffiliateProfile(row: Record<string, unknown>): AffiliateProfileRow {
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    affiliate_code: rowString(row.affiliate_code),
    status: rowString(row.status),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export async function getProfileByUserId(db: Db, userId: number): Promise<AffiliateProfileRow | null> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM affiliate_profiles WHERE user_id = ? AND deleted_at IS NULL',
    [userId],
  );
  return row ? mapAffiliateProfile(row) : null;
}

export async function getProfileById(db: Db, id: number): Promise<AffiliateProfileRow | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM affiliate_profiles WHERE id = ? AND deleted_at IS NULL', [id]);
  return row ? mapAffiliateProfile(row) : null;
}

export async function getProfileByCode(db: Db, code: string): Promise<AffiliateProfileRow | null> {
  const normalized = String(code ?? '').trim().toUpperCase();
  if (!normalized) return null;
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM affiliate_profiles WHERE affiliate_code = ? AND deleted_at IS NULL',
    [normalized],
  );
  return row ? mapAffiliateProfile(row) : null;
}

export async function openAffiliate(db: Db, userId: number): Promise<AffiliateProfileRow> {
  if (!userId) throw new ApiError(401, 'error.user_disabled');
  const setting = await getAffiliateSetting(db);
  if (!setting.enabled) throw new ApiError(400, 'error.forbidden');
  const user = await db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [userId]);
  if (!user) throw notFound('error.user_not_found');
  if (rowString(user.status).toLowerCase() === 'disabled') throw new ApiError(401, 'error.user_disabled');
  const existing = await getProfileByUserId(db, userId);
  if (existing) return existing;
  const now = new Date().toISOString();
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = generateAffiliateCode();
    const dup = await db.get('SELECT id FROM affiliate_profiles WHERE affiliate_code = ?', [code]);
    if (dup) continue;
    const id = await db.nextId('affiliate_profiles');
    try {
      await db.run(
        `INSERT INTO affiliate_profiles (id, user_id, affiliate_code, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, userId, code, AFFILIATE_PROFILE_STATUS.active, now, now],
      );
    } catch (err) {
      const msg = String((err as Error)?.message || '').toLowerCase();
      if (msg.includes('unique') || msg.includes('duplicate')) continue;
      throw err;
    }
    const created = await getProfileById(db, id);
    if (created) return created;
  }
  throw new ApiError(500, 'error.save_failed');
}

export async function updateProfileStatus(db: Db, profileId: number, rawStatus: string): Promise<AffiliateProfileRow> {
  const status = String(rawStatus ?? '').trim();
  if (status !== AFFILIATE_PROFILE_STATUS.active && status !== AFFILIATE_PROFILE_STATUS.disabled) {
    throw badRequest('error.bad_request');
  }
  const profile = await getProfileById(db, profileId);
  if (!profile) throw notFound('error.bad_request');
  if (profile.status === status) return profile;
  await db.run('UPDATE affiliate_profiles SET status = ?, updated_at = ? WHERE id = ?', [status, new Date().toISOString(), profileId]);
  return (await getProfileById(db, profileId))!;
}

export async function batchUpdateProfileStatus(db: Db, ids: number[], rawStatus: string): Promise<number> {
  const status = String(rawStatus ?? '').trim();
  if (status !== AFFILIATE_PROFILE_STATUS.active && status !== AFFILIATE_PROFILE_STATUS.disabled) {
    throw badRequest('error.bad_request');
  }
  const unique = Array.from(new Set(ids.filter((id) => Number.isFinite(id) && id > 0)));
  if (!unique.length) return 0;
  const now = new Date().toISOString();
  let updated = 0;
  for (const id of unique) {
    const res = await db.run('UPDATE affiliate_profiles SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [status, now, id]);
    updated += res.changes;
  }
  return updated;
}

// ---------- attribution / clicks ----------

export async function resolveOrderAffiliateSnapshot(
  db: Db,
  userId: number,
  rawCode: unknown,
  rawVisitorKey: unknown,
): Promise<{ profileId: number | null; code: string }> {
  const setting = await getAffiliateSetting(db);
  if (!setting.enabled) return { profileId: null, code: '' };
  const visitorKey = String(rawVisitorKey ?? '').trim();
  if (visitorKey) {
    const since = new Date(Date.now() - AFFILIATE_ATTRIBUTION_WINDOW_MS).toISOString();
    const row = await db.get<Record<string, unknown>>(
      `SELECT p.* FROM affiliate_clicks c JOIN affiliate_profiles p ON p.id = c.affiliate_profile_id
       WHERE c.visitor_key = ? AND c.created_at >= ? AND p.status = ? AND p.deleted_at IS NULL
       ORDER BY c.created_at DESC, c.id DESC LIMIT 1`,
      [visitorKey, since, AFFILIATE_PROFILE_STATUS.active],
    );
    if (row) {
      const profile = mapAffiliateProfile(row);
      if (userId > 0 && profile.user_id === userId) return { profileId: null, code: '' };
      return { profileId: profile.id, code: profile.affiliate_code };
    }
  }
  const code = normalizeAffiliateCode(rawCode);
  if (!code) return { profileId: null, code: '' };
  const profile = await getProfileByCode(db, code);
  if (!profile || profile.status !== AFFILIATE_PROFILE_STATUS.active) return { profileId: null, code: '' };
  if (userId > 0 && profile.user_id === userId) return { profileId: null, code: '' };
  return { profileId: profile.id, code: profile.affiliate_code };
}

export async function trackAffiliateClick(
  db: Db,
  input: { affiliateCode: string; visitorKey?: string; landingPath?: string; referrer?: string; clientIp?: string; userAgent?: string },
): Promise<void> {
  const code = normalizeAffiliateCode(input.affiliateCode);
  if (!code) return;
  const setting = await getAffiliateSetting(db);
  if (!setting.enabled) return;
  const profile = await getProfileByCode(db, code);
  if (!profile || profile.status !== AFFILIATE_PROFILE_STATUS.active) return;
  const visitorKey = String(input.visitorKey ?? '').trim();
  const landingPath = String(input.landingPath ?? '').trim();
  if (visitorKey) {
    const since = new Date(Date.now() - AFFILIATE_CLICK_DEDUPE_WINDOW_MS).toISOString();
    const where = ['affiliate_profile_id = ?', 'visitor_key = ?', 'created_at >= ?'];
    const params: unknown[] = [profile.id, visitorKey, since];
    if (landingPath) {
      where.push('landing_path = ?');
      params.push(landingPath);
    }
    const dup = await db.get(`SELECT id FROM affiliate_clicks WHERE ${where.join(' AND ')} LIMIT 1`, params);
    if (dup) return;
  }
  const id = await db.nextId('affiliate_clicks');
  await db.run(
    `INSERT INTO affiliate_clicks (id, affiliate_profile_id, visitor_key, landing_path, referrer, client_ip, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      profile.id,
      visitorKey,
      landingPath,
      String(input.referrer ?? '').trim(),
      String(input.clientIp ?? '').trim(),
      String(input.userAgent ?? '').trim(),
      new Date().toISOString(),
    ],
  );
}

// ---------- stats ----------

export interface AffiliateStats {
  click_count: number;
  valid_order_count: number;
  conversion_rate: number;
  pending_commission: string;
  available_commission: string;
  withdrawn_commission: string;
}

function calcConversion(validOrders: number, clicks: number): number {
  if (clicks <= 0 || validOrders <= 0) return 0;
  return Math.round((validOrders / clicks) * 100 * 100) / 100;
}

async function sumCommission(db: Db, profileId: number, statuses: string[], unboundOnly = false): Promise<string> {
  if (!statuses.length) return '0.00';
  const placeholders = statuses.map(() => '?').join(',');
  const row = await db.get<{ total: unknown }>(
    `SELECT COALESCE(SUM(commission_amount), 0) AS total FROM affiliate_commissions
     WHERE affiliate_profile_id = ? AND status IN (${placeholders}) AND deleted_at IS NULL${unboundOnly ? ' AND withdraw_request_id IS NULL' : ''}`,
    [profileId, ...statuses],
  );
  return moneyStr(row?.total ?? 0);
}

export async function buildProfileStats(db: Db, profileId: number): Promise<AffiliateStats> {
  const clickRow = await db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM affiliate_clicks WHERE affiliate_profile_id = ?', [profileId]);
  const clicks = rowInt(clickRow?.total);
  const orderRow = await db.get<{ total: unknown }>(
    `SELECT COUNT(DISTINCT order_id) AS total FROM affiliate_commissions
     WHERE affiliate_profile_id = ? AND status IN (?, ?, ?) AND deleted_at IS NULL`,
    [profileId, AFFILIATE_COMMISSION_STATUS.pendingConfirm, AFFILIATE_COMMISSION_STATUS.available, AFFILIATE_COMMISSION_STATUS.withdrawn],
  );
  const validOrders = rowInt(orderRow?.total);
  return {
    click_count: clicks,
    valid_order_count: validOrders,
    conversion_rate: calcConversion(validOrders, clicks),
    pending_commission: await sumCommission(db, profileId, [AFFILIATE_COMMISSION_STATUS.pendingConfirm]),
    available_commission: await sumCommission(db, profileId, [AFFILIATE_COMMISSION_STATUS.available], true),
    withdrawn_commission: await sumCommission(db, profileId, [AFFILIATE_COMMISSION_STATUS.withdrawn]),
  };
}

export async function getUserDashboard(db: Db, userId: number): Promise<Record<string, unknown>> {
  const empty = {
    opened: false,
    affiliate_code: '',
    status: '',
    promotion_path: '',
    click_count: 0,
    valid_order_count: 0,
    conversion_rate: 0,
    pending_commission: '0.00',
    available_commission: '0.00',
    withdrawn_commission: '0.00',
  };
  if (!userId) return empty;
  const profile = await getProfileByUserId(db, userId);
  if (!profile) return empty;
  const stats = await buildProfileStats(db, profile.id);
  return {
    opened: true,
    affiliate_code: profile.affiliate_code,
    status: profile.status,
    promotion_path: `/?aff=${profile.affiliate_code}`,
    click_count: stats.click_count,
    valid_order_count: stats.valid_order_count,
    conversion_rate: stats.conversion_rate,
    pending_commission: stats.pending_commission,
    available_commission: stats.available_commission,
    withdrawn_commission: stats.withdrawn_commission,
  };
}

export async function getProductRates(db: Db, userId: number, productId: number): Promise<Record<string, unknown>> {
  if (!userId || !productId) throw badRequest('error.bad_request');
  const setting = await getAffiliateSetting(db);
  if (!setting.enabled) throw new ApiError(400, 'error.forbidden');
  const profile = await getProfileByUserId(db, userId);
  if (!profile || profile.status !== AFFILIATE_PROFILE_STATUS.active) throw badRequest('error.bad_request');
  const product = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [productId]);
  if (!product || !rowInt(product.is_active)) throw notFound('error.product_not_found');
  const globalRate = formatMoney(parseMoney(setting.commission_rate));
  const productRate = resolveAffiliateRate(null, product.affiliate_rate_percent, globalRate);
  const skus = await db.all<Record<string, unknown>>(
    'SELECT * FROM product_skus WHERE product_id = ? AND deleted_at IS NULL AND is_active = ? ORDER BY sort_order ASC, id ASC',
    [productId, true],
  );
  return {
    rate_percent: productRate,
    skus: skus.map((sku) => ({
      sku_id: rowInt(sku.id),
      rate_percent: resolveAffiliateRate(sku.affiliate_rate_percent, product.affiliate_rate_percent, globalRate),
    })),
  };
}

// ---------- commissions ----------

export interface CommissionRow {
  id: number;
  affiliate_profile_id: number;
  order_id: number;
  order_item_id: number | null;
  commission_type: string;
  base_amount: string;
  rate_percent: string;
  commission_amount: string;
  status: string;
  confirm_at: string | null;
  available_at: string | null;
  withdraw_request_id: number | null;
  invalid_reason: string;
  created_at: string | null;
  updated_at: string | null;
}

export function mapCommission(row: Record<string, unknown>): CommissionRow {
  return {
    id: rowInt(row.id),
    affiliate_profile_id: rowInt(row.affiliate_profile_id),
    order_id: rowInt(row.order_id),
    order_item_id: rowIntOrNull(row.order_item_id),
    commission_type: rowString(row.commission_type),
    base_amount: moneyStr(row.base_amount),
    rate_percent: moneyStr(row.rate_percent),
    commission_amount: moneyStr(row.commission_amount),
    status: rowString(row.status),
    confirm_at: rowTime(row.confirm_at),
    available_at: rowTime(row.available_at),
    withdraw_request_id: rowIntOrNull(row.withdraw_request_id),
    invalid_reason: rowString(row.invalid_reason),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function commissionPresenter(row: CommissionRow): Record<string, unknown> {
  return {
    id: row.id,
    commission_type: row.commission_type,
    commission_amount: row.commission_amount,
    status: row.status,
    confirm_at: row.confirm_at,
    available_at: row.available_at,
    created_at: row.created_at,
  };
}

export async function confirmDueCommissions(db: Db, now = new Date()): Promise<void> {
  const nowIso = now.toISOString();
  await db.run(
    `UPDATE affiliate_commissions SET status = ?, available_at = ?, updated_at = ?
     WHERE status = ? AND confirm_at IS NOT NULL AND confirm_at <= ? AND withdraw_request_id IS NULL AND deleted_at IS NULL`,
    [AFFILIATE_COMMISSION_STATUS.available, nowIso, nowIso, AFFILIATE_COMMISSION_STATUS.pendingConfirm, nowIso],
  );
}

interface CommissionCalc {
  baseAmount: bigint;
  commissionAmount: bigint;
  ratePercent: string;
}

async function calculateCommission(db: Db, orderId: number, globalRatePercent: number): Promise<CommissionCalc> {
  const order = await db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [orderId]);
  if (!order) return { baseAmount: 0n, commissionAmount: 0n, ratePercent: '0.00' };
  const children = await db.all<Record<string, unknown>>(
    'SELECT * FROM orders WHERE parent_id = ? AND deleted_at IS NULL ORDER BY id ASC',
    [orderId],
  );
  const orderIds = children.length ? children.map((c) => rowInt(c.id)) : [orderId];
  const items: Array<Record<string, unknown>> = [];
  for (const oid of orderIds) {
    const rows = await db.all<Record<string, unknown>>('SELECT * FROM order_items WHERE order_id = ? AND deleted_at IS NULL', [oid]);
    items.push(...rows);
  }
  if (!items.length) return { baseAmount: 0n, commissionAmount: 0n, ratePercent: '0.00' };
  const productIds = Array.from(new Set(items.map((it) => rowInt(it.product_id)).filter((id) => id > 0)));
  const skuIds = Array.from(new Set(items.map((it) => rowInt(it.sku_id)).filter((id) => id > 0)));
  const productMap = new Map<number, Record<string, unknown>>();
  for (const pid of productIds) {
    const p = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [pid]);
    if (p) productMap.set(pid, p);
  }
  const skuMap = new Map<number, Record<string, unknown>>();
  for (const sid of skuIds) {
    const s = await db.get<Record<string, unknown>>('SELECT * FROM product_skus WHERE id = ? AND deleted_at IS NULL', [sid]);
    if (s) skuMap.set(sid, s);
  }
  const globalRate = formatMoney(parseMoney(globalRatePercent));
  let baseTotal = 0n;
  // commissionRawScaled = sum(payable_cents * rate_cents), i.e. commission in 1/10000 cent units.
  // Accumulating without per-item rounding matches Go's decimal math and rounds only once at the end.
  let commissionRawScaled = 0n;
  for (const item of items) {
    const product = productMap.get(rowInt(item.product_id));
    if (!product) continue;
    const payable = parseMoney(item.total_price) - parseMoney(item.coupon_discount);
    if (payable <= 0n) continue;
    const sku = rowInt(item.sku_id) > 0 ? skuMap.get(rowInt(item.sku_id)) : undefined;
    const rate = resolveAffiliateRate(sku?.affiliate_rate_percent, product.affiliate_rate_percent, globalRate);
    const rateCents = parseMoney(rate);
    if (rateCents <= 0n) continue;
    baseTotal += payable;
    commissionRawScaled += payable * rateCents;
  }
  const commissionTotal = (commissionRawScaled + 5000n) / 10000n;
  let ratePercent = '0.00';
  if (baseTotal > 0n) {
    // weighted average rate (percent * 100) = commissionRawScaled / baseTotal
    ratePercent = formatMoney((commissionRawScaled + baseTotal / 2n) / baseTotal);
  }
  return { baseAmount: baseTotal, commissionAmount: commissionTotal, ratePercent };
}

export async function handleOrderPaid(db: Db, orderId: number): Promise<void> {
  if (!orderId) return;
  const setting = await getAffiliateSetting(db);
  if (!setting.enabled) return;
  const order = await db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [orderId]);
  if (!order) return;
  const status = rowString(order.status);
  if (status === 'refunded' || status === 'canceled') return;
  let profile: AffiliateProfileRow | null = null;
  const profileId = rowIntOrNull(order.affiliate_profile_id);
  if (profileId && profileId > 0) profile = await getProfileById(db, profileId);
  else if (rowString(order.affiliate_code)) profile = await getProfileByCode(db, rowString(order.affiliate_code));
  if (!profile || profile.status !== AFFILIATE_PROFILE_STATUS.active) return;
  const orderUserId = rowInt(order.user_id);
  if (orderUserId > 0 && profile.user_id === orderUserId) return;
  const existing = await db.get(
    'SELECT id FROM affiliate_commissions WHERE order_id = ? AND affiliate_profile_id = ? AND commission_type = ? AND deleted_at IS NULL',
    [orderId, profile.id, 'order'],
  );
  if (existing) return;
  const calc = await calculateCommission(db, orderId, setting.commission_rate);
  if (calc.commissionAmount <= 0n) return;
  const paidAt = rowTime(order.paid_at) || new Date().toISOString();
  let commissionStatus: string = AFFILIATE_COMMISSION_STATUS.pendingConfirm;
  let confirmAt: string | null = null;
  let availableAt: string | null = null;
  if (setting.confirm_days <= 0) {
    commissionStatus = AFFILIATE_COMMISSION_STATUS.available;
    availableAt = paidAt;
  } else {
    confirmAt = new Date(new Date(paidAt).getTime() + setting.confirm_days * 24 * 3600 * 1000).toISOString();
  }
  const id = await db.nextId('affiliate_commissions');
  const now = new Date().toISOString();
  try {
    await db.run(
      `INSERT INTO affiliate_commissions (id, affiliate_profile_id, order_id, commission_type, base_amount, rate_percent,
        commission_amount, status, confirm_at, available_at, invalid_reason, created_at, updated_at)
       VALUES (?, ?, ?, 'order', ?, ?, ?, ?, ?, ?, '', ?, ?)`,
      [
        id,
        profile.id,
        orderId,
        formatMoney(calc.baseAmount),
        calc.ratePercent,
        formatMoney(calc.commissionAmount),
        commissionStatus,
        confirmAt,
        availableAt,
        now,
        now,
      ],
    );
  } catch (err) {
    const msg = String((err as Error)?.message || '').toLowerCase();
    if (msg.includes('unique') || msg.includes('duplicate')) return;
    throw err;
  }
}

export async function handleOrderCanceled(db: Db, orderId: number, reason = 'order_canceled'): Promise<void> {
  if (!orderId) return;
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM affiliate_commissions WHERE order_id = ? AND status IN (?, ?) AND deleted_at IS NULL`,
    [orderId, AFFILIATE_COMMISSION_STATUS.pendingConfirm, AFFILIATE_COMMISSION_STATUS.available],
  );
  const now = new Date().toISOString();
  const reasonText = String(reason || '').trim() || 'order_canceled';
  for (const row of rows) {
    if (rowIntOrNull(row.withdraw_request_id)) continue;
    await db.run('UPDATE affiliate_commissions SET status = ?, invalid_reason = ?, updated_at = ? WHERE id = ?', [
      AFFILIATE_COMMISSION_STATUS.rejected,
      reasonText,
      now,
      rowInt(row.id),
    ]);
  }
}

export async function handleOrderRefunded(
  db: Queryable,
  order: { id: number; total_amount: string },
  refundDelta: string,
  refundedBefore: string,
  reason = 'order_refunded',
): Promise<void> {
  if (!order?.id) return;
  const delta = parseMoney(refundDelta);
  if (delta <= 0n) return;
  const total = parseMoney(order.total_amount);
  if (total <= 0n) return;
  let before = parseMoney(refundedBefore);
  if (before < 0n) before = 0n;
  if (before > total) before = total;
  const remaining = total - before;
  if (remaining <= 0n) return;
  let effectiveDelta = delta;
  if (effectiveDelta > remaining) effectiveDelta = remaining;
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM affiliate_commissions WHERE order_id = ? AND status IN (?, ?) AND deleted_at IS NULL`,
    [order.id, AFFILIATE_COMMISSION_STATUS.pendingConfirm, AFFILIATE_COMMISSION_STATUS.available],
  );
  if (!rows.length) return;
  const now = new Date().toISOString();
  const reasonText = String(reason || '').trim() || 'order_refunded';
  for (const row of rows) {
    if (rowIntOrNull(row.withdraw_request_id)) continue;
    const currentCommission = parseMoney(row.commission_amount);
    if (currentCommission <= 0n) {
      await db.run(
        'UPDATE affiliate_commissions SET status = ?, invalid_reason = ?, confirm_at = NULL, available_at = NULL, updated_at = ? WHERE id = ?',
        [AFFILIATE_COMMISSION_STATUS.rejected, reasonText, now, rowInt(row.id)],
      );
      continue;
    }
    const deduct = (currentCommission * effectiveDelta + remaining / 2n) / remaining;
    let nextCommission = currentCommission - deduct;
    if (nextCommission < 0n) nextCommission = 0n;
    const currentBase = parseMoney(row.base_amount);
    let nextBase = currentBase;
    if (currentBase > 0n) {
      nextBase = currentBase - (currentBase * effectiveDelta + remaining / 2n) / remaining;
      if (nextBase < 0n) nextBase = 0n;
    }
    if (nextCommission <= 0n) {
      await db.run(
        `UPDATE affiliate_commissions SET commission_amount = ?, base_amount = ?, status = ?, invalid_reason = ?,
          confirm_at = NULL, available_at = NULL, updated_at = ? WHERE id = ?`,
        [formatMoney(nextCommission), formatMoney(nextBase), AFFILIATE_COMMISSION_STATUS.rejected, reasonText, now, rowInt(row.id)],
      );
    } else {
      await db.run('UPDATE affiliate_commissions SET commission_amount = ?, base_amount = ?, updated_at = ? WHERE id = ?', [
        formatMoney(nextCommission),
        formatMoney(nextBase),
        now,
        rowInt(row.id),
      ]);
    }
  }
}

// ---------- withdraws ----------

export interface WithdrawRow {
  id: number;
  affiliate_profile_id: number;
  amount: string;
  channel: string;
  account: string;
  status: string;
  reject_reason: string;
  processed_by: number | null;
  processed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export function mapWithdraw(row: Record<string, unknown>): WithdrawRow {
  return {
    id: rowInt(row.id),
    affiliate_profile_id: rowInt(row.affiliate_profile_id),
    amount: moneyStr(row.amount),
    channel: rowString(row.channel),
    account: rowString(row.account),
    status: rowString(row.status),
    reject_reason: rowString(row.reject_reason),
    processed_by: rowIntOrNull(row.processed_by),
    processed_at: rowTime(row.processed_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function withdrawPresenter(row: WithdrawRow): Record<string, unknown> {
  return {
    id: row.id,
    amount: row.amount,
    channel: row.channel,
    account: row.account,
    status: row.status,
    ...(row.reject_reason ? { reject_reason: row.reject_reason } : {}),
    created_at: row.created_at,
  };
}

function buildSplitCommissionType(sourceId: number): string {
  const suffix = String(Date.now() % 1000000);
  const base = `sp${sourceId.toString(36)}`;
  const result = base + suffix;
  return result.length > 20 ? result.slice(0, 20) : result;
}

export type AffiliateWithdrawErrorCode =
  | 'not_opened'
  | 'withdraw_amount_invalid'
  | 'withdraw_channel_invalid'
  | 'withdraw_insufficient';

export class AffiliateWithdrawError extends ApiError {
  constructor(public readonly code: AffiliateWithdrawErrorCode) {
    super(400, 'error.bad_request');
    this.name = 'AffiliateWithdrawError';
  }
}

export async function applyWithdraw(
  db: Db,
  userId: number,
  input: { amount: string; channel: string; account: string },
): Promise<WithdrawRow> {
  if (!userId) throw new AffiliateWithdrawError('not_opened');
  const setting = await getAffiliateSetting(db);
  if (!setting.enabled) throw new ApiError(400, 'error.forbidden');
  const amount = parseMoney(input.amount);
  if (amount <= 0n) throw new AffiliateWithdrawError('withdraw_amount_invalid');
  const minAmount = parseMoney(setting.min_withdraw_amount);
  if (amount < minAmount) throw new AffiliateWithdrawError('withdraw_amount_invalid');
  const channel = String(input.channel ?? '').trim();
  const account = String(input.account ?? '').trim();
  if (!channel || !account) throw new AffiliateWithdrawError('withdraw_channel_invalid');
  if (setting.withdraw_channels.length) {
    const target = channel.toLowerCase();
    if (!setting.withdraw_channels.some((c) => c.trim().toLowerCase() === target)) {
      throw new AffiliateWithdrawError('withdraw_channel_invalid');
    }
  }
  await confirmDueCommissions(db);
  const withdrawId = await db.nextId('affiliate_withdraw_requests');
  const splitId = await db.nextId('affiliate_commissions');
  for (let attempt = 0; ; attempt++) {
    const profile = await getProfileByUserId(db, userId);
    if (!profile || profile.status !== AFFILIATE_PROFILE_STATUS.active) throw new AffiliateWithdrawError('not_opened');
    const available = await db.all<Record<string, unknown>>(
      `SELECT * FROM affiliate_commissions WHERE affiliate_profile_id = ? AND status = ? AND withdraw_request_id IS NULL AND deleted_at IS NULL
       ORDER BY id ASC`,
      [profile.id, AFFILIATE_COMMISSION_STATUS.available],
    );
    const now = new Date().toISOString();
    const selectedIds: number[] = [];
    const splits: Array<{ sourceId: number; sourceAmount: bigint; boundAmount: bigint; remainAmount: bigint }> = [];
    let remaining = amount;
    for (const row of available) {
      if (remaining <= 0n) break;
      const rowAmount = parseMoney(row.commission_amount);
      if (rowAmount <= 0n) continue;
      if (rowAmount <= remaining) {
        selectedIds.push(rowInt(row.id));
        remaining -= rowAmount;
        continue;
      }
      const boundAmount = remaining;
      const remainAmount = rowAmount - boundAmount;
      splits.push({ sourceId: rowInt(row.id), sourceAmount: rowAmount, boundAmount, remainAmount });
      selectedIds.push(rowInt(row.id));
      remaining = 0n;
      break;
    }
    if (remaining > 0n) throw new AffiliateWithdrawError('withdraw_insufficient');
    const placeholders = selectedIds.map(() => '?').join(',');
    const claimWhere = [
      `(SELECT COUNT(*) FROM affiliate_commissions WHERE id IN (${placeholders}) AND status = ? AND withdraw_request_id IS NULL AND deleted_at IS NULL) = ${selectedIds.length}`,
    ];
    const claimParams: unknown[] = [...selectedIds, AFFILIATE_COMMISSION_STATUS.available];
    if (splits.length) {
      claimWhere.push('(SELECT commission_amount FROM affiliate_commissions WHERE id = ?) = ?');
      claimParams.push(splits[0].sourceId, formatMoney(splits[0].sourceAmount));
    }
    try {
      await db.tx(async (tx) => {
        await tx.run(
          `INSERT INTO affiliate_withdraw_requests (id, affiliate_profile_id, amount, channel, account, status, reject_reason, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, '', ?, ?
           WHERE ${claimWhere.join(' AND ')}`,
          [withdrawId, profile.id, formatMoney(amount), channel, account, AFFILIATE_WITHDRAW_STATUS.pendingReview, now, now, ...claimParams],
        );
        await tx.guard(`(SELECT COUNT(*) FROM affiliate_withdraw_requests WHERE id = ${withdrawId}) = 1`);
        for (const split of splits) {
          const source = available.find((r) => rowInt(r.id) === split.sourceId)!;
          await tx.run('UPDATE affiliate_commissions SET commission_amount = ?, updated_at = ? WHERE id = ?', [
            formatMoney(split.boundAmount),
            now,
            split.sourceId,
          ]);
          await tx.run(
            `INSERT INTO affiliate_commissions (id, affiliate_profile_id, order_id, order_item_id, commission_type, base_amount, rate_percent,
              commission_amount, status, confirm_at, available_at, withdraw_request_id, invalid_reason, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, '', ?, ?)`,
            [
              splitId,
              profile.id,
              rowInt(source.order_id),
              rowIntOrNull(source.order_item_id),
              buildSplitCommissionType(split.sourceId),
              formatMoney(parseMoney(source.base_amount)),
              moneyStr(source.rate_percent),
              formatMoney(split.remainAmount),
              AFFILIATE_COMMISSION_STATUS.available,
              now,
              now,
              now,
            ],
          );
        }
        await tx.run(
          `UPDATE affiliate_commissions SET withdraw_request_id = ?, updated_at = ?
           WHERE id IN (${placeholders}) AND withdraw_request_id IS NULL AND status = ? AND deleted_at IS NULL`,
          [withdrawId, now, ...selectedIds, AFFILIATE_COMMISSION_STATUS.available],
        );
      });
      break;
    } catch (err) {
      if (isTxGuardError(err) && attempt < 2) continue;
      throw err;
    }
  }
  const created = await db.get<Record<string, unknown>>('SELECT * FROM affiliate_withdraw_requests WHERE id = ?', [withdrawId]);
  return mapWithdraw(created!);
}

export async function reviewWithdraw(
  db: Db,
  adminId: number,
  withdrawId: number,
  action: string,
  rejectReason: string,
): Promise<WithdrawRow> {
  const act = String(action ?? '').trim().toLowerCase();
  if (act !== 'reject' && act !== 'pay') throw badRequest('error.bad_request');
  const reason = String(rejectReason ?? '').trim();
  for (let attempt = 0; ; attempt++) {
    const req = await db.get<Record<string, unknown>>('SELECT * FROM affiliate_withdraw_requests WHERE id = ? AND deleted_at IS NULL', [withdrawId]);
    if (!req) throw notFound('error.bad_request');
    if (rowString(req.status) !== AFFILIATE_WITHDRAW_STATUS.pendingReview) throw badRequest('error.bad_request');
    const commissions = await db.all<Record<string, unknown>>(
      'SELECT id FROM affiliate_commissions WHERE withdraw_request_id = ? AND deleted_at IS NULL',
      [withdrawId],
    );
    const now = new Date().toISOString();
    const nextStatus = act === 'reject' ? AFFILIATE_WITHDRAW_STATUS.rejected : AFFILIATE_WITHDRAW_STATUS.paid;
    const nextReason = act === 'reject' ? reason : '';
    try {
      await db.tx(async (tx) => {
        await tx.run(
          `UPDATE affiliate_withdraw_requests SET status = ?, reject_reason = ?, processed_by = ?, processed_at = ?, updated_at = ?
           WHERE id = ? AND status = ? AND deleted_at IS NULL`,
          [nextStatus, nextReason, adminId, now, now, withdrawId, AFFILIATE_WITHDRAW_STATUS.pendingReview],
        );
        await tx.guard(
          `(SELECT status FROM affiliate_withdraw_requests WHERE id = ${withdrawId}) = '${nextStatus}' AND (SELECT processed_at FROM affiliate_withdraw_requests WHERE id = ${withdrawId}) = '${now}'`,
        );
        for (const c of commissions) {
          if (act === 'reject') {
            await tx.run('UPDATE affiliate_commissions SET withdraw_request_id = NULL, updated_at = ? WHERE id = ?', [now, rowInt(c.id)]);
          } else {
            await tx.run('UPDATE affiliate_commissions SET status = ?, updated_at = ? WHERE id = ?', [
              AFFILIATE_COMMISSION_STATUS.withdrawn,
              now,
              rowInt(c.id),
            ]);
          }
        }
      });
      break;
    } catch (err) {
      if (isTxGuardError(err) && attempt < 2) continue;
      throw err;
    }
  }
  const updated = await db.get<Record<string, unknown>>('SELECT * FROM affiliate_withdraw_requests WHERE id = ?', [withdrawId]);
  return mapWithdraw(updated!);
}

// ---------- list queries ----------

export async function listUserCommissions(
  db: Db,
  userId: number,
  page: number,
  pageSize: number,
  status: string,
): Promise<{ rows: CommissionRow[]; total: number }> {
  const profile = await getProfileByUserId(db, userId);
  if (!profile) return { rows: [], total: 0 };
  const where = ['affiliate_profile_id = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [profile.id];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const whereSql = where.join(' AND ');
  const countRow = await db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM affiliate_commissions WHERE ${whereSql}`, params);
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM affiliate_commissions WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { rows: rows.map(mapCommission), total: rowInt(countRow?.total) };
}

export async function listUserWithdraws(
  db: Db,
  userId: number,
  page: number,
  pageSize: number,
  status: string,
): Promise<{ rows: WithdrawRow[]; total: number }> {
  const profile = await getProfileByUserId(db, userId);
  if (!profile) return { rows: [], total: 0 };
  const where = ['affiliate_profile_id = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [profile.id];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const whereSql = where.join(' AND ');
  const countRow = await db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM affiliate_withdraw_requests WHERE ${whereSql}`, params);
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM affiliate_withdraw_requests WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { rows: rows.map(mapWithdraw), total: rowInt(countRow?.total) };
}

export async function listAdminUsers(
  db: Db,
  filter: { page: number; pageSize: number; userId: number; status: string; code: string; keyword: string },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = ['p.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (filter.userId > 0) {
    where.push('p.user_id = ?');
    params.push(filter.userId);
  }
  if (filter.status) {
    where.push('p.status = ?');
    params.push(filter.status);
  }
  if (filter.code) {
    where.push('p.affiliate_code = ?');
    params.push(filter.code.trim().toUpperCase());
  }
  if (filter.keyword) {
    where.push('(u.email LIKE ? OR u.display_name LIKE ? OR p.affiliate_code LIKE ?)');
    const like = `%${filter.keyword}%`;
    params.push(like, like, like);
  }
  const whereSql = where.join(' AND ');
  const countRow = await db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM affiliate_profiles p LEFT JOIN users u ON u.id = p.user_id WHERE ${whereSql}`,
    params,
  );
  const rows = await db.all<Record<string, unknown>>(
    `SELECT p.*, u.email AS user_email, u.display_name AS user_display_name, u.status AS user_status
     FROM affiliate_profiles p LEFT JOIN users u ON u.id = p.user_id
     WHERE ${whereSql} ORDER BY p.id DESC LIMIT ? OFFSET ?`,
    [...params, filter.pageSize, (filter.page - 1) * filter.pageSize],
  );
  const result: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const profile = mapAffiliateProfile(row);
    const stats = await buildProfileStats(db, profile.id);
    result.push({
      profile: {
        id: profile.id,
        user_id: profile.user_id,
        code: profile.affiliate_code,
        status: profile.status,
        created_at: profile.created_at,
        updated_at: profile.updated_at,
        user: {
          id: profile.user_id,
          email: rowString(row.user_email),
          display_name: rowString(row.user_display_name),
          status: rowString(row.user_status),
        },
      },
      stats,
    });
  }
  return { rows: result, total: rowInt(countRow?.total) };
}

export async function listAdminCommissions(
  db: Db,
  filter: { page: number; pageSize: number; profileId: number; orderNo: string; status: string; keyword: string },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = ['c.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (filter.profileId > 0) {
    where.push('c.affiliate_profile_id = ?');
    params.push(filter.profileId);
  }
  if (filter.orderNo) {
    where.push('o.order_no LIKE ?');
    params.push(`%${filter.orderNo}%`);
  }
  if (filter.status) {
    where.push('c.status = ?');
    params.push(filter.status);
  }
  if (filter.keyword) {
    where.push('(o.order_no LIKE ? OR p.affiliate_code LIKE ? OR u.email LIKE ?)');
    const like = `%${filter.keyword}%`;
    params.push(like, like, like);
  }
  const whereSql = where.join(' AND ');
  const from = `FROM affiliate_commissions c
    LEFT JOIN orders o ON o.id = c.order_id
    LEFT JOIN affiliate_profiles p ON p.id = c.affiliate_profile_id
    LEFT JOIN users u ON u.id = p.user_id`;
  const countRow = await db.get<{ total: unknown }>(`SELECT COUNT(*) AS total ${from} WHERE ${whereSql}`, params);
  const rows = await db.all<Record<string, unknown>>(
    `SELECT c.*, o.order_no AS order_no, p.affiliate_code AS affiliate_code, p.user_id AS affiliate_user_id,
       u.email AS user_email, u.display_name AS user_display_name
     ${from} WHERE ${whereSql} ORDER BY c.id DESC LIMIT ? OFFSET ?`,
    [...params, filter.pageSize, (filter.page - 1) * filter.pageSize],
  );
  const result = rows.map((row) => {
    const c = mapCommission(row);
    return {
      id: c.id,
      affiliate_profile_id: c.affiliate_profile_id,
      order_id: c.order_id,
      order_no: rowString(row.order_no),
      commission_type: c.commission_type,
      base_amount: c.base_amount,
      rate_percent: c.rate_percent,
      commission_amount: c.commission_amount,
      status: c.status,
      confirm_at: c.confirm_at,
      available_at: c.available_at,
      withdraw_request_id: c.withdraw_request_id,
      invalid_reason: c.invalid_reason,
      created_at: c.created_at,
      updated_at: c.updated_at,
      affiliate_profile: {
        id: c.affiliate_profile_id,
        user_id: rowInt(row.affiliate_user_id),
        code: rowString(row.affiliate_code),
        user: {
          id: rowInt(row.affiliate_user_id),
          email: rowString(row.user_email),
          display_name: rowString(row.user_display_name),
        },
      },
      order: { id: c.order_id, order_no: rowString(row.order_no) },
    };
  });
  return { rows: result, total: rowInt(countRow?.total) };
}

export async function listAdminWithdraws(
  db: Db,
  filter: { page: number; pageSize: number; profileId: number; status: string; keyword: string },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = ['w.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (filter.profileId > 0) {
    where.push('w.affiliate_profile_id = ?');
    params.push(filter.profileId);
  }
  if (filter.status) {
    where.push('w.status = ?');
    params.push(filter.status);
  }
  if (filter.keyword) {
    where.push('(w.account LIKE ? OR w.channel LIKE ? OR p.affiliate_code LIKE ? OR u.email LIKE ?)');
    const like = `%${filter.keyword}%`;
    params.push(like, like, like, like);
  }
  const whereSql = where.join(' AND ');
  const from = `FROM affiliate_withdraw_requests w
    LEFT JOIN affiliate_profiles p ON p.id = w.affiliate_profile_id
    LEFT JOIN users u ON u.id = p.user_id`;
  const countRow = await db.get<{ total: unknown }>(`SELECT COUNT(*) AS total ${from} WHERE ${whereSql}`, params);
  const rows = await db.all<Record<string, unknown>>(
    `SELECT w.*, p.affiliate_code AS affiliate_code, p.user_id AS affiliate_user_id,
       u.email AS user_email, u.display_name AS user_display_name
     ${from} WHERE ${whereSql} ORDER BY w.id DESC LIMIT ? OFFSET ?`,
    [...params, filter.pageSize, (filter.page - 1) * filter.pageSize],
  );
  const result = rows.map((row) => {
    const w = mapWithdraw(row);
    return {
      id: w.id,
      affiliate_profile_id: w.affiliate_profile_id,
      amount: w.amount,
      channel: w.channel,
      account: w.account,
      status: w.status,
      reject_reason: w.reject_reason,
      processed_by: w.processed_by,
      processed_at: w.processed_at,
      created_at: w.created_at,
      updated_at: w.updated_at,
      affiliate_profile: {
        id: w.affiliate_profile_id,
        user_id: rowInt(row.affiliate_user_id),
        code: rowString(row.affiliate_code),
        user: {
          id: rowInt(row.affiliate_user_id),
          email: rowString(row.user_email),
          display_name: rowString(row.user_display_name),
        },
      },
    };
  });
  return { rows: result, total: rowInt(countRow?.total) };
}

export function affiliateProfilePresenter(profile: AffiliateProfileRow): Record<string, unknown> {
  return {
    id: profile.id,
    code: profile.affiliate_code,
    status: profile.status,
    created_at: profile.created_at,
  };
}

export { rowJson, cmpMoney };
