import { timingSafeEqual } from '../../../core/crypto';
import {
  appendQueryParams,
  configInvalid,
  decToString,
  headerValue,
  hmacSha256HexRaw,
  parseDec,
  parseJsonObject,
  parseRfc3339,
  pickFirstNonEmpty,
  postJsonRaw,
  providerNotSupported,
  randomNonceHex,
  readMap,
  readString,
  requestFailed,
  responseInvalid,
  sha256Hex,
  signatureInvalid,
  str,
  trimSlash,
  upper,
  type GatewayCallbackResult,
  type GatewayCreateInput,
  type GatewayCreateResult,
} from './common';

export interface DujiaopayConfig {
  apiBaseUrl: string;
  apiKeyId: string;
  apiSecret: string;
  webhookSecret: string;
  orderMode: string;
  chain: string;
  tokenId: string;
  allowedMethods: string;
  fiatCurrency: string;
  successUrl: string;
  cancelUrl: string;
}

const SUPPORTED_TOKEN_CHAINS: Record<string, string> = {
  'tron-trx': 'tron',
  'tron-usdt': 'tron',
  'ethereum-eth': 'ethereum',
  'ethereum-usdt': 'ethereum',
  'ethereum-usdc': 'ethereum',
  'bsc-bnb': 'bsc',
  'bsc-usdt': 'bsc',
  'bsc-usdc': 'bsc',
  'polygon-usdc': 'polygon',
  'polygon-usdt0': 'polygon',
  'base-usdc': 'base',
  'arbitrum-usdc': 'arbitrum',
  'arbitrum-usdt0': 'arbitrum',
  'plasma-usdt0': 'plasma',
  'x-layer-usdt0': 'x-layer',
  'solana-usdc': 'solana',
  'solana-usdt': 'solana',
  'aptos-usdc': 'aptos',
  'aptos-usdt': 'aptos',
};

export function resolveDujiaopayChain(tokenId: string): string {
  const id = str(tokenId).toLowerCase();
  if (SUPPORTED_TOKEN_CHAINS[id]) return SUPPORTED_TOKEN_CHAINS[id];
  const idx = id.lastIndexOf('-');
  if (idx > 0 && idx < id.length - 1) return id.slice(0, idx);
  return '';
}

export function normalizeDujiaopayConfig(raw: Record<string, any>): DujiaopayConfig {
  let orderMode = str(raw.order_mode).toLowerCase() || 'transaction';
  let chain = str(raw.chain).toLowerCase();
  let tokenId = str(raw.token_id).toLowerCase();
  let allowedMethods = str(raw.allowed_methods).toLowerCase().replace(/\s+/g, '');
  if (orderMode === 'cashier') {
    chain = '';
    tokenId = '';
  } else {
    allowedMethods = '';
  }
  if (!chain && tokenId) chain = resolveDujiaopayChain(tokenId);
  return {
    apiBaseUrl: trimSlash(str(raw.api_base_url)),
    apiKeyId: str(raw.api_key_id),
    apiSecret: str(raw.api_secret),
    webhookSecret: str(raw.webhook_secret),
    orderMode,
    chain,
    tokenId,
    allowedMethods,
    fiatCurrency: upper(raw.fiat_currency) || 'CNY',
    successUrl: str(raw.success_url),
    cancelUrl: str(raw.cancel_url),
  };
}

function allowedMethodList(cfg: DujiaopayConfig): string[] {
  if (!cfg.allowedMethods) return [];
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of cfg.allowedMethods.split(',')) {
    const tokenId = item.trim().toLowerCase();
    if (!tokenId || seen.has(tokenId)) continue;
    seen.add(tokenId);
    list.push(tokenId);
  }
  return list;
}

export function validateDujiaopayConfig(cfg: DujiaopayConfig): void {
  if (!cfg.apiBaseUrl) throw configInvalid();
  if (!cfg.apiKeyId) throw configInvalid();
  if (!cfg.apiSecret) throw configInvalid();
  if (!cfg.webhookSecret) throw configInvalid();
  if (!cfg.fiatCurrency) throw configInvalid();
  if (cfg.orderMode !== 'transaction' && cfg.orderMode !== 'cashier') throw configInvalid();
  if (cfg.orderMode === 'cashier') {
    for (const tokenId of allowedMethodList(cfg)) {
      if (!resolveDujiaopayChain(tokenId)) throw providerNotSupported();
    }
    return;
  }
  if (!cfg.tokenId) throw configInvalid();
  if (!cfg.chain) throw providerNotSupported();
}

