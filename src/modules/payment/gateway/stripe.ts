import {
  appendQueryParams,
  configInvalid,
  convertWithExchangeConfig,
  decIsPositive,
  decMul,
  decRound,
  decToFixed,
  decToString,
  getRaw,
  headerValue,
  hmacSha256HexRaw,
  httpRequest,
  isValidHttpUrl,
  parseDec,
  parseJsonObject,
  pickFirstNonEmpty,
  postFormRaw,
  readInt,
  readMap,
  readString,
  requestFailed,
  responseInvalid,
  signatureInvalid,
  str,
  trimSlash,
  unixToIso,
  upper,
  type GatewayCallbackResult,
  type GatewayCreateInput,
  type GatewayCreateResult,
  type GatewayQueryResult,
} from './common';

export interface StripeConfig {
  secretKey: string;
  publishableKey: string;
  webhookSecret: string;
  successUrl: string;
  cancelUrl: string;
  apiBaseUrl: string;
  webhookToleranceSeconds: number;
  paymentMethodTypes: string[];
  targetCurrency: string;
  exchangeRate: string;
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'JPY',
  'KMF',
  'KRW',
  'MGA',
  'PYG',
  'RWF',
  'UGX',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);

export function normalizeStripeConfig(raw: Record<string, any>): StripeConfig {
  const types = Array.isArray(raw.payment_method_types)
    ? raw.payment_method_types
        .map((x: unknown) => str(x).toLowerCase())
        .filter((x: string) => x !== '')
        .sort()
    : [];
  const tolerance = Number(raw.webhook_tolerance_seconds);
  return {
    secretKey: str(raw.secret_key),
    publishableKey: str(raw.publishable_key),
    webhookSecret: str(raw.webhook_secret),
    successUrl: str(raw.success_url),
    cancelUrl: str(raw.cancel_url),
    apiBaseUrl: trimSlash(str(raw.api_base_url)) || 'https://api.stripe.com',
    webhookToleranceSeconds: Number.isFinite(tolerance) && tolerance > 0 ? Math.trunc(tolerance) : 300,
    paymentMethodTypes: types,
    targetCurrency: upper(raw.target_currency),
    exchangeRate: str(raw.exchange_rate),
  };
}

function sanitizeUrlForValidation(rawUrl: string): string {
  return str(rawUrl).replace(/\{CHECKOUT_SESSION_ID\}/g, 'cs_test_placeholder');
}

export function validateStripeConfig(cfg: StripeConfig, interactionMode = ''): void {
  if (interactionMode && str(interactionMode).toLowerCase() !== 'redirect') throw configInvalid();
  if (!cfg.secretKey) throw configInvalid();
  if (!cfg.webhookSecret) throw configInvalid();
  if (!cfg.successUrl) throw configInvalid();
  if (!cfg.cancelUrl) throw configInvalid();
  if (!cfg.apiBaseUrl) throw configInvalid();
  if (!isValidHttpUrl(cfg.apiBaseUrl)) throw configInvalid();
  if (!isValidHttpUrl(sanitizeUrlForValidation(cfg.successUrl))) throw configInvalid();
  if (!isValidHttpUrl(sanitizeUrlForValidation(cfg.cancelUrl))) throw configInvalid();
}

function currencyScale(currency: string): number {
  return ZERO_DECIMAL_CURRENCIES.has(upper(currency)) ? 0 : 2;
}

function toMinorAmount(amount: string, currency: string): number {
  const parsed = parseDec(amount);
  if (!parsed) throw configInvalid();
  if (!decIsPositive(parsed)) throw configInvalid();
  const scale = currencyScale(currency);
  const minor = decRound(decMul(parsed, { int: 10n ** BigInt(scale), scale: 0 }), 0);
  const asNumber = Number(minor.int);
  if (!Number.isSafeInteger(asNumber)) throw configInvalid();
  return asNumber;
}

