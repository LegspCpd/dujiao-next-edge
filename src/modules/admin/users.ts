import { hashPassword } from '../../core/crypto';
import { isTxGuardError, rowBool, rowInt, rowIntOrNull, rowJson, rowString, rowTime } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { isValidEmailAddress } from '../../core/mailer';
import { formatMoney, parseMoney } from '../../core/money';
import { getPaymentById, manualConfirmWalletRecharge, redactAdminPayment } from '../payment/service';
import { creditWalletDirect, debitWalletDirect, ensureWalletAccount } from '../wallet/service';
import { findWalletTransactionByReference } from '../wallet/helpers';
import { parseRfc3339Strict } from '../../core/reporting';
import { getOrderConfig, getSetting, getSiteConfig, parseBool, SETTING_KEYS } from '../../core/settings';
import { sendWalletRechargeRefundEmail } from '../order/email';
import {
  checkAndDowngrade,
  MemberLevelUpdateConflictError,
  MemberLevelUserNotFoundError,
  qualifiedRefundLevel,
  type MemberLevelRow,
} from '../memberlevel/service';

function parseAdminParamId(c: Ctx, key = 'id'): number {
  const raw = String(c.params[key] ?? '').trim();
  if (!/^\d+$/.test(raw)) throw badRequest('error.user_id_invalid');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('error.user_id_invalid');
  return id;
}

function parseUserQueryUint(raw: string, zeroInvalid: boolean): { ok: boolean; value: number } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: 0 };
  if (!/^\d+$/.test(trimmed)) return { ok: false, value: 0 };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return { ok: false, value: 0 };
  if (zeroInvalid && parsed === 0) return { ok: false, value: 0 };
  return { ok: true, value: parsed };
}

function parseUserQueryTime(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseRfc3339Strict(trimmed);
  if (!parsed) throw badRequest('error.bad_request');
  return parsed;
}

function normalizeAdminEmail(raw: unknown): string {
  const email = String(raw ?? '').trim().toLowerCase();
  if (!email || !isValidEmailAddress(email)) throw badRequest('error.email_invalid');
  return email;
}

