import {
  appendQueryParams,
  configInvalid,
  convertWithExchangeConfig,
  decToString,
  formFirst,
  formToJson,
  getRaw,
  httpOrigin,
  md5HexLower,
  normalizeResponseBody,
  parseDec,
  parseJsonObject,
  pickFirstNonEmpty,
  postFormRaw,
  providerNotSupported,
  randomNonceHex,
  readInt,
  readString,
  requestFailed,
  responseInvalid,
  rsaSign,
  rsaVerify,
  signatureInvalid,
  sortedQuery,
  str,
  trimSlash,
  upper,
  type GatewayCallbackResult,
  type GatewayCreateInput,
  type GatewayCreateResult,
  type GatewayPayerIPCheckResult,
} from './common';

export interface EpayConfig {
  gatewayUrl: string;
  epayVersion: string;
  merchantId: string;
  merchantKey: string;
  privateKey: string;
  publicKey: string;
  signType: string;
  apiPath: string;
  notifyUrl: string;
  returnUrl: string;
  method: string;
  device: string;
  checkPayerIp: boolean;
  targetCurrency: string;
  exchangeRate: string;
}

export function normalizeEpayConfig(raw: Record<string, any>): EpayConfig {
  const version = str(raw.epay_version).toLowerCase() === 'v2' ? 'v2' : 'v1';
  let signType = str(raw.sign_type);
  if (!signType) signType = version === 'v2' ? 'RSA' : 'MD5';
  let apiPath = str(raw.api_path);
  if (!apiPath) apiPath = version === 'v2' ? '/api/pay/create' : '/mapi.php';
  return {
    gatewayUrl: trimSlash(str(raw.gateway_url)),
    epayVersion: version,
    merchantId: str(raw.merchant_id),
    merchantKey: str(raw.merchant_key),
    privateKey: str(raw.private_key),
    publicKey: str(raw.platform_public_key),
    signType,
    apiPath,
    notifyUrl: str(raw.notify_url),
    returnUrl: str(raw.return_url),
    method: str(raw.method) || 'web',
    device: str(raw.device) || 'pc',
    checkPayerIp: raw.check_payer_ip === true || raw.check_payer_ip === 1 || raw.check_payer_ip === '1' || raw.check_payer_ip === 'true',
    targetCurrency: upper(raw.target_currency),
    exchangeRate: str(raw.exchange_rate),
  };
}

export function validateEpayConfig(cfg: EpayConfig, channelType = ''): void {
  if (channelType && !resolveEpayPayType(channelType)) throw providerNotSupported();
  if (!cfg.gatewayUrl) throw configInvalid();
  if (!cfg.merchantId) throw configInvalid();
  if (!cfg.notifyUrl) throw configInvalid();
  if (!cfg.returnUrl) throw configInvalid();
  if (cfg.epayVersion === 'v2') {
    if (!cfg.privateKey) throw configInvalid();
    if (!cfg.publicKey) throw configInvalid();
  } else if (!cfg.merchantKey) {
    throw configInvalid();
  }
}

function resolveEpayPayType(channelType: string): string {
  const t = str(channelType).toLowerCase();
  if (t === 'wechat' || t === 'wxpay') return 'wxpay';
  if (t === 'alipay') return 'alipay';
  if (t === 'qqpay') return 'qqpay';
  return '';
}

function buildSignContent(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && str(params[k]) !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

function buildEndpoint(gatewayUrl: string, apiPath: string): string {
  const base = trimSlash(gatewayUrl);
  let path = str(apiPath);
  if (!path) return base;
  if (!path.startsWith('/')) path = `/${path}`;
  return `${base}${path}`;
}

function buildRedirectResult(endpoint: string, payType: string, params: Record<string, string>): GatewayCreateResult {
  const rawParams: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) rawParams[k] = v;
  return {
    payUrl: '',
    qrCode: '',
    providerRef: '',
    payload: { mode: 'redirect', endpoint, params: rawParams },
    displayChannelType: '',
    amountSent: '',
    currencySent: '',
  };
}

function buildRedirectQueryUrl(endpoint: string, params: Record<string, string>): string {
  const values = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (str(v) === '') continue;
    values.set(k, v);
  }
  const encoded = values.toString();
  return encoded ? `${endpoint}?${encoded}` : endpoint;
}