function fromMinorAmount(minor: number, currency: string): string {
  const scale = currencyScale(currency);
  return decToFixed({ int: BigInt(minor), scale }, scale);
}

function readPaymentIntentId(raw: Record<string, any> | null | undefined): string {
  if (!raw) return '';
  const value = raw.payment_intent;
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object' && !Array.isArray(value)) return readString(value, 'id');
  return '';
}

function mapCheckoutSessionStatus(paymentStatus: string, sessionStatus: string): string {
  const ps = str(paymentStatus).toLowerCase();
  const ss = str(sessionStatus).toLowerCase();
  if (ps === 'paid') return 'success';
  if (ss === 'expired') return 'expired';
  if (ss === 'complete' && ps === 'no_payment_required') return 'success';
  return 'pending';
}

function mapPaymentIntentStatus(status: string): string {
  switch (str(status).toLowerCase()) {
    case 'succeeded':
      return 'success';
    case 'canceled':
    case 'requires_payment_method':
      return 'failed';
    case 'processing':
    case 'requires_capture':
    case 'requires_action':
    case 'requires_confirmation':
      return 'pending';
    default:
      return 'pending';
  }
}

function mapEventTypeStatus(eventType: string): string | null {
  switch (str(eventType).toLowerCase()) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'payment_intent.succeeded':
      return 'success';
    case 'checkout.session.expired':
      return 'expired';
    case 'checkout.session.async_payment_failed':
    case 'payment_intent.payment_failed':
    case 'payment_intent.canceled':
      return 'failed';
    case 'payment_intent.processing':
      return 'pending';
    default:
      return null;
  }
}

export async function createStripePayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizeStripeConfig(rawConfig);
  validateStripeConfig(cfg);
  const orderNo = str(input.orderNo);
  if (!orderNo) throw configInvalid();
  const originalCurrency = upper(input.currency);
  if (!originalCurrency) throw configInvalid();
  const converted = convertWithExchangeConfig(cfg, str(input.amount), originalCurrency, 2);
  const payAmount = converted.amount;
  const payCurrency = converted.currency;
  const minorAmount = toMinorAmount(payAmount, payCurrency);

  const baseSuccessUrl = pickFirstNonEmpty(input.returnUrl, cfg.successUrl, input.fallbackReturnUrl);
  const successUrl = appendQueryParams(baseSuccessUrl, input.returnUrlQuery);
  const cancelUrl = pickFirstNonEmpty(input.cancelUrl, cfg.cancelUrl, input.fallbackReturnUrl);
  const subject = str(input.subject) || orderNo;

  const form: Record<string, string> = {
    mode: 'payment',
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: orderNo,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': payCurrency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(minorAmount),
    'line_items[0][price_data][product_data][name]': subject,
    'metadata[order_no]': orderNo,
    'payment_intent_data[metadata][order_no]': orderNo,
  };
  if (str(input.email)) form.customer_email = str(input.email);
  for (const pmType of cfg.paymentMethodTypes) {
    form['payment_method_types[]'] = pmType;
    if (pmType === 'wechat_pay') form['payment_method_options[wechat_pay][client]'] = 'web';
  }

  let res;
  if (cfg.paymentMethodTypes.length > 1) {
    // URLSearchParams cannot hold duplicate keys in a plain object; build manually.
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      if (k === 'payment_method_types[]') continue;
      params.set(k, v);
    }
    for (const pmType of cfg.paymentMethodTypes) params.append('payment_method_types[]', pmType);
    res = await postFormRawRaw(`${cfg.apiBaseUrl}/v1/checkout/sessions`, params.toString(), {
      Authorization: `Bearer ${cfg.secretKey}`,
    });
  } else {
    res = await postFormRaw(`${cfg.apiBaseUrl}/v1/checkout/sessions`, form, {
      Authorization: `Bearer ${cfg.secretKey}`,
    });
  }
  if (res.status < 200 || res.status >= 300) throw responseInvalid();
  const raw = parseJsonObject(res.text);
  const sessionId = readString(raw, 'id');
  const url = readString(raw, 'url');
  if (!sessionId || !url) throw responseInvalid();
  const paymentIntentId = readPaymentIntentId(raw);
  const payload: Record<string, unknown> = { ...raw };
  if (converted.converted) {
    payload.exchange_rate = cfg.exchangeRate;
    payload.original_amount = str(input.amount);
    payload.original_currency = originalCurrency;
  }
  return {
    payUrl: url,
    qrCode: '',
    providerRef: pickFirstNonEmpty(sessionId, paymentIntentId),
    payload,
    displayChannelType: '',
    amountSent: payAmount,
    currencySent: payCurrency,
  };
}

