import { hashPassword } from '../../core/crypto';
import { rowBool, rowInt, rowIntOrNull, rowString, rowTime } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { applyPaymentSuccess, getPaymentById, redactAdminPayment } from '../payment/service';
import { creditWalletDirect, debitWalletDirect, ensureWalletAccount, listWalletTransactions } from '../wallet/service';
import { creditWalletInTx, debitWalletInTx, findWalletTransactionByReference } from '../wallet/helpers';
import { getOrderConfig } from '../../core/settings';
import { sendWalletRechargeRefundEmail } from '../order/email';
import { checkAndDowngrade, qualifiedRefundLevel } from '../memberlevel/service';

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
    totp_enabled_at: rowTime(row.totp_enabled_at),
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
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['u.deleted_at IS NULL'];
  const params: unknown[] = [];
  const userId = q(c, 'user_id').trim();
  if (userId && Number(userId) > 0) {
    where.push('u.id = ?');
    params.push(Number(userId));
  }
  const keyword = q(c, 'keyword').trim();
  if (keyword) {
    where.push('(u.email LIKE ? OR u.display_name LIKE ?)');
    params.push(`%${keyword}%`, `%${keyword}%`);
  }
  const status = q(c, 'status').trim();
  if (status) {
    where.push('u.status = ?');
    params.push(status);
  }
  const createdFrom = q(c, 'created_from').trim();
  if (createdFrom) {
    where.push('u.created_at >= ?');
    params.push(createdFrom);
  }
  const createdTo = q(c, 'created_to').trim();
  if (createdTo) {
    where.push('u.created_at <= ?');
    params.push(createdTo);
  }
  const lastLoginFrom = q(c, 'last_login_from').trim();
  if (lastLoginFrom) {
    where.push('u.last_login_at >= ?');
    params.push(lastLoginFrom);
  }
  const lastLoginTo = q(c, 'last_login_to').trim();
  if (lastLoginTo) {
    where.push('u.last_login_at <= ?');
    params.push(lastLoginTo);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM users u WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const sortByRaw = q(c, 'sort_by').trim().toLowerCase();
  const sortOrder = q(c, 'sort_order').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const sortCol = ['created_at', 'last_login_at', 'total_spent', 'total_recharged'].includes(sortByRaw) ? sortByRaw : 'id';
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT u.*, COALESCE(w.balance, 0) AS wallet_balance FROM users u
     LEFT JOIN wallet_accounts w ON w.user_id = u.id AND w.deleted_at IS NULL
     WHERE ${whereSql} ORDER BY u.${sortCol} ${sortOrder} LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((r) => adminUser(r, formatMoney(parseMoney(r.wallet_balance))));
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminGetUser(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.user_not_found');
  const account = await ensureWalletAccount(c.db, id);
  const oauthRows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM user_oauth_identities WHERE user_id = ? AND deleted_at IS NULL',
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
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.user_not_found');
  const body = await readJson<any>(c);
  const sets: string[] = [];
  const params: unknown[] = [];
  if (body.nickname !== undefined || body.display_name !== undefined) {
    sets.push('display_name = ?');
    params.push(String(body.nickname ?? body.display_name ?? '').trim());
  }
  if (body.locale !== undefined) {
    sets.push('locale = ?');
    params.push(String(body.locale ?? 'zh-CN'));
  }
  if (body.status !== undefined) {
    const status = String(body.status ?? '').trim();
    if (!['active', 'disabled'].includes(status)) throw badRequest('error.bad_request');
    sets.push('status = ?');
    params.push(status);
  }
  if (body.email !== undefined) {
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!email) throw badRequest('error.email_invalid');
    const dup = await c.db.get('SELECT id FROM users WHERE email = ? AND id <> ? AND deleted_at IS NULL', [email, id]);
    if (dup) throw new ApiError(400, 'error.email_exists');
    sets.push('email = ?');
    params.push(email);
  }
  if (body.password !== undefined && String(body.password ?? '') !== '') {
    const hash = await hashPassword(String(body.password));
    sets.push('password_hash = ?', 'token_version = token_version + 1');
    params.push(hash);
  }
  if (body.admin_note !== undefined) {
    sets.push('admin_note = ?');
    params.push(String(body.admin_note ?? ''));
  }
  if (body.email_verified !== undefined) {
    sets.push('email_verified_at = ?');
    params.push(body.email_verified ? new Date().toISOString() : null);
  }
  if (sets.length) {
    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(id);
    await c.db.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, params);
  }
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', [id]);
  const account = await ensureWalletAccount(c.db, id);
  return ok(c, adminUser(row!, account.balance));
}

export async function adminBatchUpdateUserStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids: number[] = Array.isArray(body.user_ids) ? body.user_ids.map((x: any) => Number(x) || 0).filter((n: number) => n > 0) : [];
  const status = String(body.status ?? '').trim();
  if (!ids.length || !['active', 'disabled'].includes(status)) throw badRequest('error.bad_request');
  const now = new Date().toISOString();
  for (const id of ids) {
    await c.db.run('UPDATE users SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [status, now, id]);
  }
  return ok(c, { updated: ids.length });
}

