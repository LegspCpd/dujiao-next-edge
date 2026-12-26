import { requireUser } from '../../core/auth';
import { base64UrlDecode, fromUtf8 } from '../../core/crypto';
import { rowInt, rowString } from '../../core/db';
import { ApiError, badRequest, clientIp, jsonResponse, ok, q, readJson, readText, type Ctx, type Router } from '../../core/http';
import { parseMoney } from '../../core/money';
import { getGuestOrderByOrderNo, getOrderByUserOrderNo } from '../order/service';
import { tenantFromCtx } from '../reseller/tenant';
import { getChannelById } from './channels';
import { verifyEpaySign } from './gateway';
import {
  applyPaymentSuccess,
  capturePayment,
  createPayment,
  createWalletRechargePayment,
  getLatestPaymentByOrder,
  getPaymentById,
  mapPayment,
  paymentPresenter,
  type PaymentRow,
} from './service';

function guestCredentials(c: Ctx): { email: string; password: string } {
  const header = (c.request.headers.get('Authorization') || '').trim();
  if (!header.toLowerCase().startsWith('guest ')) throw badRequest('error.guest_email_required');
  let raw = '';
  try {
    raw = fromUtf8(base64UrlDecode(header.slice(6).trim()));
  } catch {
    throw badRequest('error.guest_email_required');
  }
  const idx = raw.indexOf('\n');
  if (idx < 0) throw badRequest('error.guest_email_required');
  const email = raw.slice(0, idx).trim();
  const password = raw.slice(idx + 1).trim();
  if (!email) throw badRequest('error.guest_email_required');
  if (!password) throw badRequest('error.guest_password_required');
  return { email, password };
}

function createPaymentResponse(result: Awaited<ReturnType<typeof createPayment>>, channelName = ''): Record<string, unknown> {
  const resp: Record<string, unknown> = {
    order_paid: result.orderPaid,
    wallet_paid_amount: result.walletPaidAmount,
    online_pay_amount: result.onlinePayAmount,
    payable_amount: result.payment?.amount ?? '0.00',
    currency: result.payment?.currency ?? '',
    fee_amount: result.payment?.fee_amount ?? '0.00',
    fee_policy: result.payment?.fee_policy ?? 'none',
  };
  if (result.payment) {
    const p = result.payment;
    resp.payment_id = p.id;
    resp.channel_id = p.channel_id;
    resp.provider_type = p.provider_type;
    resp.channel_type = p.channel_type;
    resp.interaction_mode = p.interaction_mode;
    resp.pay_url = p.pay_url;
    resp.qr_code = p.qr_code;
    resp.expires_at = p.expired_at;
    if (channelName) resp.channel_name = channelName;
  }
  return resp;
}

export async function createUserPayment(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const orderNo = String(body.order_no ?? '').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  const order = await getOrderByUserOrderNo(c.db, orderNo, c.user!.userId, tenantFromCtx(c));
  const channelId = Number(body.channel_id ?? 0) || 0;
  const useBalance = Boolean(body.use_balance);
  const result = await createPayment(c.db, c.env, {
    orderId: order.id,
    channelId,
    useBalance,
    clientIp: clientIp(c),
    isGuest: false,
    userId: c.user!.userId,
    requestScheme: c.url.protocol.replace(':', ''),
  }, c);
  let channelName = '';
  if (result.payment?.channel_id) {
    const ch = await getChannelById(c.db, result.payment.channel_id);
    channelName = ch?.name ?? '';
  }
  return ok(c, createPaymentResponse(result, channelName));
}

export async function createGuestPayment(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const orderNo = String(body.order_no ?? '').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  const { email, password } = guestCredentials(c);
  const order = await getGuestOrderByOrderNo(c.db, c.env, orderNo, email, password, false, tenantFromCtx(c));
  const channelId = Number(body.channel_id ?? 0) || 0;
  if (!channelId) throw badRequest('error.bad_request');
  const result = await createPayment(c.db, c.env, {
    orderId: order.id,
    channelId,
    useBalance: false,
    clientIp: clientIp(c),
    isGuest: true,
    userId: 0,
    requestScheme: c.url.protocol.replace(':', ''),
  }, c);
  let channelName = '';
  if (result.payment?.channel_id) {
    const ch = await getChannelById(c.db, result.payment.channel_id);
    channelName = ch?.name ?? '';
  }
  return ok(c, createPaymentResponse(result, channelName));
}

