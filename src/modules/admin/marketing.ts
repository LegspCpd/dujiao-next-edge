import { verifyCaptcha } from '../../core/captcha';
import { randomBytes } from '../../core/crypto';
import { rowBool, rowInt, rowIntOrNull, rowJson, rowString, rowStringOrNull, rowTime, type Db } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { getSiteConfig } from '../../core/settings';
import { ensureWalletAccount, creditWalletInTx } from '../wallet/helpers';

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function parseOptionalTime(v: unknown): string | null {
  const text = str(v);
  if (!text) return null;
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) throw badRequest('error.bad_request');
  return d.toISOString();
}

function parseIdList(v: unknown): number[] {
  if (Array.isArray(v)) {
    return v.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.trunc(n));
  }
  if (typeof v === 'string' && v.trim()) {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return parseIdList(parsed);
    } catch {
      /* ignore */
    }
  }
  return [];
}

function csvEscape(v: unknown): string {
  return `"${String(v ?? '').replace(/"/g, '""')}"`;
}

// ==================== Coupons ====================

function mapCouponAdmin(row: Record<string, unknown>): Record<string, unknown> {
  const roles = rowJson<unknown>(row.payment_roles, []);
  const levels = rowJson<unknown>(row.member_levels, []);
  return {
    id: rowInt(row.id),
    code: rowString(row.code),
    type: rowString(row.type),
    value: formatMoney(parseMoney(row.value)),
    min_amount: formatMoney(parseMoney(row.min_amount)),
    max_discount: formatMoney(parseMoney(row.max_discount)),
    usage_limit: rowInt(row.usage_limit),
    used_count: rowInt(row.used_count),
    per_user_limit: rowInt(row.per_user_limit),
    disabled_wholesale_price: rowBool(row.disabled_wholesale_price),
    per_item_discount: rowBool(row.per_item_discount),
    payment_roles: Array.isArray(roles) ? roles.map((x) => String(x)) : [],
    member_levels: Array.isArray(levels) ? levels.map((x) => Number(x)).filter((n) => Number.isFinite(n)) : [],
    scope_type: rowString(row.scope_type),
    scope_ref_ids: rowString(row.scope_ref_ids),
    scope_sku_ids: rowString(row.scope_sku_ids),
    starts_at: rowTime(row.starts_at),
    ends_at: rowTime(row.ends_at),
    is_active: rowBool(row.is_active),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function parseCouponBody(body: any): {
  code: string;
  type: string;
  value: string;
  minAmount: string;
  maxDiscount: string;
  usageLimit: number;
  perUserLimit: number;
  disabledWholesalePrice: boolean | undefined;
  perItemDiscount: boolean | undefined;
  paymentRoles: string[];
  memberLevels: number[];
  scopeRefIds: number[];
  scopeSkuIds: number[];
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean | undefined;
} {
  const code = str(body.code);
  if (!code) throw new ApiError(400, 'error.coupon_invalid');
  const type = str(body.type).toLowerCase();
  if (type !== 'fixed' && type !== 'percent') throw new ApiError(400, 'error.coupon_invalid');
  const value = parseMoney(body.value);
  if (value <= 0n) throw new ApiError(400, 'error.coupon_invalid');
  if (type === 'percent' && value > 10000n) throw new ApiError(400, 'error.coupon_invalid');
  const scopeRefIds = parseIdList(body.scope_ref_ids);
  if (!scopeRefIds.length) throw new ApiError(400, 'error.coupon_scope_invalid');
  const scopeSkuIds = [...new Set(parseIdList(body.scope_sku_ids))];
  const roles: string[] = [];
  if (Array.isArray(body.payment_roles)) {
    for (const raw of body.payment_roles) {
      const role = String(raw ?? '').trim().toLowerCase();
      if (!role) continue;
      if (role !== 'guest' && role !== 'member') throw new ApiError(400, 'error.coupon_invalid');
      if (!roles.includes(role)) roles.push(role);
    }
  }
  const memberLevels = [...new Set(parseIdList(body.member_levels))];
  const startsAt = parseOptionalTime(body.starts_at);
  const endsAt = parseOptionalTime(body.ends_at);
  if (startsAt && endsAt && new Date(endsAt).getTime() < new Date(startsAt).getTime()) {
    throw new ApiError(400, 'error.coupon_invalid');
  }
  const usageLimit = Math.max(0, Math.trunc(Number(body.usage_limit ?? 0) || 0));
  const perUserLimit = Math.max(0, Math.trunc(Number(body.per_user_limit ?? 0) || 0));
  return {
    code,
    type,
    value: formatMoney(value),
    minAmount: formatMoney(parseMoney(body.min_amount ?? 0)),
    maxDiscount: formatMoney(parseMoney(body.max_discount ?? 0)),
    usageLimit,
    perUserLimit,
    disabledWholesalePrice: body.disabled_wholesale_price === undefined ? undefined : Boolean(body.disabled_wholesale_price),
    perItemDiscount: body.per_item_discount === undefined ? undefined : Boolean(body.per_item_discount),
    paymentRoles: roles,
    memberLevels,
    scopeRefIds,
    scopeSkuIds,
    startsAt,
    endsAt,
    isActive: body.is_active === undefined ? undefined : Boolean(body.is_active),
  };
}

async function validateCouponScopeSkus(db: Db, productIds: number[], skuIds: number[]): Promise<void> {
  if (!skuIds.length) return;
  const placeholders = skuIds.map(() => '?').join(',');
  const rows = await db.all<Record<string, unknown>>(
    `SELECT id, product_id FROM product_skus WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
    skuIds,
  );
  const owners = new Map<number, number>();
  for (const r of rows) owners.set(rowInt(r.id), rowInt(r.product_id));
  const allowed = new Set(productIds);
  const covered = new Set<number>();
  for (const id of skuIds) {
    const owner = owners.get(id);
    if (owner === undefined || !allowed.has(owner)) throw new ApiError(400, 'error.coupon_scope_invalid');
    covered.add(owner);
  }
  for (const pid of productIds) {
    if (!covered.has(pid)) throw new ApiError(400, 'error.coupon_scope_invalid');
  }
}

export async function adminListCoupons(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const id = Number(q(c, 'id')) || 0;
  if (id > 0) {
    where.push('id = ?');
    params.push(id);
  }
  const code = q(c, 'code').trim();
  if (code) {
    where.push('code LIKE ?');
    params.push(`%${code}%`);
  }
  const scopeRefId = Number(q(c, 'scope_ref_id')) || 0;
  if (scopeRefId > 0) {
    where.push('scope_ref_ids LIKE ?');
    params.push(`%${scopeRefId}%`);
  }
  const isActiveRaw = q(c, 'is_active').trim().toLowerCase();
  if (isActiveRaw === 'true' || isActiveRaw === '1') where.push('is_active = TRUE');
  else if (isActiveRaw === 'false' || isActiveRaw === '0') where.push('is_active = FALSE');
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM coupons WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM coupons WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapCouponAdmin), buildPagination(page, pageSize, total));
}

export async function adminCreateCoupon(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parseCouponBody(body);
  const existing = await c.db.get('SELECT id FROM coupons WHERE code = ?', [input.code]);
  if (existing) throw new ApiError(400, 'error.coupon_invalid');
  await validateCouponScopeSkus(c.db, input.scopeRefIds, input.scopeSkuIds);
  const now = new Date().toISOString();
  const id = await c.db.nextId('coupons');
  const perItemDiscount = input.type === 'fixed' ? Boolean(input.perItemDiscount) : false;
  await c.db.run(
    `INSERT INTO coupons (id, code, type, value, min_amount, max_discount, usage_limit, used_count, per_user_limit,
      disabled_wholesale_price, per_item_discount, payment_roles, member_levels, scope_type, scope_ref_ids, scope_sku_ids,
      starts_at, ends_at, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'product', ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.code,
      input.type,
      input.value,
      input.minAmount,
      input.maxDiscount,
      input.usageLimit,
      input.perUserLimit,
      input.disabledWholesalePrice ? 1 : 0,
      perItemDiscount ? 1 : 0,
      JSON.stringify(input.paymentRoles),
      JSON.stringify(input.memberLevels),
      JSON.stringify(input.scopeRefIds),
      input.scopeSkuIds.length ? JSON.stringify(input.scopeSkuIds) : '',
      input.startsAt,
      input.endsAt,
      input.isActive === undefined ? 1 : input.isActive ? 1 : 0,
      now,
      now,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM coupons WHERE id = ?', [id]);
  return ok(c, mapCouponAdmin(row!));
}

export async function adminUpdateCoupon(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM coupons WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.coupon_not_found');
  const body = await readJson<any>(c);
  const input = parseCouponBody(body);
  if (input.code !== rowString(existing.code)) {
    const dup = await c.db.get('SELECT id FROM coupons WHERE code = ? AND id <> ?', [input.code, id]);
    if (dup) throw new ApiError(400, 'error.coupon_invalid');
  }
  await validateCouponScopeSkus(c.db, input.scopeRefIds, input.scopeSkuIds);
  const disabledWholesale = input.disabledWholesalePrice === undefined ? rowBool(existing.disabled_wholesale_price) : input.disabledWholesalePrice;
  let perItemDiscount = input.perItemDiscount === undefined ? rowBool(existing.per_item_discount) : input.perItemDiscount;
  if (input.type !== 'fixed') perItemDiscount = false;
  const isActive = input.isActive === undefined ? rowBool(existing.is_active) : input.isActive;
  await c.db.run(
    `UPDATE coupons SET code = ?, type = ?, value = ?, min_amount = ?, max_discount = ?, usage_limit = ?, per_user_limit = ?,
      disabled_wholesale_price = ?, per_item_discount = ?, payment_roles = ?, member_levels = ?, scope_type = 'product',
      scope_ref_ids = ?, scope_sku_ids = ?, starts_at = ?, ends_at = ?, is_active = ?, updated_at = ? WHERE id = ?`,
    [
      input.code,
      input.type,
      input.value,
      input.minAmount,
      input.maxDiscount,
      input.usageLimit,
      input.perUserLimit,
      disabledWholesale ? 1 : 0,
      perItemDiscount ? 1 : 0,
      JSON.stringify(input.paymentRoles),
      JSON.stringify(input.memberLevels),
      JSON.stringify(input.scopeRefIds),
      input.scopeSkuIds.length ? JSON.stringify(input.scopeSkuIds) : '',
      input.startsAt,
      input.endsAt,
      isActive ? 1 : 0,
      new Date().toISOString(),
      id,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM coupons WHERE id = ?', [id]);
  return ok(c, mapCouponAdmin(row!));
}

export async function adminDeleteCoupon(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM coupons WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.coupon_not_found');
  await c.db.run('UPDATE coupons SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  return ok(c, { deleted: true });
}

// ==================== Promotions ====================

function mapPromotion(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    name: rowString(row.name),
    scope_type: rowString(row.scope_type),
    scope_ref_id: rowInt(row.scope_ref_id),
    type: rowString(row.type),
    value: formatMoney(parseMoney(row.value)),
    min_amount: formatMoney(parseMoney(row.min_amount)),
    starts_at: rowTime(row.starts_at),
    ends_at: rowTime(row.ends_at),
    is_active: rowBool(row.is_active),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function parsePromotionBody(body: any): {
  name: string;
  type: string;
  scopeRefId: number;
  value: string;
  minAmount: string;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean | undefined;
} {
  const name = str(body.name);
  const scopeRefId = Number(body.scope_ref_id ?? 0) || 0;
  const type = str(body.type).toLowerCase();
  const value = parseMoney(body.value);
  if (!name || !scopeRefId) throw new ApiError(400, 'error.promotion_invalid');
  if (!['fixed', 'percent', 'special_price'].includes(type)) throw new ApiError(400, 'error.promotion_invalid');
  if (value <= 0n) throw new ApiError(400, 'error.promotion_invalid');
  if (type === 'percent' && value > 10000n) throw new ApiError(400, 'error.promotion_invalid');
  const startsAt = parseOptionalTime(body.starts_at);
  const endsAt = parseOptionalTime(body.ends_at);
  if (startsAt && endsAt && new Date(endsAt).getTime() < new Date(startsAt).getTime()) {
    throw new ApiError(400, 'error.promotion_invalid');
  }
  return {
    name,
    type,
    scopeRefId,
    value: formatMoney(value),
    minAmount: formatMoney(parseMoney(body.min_amount ?? 0)),
    startsAt,
    endsAt,
    isActive: body.is_active === undefined ? undefined : Boolean(body.is_active),
  };
}

export async function adminListPromotions(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const id = Number(q(c, 'id')) || 0;
  if (id > 0) {
    where.push('id = ?');
    params.push(id);
  }
  const name = q(c, 'name').trim();
  if (name) {
    where.push('name LIKE ?');
    params.push(`%${name}%`);
  }
  const scopeRefId = Number(q(c, 'scope_ref_id')) || 0;
  if (scopeRefId > 0) {
    where.push('scope_ref_id = ?');
    params.push(scopeRefId);
  }
  const isActiveRaw = q(c, 'is_active').trim().toLowerCase();
  if (isActiveRaw === 'true' || isActiveRaw === '1') where.push('is_active = TRUE');
  else if (isActiveRaw === 'false' || isActiveRaw === '0') where.push('is_active = FALSE');
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM promotions WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM promotions WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapPromotion), buildPagination(page, pageSize, total));
}

export async function adminCreatePromotion(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parsePromotionBody(body);
  const now = new Date().toISOString();
  const id = await c.db.nextId('promotions');
  await c.db.run(
    `INSERT INTO promotions (id, name, scope_type, scope_ref_id, type, value, min_amount, starts_at, ends_at, is_active, created_at, updated_at)
     VALUES (?, ?, 'product', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name,
      input.scopeRefId,
      input.type,
      input.value,
      input.minAmount,
      input.startsAt,
      input.endsAt,
      input.isActive === undefined ? 1 : input.isActive ? 1 : 0,
      now,
      now,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM promotions WHERE id = ?', [id]);
  return ok(c, mapPromotion(row!));
}

export async function adminUpdatePromotion(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM promotions WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.promotion_not_found');
  const body = await readJson<any>(c);
  const input = parsePromotionBody(body);
  const isActive = input.isActive === undefined ? rowBool(existing.is_active) : input.isActive;
  await c.db.run(
    `UPDATE promotions SET name = ?, scope_type = 'product', scope_ref_id = ?, type = ?, value = ?, min_amount = ?,
      starts_at = ?, ends_at = ?, is_active = ?, updated_at = ? WHERE id = ?`,
    [input.name, input.scopeRefId, input.type, input.value, input.minAmount, input.startsAt, input.endsAt, isActive ? 1 : 0, new Date().toISOString(), id],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM promotions WHERE id = ?', [id]);
  return ok(c, mapPromotion(row!));
}

export async function adminDeletePromotion(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM promotions WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.promotion_not_found');
  await c.db.run('UPDATE promotions SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  return ok(c, { deleted: true });
}

// ==================== Member levels ====================

function mapMemberLevel(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    name: rowJson(row.name_json, { 'zh-CN': '', 'zh-TW': '', 'en-US': '' }),
    slug: rowString(row.slug),
    icon: rowString(row.icon),
    discount_rate: formatMoney(parseMoney(row.discount_rate)),
    recharge_threshold: formatMoney(parseMoney(row.recharge_threshold)),
    spend_threshold: formatMoney(parseMoney(row.spend_threshold)),
    is_default: rowBool(row.is_default),
    sort_order: rowInt(row.sort_order),
    is_active: rowBool(row.is_active),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export async function adminListMemberLevels(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 50, 200);
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const isActiveRaw = q(c, 'is_active').trim().toLowerCase();
  if (isActiveRaw === 'true' || isActiveRaw === '1') where.push('is_active = TRUE');
  else if (isActiveRaw === 'false' || isActiveRaw === '0') where.push('is_active = FALSE');
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM member_levels WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM member_levels WHERE ${whereSql} ORDER BY sort_order DESC, id ASC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapMemberLevel), buildPagination(page, pageSize, total));
}

function parseMemberLevelBody(body: any): Record<string, unknown> {
  const name = isObj(body.name) ? body.name : {};
  const slug = str(body.slug);
  if (!slug) throw new ApiError(400, 'error.bad_request');
  return {
    name_json: JSON.stringify({
      'zh-CN': str(name['zh-CN']),
      'zh-TW': str(name['zh-TW']),
      'en-US': str(name['en-US']),
    }),
    slug,
    icon: str(body.icon),
    discount_rate: formatMoney(parseMoney(body.discount_rate ?? 100)),
    recharge_threshold: formatMoney(parseMoney(body.recharge_threshold ?? 0)),
    spend_threshold: formatMoney(parseMoney(body.spend_threshold ?? 0)),
    is_default: Boolean(body.is_default),
    sort_order: Math.trunc(Number(body.sort_order ?? 0) || 0),
    is_active: body.is_active === undefined ? undefined : Boolean(body.is_active),
  };
}

async function ensureSortOrderAvailable(db: Db, sortOrder: number, excludeId: number, isActive: boolean): Promise<void> {
  if (!isActive) return;
  const row = await db.get(
    'SELECT id FROM member_levels WHERE sort_order = ? AND is_active = TRUE AND deleted_at IS NULL AND id <> ?',
    [sortOrder, excludeId],
  );
  if (row) throw new ApiError(400, 'error.member_level_sort_order_used');
}

export async function adminCreateMemberLevel(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parseMemberLevelBody(body);
  const dup = await c.db.get('SELECT id FROM member_levels WHERE slug = ?', [input.slug]);
  if (dup) throw new ApiError(400, 'error.member_level_slug_exists');
  const isActive = input.is_active === undefined ? true : Boolean(input.is_active);
  await ensureSortOrderAvailable(c.db, Number(input.sort_order), 0, isActive);
  const now = new Date().toISOString();
  const id = await c.db.nextId('member_levels');
  if (input.is_default) {
    await c.db.run('UPDATE member_levels SET is_default = FALSE WHERE deleted_at IS NULL');
  }
  await c.db.run(
    `INSERT INTO member_levels (id, name_json, slug, icon, discount_rate, recharge_threshold, spend_threshold, is_default, sort_order, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name_json,
      input.slug,
      input.icon,
      input.discount_rate,
      input.recharge_threshold,
      input.spend_threshold,
      input.is_default ? 1 : 0,
      input.sort_order,
      isActive ? 1 : 0,
      now,
      now,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM member_levels WHERE id = ?', [id]);
  return ok(c, mapMemberLevel(row!));
}

export async function adminUpdateMemberLevel(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM member_levels WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.member_level_not_found');
  const body = await readJson<any>(c);
  const input = parseMemberLevelBody(body);
  const dup = await c.db.get('SELECT id FROM member_levels WHERE slug = ? AND id <> ?', [input.slug, id]);
  if (dup) throw new ApiError(400, 'error.member_level_slug_exists');
  const isActive = input.is_active === undefined ? rowBool(existing.is_active) : Boolean(input.is_active);
  await ensureSortOrderAvailable(c.db, Number(input.sort_order), id, isActive);
  if (input.is_default) {
    await c.db.run('UPDATE member_levels SET is_default = FALSE WHERE id <> ? AND deleted_at IS NULL', [id]);
  }
  await c.db.run(
    `UPDATE member_levels SET name_json = ?, slug = ?, icon = ?, discount_rate = ?, recharge_threshold = ?, spend_threshold = ?,
      is_default = ?, sort_order = ?, is_active = ?, updated_at = ? WHERE id = ?`,
    [
      input.name_json,
      input.slug,
      input.icon,
      input.discount_rate,
      input.recharge_threshold,
      input.spend_threshold,
      input.is_default ? 1 : 0,
      input.sort_order,
      isActive ? 1 : 0,
      new Date().toISOString(),
      id,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM member_levels WHERE id = ?', [id]);
  return ok(c, mapMemberLevel(row!));
}

export async function adminDeleteMemberLevel(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM member_levels WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.member_level_not_found');
  if (rowBool(existing.is_default)) throw new ApiError(400, 'error.member_level_cannot_delete_default');
  await c.db.run('UPDATE member_levels SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  return ok(c, { deleted: true });
}

export async function adminGetMemberLevelPrices(c: Ctx): Promise<Response> {
  const productId = Number(q(c, 'product_id')) || 0;
  if (!productId) throw badRequest('error.bad_request');
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM member_level_prices WHERE product_id = ? AND deleted_at IS NULL ORDER BY id ASC',
    [productId],
  );
  return ok(
    c,
    rows.map((r) => ({
      id: rowInt(r.id),
      member_level_id: rowInt(r.member_level_id),
      product_id: rowInt(r.product_id),
      sku_id: rowInt(r.sku_id),
      price_amount: formatMoney(parseMoney(r.price_amount)),
      created_at: rowTime(r.created_at),
      updated_at: rowTime(r.updated_at),
    })),
  );
}

export async function adminBatchUpsertMemberLevelPrices(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const prices = Array.isArray(body.prices) ? body.prices : [];
  if (!prices.length) throw badRequest('error.bad_request');
  const now = new Date().toISOString();
  for (const p of prices) {
    const levelId = Number(p.member_level_id ?? 0) || 0;
    const productId = Number(p.product_id ?? 0) || 0;
    const skuId = Number(p.sku_id ?? 0) || 0;
    if (!levelId || !productId) throw badRequest('error.bad_request');
    const price = formatMoney(parseMoney(p.price_amount));
    const existing = await c.db.get<Record<string, unknown>>(
      'SELECT id FROM member_level_prices WHERE member_level_id = ? AND product_id = ? AND sku_id = ?',
      [levelId, productId, skuId],
    );
    if (existing) {
      await c.db.run('UPDATE member_level_prices SET price_amount = ?, deleted_at = NULL, updated_at = ? WHERE id = ?', [
        price,
        now,
        rowInt(existing.id),
      ]);
    } else {
      const id = await c.db.nextId('member_level_prices');
      await c.db.run(
        `INSERT INTO member_level_prices (id, member_level_id, product_id, sku_id, price_amount, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, levelId, productId, skuId, price, now, now],
      );
    }
  }
  return ok(c, { saved: true });
}

export async function adminDeleteMemberLevelPrice(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  await c.db.run('UPDATE member_level_prices SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  return ok(c, { deleted: true });
}

export async function adminGetUserPrices(c: Ctx): Promise<Response> {
  const userId = Number(q(c, 'user_id')) || 0;
  if (!userId) throw badRequest('error.bad_request');
  const { page, pageSize, offset } = pageParams(c, 50, 200);
  const countRow = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM user_product_prices WHERE user_id = ? AND deleted_at IS NULL',
    [userId],
  );
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM user_product_prices WHERE user_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT ? OFFSET ?',
    [userId, pageSize, offset],
  );
  const productIds = [...new Set(rows.map((r) => rowInt(r.product_id)))];
  const skuIds = [...new Set(rows.map((r) => rowInt(r.sku_id)).filter((x) => x > 0))];
  const productMap = new Map<number, Record<string, unknown>>();
  const skuMap = new Map<number, Record<string, unknown>>();
  if (productIds.length) {
    const prs = await c.db.all<Record<string, unknown>>(
      `SELECT id, title_json, slug, is_active, price_amount FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`,
      productIds,
    );
    for (const p of prs) productMap.set(rowInt(p.id), p);
  }
  if (skuIds.length) {
    const srs = await c.db.all<Record<string, unknown>>(
      `SELECT id, code, spec_values_json, price_amount FROM product_skus WHERE id IN (${skuIds.map(() => '?').join(',')})`,
      skuIds,
    );
    for (const s of srs) skuMap.set(rowInt(s.id), s);
  }
  const items = rows.map((r) => {
    const productId = rowInt(r.product_id);
    const skuId = rowInt(r.sku_id);
    const product = productMap.get(productId);
    const sku = skuMap.get(skuId);
    const out: Record<string, unknown> = {
      id: rowInt(r.id),
      user_id: rowInt(r.user_id),
      product_id: productId,
      sku_id: skuId,
      price_amount: formatMoney(parseMoney(r.price_amount)),
      discount_rate: formatMoney(parseMoney(r.discount_rate)),
      created_at: rowTime(r.created_at),
      updated_at: rowTime(r.updated_at),
    };
    if (product) {
      out.product_title = rowJson(product.title_json, {});
      out.product_slug = rowString(product.slug);
      out.product_active = rowBool(product.is_active);
      out.product_price_amount = formatMoney(parseMoney(product.price_amount));
    }
    if (sku && skuId > 0) {
      out.sku_code = rowString(sku.code);
      out.sku_spec_values = rowJson(sku.spec_values_json, {});
      out.sku_price_amount = formatMoney(parseMoney(sku.price_amount));
    }
    return out;
  });
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminBatchUpsertUserPrices(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const prices = Array.isArray(body.prices) ? body.prices : [];
  if (!prices.length) throw badRequest('error.bad_request');
  const now = new Date().toISOString();
  const checkedUsers = new Set<number>();
  const normalized: Array<{ userId: number; productId: number; skuId: number; priceAmount: string; discountRate: string }> = [];
  for (const item of prices) {
    const userId = Number(item.user_id ?? 0) || 0;
    const productId = Number(item.product_id ?? 0) || 0;
    const skuId = Number(item.sku_id ?? 0) || 0;
    if (!userId || !productId) throw new ApiError(400, 'error.user_product_price_invalid');
    const price = parseMoney(item.price_amount ?? 0);
    const rate = parseMoney(item.discount_rate ?? 0);
    const hasPrice = price > 0n;
    const hasRate = rate > 0n;
    let priceAmount = '0.00';
    let discountRate = '0.00';
    if (hasPrice && hasRate) throw new ApiError(400, 'error.user_product_price_invalid');
    else if (hasRate) {
      if (rate < 100n || rate >= 10000n) throw new ApiError(400, 'error.user_product_price_invalid');
      discountRate = formatMoney(rate);
    } else if (hasPrice) {
      priceAmount = formatMoney(price);
    } else {
      throw new ApiError(400, 'error.user_product_price_invalid');
    }
    if (!checkedUsers.has(userId)) {
      const user = await c.db.get('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL', [userId]);
      if (!user) throw new ApiError(404, 'error.user_not_found');
      checkedUsers.add(userId);
    }
    normalized.push({ userId, productId, skuId, priceAmount, discountRate });
  }
  for (const item of normalized) {
    const existing = await c.db.get<Record<string, unknown>>(
      'SELECT id FROM user_product_prices WHERE user_id = ? AND product_id = ? AND sku_id = ?',
      [item.userId, item.productId, item.skuId],
    );
    if (existing) {
      await c.db.run(
        'UPDATE user_product_prices SET price_amount = ?, discount_rate = ?, deleted_at = NULL, updated_at = ? WHERE id = ?',
        [item.priceAmount, item.discountRate, now, rowInt(existing.id)],
      );
    } else {
      const id = await c.db.nextId('user_product_prices');
      await c.db.run(
        `INSERT INTO user_product_prices (id, user_id, product_id, sku_id, price_amount, discount_rate, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, item.userId, item.productId, item.skuId, item.priceAmount, item.discountRate, now, now],
      );
    }
  }
  return ok(c, { saved: true });
}

export async function adminDeleteUserPrice(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  await c.db.run('UPDATE user_product_prices SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  return ok(c, { deleted: true });
}

export async function adminBackfillMemberLevels(c: Ctx): Promise<Response> {
  const def = await c.db.get<Record<string, unknown>>(
    'SELECT id FROM member_levels WHERE is_default = TRUE AND deleted_at IS NULL ORDER BY id ASC',
  );
  if (!def) throw new ApiError(404, 'error.member_level_not_found');
  const defaultId = rowInt(def.id);
  const now = new Date().toISOString();
  const users = await c.db.all<{ id: unknown }>('SELECT id FROM users WHERE member_level_id = 0 AND deleted_at IS NULL');
  for (const u of users) {
    await c.db.run('UPDATE users SET member_level_id = ?, updated_at = ? WHERE id = ?', [defaultId, now, rowInt(u.id)]);
  }
  return ok(c, { updated: users.length });
}

export async function publicListMemberLevels(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM member_levels WHERE is_active = TRUE AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
  );
  return ok(
    c,
    rows.map((r) => ({
      id: rowInt(r.id),
      name: rowJson(r.name_json, {}),
      slug: rowString(r.slug),
      icon: rowString(r.icon),
      discount_rate: Number(formatMoney(parseMoney(r.discount_rate))),
      recharge_threshold: Number(formatMoney(parseMoney(r.recharge_threshold))),
      spend_threshold: Number(formatMoney(parseMoney(r.spend_threshold))),
      is_default: rowBool(r.is_default),
      sort_order: rowInt(r.sort_order),
    })),
  );
}

export async function userListMyProductPrices(c: Ctx): Promise<Response> {
  const userId = c.user!.userId;
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM user_product_prices WHERE user_id = ? AND deleted_at IS NULL ORDER BY id ASC',
    [userId],
  );
  const productIds = [...new Set(rows.map((r) => rowInt(r.product_id)))];
  const skuIds = [...new Set(rows.map((r) => rowInt(r.sku_id)).filter((x) => x > 0))];
  const productMap = new Map<number, Record<string, unknown>>();
  const skuMap = new Map<number, Record<string, unknown>>();
  if (productIds.length) {
    const prs = await c.db.all<Record<string, unknown>>(
      `SELECT id, title_json, slug, is_active FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`,
      productIds,
    );
    for (const p of prs) productMap.set(rowInt(p.id), p);
  }
  if (skuIds.length) {
    const srs = await c.db.all<Record<string, unknown>>(
      `SELECT id, code, spec_values_json FROM product_skus WHERE id IN (${skuIds.map(() => '?').join(',')})`,
      skuIds,
    );
    for (const s of srs) skuMap.set(rowInt(s.id), s);
  }
  const items: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    const productId = rowInt(r.product_id);
    const skuId = rowInt(r.sku_id);
    if (skuId > 0 && !skuMap.has(skuId)) continue;
    const out: Record<string, unknown> = {
      product_id: productId,
      sku_id: skuId,
      price_amount: formatMoney(parseMoney(r.price_amount)),
      discount_rate: formatMoney(parseMoney(r.discount_rate)),
    };
    const product = productMap.get(productId);
    if (product) {
      out.product_slug = rowString(product.slug);
      out.product_title = rowJson(product.title_json, {});
      out.product_active = rowBool(product.is_active);
    }
    const sku = skuMap.get(skuId);
    if (sku && skuId > 0) {
      out.sku_code = rowString(sku.code);
      out.sku_spec_values = rowJson(sku.spec_values_json, {});
    }
    items.push(out);
  }
  return ok(c, items);
}

// ==================== Card secrets ====================

function mapCardSecret(row: Record<string, unknown>, batch?: Record<string, unknown> | null): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: rowInt(row.id),
    product_id: rowInt(row.product_id),
    sku_id: rowInt(row.sku_id),
    secret: rowString(row.secret),
    status: rowString(row.status),
    reserved_at: rowTime(row.reserved_at),
    used_at: rowTime(row.used_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
  const batchId = rowIntOrNull(row.batch_id);
  if (batchId !== null) out.batch_id = batchId;
  const orderId = rowIntOrNull(row.order_id);
  if (orderId !== null) out.order_id = orderId;
  if (batch) {
    out.batch = {
      id: rowInt(batch.id),
      product_id: rowInt(batch.product_id),
      sku_id: rowInt(batch.sku_id),
      batch_no: rowString(batch.batch_no),
      source: rowString(batch.source),
      total_count: rowInt(batch.total_count),
      note: rowString(batch.note),
      created_at: rowTime(batch.created_at),
    };
  }
  return out;
}

function generateBatchNo(prefix: string): string {
  const d = new Date();
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${prefix}${stamp}${randomBytes(3).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '')}`;
}

async function resolveCardSecretProduct(db: Db, productId: number, skuId: number): Promise<{ product: Record<string, unknown>; sku: Record<string, unknown> | null }> {
  if (!productId) throw new ApiError(400, 'error.card_secret_invalid');
  const product = await db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [productId]);
  if (!product) throw new ApiError(404, 'error.product_not_found');
  let sku: Record<string, unknown> | null = null;
  if (skuId > 0) {
    sku = await db.get<Record<string, unknown>>('SELECT * FROM product_skus WHERE id = ? AND product_id = ? AND deleted_at IS NULL', [
      skuId,
      productId,
    ]);
    if (!sku) throw new ApiError(400, 'error.card_secret_invalid');
  }
  return { product, sku };
}

async function createCardSecretBatch(
  c: Ctx,
  input: { productId: number; skuId: number; secrets: string[]; batchNo: string; note: string; source: string; deduplicate: boolean },
): Promise<{ created: number; batchId: number; batchNo: string }> {
  await resolveCardSecretProduct(c.db, input.productId, input.skuId);
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.secrets) {
    const secret = String(raw ?? '').trim();
    if (!secret) continue;
    if (seen.has(secret)) continue;
    seen.add(secret);
    cleaned.push(secret);
  }
  if (!cleaned.length) throw new ApiError(400, 'error.card_secret_invalid');
  let finalSecrets = cleaned;
  if (input.deduplicate) {
    const existingRows = await c.db.all<{ secret: unknown }>(
      `SELECT secret FROM card_secrets WHERE product_id = ? AND sku_id = ? AND deleted_at IS NULL AND secret IN (${cleaned.map(() => '?').join(',')})`,
      [input.productId, input.skuId, ...cleaned],
    );
    const existing = new Set(existingRows.map((r) => rowString(r.secret)));
    finalSecrets = cleaned.filter((s) => !existing.has(s));
    if (!finalSecrets.length) throw new ApiError(400, 'error.card_secret_invalid');
  }
  const now = new Date().toISOString();
  const batchNo = input.batchNo || generateBatchNo('CS');
  const batchId = await c.db.nextId('card_secret_batches');
  const secretIds: number[] = [];
  for (let i = 0; i < finalSecrets.length; i++) secretIds.push(await c.db.nextId('card_secrets'));
  await c.db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO card_secret_batches (id, product_id, sku_id, batch_no, source, total_count, note, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [batchId, input.productId, input.skuId, batchNo, input.source, finalSecrets.length, input.note, c.admin?.adminId ?? null, now, now],
    );
    for (let i = 0; i < finalSecrets.length; i++) {
      await tx.run(
        `INSERT INTO card_secrets (id, product_id, sku_id, batch_id, secret, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'available', ?, ?)`,
        [secretIds[i], input.productId, input.skuId, batchId, finalSecrets[i], now, now],
      );
    }
  });
  return { created: finalSecrets.length, batchId, batchNo };
}

export async function adminCreateCardSecretBatch(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const secrets = Array.isArray(body.secrets) ? body.secrets.map((x: unknown) => String(x ?? '')) : [];
  if (!secrets.length) throw new ApiError(400, 'error.card_secret_invalid');
  const result = await createCardSecretBatch(c, {
    productId: Number(body.product_id ?? 0) || 0,
    skuId: Number(body.sku_id ?? 0) || 0,
    secrets,
    batchNo: str(body.batch_no),
    note: str(body.note),
    source: 'manual',
    deduplicate: body.deduplicate === undefined ? false : Boolean(body.deduplicate),
  });
  return ok(c, { created: result.created, batch_id: result.batchId, batch_no: result.batchNo });
}

export async function adminImportCardSecretCSV(c: Ctx): Promise<Response> {
  const contentType = c.request.headers.get('Content-Type') || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) throw new ApiError(400, 'error.card_secret_invalid');
  const form = await c.request.formData();
  const productId = Number(form.get('product_id') ?? 0) || 0;
  const skuId = Number(form.get('sku_id') ?? 0) || 0;
  const batchNo = str(form.get('batch_no'));
  const note = str(form.get('note'));
  const dedupRaw = str(form.get('deduplicate')).toLowerCase();
  const deduplicate = dedupRaw === '1' || dedupRaw === 'true';
  const file = form.get('file');
  if (!file || typeof file === 'string') throw new ApiError(400, 'error.card_secret_invalid');
  const text = await (file as File).text();
  const lines = text.split(/\r?\n/);
  const secrets: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (i === 0 && line.toLowerCase() === 'secret') continue;
    secrets.push(line);
  }
  if (!secrets.length) throw new ApiError(400, 'error.card_secret_invalid');
  const result = await createCardSecretBatch(c, { productId, skuId, secrets, batchNo, note, source: 'csv', deduplicate });
  return ok(c, { created: result.created, batch_id: result.batchId, batch_no: result.batchNo });
}

function cardSecretFilter(c: Ctx): { whereSql: string; params: unknown[] } {
  const where = ['cs.deleted_at IS NULL'];
  const params: unknown[] = [];
  const productId = Number(q(c, 'product_id')) || 0;
  if (productId > 0) {
    where.push('cs.product_id = ?');
    params.push(productId);
  }
  const skuId = Number(q(c, 'sku_id')) || 0;
  if (skuId > 0) {
    where.push('cs.sku_id = ?');
    params.push(skuId);
  }
  const batchId = Number(q(c, 'batch_id')) || 0;
  if (batchId > 0) {
    where.push('cs.batch_id = ?');
    params.push(batchId);
  }
  const status = q(c, 'status').trim();
  if (status) {
    where.push('cs.status = ?');
    params.push(status);
  }
  const secret = q(c, 'secret').trim();
  if (secret) {
    where.push('cs.secret LIKE ?');
    params.push(`%${secret}%`);
  }
  const batchNo = q(c, 'batch_no').trim();
  if (batchNo) {
    where.push('b.batch_no LIKE ?');
    params.push(`%${batchNo}%`);
  }
  return { whereSql: where.join(' AND '), params };
}

export async function adminListCardSecrets(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const { whereSql, params } = cardSecretFilter(c);
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM card_secrets cs LEFT JOIN card_secret_batches b ON b.id = cs.batch_id WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT cs.*, b.id AS b_id, b.product_id AS b_product_id, b.sku_id AS b_sku_id, b.batch_no AS b_batch_no, b.source AS b_source,
       b.total_count AS b_total_count, b.note AS b_note, b.created_at AS b_created_at
     FROM card_secrets cs LEFT JOIN card_secret_batches b ON b.id = cs.batch_id
     WHERE ${whereSql} ORDER BY cs.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((r) => {
    const batch = r.b_id !== null && r.b_id !== undefined
      ? {
          id: r.b_id,
          product_id: r.b_product_id,
          sku_id: r.b_sku_id,
          batch_no: r.b_batch_no,
          source: r.b_source,
          total_count: r.b_total_count,
          note: r.b_note,
          created_at: r.b_created_at,
        }
      : null;
    return mapCardSecret(r, batch);
  });
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminUpdateCardSecret(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM card_secrets WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.card_secret_not_found');
  const body = await readJson<any>(c);
  const secret = body.secret === undefined ? '' : str(body.secret);
  const status = body.status === undefined ? '' : str(body.status).toLowerCase();
  if (!secret && !status) throw badRequest('error.bad_request');
  if (status && !['available', 'reserved', 'used'].includes(status)) throw new ApiError(400, 'error.card_secret_invalid');
  const now = new Date().toISOString();
  const nextSecret = secret || rowString(existing.secret);
  const nextStatus = status || rowString(existing.status);
  await c.db.run('UPDATE card_secrets SET secret = ?, status = ?, updated_at = ? WHERE id = ?', [nextSecret, nextStatus, now, id]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM card_secrets WHERE id = ?', [id]);
  return ok(c, mapCardSecret(row!));
}

async function resolveCardSecretTargetIds(c: Ctx, body: any): Promise<number[]> {
  const ids = parseIdList(body.ids);
  if (ids.length) return ids;
  const batchId = Number(body.batch_id ?? 0) || 0;
  const filter = isObj(body.filter) ? body.filter : {};
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  if (batchId > 0) {
    where.push('batch_id = ?');
    params.push(batchId);
  }
  if (Number(filter.product_id) > 0) {
    where.push('product_id = ?');
    params.push(Number(filter.product_id));
  }
  if (Number(filter.sku_id) > 0) {
    where.push('sku_id = ?');
    params.push(Number(filter.sku_id));
  }
  if (str(filter.status)) {
    where.push('status = ?');
    params.push(str(filter.status));
  }
  if (str(filter.secret)) {
    where.push('secret LIKE ?');
    params.push(`%${str(filter.secret)}%`);
  }
  if (str(filter.batch_no)) {
    where.push('batch_id IN (SELECT id FROM card_secret_batches WHERE batch_no LIKE ?)');
    params.push(`%${str(filter.batch_no)}%`);
  }
  if (where.length === 1 && batchId === 0) return [];
  const rows = await c.db.all<{ id: unknown }>(`SELECT id FROM card_secrets WHERE ${where.join(' AND ')}`, params);
  return rows.map((r) => rowInt(r.id));
}

export async function adminBatchUpdateCardSecretStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const status = str(body.status).toLowerCase();
  if (!['available', 'reserved', 'used'].includes(status)) throw new ApiError(400, 'error.card_secret_invalid');
  const ids = await resolveCardSecretTargetIds(c, body);
  if (!ids.length) throw new ApiError(400, 'error.card_secret_invalid');
  const now = new Date().toISOString();
  let affected = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const res = await c.db.run(
      `UPDATE card_secrets SET status = ?, updated_at = ? WHERE id IN (${chunk.map(() => '?').join(',')}) AND deleted_at IS NULL`,
      [status, now, ...chunk],
    );
    affected += res.changes;
  }
  return ok(c, { affected });
}

export async function adminBatchDeleteCardSecrets(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = await resolveCardSecretTargetIds(c, body);
  if (!ids.length) throw new ApiError(400, 'error.card_secret_invalid');
  const now = new Date().toISOString();
  let affected = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const res = await c.db.run(
      `UPDATE card_secrets SET deleted_at = ?, updated_at = ? WHERE id IN (${chunk.map(() => '?').join(',')}) AND deleted_at IS NULL`,
      [now, now, ...chunk],
    );
    affected += res.changes;
  }
  return ok(c, { affected });
}

function buildCardSecretExport(rows: Array<Record<string, unknown>>, format: string): { content: string; contentType: string } {
  if (format === 'txt') {
    const lines = rows.map((r) => rowString(r.secret).trim()).filter(Boolean);
    return { content: lines.join('\n'), contentType: 'text/plain; charset=utf-8' };
  }
  const lines = ['id,secret,status,product_id,sku_id,order_id,batch_id,created_at'];
  for (const r of rows) {
    lines.push(
      [
        rowInt(r.id),
        rowString(r.secret),
        rowString(r.status),
        rowInt(r.product_id),
        rowInt(r.sku_id),
        rowIntOrNull(r.order_id) ?? '',
        rowIntOrNull(r.batch_id) ?? '',
        rowTime(r.created_at) ?? '',
      ]
        .map(csvEscape)
        .join(','),
    );
  }
  return { content: lines.join('\n'), contentType: 'text/csv; charset=utf-8' };
}

export async function adminExportCardSecrets(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const format = str(body.format).toLowerCase();
  if (format !== 'txt' && format !== 'csv') throw new ApiError(400, 'error.card_secret_invalid');
  const ids = await resolveCardSecretTargetIds(c, body);
  if (!ids.length) throw new ApiError(400, 'error.card_secret_invalid');
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const part = await c.db.all<Record<string, unknown>>(
      `SELECT * FROM card_secrets WHERE id IN (${chunk.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY id ASC`,
      chunk,
    );
    rows.push(...part);
  }
  if (!rows.length) throw new ApiError(404, 'error.card_secret_not_found');
  const { content, contentType } = buildCardSecretExport(rows, format);
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return new Response(content, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="card-secrets-${stamp}.${format}"`,
    },
  });
}

export async function adminExportAvailableCardSecrets(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const productId = Number(body.product_id ?? 0) || 0;
  const skuId = Number(body.sku_id ?? 0) || 0;
  const batchId = Number(body.batch_id ?? 0) || 0;
  const limit = Number(body.limit ?? 0) || 0;
  const format = str(body.format).toLowerCase();
  const deleteAfter = Boolean(body.delete_after_export);
  if (!productId || limit <= 0 || (format !== 'txt' && format !== 'csv')) throw new ApiError(400, 'error.card_secret_invalid');
  const { product } = await resolveCardSecretProduct(c.db, productId, skuId);
  if (rowString(product.fulfillment_type) !== 'auto') throw new ApiError(400, 'error.card_secret_invalid');
  const where = ['product_id = ?', 'sku_id = ?', 'status = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [productId, skuId, 'available'];
  if (batchId > 0) {
    where.push('batch_id = ?');
    params.push(batchId);
  }
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM card_secrets WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT ?`,
    [...params, limit],
  );
  if (!rows.length) throw new ApiError(404, 'error.card_secret_not_found');
  if (rows.length < limit) throw new ApiError(400, 'error.card_secret_insufficient');
  const ids = rows.map((r) => rowInt(r.id));
  const now = new Date().toISOString();
  const { content, contentType } = buildCardSecretExport(rows, format);
  await c.db.tx(async (tx) => {
    if (deleteAfter) {
      await tx.run(`UPDATE card_secrets SET deleted_at = ?, updated_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`, [now, now, ...ids]);
    } else {
      await tx.run(`UPDATE card_secrets SET status = 'used', used_at = ?, updated_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`, [
        now,
        now,
        ...ids,
      ]);
    }
    await tx.guard(`(SELECT COUNT(*) FROM card_secrets WHERE id IN (${ids.join(',')}) AND deleted_at IS NULL AND status = 'used') = ${deleteAfter ? 0 : ids.length}`);
  });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return new Response(content, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="card-secrets-available-${stamp}.${format}"`,
      'X-Exported-Count': String(rows.length),
    },
  });
}

export async function adminGetCardSecretStats(c: Ctx): Promise<Response> {
  const productId = Number(q(c, 'product_id')) || 0;
  const skuId = Number(q(c, 'sku_id')) || 0;
  if (!productId) throw new ApiError(400, 'error.card_secret_invalid');
  if (skuId > 0) await resolveCardSecretProduct(c.db, productId, skuId);
  const where = ['product_id = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [productId];
  if (skuId > 0) {
    where.push('sku_id = ?');
    params.push(skuId);
  }
  const rows = await c.db.all<{ status: unknown; cnt: unknown }>(
    `SELECT status, COUNT(*) AS cnt FROM card_secrets WHERE ${where.join(' AND ')} GROUP BY status`,
    params,
  );
  let available = 0;
  let reserved = 0;
  let used = 0;
  for (const r of rows) {
    const cnt = rowInt(r.cnt);
    const st = rowString(r.status);
    if (st === 'available') available = cnt;
    else if (st === 'reserved') reserved = cnt;
    else if (st === 'used') used = cnt;
  }
  return ok(c, { total: available + reserved + used, available, reserved, used });
}

export async function adminGetCardSecretBatches(c: Ctx): Promise<Response> {
  const productId = Number(q(c, 'product_id')) || 0;
  const skuId = Number(q(c, 'sku_id')) || 0;
  if (!productId) throw new ApiError(400, 'error.card_secret_invalid');
  if (skuId > 0) await resolveCardSecretProduct(c.db, productId, skuId);
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['product_id = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [productId];
  if (skuId > 0) {
    where.push('sku_id = ?');
    params.push(skuId);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM card_secret_batches WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const batches = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM card_secret_batches WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items: Array<Record<string, unknown>> = [];
  for (const b of batches) {
    const batchId = rowInt(b.id);
    const counts = await c.db.all<{ status: unknown; cnt: unknown }>(
      'SELECT status, COUNT(*) AS cnt FROM card_secrets WHERE batch_id = ? AND deleted_at IS NULL GROUP BY status',
      [batchId],
    );
    let available = 0;
    let reserved = 0;
    let used = 0;
    for (const r of counts) {
      const cnt = rowInt(r.cnt);
      const st = rowString(r.status);
      if (st === 'available') available = cnt;
      else if (st === 'reserved') reserved = cnt;
      else if (st === 'used') used = cnt;
    }
    items.push({
      id: batchId,
      product_id: rowInt(b.product_id),
      sku_id: rowInt(b.sku_id),
      name: '',
      batch_no: rowString(b.batch_no),
      source: rowString(b.source),
      note: rowString(b.note),
      total_count: available + reserved + used,
      available_count: available,
      reserved_count: reserved,
      used_count: used,
      created_at: rowTime(b.created_at),
    });
  }
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminGetCardSecretTemplate(c: Ctx): Promise<Response> {
  return new Response('secret\nCARD-AAA-0001\nCARD-BBB-0002\n', {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="card-secrets-template.csv"',
    },
  });
}

// ==================== Gift cards ====================

function mapGiftCard(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    batch_id: rowIntOrNull(row.batch_id) ?? undefined,
    name: rowString(row.name),
    code: rowString(row.code),
    amount: formatMoney(parseMoney(row.amount)),
    currency: rowString(row.currency) || 'CNY',
    status: rowString(row.status),
    expires_at: rowTime(row.expires_at),
    redeemed_at: rowTime(row.redeemed_at),
    redeemed_user_id: rowIntOrNull(row.redeemed_user_id) ?? undefined,
    wallet_txn_id: rowIntOrNull(row.wallet_txn_id) ?? undefined,
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function generateGiftCardCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i++) {
    out += alphabet[bytes[i] % alphabet.length];
    if (i === 3 || i === 7 || i === 11) out += '-';
  }
  return out;
}

export async function adminGenerateGiftCards(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const name = str(body.name);
  const quantity = Math.trunc(Number(body.quantity ?? 0) || 0);
  const amount = parseMoney(body.amount);
  if (!name || quantity <= 0 || quantity > 10000 || amount <= 0n) throw new ApiError(400, 'error.gift_card_invalid');
  const expiresAt = parseOptionalTime(body.expires_at);
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) throw new ApiError(400, 'error.gift_card_invalid');
  const site = await getSiteConfig(c.db);
  const currency = site.currency || 'CNY';
  const now = new Date().toISOString();
  const batchNo = generateBatchNo('GC');
  const batchId = await c.db.nextId('gift_card_batches');
  const cardIds: number[] = [];
  for (let i = 0; i < quantity; i++) cardIds.push(await c.db.nextId('gift_cards'));
  const codes: string[] = [];
  for (let i = 0; i < quantity; i++) codes.push(generateGiftCardCode());
  await c.db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO gift_card_batches (id, batch_no, name, amount, currency, quantity, expires_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [batchId, batchNo, name, formatMoney(amount), currency, quantity, expiresAt, c.admin?.adminId ?? null, now, now],
    );
    for (let i = 0; i < quantity; i++) {
      await tx.run(
        `INSERT INTO gift_cards (id, batch_id, name, code, amount, currency, status, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        [cardIds[i], batchId, name, codes[i], formatMoney(amount), currency, expiresAt, now, now],
      );
    }
  });
  return ok(c, {
    batch: {
      id: batchId,
      batch_no: batchNo,
      name,
      amount: formatMoney(amount),
      currency,
      quantity,
      expires_at: expiresAt,
      created_by: c.admin?.adminId ?? null,
      created_at: now,
      updated_at: now,
    },
    created: quantity,
  });
}

export async function adminListGiftCards(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['g.deleted_at IS NULL'];
  const params: unknown[] = [];
  const status = q(c, 'status').trim().toLowerCase();
  if (status) {
    const nowIso = new Date().toISOString();
    if (status === 'expired') {
      where.push('g.status = ? AND g.expires_at IS NOT NULL AND g.expires_at < ?');
      params.push('active', nowIso);
    } else if (status === 'active') {
      where.push('g.status = ? AND (g.expires_at IS NULL OR g.expires_at >= ?)');
      params.push('active', nowIso);
    } else {
      where.push('g.status = ?');
      params.push(status);
    }
  }
  const code = q(c, 'code').trim().toUpperCase();
  if (code) {
    where.push('g.code LIKE ?');
    params.push(`%${code}%`);
  }
  const batchNo = q(c, 'batch_no').trim().toUpperCase();
  if (batchNo) {
    where.push('b.batch_no LIKE ?');
    params.push(`%${batchNo}%`);
  }
  const redeemedUserId = Number(q(c, 'redeemed_user_id')) || 0;
  if (redeemedUserId > 0) {
    where.push('g.redeemed_user_id = ?');
    params.push(redeemedUserId);
  }
  for (const [param, col, op] of [
    ['created_from', 'g.created_at', '>='],
    ['created_to', 'g.created_at', '<='],
    ['redeemed_from', 'g.redeemed_at', '>='],
    ['redeemed_to', 'g.redeemed_at', '<='],
    ['expires_from', 'g.expires_at', '>='],
    ['expires_to', 'g.expires_at', '<='],
  ] as const) {
    const raw = q(c, param).trim();
    if (raw) {
      where.push(`${col} ${op} ?`);
      params.push(raw);
    }
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM gift_cards g LEFT JOIN gift_card_batches b ON b.id = g.batch_id WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT g.* FROM gift_cards g LEFT JOIN gift_card_batches b ON b.id = g.batch_id WHERE ${whereSql} ORDER BY g.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const now = Date.now();
  const userIds = [...new Set(rows.map((r) => rowInt(r.redeemed_user_id)).filter((x) => x > 0))];
  const userMap = new Map<number, Record<string, unknown>>();
  if (userIds.length) {
    const users = await c.db.all<Record<string, unknown>>(
      `SELECT id, email, display_name FROM users WHERE id IN (${userIds.map(() => '?').join(',')})`,
      userIds,
    );
    for (const u of users) userMap.set(rowInt(u.id), u);
  }
  const items = rows.map((r) => {
    const card = mapGiftCard(r);
    const expiresAt = rowTime(r.expires_at);
    card.is_expired = Boolean(expiresAt && new Date(expiresAt).getTime() < now);
    const uid = rowInt(r.redeemed_user_id);
    if (uid > 0) {
      const u = userMap.get(uid);
      if (u) card.redeemed_user = { id: uid, email: rowString(u.email), display_name: rowString(u.display_name) };
    }
    return card;
  });
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminUpdateGiftCard(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.gift_card_not_found');
  const body = await readJson<any>(c);
  let name = rowString(existing.name);
  if (body.name !== undefined) {
    name = str(body.name);
    if (!name) throw new ApiError(400, 'error.gift_card_invalid');
  }
  let status = rowString(existing.status);
  if (body.status !== undefined) {
    const next = str(body.status).toLowerCase();
    if (next !== 'active' && next !== 'disabled') throw new ApiError(400, 'error.gift_card_invalid');
    if (status === 'redeemed') throw new ApiError(400, 'error.gift_card_invalid');
    status = next;
  }
  let expiresAt = rowTime(existing.expires_at);
  if (body.expires_at !== undefined) {
    const raw = str(body.expires_at);
    if (!raw) expiresAt = null;
    else {
      const parsed = parseOptionalTime(raw);
      if (parsed && new Date(parsed).getTime() < Date.now()) throw new ApiError(400, 'error.gift_card_invalid');
      expiresAt = parsed;
    }
  }
  await c.db.run('UPDATE gift_cards SET name = ?, status = ?, expires_at = ?, updated_at = ? WHERE id = ?', [
    name,
    status,
    expiresAt,
    new Date().toISOString(),
    id,
  ]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE id = ?', [id]);
  return ok(c, mapGiftCard(row!));
}

export async function adminDeleteGiftCard(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.gift_card_not_found');
  if (rowString(existing.status) === 'redeemed') throw new ApiError(400, 'error.gift_card_invalid');
  await c.db.run('UPDATE gift_cards SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  return ok(c, { deleted: true });
}

export async function adminBatchUpdateGiftCardStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIdList(body.ids);
  const status = str(body.status).toLowerCase();
  if (!ids.length || (status !== 'active' && status !== 'disabled')) throw new ApiError(400, 'error.gift_card_invalid');
  const now = new Date().toISOString();
  let affected = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const res = await c.db.run(
      `UPDATE gift_cards SET status = ?, updated_at = ? WHERE id IN (${chunk.map(() => '?').join(',')}) AND deleted_at IS NULL AND status <> 'redeemed'`,
      [status, now, ...chunk],
    );
    affected += res.changes;
  }
  return ok(c, { affected });
}

export async function adminExportGiftCards(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = parseIdList(body.ids);
  const format = str(body.format).toLowerCase();
  if (!ids.length || (format !== 'csv' && format !== 'txt')) throw new ApiError(400, 'error.gift_card_invalid');
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT g.*, b.batch_no AS batch_no FROM gift_cards g LEFT JOIN gift_card_batches b ON b.id = g.batch_id
     WHERE g.id IN (${ids.map(() => '?').join(',')}) AND g.deleted_at IS NULL ORDER BY g.id ASC`,
    ids,
  );
  if (!rows.length) throw new ApiError(404, 'error.gift_card_not_found');
  let content = '';
  let contentType = 'text/csv; charset=utf-8';
  if (format === 'txt') {
    content = rows.map((r) => rowString(r.code).trim()).join('\n');
    contentType = 'text/plain; charset=utf-8';
  } else {
    const lines = ['id,batch_no,name,code,amount,currency,status,redeemed_user_id,redeemed_at,expires_at,created_at'];
    for (const r of rows) {
      lines.push(
        [
          rowInt(r.id),
          rowString(r.batch_no),
          rowString(r.name),
          rowString(r.code),
          formatMoney(parseMoney(r.amount)),
          rowString(r.currency),
          rowString(r.status),
          rowIntOrNull(r.redeemed_user_id) ?? '',
          rowTime(r.redeemed_at) ?? '',
          rowTime(r.expires_at) ?? '',
          rowTime(r.created_at) ?? '',
        ]
          .map(csvEscape)
          .join(','),
      );
    }
    content = lines.join('\n');
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return new Response(content, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="gift_cards_${stamp}.${format}"`,
    },
  });
}

export async function userRedeemGiftCard(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  await verifyCaptcha(c, 'gift_card_redeem', body.captcha_payload);
  const code = str(body.code).toUpperCase();
  if (!code) throw new ApiError(400, 'error.gift_card_invalid');
  const userId = c.user!.userId;
  const card = await c.db.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE code = ? AND deleted_at IS NULL', [code]);
  if (!card) throw new ApiError(404, 'error.gift_card_not_found');
  const status = rowString(card.status);
  if (status === 'redeemed') throw new ApiError(400, 'error.gift_card_redeemed');
  if (status === 'disabled') throw new ApiError(400, 'error.gift_card_disabled');
  if (status !== 'active') throw new ApiError(400, 'error.gift_card_invalid');
  const expiresAt = rowTime(card.expires_at);
  if (expiresAt && new Date(expiresAt).getTime() < Date.now()) throw new ApiError(400, 'error.gift_card_expired');
  const amount = parseMoney(card.amount);
  if (amount <= 0n) throw new ApiError(400, 'error.gift_card_invalid');
  const currency = rowString(card.currency) || 'CNY';
  await ensureWalletAccount(c.db, userId);
  const txnId = await c.db.nextId('wallet_transactions');
  const now = new Date().toISOString();
  const cardId = rowInt(card.id);
  let balanceBefore = 0n;
  let balanceAfter = 0n;
  try {
    await c.db.tx(async (tx) => {
      const locked = await tx.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE id = ? AND deleted_at IS NULL', [cardId]);
      if (!locked) throw new ApiError(404, 'error.gift_card_not_found');
      const lockedStatus = rowString(locked.status);
      if (lockedStatus === 'redeemed') throw new ApiError(400, 'error.gift_card_redeemed');
      if (lockedStatus === 'disabled') throw new ApiError(400, 'error.gift_card_disabled');
      if (lockedStatus !== 'active') throw new ApiError(400, 'error.gift_card_invalid');
      const lockedExpires = rowTime(locked.expires_at);
      if (lockedExpires && new Date(lockedExpires).getTime() < Date.now()) throw new ApiError(400, 'error.gift_card_expired');
      const accountRow = await tx.get<Record<string, unknown>>(
        'SELECT balance FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
        [userId],
      );
      if (!accountRow) throw new ApiError(500, 'error.gift_card_redeem_failed');
      balanceBefore = parseMoney(accountRow.balance);
      await tx.run(
        `UPDATE gift_cards SET status = 'redeemed', redeemed_user_id = ?, redeemed_at = ?, wallet_txn_id = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND deleted_at IS NULL`,
        [userId, now, txnId, now, cardId],
      );
      await tx.guard(`(SELECT status FROM gift_cards WHERE id = ${cardId}) = 'redeemed'`);
      const credited = await creditWalletInTx(
        tx,
        balanceBefore,
        {
          userId,
          amount,
          type: 'gift_card_redeem',
          reference: `gift_card:${cardId}`,
          remark: `礼品卡兑换：${code}`,
          currency,
          txnId,
        },
        now,
      );
      balanceAfter = credited.balanceAfter;
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const latest = await c.db.get<Record<string, unknown>>('SELECT status FROM gift_cards WHERE id = ?', [cardId]);
    if (latest && rowString(latest.status) === 'redeemed') throw new ApiError(400, 'error.gift_card_redeemed');
    throw new ApiError(500, 'error.gift_card_redeem_failed');
  }
  return ok(c, {
    gift_card: {
      id: cardId,
      name: rowString(card.name),
      code,
      amount: formatMoney(amount),
      currency,
      status: 'redeemed',
      redeemed_at: now,
    },
    wallet: { balance: formatMoney(balanceAfter) },
    transaction: {
      id: txnId,
      type: 'gift_card_redeem',
      direction: 'in',
      amount: formatMoney(amount),
      balance_after: formatMoney(balanceAfter),
      remark: `礼品卡兑换：${code}`,
      created_at: now,
    },
    wallet_delta: formatMoney(amount),
  });
}

// ==================== Invite codes ====================

function mapInviteCode(row: Record<string, unknown>): Record<string, unknown> {
  const maxUses = rowInt(row.max_uses);
  const usedCount = rowInt(row.used_count);
  const status = rowString(row.status);
  const expiresAt = rowTime(row.expires_at);
  const usable = status === 'active' && (maxUses === 0 || usedCount < maxUses) && (!expiresAt || new Date(expiresAt).getTime() > Date.now());
  return {
    id: rowInt(row.id),
    code: rowString(row.code),
    max_uses: maxUses,
    used_count: usedCount,
    expires_at: expiresAt,
    status,
    note: rowString(row.note),
    created_by: rowIntOrNull(row.created_by),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
    usable,
  };
}

function randomInviteCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(10);
  let out = '';
  for (let i = 0; i < 10; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

export async function adminListInviteCodes(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['1 = 1'];
  const params: unknown[] = [];
  const code = q(c, 'code').trim().toUpperCase();
  if (code) {
    where.push('code LIKE ?');
    params.push(`%${code}%`);
  }
  const status = q(c, 'status').trim();
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM invite_codes WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM invite_codes WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapInviteCode), buildPagination(page, pageSize, total));
}

export async function adminGenerateInviteCodes(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  let quantity = Math.trunc(Number(body.quantity ?? 0) || 0);
  const custom = str(body.code).toUpperCase();
  const maxUses = Math.trunc(Number(body.max_uses ?? 0) || 0);
  const note = str(body.note);
  if (note.length > 255) throw new ApiError(400, 'error.invite_code_params_invalid');
  if (custom) {
    if (!/^[A-Z0-9_-]{4,32}$/.test(custom)) throw new ApiError(400, 'error.invite_code_params_invalid');
    const existing = await c.db.get('SELECT id FROM invite_codes WHERE code = ?', [custom]);
    if (existing) throw new ApiError(400, 'error.invite_code_exists');
    quantity = 1;
  }
  if (quantity <= 0 || quantity > 1000 || maxUses < 0) throw new ApiError(400, 'error.invite_code_params_invalid');
  const expiresAt = parseOptionalTime(body.expires_at);
  const now = new Date().toISOString();
  const codes: string[] = [];
  const seen = new Set<string>();
  while (codes.length < quantity) {
    const code = custom || randomInviteCode();
    if (seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  const ids: number[] = [];
  for (let i = 0; i < codes.length; i++) ids.push(await c.db.nextId('invite_codes'));
  const created: Array<Record<string, unknown>> = [];
  await c.db.tx(async (tx) => {
    for (let i = 0; i < codes.length; i++) {
      await tx.run(
        `INSERT INTO invite_codes (id, code, max_uses, used_count, expires_at, status, note, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, 'active', ?, ?, ?, ?)`,
        [ids[i], codes[i], maxUses, expiresAt, note, c.admin?.adminId ?? null, now, now],
      );
    }
  });
  for (let i = 0; i < codes.length; i++) {
    created.push(
      mapInviteCode({
        id: ids[i],
        code: codes[i],
        max_uses: maxUses,
        used_count: 0,
        expires_at: expiresAt,
        status: 'active',
        note,
        created_by: c.admin?.adminId ?? null,
        created_at: now,
        updated_at: now,
      }),
    );
  }
  return ok(c, { codes: created, created: created.length });
}

export async function adminUpdateInviteCode(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM invite_codes WHERE id = ?', [id]);
  if (!existing) throw new ApiError(404, 'error.invite_code_not_found');
  const body = await readJson<any>(c);
  let maxUses = rowInt(existing.max_uses);
  if (body.max_uses !== undefined) {
    maxUses = Math.trunc(Number(body.max_uses) || 0);
    if (maxUses < 0) throw new ApiError(400, 'error.invite_code_params_invalid');
  }
  let expiresAt = rowTime(existing.expires_at);
  if (body.expires_at !== undefined) {
    const raw = str(body.expires_at);
    expiresAt = raw ? parseOptionalTime(raw) : null;
  }
  let status = rowString(existing.status);
  if (body.status !== undefined) {
    const next = str(body.status);
    if (next !== 'active' && next !== 'disabled') throw new ApiError(400, 'error.invite_code_params_invalid');
    status = next;
  }
  let note = rowString(existing.note);
  if (body.note !== undefined) {
    note = str(body.note);
    if (note.length > 255) throw new ApiError(400, 'error.invite_code_params_invalid');
  }
  const now = new Date().toISOString();
  await c.db.run('UPDATE invite_codes SET max_uses = ?, expires_at = ?, status = ?, note = ?, updated_at = ? WHERE id = ?', [
    maxUses,
    expiresAt,
    status,
    note,
    now,
    id,
  ]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM invite_codes WHERE id = ?', [id]);
  return ok(c, mapInviteCode(row!));
}

export async function adminDeleteInviteCode(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get('SELECT id FROM invite_codes WHERE id = ?', [id]);
  if (!existing) throw new ApiError(404, 'error.invite_code_not_found');
  await c.db.run('DELETE FROM invite_codes WHERE id = ?', [id]);
  return ok(c, { deleted: true });
}

export async function adminListInviteCodeUsers(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const countRow = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM users WHERE invite_code_id = ? AND deleted_at IS NULL',
    [id],
  );
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT id, email, display_name, status, created_at FROM users WHERE invite_code_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT ? OFFSET ?',
    [id, pageSize, offset],
  );
  const items = rows.map((r) => ({
    id: rowInt(r.id),
    email: rowString(r.email),
    display_name: rowString(r.display_name),
    status: rowString(r.status),
    created_at: rowTime(r.created_at),
  }));
  return okPage(c, items, buildPagination(page, pageSize, total));
}
