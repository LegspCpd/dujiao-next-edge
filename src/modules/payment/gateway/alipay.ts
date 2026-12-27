import {
  appendQueryParams,
  configInvalid,
  convertWithExchangeConfig,
  decIsPositive,
  decRound,
  decToFixed,
  decToString,
  formFirst,
  formToJson,
  httpRequest,
  isValidHttpUrl,
  parseDec,
  parseJsonObject,
  pickFirstNonEmpty,
  readMap,
  readString,
  responseInvalid,
  rsaSign,
  rsaVerify,
  signatureInvalid,
  str,
  upper,
  type GatewayCallbackResult,
  type GatewayCreateInput,
  type GatewayCreateResult,
} from './common';

export interface AlipayConfig {
  appId: string;
  privateKey: string;
  alipayPublicKey: string;
  gatewayUrl: string;
  notifyUrl: string;
  returnUrl: string;
  signType: string;
  appCertSn: string;
  alipayRootCertSn: string;
  targetCurrency: string;
  exchangeRate: string;
}

const DEFAULT_GATEWAY_URL = 'https://openapi.alipay.com/gateway.do';

export function normalizeAlipayConfig(raw: Record<string, any>): AlipayConfig {
  return {
    appId: str(raw.app_id),
    privateKey: str(raw.private_key),
    alipayPublicKey: str(raw.alipay_public_key),
    gatewayUrl: str(raw.gateway_url) || DEFAULT_GATEWAY_URL,
    notifyUrl: str(raw.notify_url),
    returnUrl: str(raw.return_url),
    signType: upper(raw.sign_type) || 'RSA2',
    appCertSn: str(raw.app_cert_sn),
    alipayRootCertSn: str(raw.alipay_root_cert_sn),
    targetCurrency: upper(raw.target_currency),
    exchangeRate: str(raw.exchange_rate),
  };
}

function isSupportedInteractionMode(mode: string): boolean {
  const m = str(mode).toLowerCase();
  return m === 'qr' || m === 'wap' || m === 'page';
}

function requiresReturnUrl(mode: string): boolean {
  const m = str(mode).toLowerCase();
  return m === 'wap' || m === 'page';
}

export function validateAlipayConfig(cfg: AlipayConfig, interactionMode = 'qr'): void {
  if (!cfg.appId) throw configInvalid();
  if (!cfg.privateKey) throw configInvalid();
  if (!cfg.alipayPublicKey) throw configInvalid();
  if (!cfg.gatewayUrl) throw configInvalid();
  if (!cfg.notifyUrl) throw configInvalid();
  if (!isValidHttpUrl(cfg.gatewayUrl)) throw configInvalid();
  if (!isValidHttpUrl(cfg.notifyUrl)) throw configInvalid();
  if (cfg.returnUrl && !isValidHttpUrl(cfg.returnUrl)) throw configInvalid();
  const mode = str(interactionMode).toLowerCase() || 'qr';
  if (!isSupportedInteractionMode(mode)) throw configInvalid();
  if (requiresReturnUrl(mode) && !cfg.returnUrl) throw configInvalid();
  if (cfg.signType !== 'RSA2' && cfg.signType !== 'RSA') throw configInvalid();
}