export async function captureUserPayment(c: Ctx): Promise<Response> {
  const paymentId = Number(c.params.id ?? 0) || 0;
  if (!paymentId) throw badRequest('error.payment_invalid');
  const payment = await getPaymentById(c.db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  await getOrderByUserOrderNo(c.db, (await c.db.get<Record<string, unknown>>('SELECT order_no FROM orders WHERE id = ?', [payment.order_id]))?.order_no as string, c.user!.userId, tenantFromCtx(c));
  const updated = await capturePayment(c.db, paymentId);
  return ok(c, { payment_id: updated.id, status: updated.status });
}

export async function captureGuestPayment(c: Ctx): Promise<Response> {
  const paymentId = Number(c.params.id ?? 0) || 0;
  if (!paymentId) throw badRequest('error.payment_invalid');
  const payment = await getPaymentById(c.db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  const { email, password } = guestCredentials(c);
  const orderRow = await c.db.get<Record<string, unknown>>('SELECT order_no FROM orders WHERE id = ?', [payment.order_id]);
  if (!orderRow) throw new ApiError(404, 'error.guest_order_not_found');
  await getGuestOrderByOrderNo(c.db, c.env, rowString(orderRow.order_no), email, password, false, tenantFromCtx(c));
  const updated = await capturePayment(c.db, paymentId);
  return ok(c, { payment_id: updated.id, status: updated.status });
}

async function respondLatestPayment(c: Ctx, orderId: number, orderNo: string): Promise<Response> {
  const payment = await getLatestPaymentByOrder(c.db, orderId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  let channelName = '';
  if (payment.channel_id) {
    const ch = await getChannelById(c.db, payment.channel_id);
    channelName = ch?.name ?? '';
  }
  return ok(c, {
    payment_id: payment.id,
    order_no: orderNo,
    channel_id: payment.channel_id,
    ...(channelName ? { channel_name: channelName } : {}),
    provider_type: payment.provider_type,
    channel_type: payment.channel_type,
    interaction_mode: payment.interaction_mode,
    pay_url: payment.pay_url,
    qr_code: payment.qr_code,
    expires_at: payment.expired_at,
    payable_amount: payment.amount,
    currency: payment.currency,
    fee_amount: payment.fee_amount,
    fee_policy: payment.fee_policy,
  });
}

export async function getLatestUserPayment(c: Ctx): Promise<Response> {
  const orderNo = q(c, 'order_no').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  const order = await getOrderByUserOrderNo(c.db, orderNo, c.user!.userId, tenantFromCtx(c));
  if (order.status !== 'pending_payment') throw new ApiError(400, 'error.order_status_invalid');
  return respondLatestPayment(c, order.id, order.order_no);
}

export async function getLatestGuestPayment(c: Ctx): Promise<Response> {
  const orderNo = q(c, 'order_no').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  const { email, password } = guestCredentials(c);
  const order = await getGuestOrderByOrderNo(c.db, c.env, orderNo, email, password, false, tenantFromCtx(c));
  if (order.status !== 'pending_payment') throw new ApiError(400, 'error.order_status_invalid');
  return respondLatestPayment(c, order.id, order.order_no);
}

// ---------- Callbacks ----------

async function findPaymentForCallback(db: Ctx['db'], outTradeNo: string): Promise<PaymentRow | null> {
  const trimmed = outTradeNo.trim();
  if (!trimmed) return null;
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM payments WHERE (gateway_order_no = ? OR provider_ref = ?) AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
    [trimmed, trimmed],
  );
  if (row) return mapPayment(row);
  const orderRow = await db.get<Record<string, unknown>>('SELECT id FROM orders WHERE order_no = ? AND deleted_at IS NULL', [trimmed]);
  if (!orderRow) return null;
  const payRow = await db.get<Record<string, unknown>>(
    'SELECT * FROM payments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
    [rowInt(orderRow.id)],
  );
  return payRow ? mapPayment(payRow) : null;
}

export async function paymentCallback(c: Ctx): Promise<Response> {
  let params: Record<string, string> = {};
  for (const [k, v] of c.query.entries()) params[k] = v;
  if (c.method === 'POST') {
    const text = await readText(c);
    if (text.trim().startsWith('{')) {
      try {
        const json = JSON.parse(text);
        for (const [k, v] of Object.entries(json)) params[k] = String(v ?? '');
      } catch {
        /* ignore */
      }
    } else if (text.trim()) {
      for (const [k, v] of new URLSearchParams(text).entries()) params[k] = v;
    }
  }
  const outTradeNo = params.out_trade_no || params.order_no || params.trade_no || '';
  const payment = await findPaymentForCallback(c.db, outTradeNo);
  if (!payment) return new Response('fail', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  const channel = payment.channel_id ? await getChannelById(c.db, payment.channel_id) : null;
  const merchantKey = String(channel?.config_json?.merchant_key ?? '');
  if (merchantKey) {
    const valid = await verifyEpaySign(params, merchantKey);
    if (!valid) return new Response('fail', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  const tradeStatus = (params.trade_status || '').toUpperCase();
  if (tradeStatus && tradeStatus !== 'TRADE_SUCCESS' && tradeStatus !== 'TRADE_FINISHED') {
    return new Response('success', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  const money = params.money || params.amount || '';
  if (money) {
    const paid = parseMoney(money);
    const expected = parseMoney(payment.amount);
    if (paid < expected) {
      return new Response('fail', { status: 200, headers: { 'Content-Type': 'text/plain' } });
    }
  }
  await applyPaymentSuccess(c.db, payment, money, c);
  return new Response('success', { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

export async function paymentWebhook(c: Ctx): Promise<Response> {
  const provider = (c.params.provider || '').toLowerCase();
  const text = await readText(c);
  let payload: any = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = {};
  }
  if (provider === 'stripe') {
    const type = String(payload?.type ?? '');
    if (type === 'checkout.session.completed' || type === 'payment_intent.succeeded') {
      const obj = payload?.data?.object ?? {};
      const ref = String(obj?.client_reference_id ?? obj?.metadata?.order_no ?? '');
      const payment = await findPaymentForCallback(c.db, ref);
      if (payment) await applyPaymentSuccess(c.db, payment, '', c);
    }
    return jsonResponse({ received: true });
  }
  if (provider === 'paypal') {
    const resource = payload?.resource ?? {};
    const ref = String(resource?.purchase_units?.[0]?.reference_id ?? resource?.custom_id ?? '');
    if (payload?.event_type === 'CHECKOUT.ORDER.APPROVED' || payload?.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
      const payment = await findPaymentForCallback(c.db, ref);
      if (payment) await applyPaymentSuccess(c.db, payment, '', c);
    }
    return jsonResponse({ received: true });
  }
  if (provider === 'dujiaopay') {
    const ref = String(payload?.merchant_order_id ?? payload?.data?.merchant_order_id ?? '');
    const status = String(payload?.status ?? payload?.data?.status ?? '').toLowerCase();
    if (ref && (status === 'paid' || status === 'success' || status === 'confirmed')) {
      const payment = await findPaymentForCallback(c.db, ref);
      if (payment) await applyPaymentSuccess(c.db, payment, '', c);
    }
    return jsonResponse({ received: true });
  }
  return jsonResponse({ received: true });
}

export async function epayRedirect(c: Ctx): Promise<Response> {
  const params = new URLSearchParams();
  for (const [k, v] of c.query.entries()) params.set(k, v);
  const target = `/payment/result?${params.toString()}`;
  return new Response(null, { status: 302, headers: { Location: target } });
}

export function registerPaymentRoutes(router: Router): void {
  router.get('/api/v1/payments/latest', getLatestUserPayment, [requireUser()]);
  router.post('/api/v1/payments', createUserPayment, [requireUser()]);
  router.post('/api/v1/payments/:id/capture', captureUserPayment, [requireUser()]);

  router.get('/api/v1/guest/payments/latest', getLatestGuestPayment);
  router.post('/api/v1/guest/payments', createGuestPayment);
  router.post('/api/v1/guest/payments/:id/capture', captureGuestPayment);

  router.post('/api/v1/payments/callback', paymentCallback);
  router.get('/api/v1/payments/callback', paymentCallback);
  router.post('/api/v1/payments/webhook/:provider', paymentWebhook);
  router.get('/api/v1/payments/epay-redirect', epayRedirect);
}

export { createWalletRechargePayment, paymentPresenter };
