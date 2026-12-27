import { requireUser } from '../../core/auth';
import { callbackRateLimit, guestReadRateLimit, guestWriteRateLimit } from '../../core/ratelimit';
import { readBodyBytes } from '../../core/http';
import { base64UrlDecode, fromUtf8 } from '../../core/crypto';
import { rowInt, rowString, type Db } from '../../core/db';
import {
  ApiError,
  badRequest,
  clientIp,
  fail,
  ok,
  q,
  qInt,
  readJson,
  type Ctx,
  type Router,
} from '../../core/http';
import { t } from '../../core/i18n';
import { getGuestOrderByOrderNo, getOrderById, getOrderByUserOrderNo, hashGuestCredential } from '../order/service';
import { enqueueNotificationEvent } from '../notification/service';
import { isResellerTenant, tenantFromCtx, type TenantContext } from '../reseller/tenant';
import { getChannelById } from './channels';
import {
  formFirst,
  headersToRecord,
  headerValue,
  parseFormBody,
  sha256Hex,
} from './gateway';
import {
  capturePayment,
  createPayment,
  createPaymentResponse,
  createWalletRechargePayment,
  extractPayerIPCheck,
  getLatestPaymentByProviderRef,
  getLatestPendingByOrder,
  getPaymentByGatewayOrderNo,
  getPaymentById,
  handleSyncCallback,
  handleWebhook,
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

function requestScheme(c: Ctx): string {
  const forwarded = (c.request.headers.get('X-Forwarded-Proto') || '').split(',')[0].trim().toLowerCase();
  if (forwarded === 'http' || forwarded === 'https') return forwarded;
  return c.url.protocol.replace(':', '') || 'https';
}

function parsePaymentBodyUint(raw: unknown, required: boolean): number {
  if (raw === undefined || raw === null) {
    if (required) throw badRequest('error.bad_request');
    return 0;
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || !Number.isSafeInteger(raw)) {
    throw badRequest('error.bad_request');
  }
  if (required && raw === 0) throw badRequest('error.bad_request');
  return raw;
}

function parsePaymentBodyBool(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw !== 'boolean') throw badRequest('error.bad_request');
  return raw;
}

function parsePaymentParamId(c: Ctx): number {
  const raw = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(raw)) throw badRequest('error.payment_invalid');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest('error.payment_invalid');
  return id;
}

export async function createUserPayment(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const orderNo = String(body.order_no ?? '').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  const channelId = parsePaymentBodyUint(body.channel_id, false);
  const useBalance = parsePaymentBodyBool(body.use_balance);
  const order = await getOrderByUserOrderNo(c.db, orderNo, c.user!.userId, tenantFromCtx(c));
  const result = await createPayment(
    c.db,
    c.env,
    {
      orderId: order.id,
      channelId,
      useBalance,
      clientIp: clientIp(c),
      isGuest: false,
      userId: c.user!.userId,
      requestScheme: requestScheme(c),
    },
    c,
  );
  return ok(c, createPaymentResponse(result, result.channel?.name ?? ''));
}

export async function createGuestPayment(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const orderNo = String(body.order_no ?? '').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  const channelId = parsePaymentBodyUint(body.channel_id, true);
  const { email, password } = guestCredentials(c);
  const order = await getGuestOrderByOrderNo(c.db, c.env, orderNo, email, password, false, tenantFromCtx(c));
  const result = await createPayment(
    c.db,
    c.env,
    {
      orderId: order.id,
      channelId,
      useBalance: false,
      clientIp: clientIp(c),
      isGuest: true,
      userId: 0,
      requestScheme: requestScheme(c),
    },
    c,
  );
  return ok(c, createPaymentResponse(result, result.channel?.name ?? ''));
}

function orderMatchesTenant(order: { reseller_id: number | null }, tenant?: TenantContext | null): boolean {
  if (!tenant) return true;
  if (isResellerTenant(tenant)) return order.reseller_id === tenant.resellerId;
  return order.reseller_id === null;
}

