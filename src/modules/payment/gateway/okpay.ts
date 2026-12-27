import {
  appendQueryParams,
  configInvalid,
  decIsPositive,
  decMul,
  decRound,
  decToFixed,
  decToString,
  hmacSha256HexRaw,
  parseDec,
  parseJsonObject,
  pickFirstNonEmpty,
  postFormRaw,
  providerNotSupported,
  randomNonceHex,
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
} from './common';

export interface OkpayConfig {
  gatewayUrl: string;
  merchantId: string;
  merchantToken: string;
  returnUrl: string;
  callbackUrl: string;
  displayName: string;
  exchangeRate: string;
  coin: string;
  status: string;
}

const DEFAULT_GATEWAY_URL = 'https://api.okaypay.me/shop';

export function normalizeOkpayConfig(raw: Record<string, any>): OkpayConfig {
  return {
    gatewayUrl: trimSlash(str(raw.gateway_url)) || DEFAULT_GATEWAY_URL,
    merchantId: str(raw.merchant_id),
    merchantToken: str(raw.merchant_token),
    returnUrl: str(raw.return_url),
    callbackUrl: str(raw.callback_url),
    displayName: str(raw.display_name),
    exchangeRate: str(raw.exchange_rate) || '1',
    coin: upper(raw.coin),
    status: str(raw.status),
  };
}

export function resolveOkpayCoin(channelType: string): string {
  const t = str(channelType).toLowerCase();
  if (t === 'usdt') return 'USDT';
  if (t === 'trx') return 'TRX';
  return '';
}

export function isSupportedOkpayChannelType(channelType: string): boolean {
  const t = str(channelType).toLowerCase();
  return t === 'usdt' || t === 'trx';
}

function isSupportedCoin(coin: string): boolean {
  const c = upper(coin);
  return c === 'USDT' || c === 'TRX';
}

export function validateOkpayConfig(cfg: OkpayConfig, channelType = ''): void {
  if (channelType && !isSupportedOkpayChannelType(channelType)) throw providerNotSupported();
  if (!cfg.merchantId) throw configInvalid();
  if (!cfg.merchantToken) throw configInvalid();
  if (!cfg.returnUrl) throw configInvalid();
  if (!cfg.callbackUrl) throw configInvalid();
  if (!cfg.gatewayUrl) throw configInvalid();
  const rate = parseDec(cfg.exchangeRate);
  if (!rate || !decIsPositive(rate)) throw configInvalid();
  if (cfg.coin && !isSupportedCoin(cfg.coin)) throw configInvalid();
}

function parseExchangeRate(raw: string): { int: bigint; scale: number } {
  const trimmed = str(raw) || '1';
  const rate = parseDec(trimmed);
  if (!rate || !decIsPositive(rate)) throw configInvalid();
  return rate;
}

function convertAmountByRate(baseAmount: string, exchangeRate: string): string {
  const amount = parseDec(baseAmount);
  if (!amount) throw configInvalid();
  const rate = parseExchangeRate(exchangeRate);
  return decToFixed(decRound(decMul(amount, rate), 8), 8);
}

async function buildSignature(pairs: Array<{ key: string; value: string }>, merchantToken: string): Promise<string> {
  const filtered = pairs
    .map((p) => ({ key: str(p.key), value: str(p.value) }))
    .filter((p) => p.key !== '' && p.value !== '')
    .map((p) => `${p.key}=${p.value}`);
  const base = filtered.join('&');
  const sig = await hmacSha256HexRaw(str(merchantToken), base);
  return sig.toUpperCase();
}

async function signOkpayPayload(
  payload: Record<string, string>,
  merchantId: string,
  merchantToken: string,
): Promise<Record<string, string>> {
  const values: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(payload)) {
    values.push({ key: str(k), value: str(v) });
  }
  values.push({ key: 'id', value: str(merchantId) });
  values.push({ key: 'timestamp', value: String(Math.floor(Date.now() / 1000)) });
  values.push({ key: 'nonce', value: randomNonceHex(16) });
  values.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const sign = await buildSignature(values, merchantToken);
  const result: Record<string, string> = {};
  for (const item of values) {
    if (!item.key || !item.value) continue;
    result[item.key] = item.value;
  }
  result.sign = sign;
  return result;
}

