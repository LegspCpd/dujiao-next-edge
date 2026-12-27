import { requireUser } from '../../core/auth';
import { rowInt, rowString, rowTime } from '../../core/db';
import {
  ApiError,
  badRequest,
  buildPagination,
  clientIp,
  ok,
  okPage,
  pageParams,
  q,
  readJson,
  type Ctx,
  type Router,
} from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { getAvailableChannels } from '../payment/channels';
import { capturePayment, createWalletRechargePayment, extractCryptoWalletInfo, getPaymentById } from '../payment/service';
import { ensureWalletAccount, listWalletTransactions } from './service';

function rechargeResp(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    recharge_no: rowString(row.recharge_no),
    amount: formatMoney(parseMoney(row.amount)),
    payable_amount: formatMoney(parseMoney(row.payable_amount)),
    fee_rate: formatMoney(parseMoney(row.fee_rate)),
    fee_amount: formatMoney(parseMoney(row.fee_amount)),
    refunded_amount: formatMoney(parseMoney(row.refunded_amount)),
    currency: rowString(row.currency),
    status: rowString(row.status),
    remark: rowString(row.remark),
    paid_at: rowTime(row.paid_at),
    created_at: rowTime(row.created_at),
  };
}

async function rechargePaymentPayload(c: Ctx, recharge: Record<string, unknown>, paymentId: number): Promise<Record<string, unknown>> {
  const account = await ensureWalletAccount(c.db, c.user!.userId);
  const payment = await getPaymentById(c.db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  const payload: Record<string, unknown> = {
    recharge: rechargeResp(recharge),
    recharge_no: rowString(recharge.recharge_no),
    recharge_status: rowString(recharge.status),
    account: { balance: account.balance },
    payment_id: payment.id,
  };
  if (payment.provider_type) payload.provider_type = payment.provider_type;
  if (payment.channel_type) payload.channel_type = payment.channel_type;
  if (payment.interaction_mode) payload.interaction_mode = payment.interaction_mode;
  if (payment.pay_url) payload.pay_url = payment.pay_url;
  if (payment.qr_code) payload.qr_code = payment.qr_code;
  if (payment.expired_at) payload.expires_at = payment.expired_at;
  if (payment.status) payload.status = payment.status;
  if (payment.fee_policy) payload.fee_policy = payment.fee_policy;
  const info = extractCryptoWalletInfo(payment.provider_type, payment.interaction_mode, payment.provider_payload);
  if (info.address) payload.wallet_address = info.address;
  if (info.chainAmount) payload.chain_amount = info.chainAmount;
  if (info.chain) payload.chain = info.chain;
  if (info.tokenId) payload.token_id = info.tokenId;
  return payload;
}

export async function getWallet(c: Ctx): Promise<Response> {
  const account = await ensureWalletAccount(c.db, c.user!.userId);
  return ok(c, { balance: account.balance });
}

export async function getWalletTransactions(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  const { items, total } = await listWalletTransactions(c.db, c.user!.userId, page, pageSize);
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function getWalletPaymentChannels(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (typeof body.amount !== 'string') throw badRequest('error.bad_request');
  const amountRaw = body.amount.trim();
  if (!amountRaw) throw badRequest('error.bad_request');
  const amount = parseMoney(amountRaw);
  if (amount <= 0n) throw badRequest('error.bad_request');
  const userRow = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [c.user!.userId]);
  const memberLevelId = userRow ? rowInt(userRow.member_level_id) : 0;
  const channels = await getAvailableChannels(c.db, {
    targetAmount: amountRaw,
    user: { id: c.user!.userId, memberLevelId },
    paymentType: 'wallet',
  });
  return ok(c, channels);
}

export async function createWalletRecharge(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (typeof body.amount !== 'string') throw badRequest('error.bad_request');
  const amountRaw = body.amount.trim();
  if (!amountRaw) throw badRequest('error.bad_request');
  if (typeof body.channel_id !== 'number' || !Number.isInteger(body.channel_id) || body.channel_id <= 0) {
    throw badRequest('error.bad_request');
  }
  const channelId = body.channel_id;
  if (body.currency !== undefined && body.currency !== null && typeof body.currency !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.remark !== undefined && body.remark !== null && typeof body.remark !== 'string') {
    throw badRequest('error.bad_request');
  }
  const result = await createWalletRechargePayment(
    c.db,
    c.env,
    {
      userId: c.user!.userId,
      channelId,
      amount: amountRaw,
      currency: typeof body.currency === 'string' ? body.currency : '',
      remark: typeof body.remark === 'string' ? body.remark : '',
      clientIp: clientIp(c),
      requestScheme: c.url.protocol.replace(':', ''),
    },
    c,
  );
  return ok(c, await rechargePaymentPayload(c, result.recharge, result.payment.id));
}

export async function listWalletRecharges(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  const status = q(c, 'status').trim();
  const rechargeNo = q(c, 'recharge_no').trim();
  const where = ['user_id = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [c.user!.userId];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (rechargeNo) {
    where.push('recharge_no LIKE ?');
    params.push(`%${rechargeNo}%`);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM wallet_recharge_orders WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM wallet_recharge_orders WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return okPage(c, rows.map(rechargeResp), buildPagination(page, pageSize, total));
}

export async function walletRechargeStats(c: Ctx): Promise<Response> {
  const rechargeNo = q(c, 'recharge_no').trim();
  const where = ['user_id = ?', 'deleted_at IS NULL'];
  const params: unknown[] = [c.user!.userId];
  if (rechargeNo) {
    where.push('recharge_no LIKE ?');
    params.push(`%${rechargeNo}%`);
  }
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT status, COUNT(*) AS total FROM wallet_recharge_orders WHERE ${where.join(' AND ')} GROUP BY status`,
    params,
  );
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    const count = rowInt(row.total);
    byStatus[rowString(row.status)] = count;
    total += count;
  }
  return ok(c, { total, by_status: byStatus });
}

export async function getWalletRecharge(c: Ctx): Promise<Response> {
  const rechargeNo = (c.params.recharge_no || '').trim();
  if (!rechargeNo) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_recharge_orders WHERE recharge_no = ? AND user_id = ? AND deleted_at IS NULL',
    [rechargeNo, c.user!.userId],
  );
  if (!row) throw new ApiError(404, 'error.payment_not_found');
  return ok(c, await rechargePaymentPayload(c, row, rowInt(row.payment_id)));
}

export async function captureWalletRechargePayment(c: Ctx): Promise<Response> {
  const paymentId = Number(c.params.id ?? 0) || 0;
  if (!paymentId) throw badRequest('error.payment_invalid');
  const recharge = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_recharge_orders WHERE payment_id = ? AND user_id = ? AND deleted_at IS NULL',
    [paymentId, c.user!.userId],
  );
  if (!recharge) throw new ApiError(404, 'error.payment_not_found');
  try {
    await capturePayment(c.db, paymentId, c);
  } catch (err) {
    if (!(err instanceof ApiError && err.statusCode === 400 && err.message === 'error.payment_provider_not_supported')) throw err;
  }
  const refreshed = await c.db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_recharge_orders WHERE id = ?',
    [rowInt(recharge.id)],
  );
  return ok(c, await rechargePaymentPayload(c, refreshed ?? recharge, paymentId));
}

export function registerWalletRoutes(router: Router): void {
  router.get('/api/v1/wallet', getWallet, [requireUser()]);
  router.get('/api/v1/wallet/transactions', getWalletTransactions, [requireUser()]);
  router.post('/api/v1/wallet/payment-channels', getWalletPaymentChannels, [requireUser()]);
  router.post('/api/v1/wallet/recharge', createWalletRecharge, [requireUser()]);
  router.get('/api/v1/wallet/recharges', listWalletRecharges, [requireUser()]);
  router.get('/api/v1/wallet/recharges/stats', walletRechargeStats, [requireUser()]);
  router.get('/api/v1/wallet/recharges/:recharge_no', getWalletRecharge, [requireUser()]);
  router.post('/api/v1/wallet/recharge/payments/:id/capture', captureWalletRechargePayment, [requireUser()]);
}
