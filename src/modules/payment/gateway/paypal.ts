import { base64Encode, utf8 } from '../../../core/crypto';
import {
  appendQueryParams,
  configInvalid,
  convertWithExchangeConfig,
  headerValue,
  httpRequest,
  isValidHttpUrl,
  parseJsonObject,
  parseRfc3339,
  pickFirstNonEmpty,
  postJsonRaw,
  readArray,
  readInt,
  readMap,
  readString,
  requestFailed,
  responseInvalid,
  signatureInvalid,
  str,
  trimSlash,
  upper,
  type GatewayCallbackResult,
  type GatewayCreateInput,
  type GatewayCreateResult,
  type GatewayQueryResult,
} from './common';

export interface PaypalConfig {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  returnUrl: string;
  cancelUrl: string;
  webhookId: string;
  brandName: string;
  locale: string;
  landingPage: string;
  userAction: string;
  shippingPreference: string;
  targetCurrency: string;
  exchangeRate: string;
}

const DEFAULT_SANDBOX_BASE_URL = 'https://api-m.sandbox.paypal.com';

export function normalizePaypalConfig(raw: Record<string, any>): PaypalConfig {
  return {
    clientId: str(raw.client_id),
    clientSecret: str(raw.client_secret),
    baseUrl: trimSlash(str(raw.base_url)) || DEFAULT_SANDBOX_BASE_URL,
    returnUrl: str(raw.return_url),
    cancelUrl: str(raw.cancel_url),
    webhookId: str(raw.webhook_id),
    brandName: str(raw.brand_name),
    locale: str(raw.locale),
    landingPage: str(raw.landing_page),
    userAction: str(raw.user_action) || 'PAY_NOW',
    shippingPreference: str(raw.shipping_preference) || 'NO_SHIPPING',
    targetCurrency: upper(raw.target_currency),
    exchangeRate: str(raw.exchange_rate),
  };
}

export function validatePaypalConfig(cfg: PaypalConfig): void {
  if (!cfg.clientId) throw configInvalid();
  if (!cfg.clientSecret) throw configInvalid();
  if (!cfg.baseUrl) throw configInvalid();
  if (!cfg.returnUrl) throw configInvalid();
  if (!cfg.cancelUrl) throw configInvalid();
  if (!isValidHttpUrl(cfg.baseUrl)) throw configInvalid();
  if (!isValidHttpUrl(cfg.returnUrl)) throw configInvalid();
  if (!isValidHttpUrl(cfg.cancelUrl)) throw configInvalid();
}