async function postFormRawRaw(url: string, body: string, headers: Record<string, string>) {
  return httpRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...headers },
    body,
  });
}

export async function queryStripePayment(
  rawConfig: Record<string, any>,
  providerRef: string,
): Promise<GatewayQueryResult> {
  const cfg = normalizeStripeConfig(rawConfig);
  validateStripeConfig(cfg);
  const ref = str(providerRef);
  if (!ref) throw configInvalid();
  if (ref.startsWith('cs_')) return queryCheckoutSession(cfg, ref);
  if (ref.startsWith('pi_')) return queryPaymentIntent(cfg, ref);
  try {
    return await queryCheckoutSession(cfg, ref);
  } catch {
    return queryPaymentIntent(cfg, ref);
  }
}

async function queryCheckoutSession(cfg: StripeConfig, sessionId: string): Promise<GatewayQueryResult> {
  const path = `/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent`;
  const res = await getRaw(`${cfg.apiBaseUrl}${path}`, { Authorization: `Bearer ${cfg.secretKey}` });
  if (res.status < 200 || res.status >= 300) throw responseInvalid();
  const raw = parseJsonObject(res.text);
  const id = readString(raw, 'id');
  if (!id) throw responseInvalid();
  const currency = upper(readString(raw, 'currency'));
  const amountMinor = readInt(raw, 'amount_total');
  const amount = amountMinor > 0 && currency ? fromMinorAmount(amountMinor, currency) : '';
  const status = mapCheckoutSessionStatus(readString(raw, 'payment_status'), readString(raw, 'status'));
  const created = readInt(raw, 'created');
  return {
    providerRef: pickFirstNonEmpty(id, readPaymentIntentId(raw), sessionId),
    status,
    amount,
    currency,
    paidAt: created > 0 ? unixToIso(created) : null,
    payload: raw,
  };
}

async function queryPaymentIntent(cfg: StripeConfig, paymentIntentId: string): Promise<GatewayQueryResult> {
  const path = `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`;
  const res = await getRaw(`${cfg.apiBaseUrl}${path}`, { Authorization: `Bearer ${cfg.secretKey}` });
  if (res.status < 200 || res.status >= 300) throw responseInvalid();
  const raw = parseJsonObject(res.text);
  const id = readString(raw, 'id');
  if (!id) throw responseInvalid();
  const currency = upper(readString(raw, 'currency'));
  let amountMinor = readInt(raw, 'amount_received');
  if (amountMinor <= 0) amountMinor = readInt(raw, 'amount');
  const amount = amountMinor > 0 && currency ? fromMinorAmount(amountMinor, currency) : '';
  const status = mapPaymentIntentStatus(readString(raw, 'status'));
  const created = readInt(raw, 'created');
  return {
    providerRef: pickFirstNonEmpty(id, paymentIntentId),
    status,
    amount,
    currency,
    paidAt: created > 0 ? unixToIso(created) : null,
    payload: raw,
  };
}