function validAdminDisplayName(name: string): boolean {
  if (!name || Array.from(name).length > 32) return false;
  return !/[<>"'`\u0000-\u001f\u007f]/.test(name);
}

function hasUsableLocalPassword(user: Record<string, unknown>): boolean {
  if (rowBool(user.password_setup_required)) return false;
  return /^\$2[aby]\$\d{2}\$/.test(rowString(user.password_hash));
}

async function isUsableExternalIdentity(db: Ctx['db'], identity: Record<string, unknown>): Promise<boolean> {
  const provider = rowString(identity.provider).toLowerCase();
  if (provider === 'google') {
    const raw = (await getSetting(db, SETTING_KEYS.googleAuthConfig)) ?? {};
    return parseBool(raw.enabled, false) && String(raw.client_id ?? '').trim() !== '';
  }
  if (provider === 'telegram') {
    const raw = (await getSetting(db, SETTING_KEYS.telegramAuthConfig)) ?? {};
    const enabled = parseBool(raw.enabled, false);
    const botUsername = String(raw.bot_username ?? '').trim().replace(/^@+/, '');
    const botToken = String(raw.bot_token ?? '').trim();
    const clientSecret = String(raw.client_secret ?? '').trim();
    const oidcRedirect = String(raw.oidc_redirect_uri ?? '').trim().replace(/\/+$/, '');
    const botId = botToken.indexOf(':') > 0 && /^\d+$/.test(botToken.slice(0, botToken.indexOf(':')));
    let mode = '';
    if (enabled) {
      if (clientSecret && oidcRedirect && botId) mode = 'oidc';
      else if (botToken) mode = 'widget';
    }
    return enabled && botUsername !== '' && (mode === 'widget' || mode === 'oidc');
  }
  return false;
}

async function canUnbindIdentity(db: Ctx['db'], user: Record<string, unknown>, identity: Record<string, unknown>): Promise<boolean> {
  if (hasUsableLocalPassword(user)) return true;
  const identities = await db.all<Record<string, unknown>>(
    'SELECT * FROM user_oauth_identities WHERE user_id = ? ORDER BY id ASC',
    [rowInt(user.id)],
  );
  for (const other of identities) {
    if (rowInt(other.id) !== rowInt(identity.id) && (await isUsableExternalIdentity(db, other))) return true;
  }
  return false;
}

export function adminUser(row: Record<string, unknown>, balance?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: rowInt(row.id),
    email: rowString(row.email),
    display_name: rowString(row.display_name),
    locale: rowString(row.locale) || 'zh-CN',
    status: rowString(row.status) || 'active',
    member_level_id: rowInt(row.member_level_id),
    total_recharged: formatMoney(parseMoney(row.total_recharged)),
    total_spent: formatMoney(parseMoney(row.total_spent)),
    ...(rowString(row.admin_note) ? { admin_note: rowString(row.admin_note) } : {}),
    ...(rowTime(row.totp_enabled_at) ? { totp_enabled_at: rowTime(row.totp_enabled_at) } : {}),
    email_verified_at: rowTime(row.email_verified_at),
    last_login_at: rowTime(row.last_login_at),
    ...(rowIntOrNull(row.invite_code_id) !== null ? { invite_code_id: rowIntOrNull(row.invite_code_id) } : {}),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
  if (balance !== undefined) out.wallet_balance = balance;
  return out;
}

export async function adminListUsers(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where = ['u.deleted_at IS NULL'];
  const params: unknown[] = [];
  const userIdParsed = parseUserQueryUint(q(c, 'user_id'), true);
  if (!userIdParsed.ok) throw badRequest('error.user_id_invalid');
  if (userIdParsed.value > 0) {
    where.push('u.id = ?');
    params.push(userIdParsed.value);
  }
  const keyword = q(c, 'keyword').trim();
  if (keyword) {
    const like = `%${keyword}%`;
    where.push(
      '(u.email LIKE ? OR u.display_name LIKE ? OR EXISTS (SELECT 1 FROM user_oauth_identities WHERE user_oauth_identities.user_id = u.id AND (user_oauth_identities.provider LIKE ? OR user_oauth_identities.provider_user_id LIKE ? OR user_oauth_identities.username LIKE ?)))',
    );
    params.push(like, like, like, like, like);
  }
  const status = q(c, 'status').trim();
  if (status) {
    where.push('u.status = ?');
    params.push(status);
  }
  const createdFrom = parseUserQueryTime(q(c, 'created_from'));
  if (createdFrom) {
    where.push('u.created_at >= ?');
    params.push(createdFrom);
  }
  const createdTo = parseUserQueryTime(q(c, 'created_to'));
  if (createdTo) {
    where.push('u.created_at <= ?');
    params.push(createdTo);
  }
  const lastLoginFrom = parseUserQueryTime(q(c, 'last_login_from'));
  if (lastLoginFrom) {
    where.push('u.last_login_at >= ?');
    params.push(lastLoginFrom);
  }
  const lastLoginTo = parseUserQueryTime(q(c, 'last_login_to'));
  if (lastLoginTo) {
    where.push('u.last_login_at <= ?');
    params.push(lastLoginTo);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM users u WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const sortByRaw = q(c, 'sort_by').trim();
  const sortOrder = q(c, 'sort_order').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  let orderBy = 'u.id DESC';
  if (sortByRaw === 'created_at') orderBy = `u.created_at ${sortOrder}, u.id DESC`;
  else if (sortByRaw === 'last_login_at') orderBy = `(u.last_login_at IS NULL) ASC, u.last_login_at ${sortOrder}, u.id DESC`;
  else if (sortByRaw === 'wallet_balance') orderBy = `COALESCE(w.balance, 0) ${sortOrder}, u.id DESC`;
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT u.*, COALESCE(w.balance, 0) AS wallet_balance FROM users u
     LEFT JOIN wallet_accounts w ON w.user_id = u.id AND w.deleted_at IS NULL
     WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((r) => adminUser(r, formatMoney(parseMoney(r.wallet_balance))));
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminGetUser(c: Ctx): Promise<Response> {
  const id = parseAdminParamId(c);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.user_not_found');
  const account = await ensureWalletAccount(c.db, id);
  const oauthRows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM user_oauth_identities WHERE user_id = ? ORDER BY id ASC',
    [id],
  );
  const out = adminUser(row, account.balance);
  out.oauth_identities = oauthRows.map((o) => ({
    id: rowInt(o.id),
    provider: rowString(o.provider),
    provider_user_id: rowString(o.provider_user_id),
    username: rowString(o.username),
    avatar_url: rowString(o.avatar_url),
    auth_at: rowTime(o.auth_at),
    created_at: rowTime(o.created_at),
  }));
  return ok(c, out);
}

export async function adminUpdateUser(c: Ctx): Promise<Response> {
  const id = parseAdminParamId(c);
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  for (const key of ['nickname', 'locale', 'status', 'email', 'password', 'admin_note']) {
    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'string') throw badRequest('error.bad_request');
  }
  if (body.email_verified !== undefined && body.email_verified !== null && typeof body.email_verified !== 'boolean') {
    throw badRequest('error.bad_request');
  }
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.user_not_found');
  const sets: string[] = [];
  const params: unknown[] = [];
  let updated = false;
  let revokeToken = false;
  if (body.email !== undefined && body.email !== null) {
    const email = normalizeAdminEmail(body.email);
    const dup = await c.db.get('SELECT id FROM users WHERE email = ? AND id <> ? AND deleted_at IS NULL', [email, id]);
    if (dup) throw new ApiError(400, 'error.email_exists');
    if (email !== rowString(existing.email)) {
      sets.push('email = ?');
      params.push(email);
      updated = true;
    }
  }
  if (body.nickname !== undefined && body.nickname !== null) {
    const trimmed = String(body.nickname).trim();
    if (trimmed !== '') {
      if (!validAdminDisplayName(trimmed)) throw badRequest('error.nickname_invalid');
      sets.push('display_name = ?');
      params.push(trimmed);
      updated = true;
    }
  }
  if (body.password !== undefined && body.password !== null) {
    const trimmed = String(body.password).trim();
    if (trimmed !== '') {
      const hash = await hashPassword(trimmed);
      sets.push('password_hash = ?');
      params.push(hash);
      updated = true;
      revokeToken = true;
    }
  }
  if (body.locale !== undefined && body.locale !== null) {
    const trimmed = String(body.locale).trim();
    if (trimmed !== '') {
      sets.push('locale = ?');
      params.push(trimmed);
      updated = true;
    }
  }
  if (body.status !== undefined && body.status !== null) {
    const status = String(body.status).trim().toLowerCase();
    if (status === 'active' || status === 'disabled') {
      if (rowString(existing.status) !== status) {
        sets.push('status = ?');
        params.push(status);
        updated = true;
      }
      if (status === 'disabled') revokeToken = true;
    }
  }
  if (body.admin_note !== undefined && body.admin_note !== null) {
    sets.push('admin_note = ?');
    params.push(String(body.admin_note));
    updated = true;
  }
  if (body.email_verified !== undefined && body.email_verified !== null) {
    const verified = Boolean(body.email_verified);
    const currentVerified = existing.email_verified_at;
    if (verified) {
      if (!currentVerified) {
        sets.push('email_verified_at = ?');
        params.push(new Date().toISOString());
        updated = true;
      }
    } else if (currentVerified) {
      sets.push('email_verified_at = ?');
      params.push(null);
      updated = true;
    }
  }
  if (!updated) throw badRequest('error.bad_request');
  const now = new Date().toISOString();
  sets.push('updated_at = ?');
  params.push(now);
  if (revokeToken) {
    sets.push('token_version = token_version + 1', 'token_invalid_before = ?');
    params.push(now);
  }
  params.push(id);
  await c.db.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, params);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', [id]);
  return ok(c, adminUser(row!));
}