export async function adminSetUserMemberLevel(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const levelId = Number(body.member_level_id ?? 0) || 0;
  if (levelId > 0) {
    const level = await c.db.get('SELECT id FROM member_levels WHERE id = ? AND deleted_at IS NULL', [levelId]);
    if (!level) throw new ApiError(400, 'error.member_level_not_found');
  }
  await c.db.run('UPDATE users SET member_level_id = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
    levelId,
    new Date().toISOString(),
    id,
  ]);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ?', [id]);
  if (!row) throw new ApiError(404, 'error.user_not_found');
  return ok(c, adminUser(row));
}

export async function adminUnbindUserOAuth(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const provider = (c.params.provider || '').toLowerCase();
  if (!['telegram', 'google'].includes(provider)) throw badRequest('error.bad_request');
  await c.db.run('UPDATE user_oauth_identities SET deleted_at = ? WHERE user_id = ? AND provider = ? AND deleted_at IS NULL', [
    new Date().toISOString(),
    id,
    provider,
  ]);
  return ok(c, null);
}

export async function adminResetUser2FA(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  await c.db.run(
    `UPDATE users SET totp_secret = '', totp_enabled_at = NULL, totp_pending_secret = '', totp_pending_expires_at = NULL, recovery_codes = '', updated_at = ? WHERE id = ?`,
    [new Date().toISOString(), id],
  );
  return ok(c, null);
}