function checkChannelTypeForMode(cfg: DujiaopayConfig, channelType: string): void {
  if (!channelType) return;
  if (cfg.orderMode === 'cashier') {
    if (channelType !== 'dujiaopay') throw providerNotSupported();
    return;
  }
  if (channelType === 'dujiaopay') throw providerNotSupported();
}

function parseConfigWithChannel(raw: Record<string, any>, channelType: string): DujiaopayConfig {
  const cfg = normalizeDujiaopayConfig(raw);
  const ct = str(channelType).toLowerCase();
  if (!cfg.tokenId && ct && ct !== 'dujiaopay') cfg.tokenId = ct;
  if (!cfg.chain && cfg.tokenId) cfg.chain = resolveDujiaopayChain(cfg.tokenId);
  validateDujiaopayConfig(cfg);
  return cfg;
}

export function validateDujiaopayChannelConfig(raw: Record<string, any>, channelType: string): void {
  const ct = str(channelType).toLowerCase();
  const cfg = parseConfigWithChannel(raw, ct);
  checkChannelTypeForMode(cfg, ct);
}

async function signHeaders(
  secret: string,
  keyId: string,
  method: string,
  path: string,
  rawQuery: string,
  body: string,
  unixTimestamp: number,
  nonce: string,
): Promise<Record<string, string>> {
  const bodyHash = await sha256Hex(body);
  const timestamp = String(unixTimestamp);
  const canonical = [
    str(method).toUpperCase(),
    path.startsWith('/') ? path : `/${path}`,
    rawQuery,
    bodyHash,
    timestamp,
    str(nonce),
  ].join('\n');
  const signature = await hmacSha256HexRaw(secret, canonical);
  return {
    'DJP-Key-ID': str(keyId),
    'DJP-Timestamp': timestamp,
    'DJP-Nonce': str(nonce),
    'DJP-Signature': signature,
  };
}

export async function createDujiaopayPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const channelType = str(input.channelType).toLowerCase();
  const cfg = parseConfigWithChannel(rawConfig, channelType);
  checkChannelTypeForMode(cfg, channelType);
  const mode = str(input.interactionMode).toLowerCase();
  if (cfg.orderMode === 'cashier' && mode === 'qr') throw configInvalid();
  if (!str(rawConfig.fiat_currency) && str(input.currency)) cfg.fiatCurrency = upper(input.currency);

  const baseSuccessUrl = pickFirstNonEmpty(input.returnUrl, cfg.successUrl, input.fallbackReturnUrl);
  const successUrl = appendQueryParams(baseSuccessUrl, input.returnUrlQuery);
  const cancelUrl = pickFirstNonEmpty(input.cancelUrl, cfg.cancelUrl);

  const metadata: Record<string, unknown> = {};
  if (input.paymentId > 0) metadata.payment_id = input.paymentId;
  if (input.orderId > 0) metadata.order_id = input.orderId;
  if (str(input.subject)) metadata.subject = str(input.subject);

  const payload: Record<string, unknown> = {
    fiat_currency: cfg.fiatCurrency,
    fiat_amount: str(input.amount),
    merchant_order_id: str(input.orderNo),
  };
  if (cfg.orderMode === 'cashier') {
    const methods = allowedMethodList(cfg);
    if (methods.length) {
      payload.allowed_methods = methods.map((tokenId) => ({ chain: resolveDujiaopayChain(tokenId), token_id: tokenId }));
    }
  } else {
    payload.chain = cfg.chain;
    payload.token_id = cfg.tokenId;
  }
  if (successUrl) payload.success_url = successUrl;
  if (cancelUrl) payload.cancel_url = cancelUrl;
  if (Object.keys(metadata).length) payload.metadata = metadata;

  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randomNonceHex(16);
  const headers = await signHeaders(cfg.apiSecret, cfg.apiKeyId, 'POST', '/v1/orders', '', body, timestamp, nonce);
  const res = await postJsonRaw(`${cfg.apiBaseUrl}/v1/orders`, body, {
    ...headers,
    'Idempotency-Key': str(input.orderNo),
  });
  if (res.status < 200 || res.status >= 300) throw requestFailed();
  const raw = parseJsonObject(res.text);
  const source = readMap(raw, 'data') ?? raw;
  const orderId = readString(source, 'order_id');
  const chain = readString(source, 'chain');
  const tokenId = readString(source, 'token_id');
  const payAddress = readString(source, 'pay_address');
  const payableAmount = readString(source, 'payable_amount');
  const checkoutUrl = readString(source, 'checkout_url');
  if (!orderId || !checkoutUrl) throw responseInvalid();

  let qrCodeUrl = checkoutUrl;
  if (mode === 'qr') qrCodeUrl = pickFirstNonEmpty(payAddress, checkoutUrl);

  const outPayload: Record<string, unknown> = { ...raw };
  const setIfNotEmpty = (key: string, value: string) => {
    const v = str(value);
    if (v) outPayload[key] = v;
  };
  setIfNotEmpty('order_id', orderId);
  setIfNotEmpty('chain', chain);
  setIfNotEmpty('token_id', tokenId);
  setIfNotEmpty('pay_address', payAddress);
  setIfNotEmpty('payable_amount', payableAmount);
  setIfNotEmpty('checkout_url', checkoutUrl);
  outPayload.fiat_currency_sent = upper(cfg.fiatCurrency);

  return {
    payUrl: checkoutUrl,
    qrCode: qrCodeUrl,
    providerRef: orderId,
    payload: outPayload,
    displayChannelType: '',
    amountSent: str(input.amount),
    currencySent: upper(cfg.fiatCurrency),
  };
}

