import { base64Decode, base64Encode, bytesToHex, fromUtf8, utf8 } from '../../core/crypto';
import { ApiError } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';

export interface GatewayCreateInput {
  paymentId: number;
  orderId: number;
  orderNo: string;
  gatewayOrderNo: string;
  subject: string;
  amount: string;
  currency: string;
  email: string;
  clientIp: string;
  channelType: string;
  notifyUrl: string;
  returnUrl: string;
  returnUrlOverride?: string;
  siteUrl: string;
}

export interface GatewayCreateResult {
  payUrl: string;
  qrCode: string;
  providerRef: string;
  payload: Record<string, unknown>;
}

async function md5Hex(input: string): Promise<string> {
  // Web Crypto has no MD5; use a compact implementation for epay/bepusdt signatures.
  return md5(input);
}

// Minimal MD5 implementation (RFC 1321) returning lowercase hex.
function md5(str: string): string {
  const bytes = utf8(str);
  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const msgLen = bytes.length;
  const bitLen = msgLen * 8;
  const paddedLen = (((msgLen + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[msgLen] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, bitLen >>> 0, true);
  dv.setUint32(paddedLen - 4, Math.floor(bitLen / 4294967296), true);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const tmp = D;
      D = C;
      C = B;
      const sum = (A + F + K[i] + M[g]) >>> 0;
      const rot = (sum << s[i]) | (sum >>> (32 - s[i]));
      B = (B + rot) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  return bytesToHex(out);
}

function sortedQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

async function rsaSignSha256(privateKeyPem: string, message: string): Promise<string> {
  const pem = privateKeyPem.replace(/\\n/g, '\n');
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const der = base64Decode(body);
  const key = await crypto.subtle.importKey(
    'pkcs8',
    der as unknown as BufferSource,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8(message) as unknown as BufferSource);
  return base64Encode(new Uint8Array(sig));
}

function requireConfig(config: Record<string, any>, keys: string[]): void {
  for (const key of keys) {
    if (!String(config[key] ?? '').trim()) {
      throw new ApiError(400, 'error.payment_channel_config_invalid');
    }
  }
}

function str(v: unknown): string {
  return String(v ?? '').trim();
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<any> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError(400, 'error.payment_gateway_request_failed');
  }
  const text = await res.text();
  if (!res.ok) throw new ApiError(400, 'error.payment_gateway_request_failed');
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, 'error.payment_gateway_response_invalid');
  }
}

async function postForm(url: string, form: Record<string, string>, headers: Record<string, string> = {}): Promise<any> {
  const body = new URLSearchParams(form).toString();
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body,
    });
  } catch {
    throw new ApiError(400, 'error.payment_gateway_request_failed');
  }
  const text = await res.text();
  if (!res.ok) throw new ApiError(400, 'error.payment_gateway_request_failed');
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, 'error.payment_gateway_response_invalid');
  }
}

// ---------- epay v1 ----------

async function createEpayV1(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['gateway_url', 'merchant_id', 'merchant_key']);
  const gatewayUrl = trimSlash(str(config.gateway_url));
  const notifyUrl = str(config.notify_url) || input.notifyUrl;
  const returnUrl = input.returnUrlOverride || str(config.return_url) || input.returnUrl;
  const payType = mapEpayPayType(input.channelType);
  if (!payType) throw new ApiError(400, 'error.payment_provider_not_supported');
  const params: Record<string, string> = {
    pid: str(config.merchant_id),
    type: payType,
    out_trade_no: input.gatewayOrderNo,
    notify_url: notifyUrl,
    return_url: returnUrl,
    name: input.subject || input.orderNo,
    money: input.amount,
  };
  const sign = await md5Hex(sortedQuery(params) + str(config.merchant_key));
  params.sign = sign;
  params.sign_type = 'MD5';
  const payUrl = `${gatewayUrl}/submit.php?${new URLSearchParams(params).toString()}`;
  return { payUrl, qrCode: '', providerRef: input.gatewayOrderNo, payload: { gateway: 'epay', pay_type: payType } };
}

function mapEpayPayType(channelType: string): string {
  const t = channelType.trim().toLowerCase();
  if (t === 'alipay') return 'alipay';
  if (t === 'wxpay' || t === 'wechat') return 'wxpay';
  if (t === 'qqpay') return 'qqpay';
  return '';
}

// ---------- bepusdt ----------