export async function adminGetUserCouponUsages(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT cu.*, c.code AS coupon_code, c.type AS coupon_type, c.value AS coupon_value
     FROM coupon_usages cu LEFT JOIN coupons c ON c.id = cu.coupon_id
     WHERE cu.user_id = ? AND cu.deleted_at IS NULL ORDER BY cu.id DESC LIMIT 200`,
    [id],
  );
  return ok(
    c,
    rows.map((r) => ({
      id: rowInt(r.id),
      coupon_id: rowInt(r.coupon_id),
      coupon_code: rowString(r.coupon_code),
      coupon_type: rowString(r.coupon_type),
      coupon_value: formatMoney(parseMoney(r.coupon_value)),
      order_id: rowInt(r.order_id),
      discount_amount: formatMoney(parseMoney(r.discount_amount)),
      created_at: rowTime(r.created_at),
    })),
  );
}

// ---------- Wallet admin ----------

export async function adminGetUserWallet(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const account = await ensureWalletAccount(c.db, id);
  return ok(c, { balance: account.balance });
}

export async function adminGetUserWalletTransactions(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const { page, pageSize } = pageParams(c, 20, 100);
  const { items, total } = await listWalletTransactions(c.db, id, page, pageSize);
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminAdjustUserWallet(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const amount = parseMoney(body.amount);
  if (amount <= 0n) throw badRequest('error.bad_request');
  const operation = String(body.operation ?? 'add').trim().toLowerCase();
  const remark = String(body.remark ?? '').trim() || (operation === 'subtract' ? '管理员扣减余额' : '管理员增加余额');
  const currency = String(body.currency ?? '').trim() || 'CNY';
  const reference = `admin_adjust:${id}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  if (operation === 'subtract' || operation === 'sub') {
    await debitWalletDirect(c.db, {
      userId: id,
      amount,
      type: 'admin_adjust',
      reference,
      remark,
      currency,
      operatorAdminId: c.admin?.adminId ?? null,
    });
  } else {
    await creditWalletDirect(c.db, {
      userId: id,
      amount,
      type: 'admin_adjust',
      reference,
      remark,
      currency,
      operatorAdminId: c.admin?.adminId ?? null,
    });
  }
  const account = await ensureWalletAccount(c.db, id);
  return ok(c, { balance: account.balance });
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

export async function adminListWalletRecharges(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['r.deleted_at IS NULL'];
  const params: unknown[] = [];
  const status = q(c, 'status').trim();
  if (status) {
    where.push('r.status = ?');
    params.push(status);
  }
  const rechargeNo = q(c, 'recharge_no').trim();
  if (rechargeNo) {
    where.push('r.recharge_no LIKE ?');
    params.push(`%${rechargeNo}%`);
  }
  const userId = q(c, 'user_id').trim();
  if (userId && Number(userId) > 0) {
    where.push('r.user_id = ?');
    params.push(Number(userId));
  }
  const keyword = q(c, 'user_keyword').trim();
  if (keyword) {
    where.push('r.user_id IN (SELECT id FROM users WHERE deleted_at IS NULL AND (email LIKE ? OR display_name LIKE ?))');
    params.push(`%${keyword}%`, `%${keyword}%`);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM wallet_recharge_orders r WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT r.*, u.email AS user_email, u.display_name AS user_display_name FROM wallet_recharge_orders r
     LEFT JOIN users u ON u.id = r.user_id
     WHERE ${whereSql} ORDER BY r.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((r) => ({
    ...rechargeRow(r),
    ...(rowString(r.user_email) ? { user: { id: rowInt(r.user_id), email: rowString(r.user_email), display_name: rowString(r.user_display_name) } } : {}),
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
  return now.getTime() > base.getTime() + days * 86400000;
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
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.payment_not_found');
  const payment = await getPaymentById(c.db, rowInt(row.payment_id));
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
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const paymentId = Number(body.payment_id ?? 0) || 0;
  if (!id || !paymentId) throw badRequest('error.bad_request');
  const providerRef = String(body.provider_ref ?? '').trim();
  const remark = String(body.remark ?? '').trim();
  if (providerRef.length > 255) throw badRequest('error.bad_request');
  if (remark.length > 500) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(400, 'error.payment_update_failed');
  const payment = await getPaymentById(c.db, paymentId);
  if (!payment || payment.order_id !== 0 || payment.id !== paymentId) throw new ApiError(400, 'error.payment_invalid');
  if (payment.currency.toLowerCase() !== rowString(row.currency).toLowerCase()) {
    throw new ApiError(400, 'error.payment_currency_mismatch');
  }
  const callbackRef = payment.provider_ref.trim() === '' ? providerRef : '';
  const payload = {
    manual_confirm: {
      admin_id: c.admin?.adminId ?? 0,
      remark,
      provider_ref: providerRef,
      confirmed_at: new Date().toISOString(),
    },
  };
  if (payment.status !== 'success') {
    await applyPaymentSuccess(c.db, payment, payment.amount, c);
  }
  const now = new Date().toISOString();
  const updates: string[] = [];
  const params: unknown[] = [];
  if (callbackRef) {
    updates.push('provider_ref = ?');
    params.push(callbackRef);
  }
  updates.push('provider_payload = ?');
  params.push(JSON.stringify({ ...(payment.provider_payload ?? {}), ...payload }));
  updates.push('callback_at = ?', 'updated_at = ?');
  params.push(now, now);
  await c.db.run(`UPDATE payments SET ${updates.join(', ')} WHERE id = ?`, [...params, paymentId]);
  return ok(c, null);
}

export async function adminRefundRecharge(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const adminId = c.admin?.adminId ?? 0;
  const requestId = String(body.request_id ?? '').trim();
  const remark = String(body.remark ?? '').trim();
  const paymentFeeRefunded = Boolean(body.payment_fee_refunded);
  const amount = parseMoney(body.amount);
  if (!id || !adminId || requestId.length < 16 || requestId.length > 64 || amount <= 0n || [...remark].length > 255) {
    throw badRequest('error.bad_request');
  }
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(400, 'error.payment_update_failed');
  const orderCfg = await getOrderConfig(c.db);
  const nowDate = new Date();
  const now = nowDate.toISOString();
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
  const status = rowString(row.status);
  if (status !== 'success' && status !== 'partially_refunded' && status !== 'refunded') {
    throw new ApiError(400, 'error.recharge_status_invalid');
  }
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
  const balanceBefore = parseMoney(account.balance);
  if (balanceBefore < amount) throw new ApiError(400, 'error.recharge_refund_insufficient');
  const txnId = await c.db.nextId('wallet_transactions');
  const newRefunded = refundedBefore + amount;
  const newStatus = newRefunded >= total ? 'refunded' : 'partially_refunded';
  const refundLevel = await qualifiedRefundLevel(c.db, userId);
  await c.db.tx(async (tx) => {
    await debitWalletInTx(
      tx,
      balanceBefore,
      {
        userId,
        amount,
        type: 'admin_refund',
        reference,
        remark,
        currency: rowString(row.currency) || 'CNY',
        rechargeOrderId: id,
        operatorAdminId: adminId,
        txnId,
      },
      now,
    );
    await tx.run(
      'UPDATE wallet_transactions SET payment_fee_refunded = ?, payment_fee_refunded_amount = ? WHERE id = ?',
      [paymentFeeRefunded ? 1 : 0, formatMoney(feeRefunded), txnId],
    );
    await tx.run('UPDATE wallet_recharge_orders SET refunded_amount = ?, status = ?, updated_at = ? WHERE id = ?', [
      formatMoney(newRefunded),
      newStatus,
      now,
      id,
    ]);
    await tx.run(
      'UPDATE users SET total_recharged = CASE WHEN total_recharged >= ? THEN total_recharged - ? ELSE 0 END, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
      [formatMoney(amount), formatMoney(amount), now, userId],
    );
    await tx.guard(`(SELECT refunded_amount FROM wallet_recharge_orders WHERE id = ${id}) = '${formatMoney(newRefunded)}'`);
  });
  await checkAndDowngrade(c.db, userId, refundLevel).catch((err) => console.error('[memberlevel] checkAndDowngrade failed', err));
  await sendWalletRechargeRefundEmail(c, id, txnId, newStatus);
  return ok(c, null);
}

export async function adminListUserLoginLogs(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const userId = q(c, 'user_id').trim();
  if (userId && Number(userId) > 0) {
    where.push('user_id = ?');
    params.push(Number(userId));
  }
  const email = q(c, 'email').trim();
  if (email) {
    where.push('email LIKE ?');
    params.push(`%${email}%`);
  }
  const status = q(c, 'status').trim();
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM user_login_logs WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM user_login_logs WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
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
      created_at: rowTime(r.created_at),
    })),
    buildPagination(page, pageSize, total),
  );
}

export { rowBool };