export async function parseDujiaopayWebhook(
  rawConfig: Record<string, any>,
  headers: Record<string, string>,
  body: string,
  nowMs: number = Date.now(),
): Promise<GatewayCallbackResult> {
  const cfg = normalizeDujiaopayConfig(rawConfig);
  if (!cfg.webhookSecret) throw configInvalid();
  const timestamp = headerValue(headers, 'DJP-Webhook-Timestamp');
  const signature = headerValue(headers, 'DJP-Webhook-Signature');
  if (!timestamp || !signature) throw signatureInvalid();
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || !Number.isInteger(ts)) throw signatureInvalid();
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - ts) > 300) throw signatureInvalid();

  const expected = await hmacSha256HexRaw(cfg.webhookSecret, `${timestamp}.${body}`);
  const provided = str(signature).replace(/^sha256=/i, '').toLowerCase();
  if (!timingSafeEqual(expected, provided)) throw signatureInvalid();

  const raw = parseJsonObject(body);
  const data = readMap(raw, 'data') ?? {};
  const eventIdRaw = readString(raw, 'event_id');
  const eventType = readString(raw, 'event_type');
  const createdAt = parseRfc3339(readString(raw, 'created_at'));
  let paidAt = parseRfc3339(readString(data, 'paid_at'));
  if (!paidAt && eventType === 'order.paid') paidAt = createdAt;

  let eventId = eventIdRaw;
  if (!eventId) eventId = headerValue(headers, 'DJP-Webhook-ID');
  let status = '';
  if (eventType === 'order.paid') status = 'success';
  else if (eventType === 'order.expired') status = 'expired';
  else if (eventType === 'order.canceled') status = 'failed';

  const orderId = readString(data, 'order_id');
  const merchantOrderId = readString(data, 'merchant_order_id');
  if (status && (!eventId || !orderId || !merchantOrderId)) throw responseInvalid();
  let transactionId = readString(data, 'tx_id');
  if (!transactionId) transactionId = readString(data, 'tx_hash');

  const payload: Record<string, unknown> = { ...raw };
  if (transactionId) {
    payload.tx_id = transactionId;
    payload.tx_hash = transactionId;
  }

  const fiatAmount = readString(data, 'fiat_amount');
  let amount = '';
  if (fiatAmount) {
    const dec = parseDec(fiatAmount);
    if (!dec) throw responseInvalid();
    amount = decToString(dec);
  }
  return {
    orderNo: merchantOrderId,
    providerRef: orderId,
    status,
    amount,
    currency: upper(readString(data, 'fiat_currency')),
    paidAt,
    payload,
  };
}