async function createBepusdt(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['gateway_url', 'auth_token']);
  const gatewayUrl = trimSlash(str(config.gateway_url));
  const tradeType = str(config.trade_type) || 'usdt.trc20';
  const params: Record<string, unknown> = {
    order_id: input.gatewayOrderNo,
    amount: input.amount,
    name: input.subject || input.orderNo,
    trade_type: tradeType,
    notify_url: str(config.notify_url) || input.notifyUrl,
    redirect_url: input.returnUrlOverride || str(config.return_url) || input.returnUrl,
  };
  if (str(config.address)) params.address = str(config.address);
  const sign = await md5Hex(sortedQuery(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))) + str(config.auth_token));
  params.signature = sign;
  const raw = await postJson(`${gatewayUrl}/api/v1/order/create-transaction`, params);
  const data = raw?.data ?? raw;
  const paymentUrl = str(data?.payment_url ?? data?.paymentUrl ?? data?.pay_url);
  const tradeId = str(data?.trade_id ?? data?.tradeId ?? data?.id);
  if (!paymentUrl && !tradeId) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  return {
    payUrl: paymentUrl || `${gatewayUrl}/pay/${tradeId}`,
    qrCode: str(data?.token ? `usdt:${data.token}` : ''),
    providerRef: tradeId || input.gatewayOrderNo,
    payload: { gateway: 'bepusdt', raw: data },
  };
}

// ---------- epusdt (GMPay) ----------

async function createEpusdt(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['gateway_url', 'pid', 'secret_key']);
  const gatewayUrl = trimSlash(str(config.gateway_url));
  const params: Record<string, unknown> = {
    pid: str(config.pid),
    order_id: input.gatewayOrderNo,
    amount: input.amount,
    currency: str(config.currency) || input.currency,
    name: input.subject || input.orderNo,
    notify_url: str(config.notify_url) || input.notifyUrl,
    return_url: input.returnUrlOverride || str(config.return_url) || input.returnUrl,
  };
  if (str(config.token)) params.token = str(config.token);
  if (str(config.network)) params.network = str(config.network);
  if (str(config.payment_type)) params.payment_type = str(config.payment_type);
  const sign = await md5Hex(sortedQuery(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))) + str(config.secret_key));
  params.signature = sign;
  const raw = await postJson(`${gatewayUrl}/payments/gmpay/v1/order/create-transaction`, params);
  const data = raw?.data ?? raw;
  const tradeId = str(data?.trade_id ?? data?.id);
  if (!tradeId) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  return {
    payUrl: `${gatewayUrl}/payments/gmpay/v1/checkout-counter/${tradeId}`,
    qrCode: '',
    providerRef: tradeId,
    payload: { gateway: 'epusdt', raw: data },
  };
}

// ---------- okpay ----------

async function createOkpay(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['gateway_url', 'merchant_id', 'merchant_token']);
  const gatewayUrl = trimSlash(str(config.gateway_url));
  const coin = str(config.coin) || 'USDT';
  const payload: Record<string, string> = {
    unique_id: input.gatewayOrderNo,
    amount: input.amount,
    return_url: input.returnUrlOverride || str(config.return_url) || input.returnUrl,
    callback_url: str(config.callback_url) || input.notifyUrl,
    coin,
  };
  if (str(config.display_name)) payload.name = str(config.display_name);
  const signSource = sortedQuery(payload) + str(config.merchant_token);
  payload.sign = await md5Hex(signSource);
  payload.merchant_id = str(config.merchant_id);
  const raw = await postForm(`${gatewayUrl}/payLink`, payload);
  const payUrl = str(raw?.pay_url ?? raw?.data?.pay_url ?? raw?.url);
  if (!payUrl) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  return {
    payUrl,
    qrCode: '',
    providerRef: str(raw?.order_id ?? input.gatewayOrderNo),
    payload: { gateway: 'okpay', raw },
  };
}

// ---------- tokenpay ----------