export async function createOkpayPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizeOkpayConfig(rawConfig);
  const channelType = str(input.channelType);
  if (channelType && !isSupportedOkpayChannelType(channelType)) throw providerNotSupported();
  if (!cfg.coin && channelType) cfg.coin = resolveOkpayCoin(channelType);
  validateOkpayConfig(cfg, channelType);

  const coin = upper(cfg.coin);
  if (!isSupportedCoin(coin)) throw configInvalid();
  const baseReturnUrl = pickFirstNonEmpty(
    input.returnUrl,
    cfg.returnUrl,
    input.fallbackReturnUrl,
    input.siteUrl ? `${trimSlash(input.siteUrl)}/pay` : '',
  );
  const returnUrl = appendQueryParams(baseReturnUrl, input.returnUrlQuery);
  const callbackUrl = pickFirstNonEmpty(
    cfg.callbackUrl,
    input.notifyUrl,
    input.siteUrl ? `${trimSlash(input.siteUrl)}/api/v1/payments/callback` : '',
  );
  if (!returnUrl || !callbackUrl) throw configInvalid();

  const originalAmount = str(input.amount);
  const originalCurrency = str(input.currency);
  const convertedAmount = convertAmountByRate(originalAmount, cfg.exchangeRate);

  const payload: Record<string, string> = {
    unique_id: str(input.orderNo),
    amount: convertedAmount,
    return_url: returnUrl,
    callback_url: callbackUrl,
    coin,
  };
  const name = str(input.subject) || cfg.displayName;
  if (name) payload.name = name;
  if (cfg.status) payload.status = cfg.status;

  const signed = await signOkpayPayload(payload, cfg.merchantId, cfg.merchantToken);
  const res = await postFormRaw(`${cfg.gatewayUrl}/payLink`, signed);
  if (res.status < 200 || res.status >= 300) throw requestFailed();
  const raw = parseJsonObject(res.text);
  let data = readMap(raw, 'data');
  if (!data && Array.isArray(raw.data) && raw.data.length && raw.data[0] && typeof raw.data[0] === 'object') {
    data = raw.data[0] as Record<string, any>;
  }
  const orderId = readString(data, 'order_id');
  const payUrl = readString(data, 'pay_url');
  if (!orderId || !payUrl) throw responseInvalid();

  let amountSent = originalAmount;
  let currencySent = upper(originalCurrency);
  if (coin) currencySent = coin;
  let converted = false;
  const rateStr = str(cfg.exchangeRate);
  if (rateStr && rateStr !== '1' && rateStr !== '1.0') {
    try {
      amountSent = convertAmountByRate(originalAmount, cfg.exchangeRate);
      converted = true;
    } catch {
      converted = false;
    }
  }
  const outPayload: Record<string, unknown> = { ...raw };
  if (converted) {
    outPayload.exchange_rate = rateStr;
    outPayload.original_amount = originalAmount;
    outPayload.original_currency = originalCurrency;
  }
  return {
    payUrl,
    qrCode: payUrl,
    providerRef: orderId,
    payload: outPayload,
    displayChannelType: '',
    amountSent,
    currencySent,
  };
}

interface OrderedPair {
  key: string;
  value: string;
}

function scalarToString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return str(v);
}

function flattenJson(value: unknown, prefix: string, out: OrderedPair[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const key = `${prefix}[${index}]`;
      if (item && typeof item === 'object') flattenJson(item, key, out);
      else out.push({ key, value: scalarToString(item) });
    });
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object') flattenJson(v, key, out);
      else out.push({ key: key.trim(), value: scalarToString(v) });
    }
    return;
  }
  out.push({ key: prefix.trim(), value: scalarToString(value) });
}

export async function verifyOkpayCallback(
  rawConfig: Record<string, any>,
  body: string,
): Promise<GatewayCallbackResult> {
  const cfg = normalizeOkpayConfig(rawConfig);
  const trimmed = str(body);
  if (!trimmed.startsWith('{')) throw responseInvalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw responseInvalid();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw responseInvalid();
  const pairs: OrderedPair[] = [];
  flattenJson(parsed, '', pairs);
  if (!pairs.length) throw responseInvalid();
  const raw: Record<string, string> = {};
  for (const p of pairs) raw[p.key] = p.value;

  const sign = str(raw.sign);
  if (!sign) throw responseInvalid();
  const merchantId = str(raw.id);
  if (cfg.merchantId && merchantId !== cfg.merchantId) throw signatureInvalid();
  if (!cfg.merchantToken) throw configInvalid();

  const signPairs = pairs
    .filter((p) => str(p.key).toLowerCase() !== 'sign')
    .map((p) => ({ key: str(p.key), value: str(p.value) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const expected = await buildSignature(signPairs, cfg.merchantToken);
  if (expected.toLowerCase() !== sign.toLowerCase()) throw signatureInvalid();

  const code = str(raw.code);
  const requestStatus = str(raw.status);
  const orderId = str(raw['data.order_id']);
  const uniqueId = str(raw['data.unique_id']);
  const payUserId = str(raw['data.pay_user_id']);
  const amountStr = str(raw['data.amount']);
  const coin = upper(raw['data.coin']);
  const paymentStatus = str(raw['data.status']);
  const type = str(raw['data.type']);

  let status: string;
  if (requestStatus.toLowerCase() !== 'success') status = 'failed';
  else if (paymentStatus === '1') status = 'success';
  else if (paymentStatus === '2') status = 'failed';
  else status = 'pending';

  const amountDec = parseDec(amountStr);
  const payload: Record<string, unknown> = {
    RawPairs: pairs.map((p) => ({ Key: p.key, Value: p.value })),
    Raw: raw,
    MerchantID: merchantId,
    Code: code,
    RequestStatus: requestStatus,
    Sign: sign,
    OrderID: orderId,
    UniqueID: uniqueId,
    PayUserID: payUserId,
    Amount: amountStr,
    Coin: coin,
    PaymentStatus: paymentStatus,
    Type: type,
  };
  return {
    orderNo: uniqueId,
    providerRef: orderId,
    status,
    amount: amountDec ? decToString(amountDec) : '',
    currency: coin || upper(cfg.coin),
    paidAt: null,
    payload,
  };
}