async function getAccessToken(cfg: PaypalConfig): Promise<string> {
  const res = await httpRequest(
    `${cfg.baseUrl}/v1/oauth2/token`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${base64Encode(utf8(`${cfg.clientId}:${cfg.clientSecret}`))}`,
      },
      body: 'grant_type=client_credentials',
    },
    12000,
  );
  if (res.status < 200 || res.status >= 300) throw requestFailed();
  const parsed = parseJsonObject(res.text);
  const token = readString(parsed, 'access_token');
  if (!token) throw requestFailed();
  return token;
}

async function paypalJsonRequest(
  cfg: PaypalConfig,
  method: string,
  endpoint: string,
  token: string,
  body?: string,
): Promise<{ status: number; text: string }> {
  const res = await httpRequest(
    `${cfg.baseUrl}${endpoint}`,
    {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ?? undefined,
    },
    12000,
  );
  return { status: res.status, text: res.text };
}

function buildApplicationContext(cfg: PaypalConfig, returnUrl: string, cancelUrl: string): Record<string, string> {
  const ctx: Record<string, string> = {
    return_url: returnUrl,
    cancel_url: cancelUrl,
    user_action: cfg.userAction,
    shipping_preference: cfg.shippingPreference,
  };
  if (cfg.brandName) ctx.brand_name = cfg.brandName;
  if (cfg.locale) ctx.locale = cfg.locale;
  if (cfg.landingPage) ctx.landing_page = cfg.landingPage;
  return ctx;
}

export async function createPaypalPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizePaypalConfig(rawConfig);
  validatePaypalConfig(cfg);
  const orderNo = str(input.orderNo);
  if (!orderNo || !str(input.amount) || !str(input.currency)) throw configInvalid();

  const originalAmount = str(input.amount);
  const originalCurrency = upper(input.currency);
  const converted = convertWithExchangeConfig(cfg, originalAmount, originalCurrency, 2);
  const payAmount = converted.amount;
  const payCurrency = converted.currency;

  const baseReturnUrl = pickFirstNonEmpty(input.returnUrl, cfg.returnUrl, input.fallbackReturnUrl);
  const returnUrl = appendQueryParams(baseReturnUrl, input.returnUrlQuery);
  const cancelUrl = pickFirstNonEmpty(input.cancelUrl, cfg.cancelUrl, input.fallbackReturnUrl);

  const token = await getAccessToken(cfg);
  const payload = {
    intent: 'CAPTURE',
    purchase_units: [
      {
        invoice_id: orderNo,
        amount: { currency_code: payCurrency, value: payAmount },
        description: str(input.subject),
      },
    ],
    application_context: buildApplicationContext(cfg, returnUrl, cancelUrl),
  };
  const res = await paypalJsonRequest(cfg, 'POST', '/v2/checkout/orders', token, JSON.stringify(payload));
  if (res.status < 200 || res.status >= 300) throw responseInvalid();
  const raw = parseJsonObject(res.text);
  const orderId = readString(raw, 'id');
  const links = readArray(raw, 'links');
  let approvalUrl = '';
  for (const item of links) {
    if (item && typeof item === 'object' && str((item as any).rel).toLowerCase() === 'approve') {
      const href = str((item as any).href);
      if (href) {
        approvalUrl = href;
        break;
      }
    }
  }
  if (!orderId || !approvalUrl) throw responseInvalid();
  const outPayload: Record<string, unknown> = { ...raw };
  if (converted.converted) {
    outPayload.exchange_rate = cfg.exchangeRate;
    outPayload.original_amount = originalAmount;
    outPayload.original_currency = originalCurrency;
  }
  return {
    payUrl: approvalUrl,
    qrCode: '',
    providerRef: orderId,
    payload: outPayload,
    displayChannelType: '',
    amountSent: payAmount,
    currencySent: payCurrency,
  };
}

function paypalErrorIssue(text: string): string {
  try {
    const raw = JSON.parse(text);
    const details = raw?.details;
    if (Array.isArray(details) && details.length) return str(details[0]?.issue);
  } catch {
    /* ignore */
  }
  return '';
}

function paypalErrorDetail(text: string): string {
  try {
    const raw = JSON.parse(text);
    const parts: string[] = [];
    const name = str(raw?.name);
    if (name) parts.push(name);
    const details = raw?.details;
    if (Array.isArray(details) && details.length) {
      const issue = str(details[0]?.issue);
      const desc = str(details[0]?.description);
      if (issue) parts.push(issue);
      if (desc) parts.push(desc);
    }
    if (!parts.length) return '';
    let detail = parts.join(' / ');
    if (detail.length > 300) detail = detail.slice(0, 300);
    return ` (${detail})`;
  } catch {
    return '';
  }
}

interface PaypalCaptureResult {
  orderId: string;
  captureId: string;
  status: string;
  amount: string;
  currency: string;
  paidAt: string | null;
  raw: Record<string, any>;
}

function parseCaptureResponse(text: string, fallbackOrderId: string): PaypalCaptureResult {
  const raw = parseJsonObject(text);
  const result: PaypalCaptureResult = {
    orderId: readString(raw, 'id'),
    captureId: '',
    status: readString(raw, 'status'),
    amount: '',
    currency: '',
    paidAt: null,
    raw,
  };
  const captures = readArray(raw, 'purchase_units', '0', 'payments', 'captures');
  if (captures.length && captures[0] && typeof captures[0] === 'object') {
    const capture = captures[0] as Record<string, any>;
    result.captureId = readString(capture, 'id');
    const status = readString(capture, 'status');
    if (status) result.status = status;
    result.amount = readString(capture, 'amount', 'value');
    result.currency = readString(capture, 'amount', 'currency_code');
    result.paidAt = parseRfc3339(readString(capture, 'create_time'));
  }
  if (!result.orderId) result.orderId = fallbackOrderId;
  if (!result.status) throw responseInvalid();
  return result;
}

async function capturePaypalOrder(cfg: PaypalConfig, orderId: string): Promise<PaypalCaptureResult> {
  const token = await getAccessToken(cfg);
  const endpoint = `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`;
  const res = await paypalJsonRequest(cfg, 'POST', endpoint, token, '{}');
  if (res.status < 200 || res.status >= 300) {
    if (res.status === 422 && paypalErrorIssue(res.text) === 'ORDER_ALREADY_CAPTURED') {
      const getRes = await paypalJsonRequest(cfg, 'GET', `/v2/checkout/orders/${encodeURIComponent(orderId)}`, token);
      if (getRes.status < 200 || getRes.status >= 300) {
        throw responseInvalid();
      }
      return parseCaptureResponse(getRes.text, orderId);
    }
    throw responseInvalid();
  }
  return parseCaptureResponse(res.text, orderId);
}

function mapPaypalStatus(status: string): string {
  const s = upper(status);
  if (s === 'COMPLETED') return 'success';
  if (s === 'DENIED' || s === 'DECLINED' || s === 'FAILED' || s === 'VOIDED') return 'failed';
  if (s === 'PENDING' || s === 'APPROVED' || s === 'CREATED' || s === 'SAVED') return 'pending';
  return 'pending';
}

export async function queryPaypalPayment(
  rawConfig: Record<string, any>,
  providerRef: string,
): Promise<GatewayQueryResult> {
  const cfg = normalizePaypalConfig(rawConfig);
  validatePaypalConfig(cfg);
  const orderId = str(providerRef);
  if (!orderId) throw configInvalid();
  const result = await capturePaypalOrder(cfg, orderId);
  return {
    providerRef: pickFirstNonEmpty(result.orderId, orderId),
    status: mapPaypalStatus(result.status),
    amount: result.amount,
    currency: upper(result.currency),
    paidAt: result.paidAt,
    payload: result.raw,
  };
}

function relatedOrderId(eventType: string, resource: Record<string, any>): string {
  const related = readString(resource, 'supplementary_data', 'related_ids', 'order_id');
  if (related) return related;
  if (upper(eventType).startsWith('CHECKOUT.ORDER')) {
    const id = readString(resource, 'id');
    if (id) return id;
  }
  return readString(resource, 'order_id');
}

function relatedInvoiceId(resource: Record<string, any>): string {
  const units = readArray(resource, 'purchase_units');
  if (units.length && units[0] && typeof units[0] === 'object') {
    return readString(units[0] as Record<string, any>, 'invoice_id');
  }
  return '';
}

function captureAmount(resource: Record<string, any>): { value: string; currency: string } {
  let value = readString(resource, 'amount', 'value');
  let currency = readString(resource, 'amount', 'currency_code');
  if (value && currency) return { value, currency };
  value = readString(resource, 'purchase_units', '0', 'amount', 'value');
  currency = readString(resource, 'purchase_units', '0', 'amount', 'currency_code');
  if (value && currency) return { value, currency };
  value = readString(resource, 'purchase_units', '0', 'payments', 'captures', '0', 'amount', 'value');
  currency = readString(resource, 'purchase_units', '0', 'payments', 'captures', '0', 'amount', 'currency_code');
  return { value, currency };
}

function paypalPaidAt(resource: Record<string, any>, createTime: string): string | null {
  for (const key of ['create_time', 'update_time']) {
    const parsed = parseRfc3339(readString(resource, key));
    if (parsed) return parsed;
  }
  return parseRfc3339(createTime);
}

function paypalToPaymentStatus(eventType: string, resourceStatus: string): string {
  const et = upper(eventType);
  const rs = upper(resourceStatus);
  switch (et) {
    case 'PAYMENT.CAPTURE.COMPLETED':
    case 'CHECKOUT.ORDER.COMPLETED':
      return 'success';
    case 'PAYMENT.CAPTURE.DENIED':
    case 'PAYMENT.CAPTURE.DECLINED':
    case 'PAYMENT.CAPTURE.FAILED':
    case 'CHECKOUT.ORDER.DENIED':
      return 'failed';
    case 'PAYMENT.CAPTURE.PENDING':
    case 'CHECKOUT.ORDER.APPROVED':
      return 'pending';
    default:
      break;
  }
  switch (rs) {
    case 'COMPLETED':
      return 'success';
    case 'DENIED':
    case 'DECLINED':
    case 'FAILED':
    case 'VOIDED':
      return 'failed';
    case 'PENDING':
    case 'APPROVED':
    case 'CREATED':
    case 'SAVED':
      return 'pending';
    default:
      return '';
  }
}

export async function parsePaypalWebhook(
  rawConfig: Record<string, any>,
  headers: Record<string, string>,
  body: string,
): Promise<GatewayCallbackResult> {
  const cfg = normalizePaypalConfig(rawConfig);
  validatePaypalConfig(cfg);
  if (!cfg.webhookId) throw configInvalid();
  if (!str(body)) throw signatureInvalid();
  let event: Record<string, any>;
  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    event = parsed as Record<string, any>;
  } catch {
    throw responseInvalid();
  }

  const transmissionId = headerValue(headers, 'Paypal-Transmission-Id');
  const transmissionTime = headerValue(headers, 'Paypal-Transmission-Time');
  const certUrl = headerValue(headers, 'Paypal-Cert-Url');
  const authAlgo = headerValue(headers, 'Paypal-Auth-Algo');
  const transmissionSig = headerValue(headers, 'Paypal-Transmission-Sig');
  if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
    throw signatureInvalid();
  }

  const verifyBody = JSON.stringify({
    transmission_id: transmissionId,
    transmission_time: transmissionTime,
    cert_url: certUrl,
    auth_algo: authAlgo,
    transmission_sig: transmissionSig,
    webhook_id: cfg.webhookId,
    webhook_event: event,
  });
  const token = await getAccessToken(cfg);
  const res = await paypalJsonRequest(cfg, 'POST', '/v1/notifications/verify-webhook-signature', token, verifyBody);
  if (res.status < 200 || res.status >= 300) throw signatureInvalid();
  const verifyResp = parseJsonObject(res.text);
  if (upper(readString(verifyResp, 'verification_status')) !== 'SUCCESS') throw signatureInvalid();

  const eventType = readString(event, 'event_type');
  if (!eventType) throw responseInvalid();
  const resource = readMap(event, 'resource') ?? {};
  const status = paypalToPaymentStatus(eventType, readString(resource, 'status'));
  const { value, currency } = captureAmount(resource);
  return {
    orderNo: relatedInvoiceId(resource),
    providerRef: relatedOrderId(eventType, resource),
    status,
    amount: value,
    currency: upper(currency),
    paidAt: paypalPaidAt(resource, readString(event, 'create_time')),
    payload: { event },
  };
}

export { postJsonRaw, readInt };