async function createTokenpay(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['gateway_url', 'notify_secret']);
  const gatewayUrl = trimSlash(str(config.gateway_url));
  const payload: Record<string, unknown> = {
    OutOrderId: input.gatewayOrderNo,
    OrderUserKey: `order-${input.orderId}`,
    ActualAmount: input.amount,
    Currency: str(config.currency) || input.currency,
  };
  const notifyUrl = str(config.notify_url) || input.notifyUrl;
  const redirectUrl = input.returnUrlOverride || str(config.redirect_url) || input.returnUrl;
  if (notifyUrl) payload.NotifyUrl = notifyUrl;
  if (redirectUrl) payload.RedirectUrl = redirectUrl;
  const signSource = sortedQuery({
    OutOrderId: String(payload.OutOrderId),
    OrderUserKey: String(payload.OrderUserKey),
    ActualAmount: String(payload.ActualAmount),
    Currency: String(payload.Currency),
    NotifyUrl: notifyUrl,
    RedirectUrl: redirectUrl,
  });
  payload.Signature = await md5Hex(signSource + str(config.notify_secret));
  const raw = await postJson(`${gatewayUrl}/CreateOrder`, payload);
  if (raw?.success === false) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  const data = raw?.data ?? raw;
  const payUrl = str(data?.pay_url ?? data?.PayUrl ?? data?.url);
  if (!payUrl) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  return {
    payUrl,
    qrCode: str(data?.qr_code_link ?? data?.qr_code_base64 ?? ''),
    providerRef: str(data?.token_order_id ?? data?.order_id ?? input.gatewayOrderNo),
    payload: { gateway: 'tokenpay', raw: data },
  };
}

// ---------- dujiaopay ----------

async function createDujiaopay(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['api_base_url', 'api_key_id', 'api_secret']);
  const baseUrl = trimSlash(str(config.api_base_url));
  const body = JSON.stringify({
    merchant_order_id: input.gatewayOrderNo,
    fiat_amount: input.amount,
    fiat_currency: str(config.fiat_currency) || input.currency,
    chain: str(config.chain) || undefined,
    token_id: str(config.token_id) || undefined,
    success_url: input.returnUrlOverride || str(config.success_url) || input.returnUrl,
    cancel_url: input.returnUrlOverride || str(config.cancel_url) || input.returnUrl,
    metadata: { order_no: input.orderNo },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
  const canonical = ['POST', '/v1/orders', '', body, timestamp, nonce].join('\n');
  const signature = base64Encode(await hmacSha256Raw(str(config.api_secret), canonical));
  const raw = await postJson(`${baseUrl}/v1/orders`, JSON.parse(body), {
    'X-Api-Key': str(config.api_key_id),
    'X-Timestamp': timestamp,
    'X-Nonce': nonce,
    'X-Signature': signature,
  });
  const data = raw?.data ?? raw;
  const payUrl = str(data?.checkout_url ?? data?.pay_url ?? data?.payment_url);
  if (!payUrl) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  return {
    payUrl,
    qrCode: '',
    providerRef: str(data?.order_id ?? input.gatewayOrderNo),
    payload: { gateway: 'dujiaopay', raw: data },
  };
}

async function hmacSha256Raw(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', utf8(secret) as unknown as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, utf8(message) as unknown as BufferSource);
  return new Uint8Array(sig);
}

// ---------- stripe ----------

async function createStripe(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['secret_key']);
  const apiBase = trimSlash(str(config.api_base_url) || 'https://api.stripe.com');
  const successUrl = input.returnUrlOverride || str(config.success_url) || input.returnUrl;
  const cancelUrl = input.returnUrlOverride || str(config.cancel_url) || input.returnUrl;
  const form: Record<string, string> = {
    mode: 'payment',
    success_url: successUrl,
    cancel_url: cancelUrl,
    client_reference_id: input.gatewayOrderNo,
    'metadata[order_no]': input.orderNo,
    'metadata[payment_id]': String(input.paymentId),
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': input.currency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(parseMoney(input.amount)),
    'line_items[0][price_data][product_data][name]': input.subject || input.orderNo,
  };
  if (input.email) form.customer_email = input.email;
  const raw = await postForm(`${apiBase}/v1/checkout/sessions`, form, {
    Authorization: `Bearer ${str(config.secret_key)}`,
  });
  const url = str(raw?.url);
  if (!url) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  return {
    payUrl: url,
    qrCode: '',
    providerRef: str(raw?.id ?? input.gatewayOrderNo),
    payload: { gateway: 'stripe', session_id: str(raw?.id) },
  };
}

// ---------- paypal ----------