async function requireUserOrderById(c: Ctx, orderId: number): Promise<void> {
  const order = await getOrderById(c.db, orderId);
  if (!order || order.user_id !== c.user!.userId || !orderMatchesTenant(order, tenantFromCtx(c))) {
    throw new ApiError(404, 'error.order_not_found');
  }
}

async function requireGuestOrderById(c: Ctx, orderId: number, email: string, password: string): Promise<void> {
  const order = await getOrderById(c.db, orderId);
  if (!order || order.user_id !== 0 || !orderMatchesTenant(order, tenantFromCtx(c))) {
    throw new ApiError(404, 'error.guest_order_not_found');
  }
  const normalized = email.trim().toLowerCase();
  const hash = await hashGuestCredential(guestCredentialSecret(c.env), normalized, password);
  if (order.guest_email.trim().toLowerCase() !== normalized || order.guest_password !== hash) {
    throw new ApiError(404, 'error.guest_order_not_found');
  }
}

function guestCredentialSecret(env: Record<string, unknown>): string {
  const secret = String(env.GUEST_CREDENTIAL_SECRET ?? env.JWT_SECRET ?? '').trim();
  return secret || 'dujiao-next-guest-credential';
}

export async function captureUserPayment(c: Ctx): Promise<Response> {
  const paymentId = parsePaymentParamId(c);
  const payment = await getPaymentById(c.db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  await requireUserOrderById(c, payment.order_id);
  const updated = await capturePayment(c.db, paymentId, c);
  return ok(c, { payment_id: updated.id, status: updated.status });
}

export async function captureGuestPayment(c: Ctx): Promise<Response> {
  const paymentId = parsePaymentParamId(c);
  const { email, password } = guestCredentials(c);
  const payment = await getPaymentById(c.db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  await requireGuestOrderById(c, payment.order_id, email, password);
  const updated = await capturePayment(c.db, paymentId, c);
  return ok(c, { payment_id: updated.id, status: updated.status });
}

async function respondLatestPayment(c: Ctx, order: { id: number; order_no: string; parent_id: number | null; status: string; expires_at: string | null }): Promise<Response> {
  if (order.parent_id !== null) throw new ApiError(400, 'error.payment_invalid');
  if (order.status !== 'pending_payment') throw new ApiError(400, 'error.order_status_invalid');
  if (order.expires_at && new Date(order.expires_at).getTime() <= Date.now()) {
    throw new ApiError(400, 'error.order_status_invalid');
  }
  const payment = await getLatestPendingByOrder(c.db, order.id, new Date().toISOString());
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  return ok(c, paymentPresenter(payment, order.order_no, payment.channel_name ?? ''));
}

export async function getLatestUserPayment(c: Ctx): Promise<Response> {
  const orderNo = q(c, 'order_no').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  const order = await getOrderByUserOrderNo(c.db, orderNo, c.user!.userId, tenantFromCtx(c));
  return respondLatestPayment(c, order);
}

export async function getLatestGuestPayment(c: Ctx): Promise<Response> {
  const orderNo = q(c, 'order_no').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  const { email, password } = guestCredentials(c);
  const order = await getGuestOrderByOrderNo(c.db, c.env, orderNo, email, password, false, tenantFromCtx(c));
  return respondLatestPayment(c, order);
}

// ---------- Callbacks ----------

function textBody(body: string): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

function jsonTextBody(body: string): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message.trim();
  return String(err ?? '').trim();
}

function formatOccurredAt(now: Date): string {
  return now.toISOString().slice(0, 19).replace('T', ' ');
}

async function enqueuePaymentExceptionAlert(c: Ctx, data: Record<string, unknown>): Promise<void> {
  try {
    await enqueueNotificationEvent(c, {
      eventType: 'exception_alert',
      bizType: 'payment_callback',
      bizId: 0,
      data: {
        source: 'payment_callback',
        method: c.method,
        path: c.url.pathname,
        client_ip: clientIp(c),
        occurred_at: formatOccurredAt(new Date()),
        ...data,
      },
    });
  } catch (err) {
    console.warn('[payment] enqueue payment exception alert failed', err);
  }
}

function parseCallbackForm(c: Ctx, bodyText: string): Record<string, string[]> {
  const rawQuery = c.url.search ? c.url.search.slice(1) : '';
  const normalizedQuery = rawQuery.replace(/&amp;/g, '&').replace(/;/g, '&');
  const queryForm: Record<string, string[]> = {};
  if (normalizedQuery) {
    for (const [k, v] of new URLSearchParams(normalizedQuery).entries()) {
      if (!queryForm[k]) queryForm[k] = [];
      queryForm[k].push(v);
    }
  }
  if (c.method === 'POST' && bodyText) {
    const ct = (c.request.headers.get('Content-Type') || '').toLowerCase();
    const trimmed = bodyText.trim();
    const isJson = ct.includes('application/json') || trimmed.startsWith('{');
    if (!isJson) {
      const postForm = parseFormBody(bodyText);
      if (Object.keys(postForm).length) return postForm;
    }
  }
  return queryForm;
}

function isWechatCallbackRequest(headers: Record<string, string>, bodyText: string): boolean {
  for (const name of ['Wechatpay-Signature', 'Wechatpay-Timestamp', 'Wechatpay-Nonce', 'Wechatpay-Serial']) {
    if (!headerValue(headers, name).trim()) return false;
  }
  const payload = parseJsonObjectSafe(bodyText);
  if (!payload) return false;
  const resource = payload.resource;
  return !!resource && typeof resource === 'object' && !Array.isArray(resource);
}

function parseJsonObjectSafe(text: string): Record<string, any> | null {
  const trimmed = (text || '').trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, any>;
  } catch {
    return null;
  }
}