export async function adminBatchUpdateUserStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (!Array.isArray(body.user_ids) || typeof body.status !== 'string') throw badRequest('error.bad_request');
  const ids: number[] = [];
  for (const raw of body.user_ids) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
      throw badRequest('error.bad_request');
    }
    ids.push(raw);
  }
  const status = body.status.trim().toLowerCase();
  if (!ids.length || !['active', 'disabled'].includes(status)) throw badRequest('error.bad_request');
  const now = new Date().toISOString();
  const placeholders = ids.map(() => '?').join(', ');
  if (status === 'disabled') {
    await c.db.run(
      `UPDATE users SET status = ?, updated_at = ?, token_invalid_before = ?, token_version = token_version + 1 WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      [status, now, now, ...ids],
    );
  } else {
    await c.db.run(`UPDATE users SET status = ?, updated_at = ? WHERE id IN (${placeholders}) AND deleted_at IS NULL`, [status, now, ...ids]);
  }
  return ok(c, { updated: ids.length });
}

export async function adminSetUserMemberLevel(c: Ctx): Promise<Response> {
  const rawId = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(rawId) || Number(rawId) <= 0 || !Number.isSafeInteger(Number(rawId))) throw badRequest('error.bad_request');
  const id = Number(rawId);
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  const rawLevel = body.member_level_id === undefined || body.member_level_id === null ? 0 : body.member_level_id;
  if (typeof rawLevel !== 'number' || !Number.isInteger(rawLevel) || rawLevel < 0 || !Number.isSafeInteger(rawLevel)) {
    throw badRequest('error.bad_request');
  }
  const levelId = rawLevel;
  const user = await c.db.get<Record<string, unknown>>('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!user) throw new ApiError(500, 'error.user_member_level_update_failed');
  if (levelId > 0) {
    const level = await c.db.get('SELECT id FROM member_levels WHERE id = ? AND deleted_at IS NULL', [levelId]);
    if (!level) throw new ApiError(404, 'error.member_level_not_found');
  }
  await c.db.run('UPDATE users SET member_level_id = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
    levelId,
    new Date().toISOString(),
    id,
  ]);
  return ok(c, { updated: true });
}

export async function adminUnbindUserOAuth(c: Ctx): Promise<Response> {
  const id = parseAdminParamId(c);
  const provider = (c.params.provider || '').toLowerCase();
  if (!['telegram', 'google'].includes(provider)) throw badRequest('error.bad_request');
  const user = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!user) throw new ApiError(404, 'error.user_not_found');
  if (rowString(user.status).toLowerCase() !== 'active') throw new ApiError(400, 'error.user_disabled');
  const identity = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM user_oauth_identities WHERE user_id = ? AND provider = ?',
    [id, provider],
  );
  if (!identity) throw new ApiError(400, provider === 'telegram' ? 'error.telegram_not_bound' : 'error.google_not_bound');
  if (!(await canUnbindIdentity(c.db, user, identity))) {
    throw new ApiError(400, provider === 'telegram' ? 'error.telegram_unbind_requires_email' : 'error.google_unbind_locked');
  }
  await c.db.run('DELETE FROM user_oauth_identities WHERE id = ?', [rowInt(identity.id)]);
  return ok(c, { unbound: true });
}

export async function adminResetUser2FA(c: Ctx): Promise<Response> {
  const id = parseAdminParamId(c);
  const user = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!user) throw new ApiError(404, 'error.user_not_found');
  if (!user.totp_enabled_at) throw new ApiError(400, 'error.totp_not_enabled');
  const now = new Date().toISOString();
  await c.db.run(
    `UPDATE users SET totp_secret = '', totp_enabled_at = NULL, totp_pending_secret = '', totp_pending_expires_at = NULL, recovery_codes = '', token_version = token_version + 1, token_invalid_before = ?, updated_at = ? WHERE id = ?`,
    [now, now, id],
  );
  return ok(c, null);
}

function decodeScopeRefIds(raw: unknown): number[] | null {
  const text = rowString(raw).trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return null;
    const ids: number[] = [];
    for (const item of parsed) {
      if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) return null;
      ids.push(item);
    }
    return ids;
  } catch {
    return null;
  }
}

export async function adminGetUserCouponUsages(c: Ctx): Promise<Response> {
  const id = parseAdminParamId(c);
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const countRow = await c.db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM coupon_usages WHERE deleted_at IS NULL AND user_id = ?',
    [id],
  );
  const total = rowInt(countRow?.total);
  const usages = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM coupon_usages WHERE deleted_at IS NULL AND user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?',
    [id, pageSize, offset],
  );
  const couponIds = Array.from(new Set(usages.map((u) => rowInt(u.coupon_id)).filter((cid) => cid > 0)));
  const coupons = new Map<number, Record<string, unknown>>();
  if (couponIds.length) {
    const rows = await c.db.all<Record<string, unknown>>(
      `SELECT * FROM coupons WHERE deleted_at IS NULL AND id IN (${couponIds.map(() => '?').join(', ')})`,
      couponIds,
    );
    for (const row of rows) coupons.set(rowInt(row.id), row);
  }
  const couponScopeIds = new Map<number, number[] | null>();
  const productIds = new Set<number>();
  for (const [couponId, coupon] of coupons) {
    const scopeIds = decodeScopeRefIds(coupon.scope_ref_ids);
    couponScopeIds.set(couponId, scopeIds);
    if (scopeIds) for (const pid of scopeIds) productIds.add(pid);
  }
  const scopeProducts = new Map<number, { id: number; title: unknown }>();
  if (productIds.size) {
    const ids = Array.from(productIds);
    const rows = await c.db.all<Record<string, unknown>>(
      `SELECT id, title_json FROM products WHERE deleted_at IS NULL AND id IN (${ids.map(() => '?').join(', ')})`,
      ids,
    );
    for (const row of rows) scopeProducts.set(rowInt(row.id), { id: rowInt(row.id), title: rowJson(row.title_json, {}) });
  }
  const items = usages.map((usage) => {
    const couponId = rowInt(usage.coupon_id);
    const coupon = coupons.get(couponId);
    const scopeIds = coupon ? couponScopeIds.get(couponId) ?? null : null;
    let products: Array<{ id: number; title: unknown }> | null = null;
    if (scopeIds && scopeIds.length > 0) {
      products = [];
      for (const pid of scopeIds) {
        const product = scopeProducts.get(pid);
        if (product) products.push(product);
      }
    }
    return {
      id: rowInt(usage.id),
      coupon_id: couponId,
      coupon_code: coupon ? rowString(coupon.code) : '',
      coupon_type: coupon ? rowString(coupon.type) : '',
      order_id: rowInt(usage.order_id),
      discount_amount: formatMoney(parseMoney(usage.discount_amount)),
      created_at: rowTime(usage.created_at),
      scope_ref_ids: scopeIds,
      scope_products: products,
    };
  });
  return okPage(c, items, buildPagination(page, pageSize, total));
}

// ---------- Wallet admin ----------

function parseAdminUserId(c: Ctx): number {
  const raw = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(raw)) throw badRequest('error.user_id_invalid');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('error.user_id_invalid');
  return id;
}

function parseDecimalStrict(raw: unknown): bigint | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  return parseMoney(s);
}

function parseMoneyMax2Decimals(raw: unknown): bigint | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || [...s].length > 32) return null;
  if (!/^[+-]?(\d+(\.\d{1,2})?|\.\d{1,2})$/.test(s)) return null;
  return parseMoney(s);
}

async function loadWalletAccountResp(c: Ctx, userId: number): Promise<Record<string, unknown>> {
  await ensureWalletAccount(c.db, userId);
  const row = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
    [userId],
  );
  return {
    id: rowInt(row?.id),
    user_id: rowInt(row?.user_id),
    balance: formatMoney(parseMoney(row?.balance)),
    created_at: rowTime(row?.created_at),
    updated_at: rowTime(row?.updated_at),
  };
}

export async function adminGetUserWallet(c: Ctx): Promise<Response> {
  const id = parseAdminUserId(c);
  const userRow = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!userRow) throw new ApiError(404, 'error.user_not_found');
  const account = await loadWalletAccountResp(c, id);
  return ok(c, { user: adminUser(userRow), account });
}

export async function adminGetUserWalletTransactions(c: Ctx): Promise<Response> {
  const id = parseAdminUserId(c);
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where = ['user_id = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [id];
  const typ = q(c, 'type').trim();
  if (typ) {
    where.push('type = ?');
    params.push(typ);
  }
  const direction = q(c, 'direction').trim();
  if (direction) {
    where.push('direction = ?');
    params.push(direction);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM wallet_transactions WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM wallet_transactions WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(walletTxnResp), buildPagination(page, pageSize, total));
}

export async function adminAdjustUserWallet(c: Ctx): Promise<Response> {
  const id = parseAdminUserId(c);
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (body.operation !== undefined && body.operation !== null && typeof body.operation !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.remark !== undefined && body.remark !== null && typeof body.remark !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.currency !== undefined && body.currency !== null && typeof body.currency !== 'string') {
    throw badRequest('error.bad_request');
  }
  const amount = parseDecimalStrict(body.amount);
  if (amount === null || amount <= 0n) throw badRequest('error.bad_request');
  const operation = (typeof body.operation === 'string' ? body.operation : '').trim().toLowerCase();
  if (operation !== 'add' && operation !== 'subtract') throw badRequest('error.bad_request');
  const remark = (typeof body.remark === 'string' ? body.remark : '').trim();
  if (!remark) throw badRequest('error.wallet_adjust_remark_required');
  const site = await getSiteConfig(c.db);
  const currency = (site.currency || 'CNY').trim().toUpperCase();
  const requestedCurrency = (typeof body.currency === 'string' ? body.currency : '').trim().toUpperCase();
  if (requestedCurrency && requestedCurrency !== currency) throw badRequest('error.payment_currency_mismatch');
  const operatorAdminId = c.admin?.adminId ?? 0;
  if (!operatorAdminId) throw new ApiError(500, 'error.user_update_failed');
  const reference = `admin_adjust:${id}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  try {
    if (operation === 'subtract') {
      await debitWalletDirect(c.db, {
        userId: id,
        amount,
        type: 'admin_adjust',
        reference,
        remark,
        currency,
        operatorAdminId,
      });
    } else {
      await creditWalletDirect(c.db, {
        userId: id,
        amount,
        type: 'admin_adjust',
        reference,
        remark,
        currency,
        operatorAdminId,
      });
    }
  } catch (err) {
    if (err instanceof ApiError && err.message === 'error.insufficient_balance') {
      throw badRequest('error.payment_amount_mismatch');
    }
    throw err;
  }
  const account = await loadWalletAccountResp(c, id);
  const txnRow = await findWalletTransactionByReference(c.db, reference);
  return ok(c, { account, transaction: txnRow ? walletTxnResp(txnRow) : null });
}

function rechargeRow(r: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(r.id),
    recharge_no: rowString(r.recharge_no),
    user_id: rowInt(r.user_id),
    payment_id: rowInt(r.payment_id),
    channel_id: rowInt(r.channel_id),
    provider_type: rowString(r.provider_type),
    channel_type: rowString(r.channel_type),
    interaction_mode: rowString(r.interaction_mode),
    amount: formatMoney(parseMoney(r.amount)),
    payable_amount: formatMoney(parseMoney(r.payable_amount)),
    fee_rate: formatMoney(parseMoney(r.fee_rate)),
    fee_amount: formatMoney(parseMoney(r.fee_amount)),
    refunded_amount: formatMoney(parseMoney(r.refunded_amount)),
    currency: rowString(r.currency),
    status: rowString(r.status),
    remark: rowString(r.remark),
    client_ip: rowString(r.client_ip),
    paid_at: rowTime(r.paid_at),
    created_at: rowTime(r.created_at),
    updated_at: rowTime(r.updated_at),
  };
}