async function createPaypal(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['client_id', 'client_secret']);
  const baseUrl = trimSlash(str(config.base_url) || 'https://api-m.paypal.com');
  let tokenRes: Response;
  try {
    tokenRes = await fetch(`${baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${base64Encode(utf8(`${str(config.client_id)}:${str(config.client_secret)}`))}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
  } catch {
    throw new ApiError(400, 'error.payment_gateway_request_failed');
  }
  if (!tokenRes.ok) throw new ApiError(400, 'error.payment_gateway_request_failed');
  const tokenJson: any = await tokenRes.json();
  const accessToken = str(tokenJson?.access_token);
  if (!accessToken) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  const returnUrl = input.returnUrlOverride || str(config.return_url) || input.returnUrl;
  const cancelUrl = input.returnUrlOverride || str(config.cancel_url) || input.returnUrl;
  const raw = await postJson(
    `${baseUrl}/v2/checkout/orders`,
    {
      intent: 'CAPTURE',
      purchase_units: [
        {
          reference_id: input.gatewayOrderNo,
          description: input.subject || input.orderNo,
          amount: { currency_code: input.currency, value: input.amount },
        },
      ],
      application_context: {
        return_url: returnUrl,
        cancel_url: cancelUrl,
        brand_name: str(config.brand_name) || undefined,
        user_action: str(config.user_action) || 'PAY_NOW',
      },
    },
    { Authorization: `Bearer ${accessToken}` },
  );
  const approve = (raw?.links ?? []).find((l: any) => l?.rel === 'approve')?.href;
  if (!approve) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  return {
    payUrl: str(approve),
    qrCode: '',
    providerRef: str(raw?.id ?? input.gatewayOrderNo),
    payload: { gateway: 'paypal', order_id: str(raw?.id) },
  };
}

// ---------- alipay (page pay) ----------

async function createAlipay(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['app_id', 'private_key']);
  const gatewayUrl = str(config.gateway_url) || 'https://openapi.alipay.com/gateway.do';
  const notifyUrl = str(config.notify_url) || input.notifyUrl;
  const returnUrl = input.returnUrlOverride || str(config.return_url) || input.returnUrl;
  const bizContent = JSON.stringify({
    out_trade_no: input.gatewayOrderNo,
    total_amount: input.amount,
    subject: input.subject || input.orderNo,
    product_code: 'FAST_INSTANT_TRADE_PAY',
  });
  const params: Record<string, string> = {
    app_id: str(config.app_id),
    method: 'alipay.trade.page.pay',
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: new Date().toISOString().replace('T', ' ').slice(0, 19),
    version: '1.0',
    notify_url: notifyUrl,
    return_url: returnUrl,
    biz_content: bizContent,
  };
  const signContent = sortedQuery(params);
  params.sign = await rsaSignSha256(str(config.private_key), signContent);
  const payUrl = `${gatewayUrl}?${new URLSearchParams(params).toString()}`;
  return { payUrl, qrCode: '', providerRef: input.gatewayOrderNo, payload: { gateway: 'alipay' } };
}

// ---------- wechatpay v3 native ----------

async function createWechatpay(config: Record<string, any>, input: GatewayCreateInput): Promise<GatewayCreateResult> {
  requireConfig(config, ['appid', 'mchid', 'merchant_serial_no', 'merchant_private_key']);
  const baseUrl = trimSlash(str(config.base_url) || 'https://api.mch.weixin.qq.com');
  const notifyUrl = str(config.notify_url) || input.notifyUrl;
  const body = JSON.stringify({
    appid: str(config.appid),
    mchid: str(config.mchid),
    description: input.subject || input.orderNo,
    out_trade_no: input.gatewayOrderNo,
    notify_url: notifyUrl,
    amount: { total: Number(parseMoney(input.amount)), currency: input.currency || 'CNY' },
  });
  const path = '/v3/pay/transactions/native';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const message = `POST\n${path}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = await rsaSignSha256(str(config.merchant_private_key), message);
  const auth = `WECHATPAY2-SHA256-RSA2048 mchid="${str(config.mchid)}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${str(config.merchant_serial_no)}"`;
  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: auth },
      body,
    });
  } catch {
    throw new ApiError(400, 'error.payment_gateway_request_failed');
  }
  const text = await res.text();
  if (!res.ok) throw new ApiError(400, 'error.payment_gateway_request_failed');
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'error.payment_gateway_response_invalid');
  }
  const codeUrl = str(raw?.code_url);
  if (!codeUrl) throw new ApiError(400, 'error.payment_gateway_response_invalid');
  return { payUrl: '', qrCode: codeUrl, providerRef: input.gatewayOrderNo, payload: { gateway: 'wechatpay', code_url: codeUrl } };
}