function buildSignContent(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => str(k) !== '' && k !== 'sign' && str(params[k]) !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

function formatLocalTimestamp(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function buildGatewayPayUrl(gatewayUrl: string, params: Record<string, string>): string {
  const values = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (!str(k) || !str(v)) continue;
    values.set(str(k), str(v));
  }
  const base = str(gatewayUrl);
  if (!base) return '';
  try {
    const parsed = new URL(base);
    parsed.search = values.toString();
    return parsed.toString();
  } catch {
    return base.includes('?') ? `${base}&${values.toString()}` : `${base}?${values.toString()}`;
  }
}

async function signAlipayContent(content: string, privateKey: string, signType: string): Promise<string> {
  if (!content) throw configInvalid();
  const hash = upper(signType) === 'RSA' ? 'SHA-1' : 'SHA-256';
  try {
    return await rsaSign(privateKey, content, hash);
  } catch {
    throw configInvalid();
  }
}

function resolveMethod(mode: string): string {
  switch (str(mode).toLowerCase()) {
    case 'qr':
      return 'alipay.trade.precreate';
    case 'wap':
      return 'alipay.trade.wap.pay';
    case 'page':
      return 'alipay.trade.page.pay';
    default:
      throw configInvalid();
  }
}

function buildBizContent(mode: string, input: GatewayCreateInput, amount: string): Record<string, string> {
  const subject = str(input.subject) || str(input.orderNo);
  if (!subject) throw configInvalid();
  const biz: Record<string, string> = {
    out_trade_no: str(input.orderNo),
    total_amount: amount,
    subject,
  };
  switch (str(mode).toLowerCase()) {
    case 'qr':
      biz.product_code = 'FACE_TO_FACE_PAYMENT';
      break;
    case 'wap':
      biz.product_code = 'QUICK_WAP_WAY';
      break;
    case 'page':
      biz.product_code = 'FAST_INSTANT_TRADE_PAY';
      break;
    default:
      throw configInvalid();
  }
  return biz;
}

export async function createAlipayPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizeAlipayConfig(rawConfig);
  const mode = str(input.interactionMode).toLowerCase();
  validateAlipayConfig(cfg, mode);
  const orderNo = str(input.orderNo);
  const amountRaw = str(input.amount);
  if (!orderNo || !amountRaw) throw configInvalid();
  const amountDec = parseDec(amountRaw);
  if (!amountDec || !decIsPositive(amountDec)) throw configInvalid();
  const amount = decToFixed(decRound(amountDec, 2), 2);

  const originalAmount = amount;
  const originalCurrency = str(input.currency);
  const converted = convertWithExchangeConfig(cfg, originalAmount, originalCurrency, 2);
  const payAmount = converted.amount;
  const payCurrency = converted.currency;

  const method = resolveMethod(mode);
  const bizContent = buildBizContent(mode, input, payAmount);
  const notifyUrl = pickFirstNonEmpty(input.notifyUrl, cfg.notifyUrl);
  const baseReturnUrl = pickFirstNonEmpty(input.returnUrl, cfg.returnUrl, input.fallbackReturnUrl);
  const returnUrl = appendQueryParams(baseReturnUrl, input.returnUrlQuery);

  const params: Record<string, string> = {
    app_id: cfg.appId,
    method,
    format: 'JSON',
    charset: 'utf-8',
    sign_type: cfg.signType,
    timestamp: formatLocalTimestamp(),
    version: '1.0',
    notify_url: notifyUrl,
    biz_content: JSON.stringify(bizContent),
  };
  if (returnUrl) params.return_url = returnUrl;
  if (cfg.appCertSn) params.app_cert_sn = cfg.appCertSn;
  if (cfg.alipayRootCertSn) params.alipay_root_cert_sn = cfg.alipayRootCertSn;
  params.sign = await signAlipayContent(buildSignContent(params), cfg.privateKey, cfg.signType);

  let result: GatewayCreateResult;
  if (mode === 'qr') {
    const protocolParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(params)) {
      if (k === 'biz_content') continue;
      if (!str(k) || !str(v)) continue;
      protocolParams[k] = v;
    }
    const requestUrl = buildGatewayPayUrl(cfg.gatewayUrl, protocolParams);
    const formBody = new URLSearchParams();
    formBody.set('biz_content', params.biz_content);
    const res = await httpRequest(requestUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8', Accept: 'application/json' },
      body: formBody.toString(),
    });
    if (res.status < 200 || res.status >= 300) throw responseInvalid();
    const raw = parseJsonObject(res.text);
    const responseKey = `${method.replace(/\./g, '_')}_response`;
    const node = readMap(raw, responseKey);
    if (!node) throw responseInvalid();
    const code = readString(node, 'code');
    if (code !== '10000') throw responseInvalid();
    const qrCode = readString(node, 'qr_code');
    if (!qrCode) throw responseInvalid();
    const tradeNo = readString(node, 'trade_no');
    const outTradeNo = readString(node, 'out_trade_no') || orderNo;
    result = {
      payUrl: '',
      qrCode,
      providerRef: tradeNo,
      payload: raw,
      displayChannelType: '',
      amountSent: payAmount,
      currencySent: payCurrency,
    };
    if (converted.converted) {
      result.payload = {
        ...result.payload,
        exchange_rate: cfg.exchangeRate,
        original_amount: originalAmount,
        original_currency: originalCurrency,
      };
    }
    void outTradeNo;
    return result;
  }

  const payUrl = buildGatewayPayUrl(cfg.gatewayUrl, params);
  const payload: Record<string, unknown> = { pay_url: payUrl, method, out_trade_no: orderNo };
  if (converted.converted) {
    payload.exchange_rate = cfg.exchangeRate;
    payload.original_amount = originalAmount;
    payload.original_currency = originalCurrency;
  }
  return {
    payUrl,
    qrCode: '',
    providerRef: '',
    payload,
    displayChannelType: '',
    amountSent: payAmount,
    currencySent: payCurrency,
  };
}