function parseQueryUintStrict(c: Ctx, key: string): number {
  const raw = q(c, key).trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) throw badRequest('error.bad_request');
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw badRequest('error.bad_request');
  return n;
}

function parseQueryTimeStrict(c: Ctx, key: string): string | null {
  const raw = q(c, key).trim();
  if (!raw) return null;
  const parsed = parseRfc3339Strict(raw);
  if (!parsed) throw badRequest('error.bad_request');
  return parsed;
}

export async function adminListWalletRecharges(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where = ['r.deleted_at IS NULL'];
  const params: unknown[] = [];
  const status = q(c, 'status').trim().toLowerCase();
  if (status) {
    where.push('r.status = ?');
    params.push(status);
  }
  const rechargeNo = q(c, 'recharge_no').trim();
  if (rechargeNo) {
    where.push('r.recharge_no LIKE ?');
    params.push(`%${rechargeNo}%`);
  }
  const userId = parseQueryUintStrict(c, 'user_id');
  if (userId > 0) {
    where.push('r.user_id = ?');
    params.push(userId);
  }
  const paymentId = parseQueryUintStrict(c, 'payment_id');
  if (paymentId > 0) {
    where.push('r.payment_id = ?');
    params.push(paymentId);
  }
  const channelId = parseQueryUintStrict(c, 'channel_id');
  if (channelId > 0) {
    where.push('r.channel_id = ?');
    params.push(channelId);
  }
  const providerType = q(c, 'provider_type').trim().toLowerCase();
  if (providerType) {
    where.push('r.provider_type = ?');
    params.push(providerType);
  }
  const channelType = q(c, 'channel_type').trim().toLowerCase();
  if (channelType) {
    where.push('r.channel_type = ?');
    params.push(channelType);
  }
  const keyword = q(c, 'user_keyword').trim();
  if (keyword) {
    const like = `%${keyword.toLowerCase()}%`;
    where.push('(LOWER(u.email) LIKE ? OR LOWER(u.display_name) LIKE ?)');
    params.push(like, like);
  }
  for (const [param, col, op] of [
    ['created_from', 'r.created_at', '>='],
    ['created_to', 'r.created_at', '<='],
    ['paid_from', 'r.paid_at', '>='],
    ['paid_to', 'r.paid_at', '<='],
  ] as const) {
    const value = parseQueryTimeStrict(c, param);
    if (!value) continue;
    where.push(`${col} ${op} ?`);
    params.push(value);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM wallet_recharge_orders r LEFT JOIN users u ON u.id = r.user_id AND u.deleted_at IS NULL WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT r.*, u.id AS user_row_id, u.email AS user_email, u.display_name AS user_display_name, ch.name AS channel_name, p.status AS payment_status
       FROM wallet_recharge_orders r
       LEFT JOIN users u ON u.id = r.user_id AND u.deleted_at IS NULL
       LEFT JOIN payment_channels ch ON ch.id = r.channel_id
       LEFT JOIN payments p ON p.id = r.payment_id
      WHERE ${whereSql} ORDER BY r.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((r) => ({
    ...rechargeRow(r),
    ...(rowIntOrNull(r.user_row_id) !== null
      ? { user: { id: rowInt(r.user_id), email: rowString(r.user_email), display_name: rowString(r.user_display_name) } }
      : {}),
    ...(rowString(r.channel_name) ? { channel_name: rowString(r.channel_name) } : {}),
    ...(rowString(r.payment_status) ? { payment_status: rowString(r.payment_status) } : {}),
  }));
  return okPage(c, items, buildPagination(page, pageSize, total));
}

function walletTxnResp(row: Record<string, unknown>): Record<string, unknown> {
  const operatorAdminId = rowIntOrNull(row.operator_admin_id);
  const orderId = rowIntOrNull(row.order_id);
  const rechargeOrderId = rowIntOrNull(row.recharge_order_id);
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    ...(operatorAdminId !== null ? { operator_admin_id: operatorAdminId } : {}),
    ...(orderId !== null ? { order_id: orderId } : {}),
    ...(rechargeOrderId !== null ? { recharge_order_id: rechargeOrderId } : {}),
    type: rowString(row.type),
    direction: rowString(row.direction),
    amount: formatMoney(parseMoney(row.amount)),
    balance_before: formatMoney(parseMoney(row.balance_before)),
    balance_after: formatMoney(parseMoney(row.balance_after)),
    payment_fee_refunded: rowBool(row.payment_fee_refunded),
    payment_fee_refunded_amount: formatMoney(parseMoney(row.payment_fee_refunded_amount)),
    currency: rowString(row.currency),
    reference: rowString(row.reference),
    remark: rowString(row.remark),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function normalizeMaxRefundDays(raw: number): number {
  if (!Number.isFinite(raw) || raw < 0) return 30;
  if (raw > 3650) return 3650;
  return Math.trunc(raw);
}

function isRechargeRefundWindowExpired(createdAt: string | null, paidAt: string | null, maxRefundDays: number, now: Date): boolean {
  const days = normalizeMaxRefundDays(maxRefundDays);
  if (days === 0) return false;
  const baseRaw = paidAt && paidAt.trim() ? paidAt : createdAt;
  if (!baseRaw) return false;
  const base = new Date(baseRaw);
  if (Number.isNaN(base.getTime())) return false;
  const expiry = new Date(base.getTime());
  expiry.setUTCDate(expiry.getUTCDate() + days);
  return now.getTime() > expiry.getTime();
}

function roundDivHalfUp(num: bigint, den: bigint): bigint {
  if (den <= 0n || num <= 0n) return 0n;
  return (2n * num + den) / (2n * den);
}

function calculatePaymentFeeRefundAmount(
  paymentAmount: bigint,
  paymentFee: bigint,
  refundedPrincipalBefore: bigint,
  refundedFeeBefore: bigint,
  refundAmount: bigint,
): bigint {
  if (paymentAmount <= 0n || paymentFee <= 0n || refundAmount <= 0n) return 0n;
  let principalBefore = refundedPrincipalBefore < 0n ? 0n : refundedPrincipalBefore;
  let feeBefore = refundedFeeBefore < 0n ? 0n : refundedFeeBefore;
  if (principalBefore > paymentAmount) principalBefore = paymentAmount;
  if (feeBefore > paymentFee) feeBefore = paymentFee;
  let cumulativePrincipal = principalBefore + refundAmount;
  if (cumulativePrincipal > paymentAmount) cumulativePrincipal = paymentAmount;
  let targetRefundedFee = roundDivHalfUp(paymentFee * cumulativePrincipal, paymentAmount);
  if (cumulativePrincipal >= paymentAmount) targetRefundedFee = paymentFee;
  let current = targetRefundedFee - feeBefore;
  if (current < 0n) return 0n;
  const remaining = paymentFee - feeBefore;
  if (current > remaining) current = remaining;
  return current;
}

async function loadRechargeFeeSnapshot(
  c: Ctx,
  recharge: Record<string, unknown>,
): Promise<{ paymentAmount: bigint; paymentFee: bigint }> {
  const payment = await getPaymentById(c.db, rowInt(recharge.payment_id));
  if (!payment) return { paymentAmount: 0n, paymentFee: 0n };
  if (payment.status !== 'success') return { paymentAmount: 0n, paymentFee: 0n };
  if (payment.provider_type === 'wallet') return { paymentAmount: 0n, paymentFee: 0n };
  if (payment.fee_policy !== 'merchant_absorbed') return { paymentAmount: 0n, paymentFee: 0n };
  if (payment.exception_code.trim() !== '') return { paymentAmount: 0n, paymentFee: 0n };
  if (payment.currency.toLowerCase() !== rowString(recharge.currency).toLowerCase()) return { paymentAmount: 0n, paymentFee: 0n };
  return { paymentAmount: parseMoney(payment.amount), paymentFee: parseMoney(payment.fee_amount) };
}

export async function adminGetWalletRecharge(c: Ctx): Promise<Response> {
  const rawId = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(rawId)) throw badRequest('error.bad_request');
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw badRequest('error.payment_fetch_failed');
  const payment = await getPaymentById(c.db, rowInt(row.payment_id));
  if (!payment) throw badRequest('error.payment_fetch_failed');
  const userRow = await c.db.get<Record<string, unknown>>(
    'SELECT id, email, display_name FROM users WHERE id = ? AND deleted_at IS NULL',
    [rowInt(row.user_id)],
  );
  const channelRow = await c.db.get<Record<string, unknown>>('SELECT name FROM payment_channels WHERE id = ?', [
    rowInt(row.channel_id),
  ]);
  const item: Record<string, unknown> = {
    ...rechargeRow(row),
    ...(userRow
      ? {
          user: {
            id: rowInt(userRow.id),
            email: rowString(userRow.email),
            display_name: rowString(userRow.display_name),
          },
        }
      : {}),
    ...(channelRow && rowString(channelRow.name) ? { channel_name: rowString(channelRow.name) } : {}),
    ...(payment ? { payment_status: payment.status } : {}),
  };
  const refundRows = await c.db.all<Record<string, unknown>>(
    "SELECT * FROM wallet_transactions WHERE recharge_order_id = ? AND type = 'admin_refund' AND deleted_at IS NULL ORDER BY id DESC",
    [id],
  );
  const refunds = refundRows.map(walletTxnResp);
  const orderCfg = await getOrderConfig(c.db);
  const refundWindowExpired = isRechargeRefundWindowExpired(
    rowTime(row.created_at),
    rowTime(row.paid_at),
    orderCfg.max_refund_days,
    new Date(),
  );
  let refundable = 0n;
  const status = rowString(row.status);
  if (!refundWindowExpired && (status === 'success' || status === 'partially_refunded')) {
    const account = await ensureWalletAccount(c.db, rowInt(row.user_id));
    const balance = parseMoney(account.balance);
    const remaining = parseMoney(row.amount) - parseMoney(row.refunded_amount);
    refundable = remaining < balance ? remaining : balance;
    if (refundable < 0n) refundable = 0n;
  }
  return ok(c, {
    recharge: item,
    payment: payment ? redactAdminPayment(payment) : null,
    refunds,
    refundable_amount: formatMoney(refundable),
    refund_window_expired: refundWindowExpired,
  });
}

export async function adminConfirmRecharge(c: Ctx): Promise<Response> {
  const rawId = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(rawId)) throw badRequest('error.bad_request');
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (typeof body.payment_id !== 'number' || !Number.isInteger(body.payment_id) || body.payment_id <= 0) {
    throw badRequest('error.bad_request');
  }
  const paymentId = body.payment_id;
  if (body.provider_ref !== undefined && body.provider_ref !== null && typeof body.provider_ref !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.remark !== undefined && body.remark !== null && typeof body.remark !== 'string') {
    throw badRequest('error.bad_request');
  }
  const providerRef = (typeof body.provider_ref === 'string' ? body.provider_ref : '').trim();
  const remark = (typeof body.remark === 'string' ? body.remark : '').trim();
  if ([...providerRef].length > 255 || [...remark].length > 500) throw badRequest('error.bad_request');
  try {
    await manualConfirmWalletRecharge(
      c.db,
      {
        rechargeId: id,
        paymentId,
        adminId: c.admin?.adminId ?? 0,
        providerRef,
        remark,
      },
      c,
    );
  } catch (err) {
    if (err instanceof ApiError && err.message === 'error.payment_currency_mismatch') {
      throw new ApiError(400, 'error.payment_currency_mismatch');
    }
    throw new ApiError(400, 'error.payment_update_failed');
  }
  return ok(c, null);
}