// ---------- dispatcher ----------

export async function createGatewayPayment(
  providerType: string,
  channelType: string,
  config: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const provider = providerType.trim().toLowerCase();
  const ctype = channelType.trim().toLowerCase();
  switch (provider) {
    case 'epay':
      return createEpayV1(config, input);
    case 'bepusdt':
      return createBepusdt(config, input);
    case 'epusdt':
      return createEpusdt(config, input);
    case 'okpay':
      return createOkpay(config, input);
    case 'tokenpay':
      return createTokenpay(config, input);
    case 'dujiaopay':
      return createDujiaopay(config, input);
    case 'official':
      if (ctype === 'stripe') return createStripe(config, input);
      if (ctype === 'paypal') return createPaypal(config, input);
      if (ctype === 'alipay') return createAlipay(config, input);
      if (ctype === 'wechat' || ctype === 'wxpay') return createWechatpay(config, input);
      throw new ApiError(400, 'error.payment_provider_not_supported');
    default:
      throw new ApiError(400, 'error.payment_provider_not_supported');
  }
}

export async function verifyEpaySign(params: Record<string, string>, merchantKey: string): Promise<boolean> {
  const sign = str(params.sign);
  if (!sign) return false;
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (k === 'sign' || k === 'sign_type') continue;
    if (v === undefined || v === null || v === '') continue;
    filtered[k] = v;
  }
  const expected = await md5Hex(sortedQuery(filtered) + merchantKey);
  return expected.toLowerCase() === sign.toLowerCase();
}

// ---------- wechatpay public key security test ----------

function normalizePem(raw: string, kind: 'private' | 'public'): string {
  const normalized = str(raw).replace(/\\n/g, '\n');
  if (!normalized) return '';
  if (kind === 'private') return normalized.includes('BEGIN') ? normalized : '';
  if (!normalized.includes('BEGIN')) {
    return `-----BEGIN PUBLIC KEY-----\n${normalized}\n-----END PUBLIC KEY-----`;
  }
  return normalized;
}

function pemBlock(pem: string): { type: string; der: Uint8Array } | null {
  const m = pem.match(/-----BEGIN ([^-]+)-----([\s\S]*?)-----END [^-]+-----/);
  if (!m) return null;
  const b64 = m[2].replace(/\s+/g, '');
  if (!b64) return null;
  try {
    return { type: m[1].trim(), der: base64Decode(b64) };
  } catch {
    return null;
  }
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function derWrap(tag: number, content: Uint8Array): Uint8Array {
  const len = content.length;
  let lenBytes: number[];
  if (len < 0x80) lenBytes = [len];
  else if (len < 0x100) lenBytes = [0x81, len];
  else if (len < 0x10000) lenBytes = [0x82, (len >> 8) & 0xff, len & 0xff];
  else lenBytes = [0x83, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff];
  const out = new Uint8Array(1 + lenBytes.length + len);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(content, 1 + lenBytes.length);
  return out;
}

const RSA_ALG_ID_DER = new Uint8Array([0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]);

function pkcs1PublicToSpki(pkcs1: Uint8Array): Uint8Array {
  const bitString = new Uint8Array(pkcs1.length + 1);
  bitString[0] = 0x00;
  bitString.set(pkcs1, 1);
  return derWrap(0x30, concatBytes(RSA_ALG_ID_DER, derWrap(0x03, bitString)));
}

function pkcs1PrivateToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  return derWrap(0x30, concatBytes(version, RSA_ALG_ID_DER, derWrap(0x04, pkcs1)));
}