function buildSignContentFromForm(form: Record<string, string[]>): string {
  const params: Record<string, string> = {};
  for (const [rawKey, values] of Object.entries(form)) {
    if (!values || !values.length) continue;
    const key = str(rawKey);
    if (!key) continue;
    if (key.toLowerCase() === 'sign' || key.toLowerCase() === 'sign_type') continue;
    const value = values[0];
    if (!value) continue;
    params[key] = value;
  }
  return buildSignContent(params);
}

function parseAlipayPaidAt(raw: string): string | null {
  const text = str(raw);
  if (!text) return null;
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  const utcMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) - 8 * 3600 * 1000;
  return new Date(utcMs).toISOString();
}

export async function verifyAlipayCallback(
  rawConfig: Record<string, any>,
  form: Record<string, string[]>,
): Promise<GatewayCallbackResult> {
  const cfg = normalizeAlipayConfig(rawConfig);
  if (!Object.keys(form).length) throw signatureInvalid();
  const sign = formFirst(form, 'sign');
  if (!sign) throw signatureInvalid();
  const signType = upper(cfg.signType) || 'RSA2';
  if (signType !== 'RSA2' && signType !== 'RSA') throw signatureInvalid();
  const content = buildSignContentFromForm(form);
  if (!content) throw signatureInvalid();
  const ok = await rsaVerify(cfg.alipayPublicKey, content, sign, signType === 'RSA' ? 'SHA-1' : 'SHA-256');
  if (!ok) throw signatureInvalid();

  let callbackAppId = formFirst(form, 'app_id');
  if (!callbackAppId) callbackAppId = formFirst(form, 'appid');
  if (!callbackAppId) throw signatureInvalid();
  if (callbackAppId.toLowerCase() !== cfg.appId.toLowerCase()) throw signatureInvalid();

  const tradeStatus = formFirst(form, 'trade_status');
  const status = tradeStatus === 'TRADE_SUCCESS' || tradeStatus === 'TRADE_FINISHED' ? 'success' : 'pending';
  const amountDec = parseDec(formFirst(form, 'total_amount'));
  return {
    orderNo: formFirst(form, 'out_trade_no'),
    providerRef: formFirst(form, 'trade_no'),
    status,
    amount: amountDec ? decToString(amountDec) : '',
    currency: 'CNY',
    paidAt: parseAlipayPaidAt(formFirst(form, 'gmt_payment')),
    payload: formToJson(form),
  };
}