function readProbeString(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' || typeof raw === 'bigint') return String(raw).trim();
  return '';
}

interface BodyCallbackSpec {
  providerType: string;
  orderNo: string;
  providerRef: string;
  successBody: string;
  failBody: string;
  contentType?: string;
  alertType?: string;
  alertData?: Record<string, unknown>;
}

function respondBodyCallback(spec: BodyCallbackSpec, success: boolean): Response {
  const body = success ? spec.successBody : spec.failBody;
  if (spec.contentType) {
    return new Response(body, { status: 200, headers: { 'Content-Type': `${spec.contentType}; charset=utf-8` } });
  }
  return textBody(body);
}

async function processBodyCallback(c: Ctx, body: string, spec: BodyCallbackSpec): Promise<Response> {
  let payment: PaymentRow | null = null;
  if (spec.orderNo) payment = await getPaymentByGatewayOrderNo(c.db, spec.orderNo.trim());
  if (!payment && spec.providerRef) payment = await getLatestPaymentByProviderRef(c.db, spec.providerRef.trim());
  if (!payment) return respondBodyCallback(spec, false);
  const channel = payment.channel_id ? await getChannelById(c.db, payment.channel_id) : null;
  if (!channel) return respondBodyCallback(spec, false);
  if (channel.provider_type.trim().toLowerCase() !== spec.providerType) return respondBodyCallback(spec, false);
  try {
    await handleSyncCallback(c.db, channel, {}, body, c);
    return respondBodyCallback(spec, true);
  } catch (err) {
    if (spec.alertType) {
      await enqueuePaymentExceptionAlert(c, {
        alert_type: spec.alertType,
        alert_level: 'error',
        payment_id: String(payment.id),
        message: errorMessage(err),
        provider: spec.providerType,
        ...(spec.alertData ?? {}),
      });
    }
    return respondBodyCallback(spec, false);
  }
}

const MAX_PAYMENT_BODY_BYTES = 1 << 20;