async function importWechatPrivateKey(raw: string): Promise<CryptoKey> {
  const normalized = normalizePem(raw, 'private');
  if (!normalized) throw new Error('invalid private key');
  const block = pemBlock(normalized);
  if (!block) throw new Error('invalid private key');
  let der: Uint8Array;
  if (block.type === 'PRIVATE KEY') der = block.der;
  else if (block.type === 'RSA PRIVATE KEY') der = pkcs1PrivateToPkcs8(block.der);
  else throw new Error('invalid private key');
  return crypto.subtle.importKey(
    'pkcs8',
    der as unknown as BufferSource,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function importWechatPublicKey(raw: string): Promise<CryptoKey> {
  const normalized = normalizePem(raw, 'public');
  if (!normalized) throw new Error('invalid public key');
  const block = pemBlock(normalized);
  if (!block) throw new Error('invalid public key');
  let der: Uint8Array;
  if (block.type === 'PUBLIC KEY') der = block.der;
  else if (block.type === 'RSA PUBLIC KEY') der = pkcs1PublicToSpki(block.der);
  else throw new Error('invalid public key');
  return crypto.subtle.importKey(
    'spki',
    der as unknown as BufferSource,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function testWechatPayPublicKey(config: Record<string, any>): Promise<Record<string, unknown>> {
  const appid = str(config.appid);
  const mchid = str(config.mchid);
  const serialNo = str(config.merchant_serial_no);
  const privateKeyRaw = str(config.merchant_private_key);
  const apiV3Key = str(config.api_v3_key);
  const notifyUrl = str(config.notify_url);
  const baseUrl = trimSlash(str(config.base_url) || 'https://api.mch.weixin.qq.com');
  const verificationMode = str(config.verification_mode).toLowerCase() || 'platform_certificate';
  const publicKeyId = str(config.wechatpay_public_key_id);
  const publicKeyRaw = str(config.wechatpay_public_key);

  const configInvalid = () => new ApiError(400, 'error.wechatpay_key_test_config_invalid');

  if (!appid || !mchid || !serialNo || !privateKeyRaw || !apiV3Key || apiV3Key.length !== 32 || !notifyUrl) {
    throw configInvalid();
  }
  if (!isValidHttpUrl(notifyUrl) || !isValidHttpUrl(baseUrl)) throw configInvalid();

  let privateKey: CryptoKey;
  try {
    privateKey = await importWechatPrivateKey(privateKeyRaw);
  } catch {
    throw configInvalid();
  }

  if (!['platform_certificate', 'wechatpay_public_key', 'combined'].includes(verificationMode)) {
    throw configInvalid();
  }
  let publicKey: CryptoKey | null = null;
  if (verificationMode === 'wechatpay_public_key' || verificationMode === 'combined') {
    if (!publicKeyId || !publicKeyRaw) throw configInvalid();
    try {
      publicKey = await importWechatPublicKey(publicKeyRaw);
    } catch {
      throw configInvalid();
    }
  }
  if (verificationMode !== 'wechatpay_public_key' && verificationMode !== 'combined') {
    throw configInvalid();
  }
  if (!publicKeyId.startsWith('PUB_KEY_ID_') || !publicKey) throw configInvalid();

  const echoMessage = 'dujiao-next-' + bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const path = '/v3/security/echo';
  const body = JSON.stringify({ echo_message: echoMessage });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const message = `POST\n${path}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = base64Encode(
    new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, utf8(message) as unknown as BufferSource),
    ),
  );
  const auth = `WECHATPAY2-SHA256-RSA2048 mchid="${mchid}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${serialNo}"`;

  let res: Response;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: auth,
        'Wechatpay-Serial': publicKeyId,
      },
      body,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new ApiError(400, 'error.wechatpay_key_test_request_failed');
  }

  let respBody: string;
  try {
    respBody = await res.text();
  } catch {
    throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  }
  if (res.status < 200 || res.status >= 300 || !respBody) {
    throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  }

  const respSerial = str(res.headers.get('Wechatpay-Serial'));
  const respTimestamp = str(res.headers.get('Wechatpay-Timestamp'));
  const respNonce = str(res.headers.get('Wechatpay-Nonce'));
  const respSignature = str(res.headers.get('Wechatpay-Signature'));
  if (!respSerial || !respTimestamp || !respNonce || !respSignature) {
    throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  }
  const verifyMessage = `${respTimestamp}\n${respNonce}\n${respBody}\n`;
  let signatureValid = false;
  try {
    signatureValid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      base64Decode(respSignature) as unknown as BufferSource,
      utf8(verifyMessage) as unknown as BufferSource,
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  if (respSerial !== publicKeyId) throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');

  let raw: any;
  try {
    raw = JSON.parse(respBody);
  } catch {
    throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  }
  if (!raw || typeof raw !== 'object' || str(raw.echo_message) !== echoMessage) {
    throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  }

  return {
    verification_mode: 'wechatpay_public_key',
    response_serial: respSerial,
    request_signature_accepted: true,
    response_signature_valid: true,
    echo_message_matched: true,
  };
}

export { formatMoney, fromUtf8 };
