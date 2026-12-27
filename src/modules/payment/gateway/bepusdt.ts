import { md5Hex } from '../../../core/crypto';
import {
  appendQueryParams,
  configInvalid,
  formToJson,
  parseJsonObject,
  pickFirstNonEmpty,
  postJsonRaw,
  providerNotSupported,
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
} from './common';

export interface BepusdtConfig {
  gatewayUrl: string;
  authToken: string;
  tradeType: string;
  orderMode: string;
  currencies: string;
  fiat: string;
  notifyUrl: string;
  returnUrl: string;
  address: string;
}

const LEGACY_CHANNEL_TYPES: Record<string, string> = {
  usdt: 'usdt.trc20',
  'usdt-trc20': 'usdt.trc20',
  'usdc-trc20': 'usdc.trc20',
  trx: 'tron.trx',
};

export function normalizeBepusdtConfig(raw: Record<string, any>): BepusdtConfig {
  let orderMode = str(raw.order_mode).toLowerCase();
  if (!orderMode) orderMode = 'transaction';
  let tradeType = str(raw.trade_type);
  let currencies = upper(raw.currencies).replace(/\s+/g, '');
  if (orderMode === 'cashier') {
    tradeType = '';
  } else if (!tradeType) {
    tradeType = 'usdt.trc20';
  }
  if (orderMode !== 'cashier') currencies = '';
  return {
    gatewayUrl: trimSlash(str(raw.gateway_url)),
    authToken: str(raw.auth_token),
    tradeType,
    orderMode,
    currencies,
    fiat: str(raw.fiat) || 'CNY',
    notifyUrl: str(raw.notify_url),
    returnUrl: str(raw.return_url),
    address: str(raw.address),
  };
}

export function validateBepusdtConfig(cfg: BepusdtConfig, channelType = ''): void {
  if (!cfg.gatewayUrl) throw configInvalid();
  if (!cfg.authToken) throw configInvalid();
  if (!cfg.notifyUrl) throw configInvalid();
  if (!cfg.returnUrl) throw configInvalid();
  if (cfg.orderMode !== 'transaction' && cfg.orderMode !== 'cashier') throw configInvalid();
  const normalizedChannelType = str(channelType).toLowerCase();
  if (!normalizedChannelType) return;
  if (normalizedChannelType !== 'bepusdt' && !LEGACY_CHANNEL_TYPES[normalizedChannelType]) {
    throw providerNotSupported();
  }
  if (cfg.orderMode === 'cashier') {
    if (normalizedChannelType !== 'bepusdt') throw providerNotSupported();
    return;
  }
  if (normalizedChannelType === 'bepusdt') {
    if (!cfg.tradeType) throw configInvalid();
  }
}

function isEmptySignValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.trim() === '';
  return false;
}

export function signBepusdt(params: Record<string, unknown>, authToken: string): string {
  const keys = Object.keys(params)
    .filter((k) => k !== 'signature' && !isEmptySignValue(params[k]))
    .sort();
  const content = keys.map((k) => `${k}=${String(params[k])}`).join('&') + authToken;
  return md5Hex(content);
}