export async function adminRefundRecharge(c: Ctx): Promise<Response> {
  const rawId = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(rawId)) throw badRequest('error.bad_request');
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (
    body.payment_fee_refunded !== undefined &&
    body.payment_fee_refunded !== null &&
    typeof body.payment_fee_refunded !== 'boolean'
  ) {
    throw badRequest('error.bad_request');
  }
  if (body.remark !== undefined && body.remark !== null && typeof body.remark !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.request_id !== undefined && body.request_id !== null && typeof body.request_id !== 'string') {
    throw badRequest('error.bad_request');
  }
  const adminId = c.admin?.adminId ?? 0;
  const requestId = typeof body.request_id === 'string' ? body.request_id : '';
  const remark = (typeof body.remark === 'string' ? body.remark : '').trim();
  const paymentFeeRefunded = body.payment_fee_refunded === true;
  const amount = parseMoneyMax2Decimals(body.amount);
  const requestIdValid =
    /^[\p{L}\p{N}]+$/u.test(requestId) ||
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(requestId);
  const requestIdLength = [...requestId].length;
  if (
    !adminId ||
    requestIdLength < 16 ||
    requestIdLength > 64 ||
    !requestIdValid ||
    amount === null ||
    amount <= 0n ||
    [...remark].length > 255
  ) {
    throw badRequest('error.bad_request');
  }
  const orderCfg = await getOrderConfig(c.db);
  const reference = `recharge:${id}:refund:${requestId}`;
  const existing = await findWalletTransactionByReference(c.db, reference);
  if (existing) {
    if (
      parseMoney(existing.amount) !== amount ||
      rowString(existing.remark) !== remark ||
      rowBool(existing.payment_fee_refunded) !== paymentFeeRefunded
    ) {
      throw badRequest('error.bad_request');
    }
    return ok(c, null);
  }
  const txnId = await c.db.nextId('wallet_transactions');
  let newStatus = 'partially_refunded';
  for (let attempt = 0; ; attempt++) {
    const row = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!row) throw new ApiError(400, 'error.payment_update_failed');
    const status = rowString(row.status);
    if (status !== 'success' && status !== 'partially_refunded' && status !== 'refunded') {
      throw new ApiError(400, 'error.recharge_status_invalid');
    }
    const nowDate = new Date();
    const now = nowDate.toISOString();
    if (isRechargeRefundWindowExpired(rowTime(row.created_at), rowTime(row.paid_at), orderCfg.max_refund_days, nowDate)) {
      throw new ApiError(400, 'error.order_refund_expired');
    }
    const total = parseMoney(row.amount);
    const refundedBefore = parseMoney(row.refunded_amount);
    if (refundedBefore + amount > total) throw new ApiError(400, 'error.recharge_refund_exceeded');
    let feeRefunded = 0n;
    if (paymentFeeRefunded) {
      const snapshot = await loadRechargeFeeSnapshot(c, row);
      if (snapshot.paymentAmount > 0n && snapshot.paymentFee > 0n) {
        const records = await c.db.all<Record<string, unknown>>(
          "SELECT * FROM wallet_transactions WHERE recharge_order_id = ? AND type = 'admin_refund' AND deleted_at IS NULL",
          [id],
        );
        let principalBefore = 0n;
        let feeBefore = 0n;
        for (const record of records) {
          if (!rowBool(record.payment_fee_refunded)) continue;
          principalBefore += parseMoney(record.amount);
          feeBefore += parseMoney(record.payment_fee_refunded_amount);
        }
        feeRefunded = calculatePaymentFeeRefundAmount(
          snapshot.paymentAmount,
          snapshot.paymentFee,
          principalBefore,
          feeBefore,
          amount,
        );
      }
    }
    const userId = rowInt(row.user_id);
    const account = await ensureWalletAccount(c.db, userId);
    if (parseMoney(account.balance) < amount) throw new ApiError(400, 'error.recharge_refund_insufficient');
    const newRefunded = refundedBefore + amount;
    const statusNext = newRefunded >= total ? 'refunded' : 'partially_refunded';
    const currency = rowString(row.currency) || 'CNY';
    const amountStr = formatMoney(amount);
    try {
      await c.db.tx(async (tx) => {
        await tx.run(
          `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
            balance_before, balance_after, payment_fee_refunded, payment_fee_refunded_amount, currency, reference, remark, created_at, updated_at)
           SELECT ?, ?, ?, NULL, ?, 'admin_refund', 'out', ?, a.balance, a.balance - ?, ?, ?, ?, ?, ?, ?, ?
           FROM wallet_accounts a, wallet_recharge_orders r
           WHERE a.user_id = ? AND a.deleted_at IS NULL AND a.balance >= ?
             AND r.id = ? AND r.deleted_at IS NULL AND r.refunded_amount = ?`,
          [
            txnId,
            userId,
            adminId,
            id,
            amountStr,
            amountStr,
            paymentFeeRefunded,
            formatMoney(feeRefunded),
            currency,
            reference,
            remark,
            now,
            now,
            userId,
            amountStr,
            id,
            formatMoney(refundedBefore),
          ],
        );
        await tx.guard(`(SELECT COUNT(*) FROM wallet_transactions WHERE id = ${txnId}) = 1`);
        await tx.run(
          `UPDATE wallet_accounts SET balance = balance - ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL`,
          [amountStr, now, userId],
        );
        await tx.run('UPDATE wallet_recharge_orders SET refunded_amount = ?, status = ?, updated_at = ? WHERE id = ?', [
          formatMoney(newRefunded),
          statusNext,
          now,
          id,
        ]);
        let refundLevel: MemberLevelRow | null = null;
        refundLevel = await qualifiedRefundLevel(tx, userId);
        await tx.run(
          'UPDATE users SET total_recharged = CASE WHEN total_recharged >= ? THEN total_recharged - ? ELSE 0 END, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
          [amountStr, amountStr, now, userId],
        );
        if (refundLevel) {
          await checkAndDowngrade(tx, userId, refundLevel);
        }
      });
      newStatus = statusNext;
      break;
    } catch (err) {
      const again = await findWalletTransactionByReference(c.db, reference);
      if (again) {
        if (
          parseMoney(again.amount) !== amount ||
          rowString(again.remark) !== remark ||
          rowBool(again.payment_fee_refunded) !== paymentFeeRefunded
        ) {
          throw badRequest('error.bad_request');
        }
        return ok(c, null);
      }
      if (isTxGuardError(err) && attempt < 2) {
        const latestAccount = await ensureWalletAccount(c.db, userId);
        if (parseMoney(latestAccount.balance) < amount) throw new ApiError(400, 'error.recharge_refund_insufficient');
        continue;
      }
      if (err instanceof MemberLevelUserNotFoundError || err instanceof MemberLevelUpdateConflictError) {
        throw new ApiError(400, 'error.payment_update_failed');
      }
      throw err;
    }
  }
  await sendWalletRechargeRefundEmail(c, id, txnId, newStatus);
  return ok(c, null);
}