export async function createEpayPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizeEpayConfig(rawConfig);
  if (!resolveEpayPayType(input.channelType)) throw providerNotSupported();
  validateEpayConfig(cfg);

  const notifyUrl = pickFirstNonEmpty(
    cfg.notifyUrl,
    input.notifyUrl,
    input.siteUrl ? `${trimSlash(input.siteUrl)}/api/v1/payments/callback` : '',
  );
  const baseReturnUrl = pickFirstNonEmpty(
    input.returnUrl,
    cfg.returnUrl,
    input.fallbackReturnUrl,
    input.siteUrl ? `${trimSlash(input.siteUrl)}/pay` : '',
  );
  const returnUrl = appendQueryParams(baseReturnUrl, input.returnUrlQuery);

  const originalAmount = str(input.amount);
  const originalCurrency = str(input.currency);
  const converted = convertWithExchangeConfig(cfg, originalAmount, originalCurrency, 2);
  const payAmount = converted.amount;
  const payCurrency = converted.currency;
  const payType = resolveEpayPayType(input.channelType);

  const mode = str(input.interactionMode).toLowerCase();
  let result: GatewayCreateResult;
  if (mode === 'redirect') {
    result = await buildEpayRedirect(cfg, input, payType, payAmount, notifyUrl, returnUrl);
  } else if (mode === '' || mode === 'qr') {
    result = await createEpayNative(cfg, input, payType, payAmount, notifyUrl, returnUrl);
  } else {
    throw configInvalid();
  }

  if (converted.converted) {
    result.payload = {
      ...result.payload,
      exchange_rate: cfg.exchangeRate,
      original_amount: originalAmount,
      original_currency: originalCurrency,
    };
  }
  result.amountSent = payAmount;
  result.currencySent = payCurrency;
  return result;
}