function parseSignatureHeader(header: string): { timestamp: number; signatures: string[] } {
  let timestamp = 0;
  const signatures: string[] = [];
  for (const rawPart of str(header).split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) throw signatureInvalid();
      timestamp = Math.trunc(parsed);
    } else if (key === 'v1' && value) {
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp <= 0) throw signatureInvalid();
  if (!signatures.length) throw signatureInvalid();
  return { timestamp, signatures };
}

export async function parseStripeWebhook(
  rawConfig: Record<string, any>,
  headers: Record<string, string>,
  body: string,
  nowMs: number = Date.now(),
): Promise<GatewayCallbackResult> {
  const cfg = normalizeStripeConfig(rawConfig);
  if (!cfg.webhookSecret) throw configInvalid();
  if (!str(body)) throw responseInvalid();
  const signatureHeader = headerValue(headers, 'Stripe-Signature');
  if (!signatureHeader) throw signatureInvalid();
  const { timestamp, signatures } = parseSignatureHeader(signatureHeader);
  if (cfg.webhookToleranceSeconds > 0) {
    const delta = Math.abs(Math.floor(nowMs / 1000) - timestamp);
    if (delta > cfg.webhookToleranceSeconds) throw signatureInvalid();
  }
  const expected = await hmacSha256HexRaw(cfg.webhookSecret, `${timestamp}.${body}`);
  if (!signatures.some((sig) => sig === expected)) throw signatureInvalid();

  const eventRaw = parseJsonObject(body);
  const eventType = readString(eventRaw, 'type');
  if (!eventType) throw responseInvalid();
  const dataRaw = readMap(eventRaw, 'data');
  const objectRaw = dataRaw ? readMap(dataRaw, 'object') : null;
  if (!objectRaw) throw responseInvalid();

  const objectType = readString(objectRaw, 'object');
  const metadata = readMap(objectRaw, 'metadata') ?? {};
  let orderNo = readString(metadata, 'order_no');
  let providerRef = '';
  let currency = '';
  let amount = '';
  let paidAt: string | null = null;
  let status = '';
  const eventStatus = mapEventTypeStatus(eventType);

  if (objectType === 'checkout.session') {
    const sessionId = readString(objectRaw, 'id');
    const paymentIntentId = readPaymentIntentId(objectRaw);
    providerRef = sessionId;
    currency = upper(readString(objectRaw, 'currency'));
    const amountMinor = readInt(objectRaw, 'amount_total');
    if (amountMinor > 0 && currency) amount = fromMinorAmount(amountMinor, currency);
    const created = readInt(objectRaw, 'created');
    if (created > 0) paidAt = unixToIso(created);
    if (eventStatus !== null && str(eventType).toLowerCase() !== 'checkout.session.completed') {
      status = eventStatus;
    } else {
      status = mapCheckoutSessionStatus(readString(objectRaw, 'payment_status'), readString(objectRaw, 'status'));
    }
    if (!providerRef) providerRef = paymentIntentId;
  } else if (objectType === 'payment_intent') {
    const paymentIntentId = readString(objectRaw, 'id');
    providerRef = paymentIntentId;
    currency = upper(readString(objectRaw, 'currency'));
    let amountMinor = readInt(objectRaw, 'amount_received');
    if (amountMinor <= 0) amountMinor = readInt(objectRaw, 'amount');
    if (amountMinor > 0 && currency) amount = fromMinorAmount(amountMinor, currency);
    const created = readInt(objectRaw, 'created');
    if (created > 0) paidAt = unixToIso(created);
    status = eventStatus ?? mapPaymentIntentStatus(readString(objectRaw, 'status'));
  } else if (eventStatus !== null) {
    status = eventStatus;
  }
  if (!providerRef) providerRef = readString(objectRaw, 'id');
  if (!orderNo) orderNo = readString(objectRaw, 'client_reference_id');

  return {
    orderNo,
    providerRef,
    status,
    amount,
    currency,
    paidAt,
    payload: eventRaw,
  };
}

export { decToString, requestFailed };