function toFloat(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function goFloatString(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (Number.isInteger(v)) return String(v);
  return String(v);
}

function toPaymentStatus(status: number): string {
  if (status === 2) return 'success';
  if (status === 3) return 'expired';
  return 'pending';
}

function resolveBepusdtTradeLabels(tradeType: string): { chain: string; tokenId: string } {
  const normalized = str(tradeType).toLowerCase();
  const parts = normalized.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { chain: '', tokenId: '' };
  const normalizeNetwork = (network: string): string => {
    if (network === 'trc20') return 'tron';
    if (network === 'erc20' || network === 'eth') return 'ethereum';
    if (network === 'bep20') return 'bsc';
    return network;
  };
  if (parts[0] === 'usdt' || parts[0] === 'usdc') {
    const network = normalizeNetwork(parts[1]);
    return { chain: network, tokenId: `${network}-${parts[0]}` };
  }
  const network = normalizeNetwork(parts[0]);
  return { chain: network, tokenId: `${network}-${parts[1]}` };
}

export async function createBepusdtPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizeBepusdtConfig(rawConfig);
  validateBepusdtConfig(cfg);
  const channelType = str(input.channelType).toLowerCase();
  if (cfg.orderMode === 'cashier') {
    if (channelType && channelType !== 'bepusdt') throw providerNotSupported();
  } else if (channelType) {
    if (channelType === 'bepusdt') {
      if (!cfg.tradeType) throw configInvalid();
    } else if (!LEGACY_CHANNEL_TYPES[channelType]) {
      throw providerNotSupported();
    }
  }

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
  const amountFloat = Number(str(input.amount));
  if (!Number.isFinite(amountFloat)) throw configInvalid();

  const mode = str(input.interactionMode).toLowerCase();
  let result: {
    tradeId: string;
    orderId: string;
    amount: string;
    actualAmount: string;
    token: string;
    paymentUrl: string;
    raw: Record<string, any>;
  };

  if (cfg.orderMode === 'cashier') {
    if (mode === 'qr') throw configInvalid();
    const params: Record<string, unknown> = {
      order_id: str(input.orderNo),
      amount: amountFloat,
      notify_url: notifyUrl,
      redirect_url: returnUrl,
      fiat: cfg.fiat,
    };
    if (str(input.subject)) params.name = str(input.subject);
    if (cfg.currencies) params.currencies = cfg.currencies;
    params.signature = signBepusdt(params, cfg.authToken);
    const res = await postJsonRaw(`${cfg.gatewayUrl}/api/v1/order/create-order`, params);
    if (res.status < 200 || res.status >= 300) throw requestFailed();
    const raw = parseJsonObject(res.text);
    if (readInt(raw, 'status_code') !== 200) throw responseInvalid();
    const data = readMap(raw, 'data') ?? {};
    result = {
      tradeId: readString(data, 'trade_id'),
      orderId: readString(data, 'order_id'),
      amount: readString(data, 'amount'),
      actualAmount: '',
      token: '',
      paymentUrl: readString(data, 'payment_url'),
      raw,
    };
  } else {
    const params: Record<string, unknown> = {
      order_id: str(input.orderNo),
      amount: amountFloat,
      notify_url: notifyUrl,
      redirect_url: returnUrl,
      trade_type: cfg.tradeType,
      fiat: cfg.fiat,
    };
    if (str(input.subject)) params.name = str(input.subject);
    if (cfg.address) params.address = cfg.address;
    params.signature = signBepusdt(params, cfg.authToken);
    const res = await postJsonRaw(`${cfg.gatewayUrl}/api/v1/order/create-transaction`, params);
    if (res.status < 200 || res.status >= 300) throw requestFailed();
    const raw = parseJsonObject(res.text);
    if (readInt(raw, 'status_code') !== 200) throw responseInvalid();
    const data = readMap(raw, 'data') ?? {};
    result = {
      tradeId: readString(data, 'trade_id'),
      orderId: readString(data, 'order_id'),
      amount: readString(data, 'amount'),
      actualAmount: readString(data, 'actual_amount'),
      token: readString(data, 'token'),
      paymentUrl: readString(data, 'payment_url'),
      raw,
    };
  }

  let redirectUrl = str(result.paymentUrl);
  let qrCodeUrl = redirectUrl;
  if (mode === 'qr') {
    qrCodeUrl = str(result.token);
    redirectUrl = '';
    if (!qrCodeUrl) throw responseInvalid();
  } else if (mode !== '' && mode !== 'redirect') {
    throw configInvalid();
  }

  const payload: Record<string, unknown> = { ...result.raw };
  const data = readMap(payload, 'data');
  const dataObj: Record<string, unknown> = data ? { ...data } : {};
  const setIfNotEmpty = (key: string, value: string) => {
    const v = str(value);
    if (v) dataObj[key] = v;
  };
  setIfNotEmpty('order_mode', cfg.orderMode);
  setIfNotEmpty('trade_type', cfg.tradeType);
  setIfNotEmpty('token', result.token);
  setIfNotEmpty('actual_amount', result.actualAmount);
  setIfNotEmpty('payment_url', result.paymentUrl);
  const labels = resolveBepusdtTradeLabels(cfg.tradeType);
  setIfNotEmpty('chain', labels.chain);
  setIfNotEmpty('token_id', labels.tokenId);
  payload.data = dataObj;

  return {
    payUrl: redirectUrl,
    qrCode: qrCodeUrl,
    providerRef: result.tradeId,
    payload,
    displayChannelType: cfg.orderMode === 'cashier' ? '' : cfg.tradeType,
    amountSent: '',
    currencySent: '',
  };
}

export async function verifyBepusdtCallback(
  rawConfig: Record<string, any>,
  body: string,
): Promise<GatewayCallbackResult> {
  const cfg = normalizeBepusdtConfig(rawConfig);
  const raw = parseJsonObject(body);
  const status = readInt(raw, 'status');
  if (status !== 2) throw responseInvalid();
  const tradeId = readString(raw, 'trade_id');
  const orderId = readString(raw, 'order_id');
  const amount = toFloat(raw.amount);
  const actualAmount = toFloat(raw.actual_amount);
  const token = readString(raw, 'token');
  const blockTx = readString(raw, 'block_transaction_id');
  const signature = readString(raw, 'signature');
  if (!cfg.authToken) throw configInvalid();
  const params: Record<string, unknown> = {
    trade_id: tradeId,
    order_id: orderId,
    amount,
    actual_amount: actualAmount,
    token,
    block_transaction_id: blockTx,
    status,
  };
  const expected = signBepusdt(params, cfg.authToken);
  if (expected.toLowerCase() !== signature.toLowerCase()) throw signatureInvalid();

  const payload: Record<string, unknown> = {
    trade_id: tradeId,
    order_id: orderId,
    amount: raw.amount,
    actual_amount: raw.actual_amount,
    token,
    block_transaction_id: blockTx,
    signature,
    status,
  };
  return {
    orderNo: orderId,
    providerRef: tradeId,
    status: toPaymentStatus(status),
    amount: amount > 0 ? goFloatString(amount) : '',
    currency: upper(cfg.fiat) || 'CNY',
    paidAt: null,
    payload,
  };
}

export { formToJson };