async function createEpayNative(
  cfg: EpayConfig,
  input: GatewayCreateInput,
  payType: string,
  payAmount: string,
  notifyUrl: string,
  returnUrl: string,
): Promise<GatewayCreateResult> {
  const subject = str(input.subject) || str(input.orderNo);
  if (cfg.epayVersion === 'v2') {
    if (!cfg.privateKey) throw configInvalid();
    const params: Record<string, string> = {
      pid: cfg.merchantId,
      method: cfg.method,
      type: payType,
      out_trade_no: str(input.orderNo),
      notify_url: notifyUrl,
      return_url: returnUrl,
      name: subject,
      money: payAmount,
      clientip: str(input.clientIp),
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const sign = await rsaSign(cfg.privateKey, buildSignContent(params), 'SHA-256').catch(() => {
      throw configInvalid();
    });
    params.sign = sign;
    params.sign_type = cfg.signType;
    const endpoint = buildEndpoint(cfg.gatewayUrl, cfg.apiPath);
    const res = await postFormRaw(endpoint, params);
    if (res.status < 200 || res.status >= 300) throw requestFailed();
    const raw = parseJsonObject(normalizeResponseBody(res.text));
    if (readInt(raw, 'code') !== 0) throw responseInvalid();
    const tradeNo = readString(raw, 'trade_no');
    const payTypeResp = readString(raw, 'pay_type');
    const payInfo = readString(raw, 'pay_info');
    return {
      payUrl: payTypeResp.toLowerCase() === 'qrcode' ? '' : payInfo,
      qrCode: payTypeResp.toLowerCase() === 'qrcode' ? payInfo : '',
      providerRef: tradeNo,
      payload: raw,
      displayChannelType: '',
      amountSent: '',
      currencySent: '',
    };
  }

  if (!cfg.merchantKey) throw configInvalid();
  const params: Record<string, string> = {
    pid: cfg.merchantId,
    type: payType,
    out_trade_no: str(input.orderNo),
    notify_url: notifyUrl,
    return_url: returnUrl,
    name: subject,
    money: payAmount,
    clientip: str(input.clientIp),
    device: cfg.device,
  };
  params.sign = await md5HexLower(buildSignContent(params) + cfg.merchantKey);
  params.sign_type = cfg.signType;
  const endpoint = buildEndpoint(cfg.gatewayUrl, cfg.apiPath);
  const res = await postFormRaw(endpoint, params);
  if (res.status < 200 || res.status >= 300) throw requestFailed();
  const raw = parseJsonObject(normalizeResponseBody(res.text));
  if (readInt(raw, 'code') !== 1) throw responseInvalid();
  let payUrl = readString(raw, 'payurl');
  const qrCode = readString(raw, 'qrcode');
  const tradeNo = readString(raw, 'trade_no');
  const urlScheme = readString(raw, 'urlscheme');
  if (!payUrl && urlScheme) payUrl = urlScheme;
  return {
    payUrl,
    qrCode,
    providerRef: tradeNo,
    payload: raw,
    displayChannelType: '',
    amountSent: '',
    currencySent: '',
  };
}

async function buildEpayRedirect(
  cfg: EpayConfig,
  input: GatewayCreateInput,
  payType: string,
  payAmount: string,
  notifyUrl: string,
  returnUrl: string,
): Promise<GatewayCreateResult> {
  const subject = str(input.subject) || str(input.orderNo);
  if (cfg.epayVersion === 'v2') {
    if (!cfg.privateKey) throw configInvalid();
    const params: Record<string, string> = {
      pid: cfg.merchantId,
      type: payType,
      out_trade_no: str(input.orderNo),
      notify_url: notifyUrl,
      return_url: returnUrl,
      name: subject,
      money: payAmount,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const sign = await rsaSign(cfg.privateKey, buildSignContent(params), 'SHA-256').catch(() => {
      throw configInvalid();
    });
    params.sign = sign;
    params.sign_type = cfg.signType;
    const endpoint = buildEndpoint(cfg.gatewayUrl, '/api/pay/submit');
    const result = buildRedirectResult(endpoint, payType, params);
    result.payload.submit_method = 'POST';
    let origin: string;
    try {
      origin = httpOrigin(pickFirstNonEmpty(returnUrl, notifyUrl));
    } catch {
      throw configInvalid();
    }
    if (!input.paymentId) throw configInvalid();
    const token = randomNonceHex(32);
    result.payload.token = token;
    result.payUrl = `${origin}/api/v1/payments/epay-redirect?payment_id=${input.paymentId}&token=${token}`;
    return result;
  }

  if (!cfg.merchantKey) throw configInvalid();
  const params: Record<string, string> = {
    pid: cfg.merchantId,
    type: payType,
    out_trade_no: str(input.orderNo),
    notify_url: notifyUrl,
    return_url: returnUrl,
    name: subject,
    money: payAmount,
  };
  params.sign = await md5HexLower(buildSignContent(params) + cfg.merchantKey);
  params.sign_type = cfg.signType;
  const endpoint = buildEndpoint(cfg.gatewayUrl, '/submit.php');
  const result = buildRedirectResult(endpoint, payType, params);
  result.payUrl = buildRedirectQueryUrl(endpoint, params);
  return result;
}

export async function verifyEpayCallback(
  rawConfig: Record<string, any>,
  form: Record<string, string[]>,
): Promise<GatewayCallbackResult> {
  const cfg = normalizeEpayConfig(rawConfig);
  const sign = formFirst(form, 'sign');
  if (!sign) throw signatureInvalid();
  const params: Record<string, string> = {};
  for (const [k, values] of Object.entries(form)) {
    if (values && values.length) params[k] = values[0];
  }
  const content = buildSignContent(params);
  if (cfg.epayVersion === 'v2') {
    const ok = await rsaVerify(cfg.publicKey, content, sign, 'SHA-256');
    if (!ok) throw signatureInvalid();
  } else {
    if (!cfg.merchantKey) throw configInvalid();
    const expected = await md5HexLower(content + cfg.merchantKey);
    if (expected.toLowerCase() !== sign.toLowerCase()) throw signatureInvalid();
  }
  const callbackPid = formFirst(form, 'pid');
  if (!callbackPid || callbackPid !== cfg.merchantId) throw signatureInvalid();

  const tradeStatus = formFirst(form, 'trade_status');
  const status = tradeStatus === 'TRADE_SUCCESS' || tradeStatus === 'TRADE_FINISHED' ? 'success' : 'pending';
  const amountDec = parseDec(formFirst(form, 'money'));
  return {
    orderNo: formFirst(form, 'out_trade_no'),
    providerRef: formFirst(form, 'trade_no'),
    status,
    amount: amountDec ? decToString(amountDec) : '',
    currency: 'CNY',
    paidAt: null,
    payload: formToJson(form),
  };
}

export function requiresEpayPayerIPCheck(rawConfig: Record<string, any>): boolean {
  return normalizeEpayConfig(rawConfig).checkPayerIp;
}

export async function queryEpayPayerIP(
  rawConfig: Record<string, any>,
  input: { orderNo: string; providerRef: string },
): Promise<GatewayPayerIPCheckResult> {
  const cfg = normalizeEpayConfig(rawConfig);
  validateEpayConfig(cfg);
  const tradeNo = str(input.providerRef);
  const outTradeNo = str(input.orderNo);
  if (!tradeNo && !outTradeNo) throw configInvalid();

  if (cfg.epayVersion === 'v2') {
    if (!cfg.privateKey || !cfg.publicKey) throw configInvalid();
    const params: Record<string, string> = {
      pid: cfg.merchantId,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    if (tradeNo) params.trade_no = tradeNo;
    else if (outTradeNo) params.out_trade_no = outTradeNo;
    const sign = await rsaSign(cfg.privateKey, buildSignContent(params), 'SHA-256').catch(() => {
      throw configInvalid();
    });
    params.sign = sign;
    params.sign_type = cfg.signType || 'RSA';
    const endpoint = buildEndpoint(cfg.gatewayUrl, '/api/pay/query');
    const res = await postFormRaw(endpoint, params);
    if (res.status < 200 || res.status >= 300) throw requestFailed();
    const raw = parseJsonObject(normalizeResponseBody(res.text));
    if (readInt(raw, 'code') !== 0) throw responseInvalid();
    const respSign = readString(raw, 'sign');
    if (!respSign) throw signatureInvalid();
    const signParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'sign' || k === 'sign_type' || v === null || v === undefined) continue;
      if (typeof v === 'object') continue;
      const s = str(v);
      if (!s) continue;
      signParams[k] = s;
    }
    const ok = await rsaVerify(cfg.publicKey, buildSignContent(signParams), respSign, 'SHA-256');
    if (!ok) throw signatureInvalid();
    verifyQueryOwnership(cfg, { tradeNo, outTradeNo }, raw);
    const status = readInt(raw, 'status');
    return {
      paid: status === 1,
      payerIp: readString(raw, 'clientip'),
      providerRef: readString(raw, 'trade_no'),
      amount: readString(raw, 'money'),
    };
  }

  if (!cfg.merchantKey) throw configInvalid();
  const query: Record<string, string> = {
    act: 'order',
    pid: cfg.merchantId,
    key: cfg.merchantKey,
  };
  if (tradeNo) query.trade_no = tradeNo;
  else if (outTradeNo) query.out_trade_no = outTradeNo;
  const endpoint = buildEndpoint(cfg.gatewayUrl, '/api.php');
  const url = new URL(endpoint);
  for (const [k, v] of Object.entries(query)) {
    if (v) url.searchParams.set(k, v);
  }
  const res = await getRaw(url.toString());
  if (res.status < 200 || res.status >= 300) throw requestFailed();
  const raw = parseJsonObject(normalizeResponseBody(res.text));
  if (readInt(raw, 'code') !== 1) throw responseInvalid();
  verifyQueryOwnership(cfg, { tradeNo, outTradeNo }, raw);
  const status = readInt(raw, 'status');
  let clientIp = readString(raw, 'clientip');
  if (!clientIp) clientIp = readString(raw, 'ip');
  return {
    paid: status === 1,
    payerIp: clientIp,
    providerRef: readString(raw, 'trade_no'),
    amount: readString(raw, 'money'),
  };
}

function verifyQueryOwnership(cfg: EpayConfig, input: { tradeNo: string; outTradeNo: string }, raw: Record<string, any>): void {
  const rawPid = readString(raw, 'pid');
  if (rawPid && rawPid !== cfg.merchantId) throw responseInvalid();
  if (input.outTradeNo) {
    const got = readString(raw, 'out_trade_no');
    if (got && got !== input.outTradeNo) throw responseInvalid();
  }
  if (input.tradeNo) {
    const got = readString(raw, 'trade_no');
    if (got && got !== input.tradeNo) throw responseInvalid();
  }
}

export { sortedQuery };