export async function paymentCallback(c: Ctx): Promise<Response> {
  const rawBytes = c.method === 'POST' ? await readBodyBytes(c) : new Uint8Array();
  if (rawBytes.length > MAX_PAYMENT_BODY_BYTES) {
    console.warn('[payment] callback body too large', c.method, clientIp(c));
    await enqueuePaymentExceptionAlert(c, {
      alert_type: 'callback_unrecognized',
      alert_level: 'warning',
      message: '支付回调请求无法匹配已支持的回调格式',
    });
    return new Response(null, { status: 404 });
  }
  const bodyText = c.method === 'POST' ? new TextDecoder().decode(rawBytes) : '';
  const headers = headersToRecord(c.request.headers);
  const channelId = qInt(c, 'channel_id', 0);

  // 1. WeChat Pay v3
  if (isWechatCallbackRequest(headers, bodyText)) {
    try {
      await handleWebhook(c.db, 'official', 'wechat', { channelId, headers, body: bodyText }, c);
      return new Response(JSON.stringify({ code: 'SUCCESS', message: '成功' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    } catch (err) {
      console.warn('[payment] wechat callback failed', errorMessage(err));
      await enqueuePaymentExceptionAlert(c, {
        alert_type: 'wechat_callback_handle_failed',
        alert_level: 'error',
        message: errorMessage(err),
        provider: 'wechat',
      });
      return new Response(JSON.stringify({ code: 'FAIL', message: '失败' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
  }

  // 2. OkPay
  const okpayProbe = parseJsonObjectSafe(bodyText);
  if (okpayProbe) {
    const sign = readProbeString(okpayProbe.sign);
    const data = okpayProbe.data && typeof okpayProbe.data === 'object' ? okpayProbe.data : {};
    const uniqueId = readProbeString(data.unique_id);
    const orderId = readProbeString(data.order_id);
    if (sign && (uniqueId || orderId)) {
      return processBodyCallback(c, bodyText, {
        providerType: 'okpay',
        orderNo: uniqueId,
        providerRef: orderId,
        successBody: '{"status":"success"}',
        failBody: '{"status":"fail"}',
        contentType: 'application/json',
        alertType: 'okpay_callback_handle_failed',
        alertData: { unique_id: uniqueId },
      });
    }
  }

  // 3. Alipay
  const form = parseCallbackForm(c, bodyText);
  if (isAlipayCallbackForm(form)) {
    const outTradeNo = formFirst(form, 'out_trade_no').trim();
    const tradeNo = formFirst(form, 'trade_no').trim();
    const found = await findAlipayCallbackPayment(c.db, outTradeNo, tradeNo);
    if (!found) return textBody('fail');
    try {
      await handleSyncCallback(c.db, found.channel, form, '', c);
      return textBody('success');
    } catch (err) {
      await enqueuePaymentExceptionAlert(c, {
        alert_type: 'alipay_callback_handle_failed',
        alert_level: 'error',
        payment_id: String(found.payment.id),
        out_trade_no: outTradeNo,
        message: errorMessage(err),
        provider: 'alipay',
      });
      return textBody('fail');
    }
  }

  // 4. Epay
  const epayOutTradeNo = formFirst(form, 'out_trade_no').trim();
  const epayPid = formFirst(form, 'pid').trim();
  const epayTradeStatus = formFirst(form, 'trade_status').trim();
  if (epayPid && epayOutTradeNo && epayTradeStatus) {
    const payment = await getPaymentByGatewayOrderNo(c.db, epayOutTradeNo);
    if (!payment) return textBody('fail');
    const channel = payment.channel_id ? await getChannelById(c.db, payment.channel_id) : null;
    if (!channel || channel.provider_type.trim().toLowerCase() !== 'epay') return textBody('fail');
    const wasAlreadySuccess = payment.status === 'success';
    try {
      const updated = await handleSyncCallback(c.db, channel, form, '', c);
      if (!wasAlreadySuccess && updated && updated.exception_code === 'payer_ip_mismatch_payment_succeeded') {
        const alertData: Record<string, unknown> = {
          alert_type: 'epay_payer_ip_mismatch',
          alert_level: 'warning',
          payment_id: String(payment.id),
          order_id: String(payment.order_id),
          out_trade_no: epayOutTradeNo,
          provider: 'epay',
          message: '易支付下单 IP 与支付 IP 校验未通过，已拒绝完成订单',
        };
        const checkInfo = extractPayerIPCheck(updated.provider_payload);
        if (checkInfo) {
          if (checkInfo.order_ip) alertData.order_ip = checkInfo.order_ip;
          if (checkInfo.payer_ip) alertData.payer_ip = checkInfo.payer_ip;
          if (checkInfo.reason) alertData.reason = checkInfo.reason;
        }
        await enqueuePaymentExceptionAlert(c, alertData);
      }
      return textBody('success');
    } catch (err) {
      await enqueuePaymentExceptionAlert(c, {
        alert_type: 'epay_callback_handle_failed',
        alert_level: 'error',
        payment_id: String(payment.id),
        out_trade_no: epayOutTradeNo,
        message: errorMessage(err),
        provider: 'epay',
      });
      return textBody('fail');
    }
  }

  // 5. TokenPay
  if (okpayProbe) {
    const signature = readProbeString(okpayProbe.Signature);
    const outOrderId = readProbeString(okpayProbe.OutOrderId);
    const tokenId = readProbeString(okpayProbe.Id);
    if (signature && outOrderId && tokenId) {
      return processBodyCallback(c, bodyText, {
        providerType: 'tokenpay',
        orderNo: outOrderId,
        providerRef: tokenId,
        successBody: 'ok',
        failBody: 'fail',
      });
    }
  }

  // 6. Epusdt
  if (okpayProbe) {
    const pid = readProbeString(okpayProbe.pid);
    const tradeId = readProbeString(okpayProbe.trade_id);
    const orderId = readProbeString(okpayProbe.order_id);
    if (pid && tradeId && orderId) {
      return processBodyCallback(c, bodyText, {
        providerType: 'epusdt',
        orderNo: orderId,
        providerRef: tradeId,
        successBody: 'ok',
        failBody: 'fail',
      });
    }
  }

  // 7. Bepusdt
  if (okpayProbe) {
    const tradeId = readProbeString(okpayProbe.trade_id);
    const orderId = readProbeString(okpayProbe.order_id);
    if (tradeId && orderId) {
      return processBodyCallback(c, bodyText, {
        providerType: 'bepusdt',
        orderNo: orderId,
        providerRef: tradeId,
        successBody: 'success',
        failBody: 'fail',
      });
    }
  }

  console.warn('[payment] callback unrecognized', c.method, clientIp(c));
  await enqueuePaymentExceptionAlert(c, {
    alert_type: 'callback_unrecognized',
    alert_level: 'warning',
    message: '支付回调请求无法匹配已支持的回调格式',
  });
  return new Response(null, { status: 404 });
}

function isAlipayCallbackForm(form: Record<string, string[]>): boolean {
  if (!formFirst(form, 'sign').trim()) return false;
  const hasNotifyField =
    formFirst(form, 'notify_id').trim() !== '' ||
    formFirst(form, 'notify_type').trim() !== '' ||
    formFirst(form, 'buyer_id').trim() !== '';
  return hasNotifyField && (formFirst(form, 'out_trade_no').trim() !== '' || formFirst(form, 'trade_no').trim() !== '');
}

async function findAlipayCallbackPayment(
  db: Db,
  outTradeNo: string,
  tradeNo: string,
): Promise<{ payment: PaymentRow; channel: NonNullable<Awaited<ReturnType<typeof getChannelById>>> } | null> {
  const candidates: Array<{ value: string; find: (value: string) => Promise<PaymentRow | null> }> = [
    { value: outTradeNo, find: (v) => getPaymentByGatewayOrderNo(db, v) },
    { value: tradeNo, find: (v) => getLatestPaymentByProviderRef(db, v) },
  ];
  for (const candidate of candidates) {
    if (!candidate.value) continue;
    const payment = await candidate.find(candidate.value);
    if (!payment) continue;
    const channel = payment.channel_id ? await getChannelById(db, payment.channel_id) : null;
    if (
      channel &&
      channel.provider_type.trim().toLowerCase() === 'official' &&
      channel.channel_type.trim().toLowerCase() === 'alipay'
    ) {
      return { payment, channel };
    }
  }
  return null;
}

const PAYMENT_CALLBACK_ERROR_RULES: Array<{ key: string; status: number }> = [
  { key: 'error.payment_invalid', status: 400 },
  { key: 'error.payment_not_found', status: 404 },
  { key: 'error.payment_status_invalid', status: 400 },
  { key: 'error.payment_amount_mismatch', status: 400 },
  { key: 'error.payment_currency_mismatch', status: 400 },
  { key: 'error.payment_channel_not_found', status: 404 },
  { key: 'error.payment_provider_not_supported', status: 400 },
  { key: 'error.payment_channel_config_invalid', status: 400 },
  { key: 'error.payment_gateway_request_failed', status: 400 },
  { key: 'error.payment_gateway_response_invalid', status: 400 },
];

function respondPaymentCallbackError(c: Ctx, err: unknown): Response {
  if (err instanceof ApiError) {
    const rule = PAYMENT_CALLBACK_ERROR_RULES.find((r) => r.key === err.message);
    if (rule) return fail(c, rule.status, t(c.locale, rule.key), 200);
  }
  return fail(c, 500, t(c.locale, 'error.payment_callback_failed'), 200);
}

async function handleWebhookProvider(
  c: Ctx,
  providerType: string,
  channelType: string,
  channelId: number,
  alertType: string,
  providerLabel: string,
): Promise<Response> {
  const rawBytes = await readBodyBytes(c);
  if (rawBytes.length > MAX_PAYMENT_BODY_BYTES) throw badRequest('error.bad_request');
  const bodyText = new TextDecoder().decode(rawBytes);
  const headers = headersToRecord(c.request.headers);
  try {
    const result = await handleWebhook(c.db, providerType, channelType, { channelId, headers, body: bodyText }, c);
    if (!result.payment) {
      return ok(c, { accepted: true, event_type: result.eventType, updated: false });
    }
    return ok(c, {
      accepted: true,
      event_type: result.eventType,
      updated: true,
      payment_id: result.payment.id,
      status: result.payment.status,
    });
  } catch (err) {
    console.warn('[payment] webhook handle failed', providerLabel, channelId, errorMessage(err));
    await enqueuePaymentExceptionAlert(c, {
      alert_type: alertType,
      alert_level: 'error',
      message: errorMessage(err),
      provider: providerLabel,
    });
    return respondPaymentCallbackError(c, err);
  }
}

export async function paymentWebhook(c: Ctx): Promise<Response> {
  const provider = (c.params.provider || '').trim().toLowerCase();
  const channelId = qInt(c, 'channel_id', 0);
  if (provider === 'paypal') {
    if (!channelId) throw badRequest('error.bad_request');
    return handleWebhookProvider(c, 'official', 'paypal', channelId, 'paypal_webhook_handle_failed', 'paypal');
  }
  if (provider === 'stripe') {
    return handleWebhookProvider(c, 'official', 'stripe', channelId, 'stripe_webhook_handle_failed', 'stripe');
  }
  if (provider === 'dujiaopay') {
    return handleWebhookProvider(c, 'dujiaopay', '', channelId, 'dujiaopay_webhook_handle_failed', 'dujiaopay');
  }
  throw new ApiError(404, 'error.not_found');
}

// ---------- Epay v2 redirect form ----------

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function httpEndpoint(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.host !== '';
  } catch {
    return false;
  }
}

async function epayRedirectTokenMatch(stored: string, provided: string): Promise<boolean> {
  if (!stored || !provided) return false;
  const a = await sha256Hex(stored);
  const b = await sha256Hex(provided);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function epayRedirectParams(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') return null;
    out[key] = value;
  }
  return out;
}

async function buildEpayRedirectForm(
  payload: Record<string, unknown> | null | undefined,
  providedToken: string,
): Promise<{ action: string; fields: Array<{ name: string; value: string }> } | null> {
  if (!payload) return null;
  const method = typeof payload.submit_method === 'string' ? payload.submit_method : '';
  if (method.trim().toLowerCase() !== 'post') return null;
  const storedToken = typeof payload.token === 'string' ? payload.token : '';
  if (!(await epayRedirectTokenMatch(storedToken, providedToken))) return null;
  const endpoint = (typeof payload.endpoint === 'string' ? payload.endpoint : '').trim();
  if (!httpEndpoint(endpoint)) return null;
  const params = epayRedirectParams(payload.params);
  if (!params) return null;
  const keys = Object.keys(params)
    .filter((key) => key.trim() !== '' && params[key].trim() !== '')
    .sort();
  if (!keys.length) return null;
  return { action: endpoint, fields: keys.map((key) => ({ name: key, value: params[key] })) };
}

function renderEpayRedirectHtml(action: string, fields: Array<{ name: string; value: string }>): string {
  const inputs = fields
    .map((f) => `<input type="hidden" name="${escapeHtml(f.name)}" value="${escapeHtml(f.value)}">`)
    .join('\n');
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
<form method="post" action="${escapeHtml(action)}">
${inputs}
<input type="submit">
</form>
<script>document.forms[0].submit()</script>
</body>
</html>`;
}

function epayRedirectPayable(payment: PaymentRow | null, nowMs: number): boolean {
  if (!payment) return false;
  if (payment.provider_type.trim().toLowerCase() !== 'epay') return false;
  if (payment.interaction_mode.trim().toLowerCase() !== 'redirect') return false;
  if (payment.status !== 'pending') return false;
  if (payment.expired_at && new Date(payment.expired_at).getTime() <= nowMs) return false;
  if (payment.superseded_at !== null || payment.superseded_by_payment_id !== null) return false;
  return true;
}

export async function epayRedirect(c: Ctx): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' };
  const rawId = q(c, 'payment_id').trim();
  const token = q(c, 'token').trim();
  const parsed = Number(rawId);
  if (!rawId || !Number.isSafeInteger(parsed) || parsed <= 0 || !token) {
    return new Response(null, { status: 404, headers });
  }
  const payment = await getPaymentById(c.db, parsed);
  if (!epayRedirectPayable(payment, Date.now())) return new Response(null, { status: 404, headers });
  const form = await buildEpayRedirectForm(payment!.provider_payload, token);
  if (!form) return new Response(null, { status: 404, headers });
  return new Response(renderEpayRedirectHtml(form.action, form.fields), {
    status: 200,
    headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
  });
}

export function registerPaymentRoutes(router: Router): void {
  router.get('/api/v1/payments/latest', getLatestUserPayment, [requireUser()]);
  router.post('/api/v1/payments', createUserPayment, [requireUser()]);
  router.post('/api/v1/payments/:id/capture', captureUserPayment, [requireUser()]);

  const guestRead = [guestReadRateLimit()];
  const guestWrite = [guestWriteRateLimit()];
  const callback = [callbackRateLimit()];
  router.get('/api/v1/guest/payments/latest', getLatestGuestPayment, guestRead);
  router.post('/api/v1/guest/payments', createGuestPayment, guestWrite);
  router.post('/api/v1/guest/payments/:id/capture', captureGuestPayment, guestWrite);

  router.post('/api/v1/payments/callback', paymentCallback, callback);
  router.get('/api/v1/payments/callback', paymentCallback, callback);
  router.post('/api/v1/payments/webhook/:provider', paymentWebhook, callback);
  router.get('/api/v1/payments/epay-redirect', epayRedirect, callback);
}

export { createWalletRechargePayment, paymentPresenter };
