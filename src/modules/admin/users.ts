import { hashPassword } from '../../core/crypto';
import { rowBool, rowInt, rowIntOrNull, rowString, rowTime } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { applyPaymentSuccess, getPaymentById } from '../payment/service';
import { creditWalletDirect, debitWalletDirect, ensureWalletAccount, listWalletTransactions } from '../wallet/service';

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

export async function adminGetWalletRecharge(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.payment_not_found');
  const payment = await getPaymentById(c.db, rowInt(row.payment_id));
  return ok(c, { ...rechargeRow(row), ...(payment ? { payment } : {}) });
}

export async function adminConfirmRecharge(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.payment_not_found');
  const paymentId = Number(body.payment_id ?? rowInt(row.payment_id)) || rowInt(row.payment_id);
  const payment = await getPaymentById(c.db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  if (payment.status !== 'success') {
    await applyPaymentSuccess(c.db, payment, payment.amount, c);
  }
  const refreshed = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ?', [id]);
  return ok(c, rechargeRow(refreshed ?? row));
}

export async function adminRefundRecharge(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const amount = parseMoney(body.amount);
  if (amount <= 0n) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.payment_not_found');
  const status = rowString(row.status);
  if (!['success', 'partially_refunded', 'refunded'].includes(status)) throw new ApiError(400, 'error.recharge_status_invalid');
  const total = parseMoney(row.amount);
  const refunded = parseMoney(row.refunded_amount);
  if (refunded + amount > total) throw new ApiError(400, 'error.refund_exceeded');
  const requestId = String(body.request_id ?? '').trim() || `refund-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const reference = `recharge:${id}:refund:${requestId}`;
  await debitWalletDirect(c.db, {
    userId: rowInt(row.user_id),
    amount,
    type: 'admin_refund',
    reference,
    remark: String(body.remark ?? '').trim() || '充值退款',
    currency: rowString(row.currency) || 'CNY',
    rechargeOrderId: id,
    operatorAdminId: c.admin?.adminId ?? null,
  });
  const newRefunded = refunded + amount;
  const newStatus = newRefunded >= total ? 'refunded' : 'partially_refunded';
  await c.db.run('UPDATE wallet_recharge_orders SET refunded_amount = ?, status = ?, updated_at = ? WHERE id = ?', [
    formatMoney(newRefunded),
    newStatus,
    new Date().toISOString(),
    id,
  ]);
  const refreshed = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ?', [id]);
  return ok(c, rechargeRow(refreshed ?? row));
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