export async function adminListUserLoginLogs(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where: string[] = [];
  const params: unknown[] = [];
  const userIdParsed = parseUserQueryUint(q(c, 'user_id'), false);
  if (!userIdParsed.ok) throw badRequest('error.bad_request');
  if (userIdParsed.value > 0) {
    where.push('user_id = ?');
    params.push(userIdParsed.value);
  }
  const email = q(c, 'email').trim();
  if (email) {
    where.push('email = ?');
    params.push(email);
  }
  const status = q(c, 'status').trim();
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const failReason = q(c, 'fail_reason').trim();
  if (failReason) {
    where.push('fail_reason = ?');
    params.push(failReason);
  }
  const clientIp = q(c, 'client_ip').trim();
  if (clientIp) {
    where.push('client_ip = ?');
    params.push(clientIp);
  }
  const createdFrom = parseUserQueryTime(q(c, 'created_from'));
  if (createdFrom) {
    where.push('created_at >= ?');
    params.push(createdFrom);
  }
  const createdTo = parseUserQueryTime(q(c, 'created_to'));
  if (createdTo) {
    where.push('created_at <= ?');
    params.push(createdTo);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM user_login_logs ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM user_login_logs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(
    c,
    rows.map((r) => ({
      id: rowInt(r.id),
      user_id: rowInt(r.user_id),
      email: rowString(r.email),
      status: rowString(r.status),
      fail_reason: rowString(r.fail_reason),
      client_ip: rowString(r.client_ip),
      user_agent: rowString(r.user_agent),
      login_source: rowString(r.login_source),
      request_id: rowString(r.request_id),
      created_at: rowTime(r.created_at),
    })),
    buildPagination(page, pageSize, total),
  );
}

export { rowBool };
