import {
  appendQueryParams,
  configInvalid,
  hmacSha256HexRaw,
  parseJsonObject,
  pickFirstNonEmpty,
  postJsonRaw,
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

export interface EpusdtConfig {
  gatewayUrl: string;
  pid: string;
  secretKey: string;
  orderMode: string;
  token: string;
  network: string;
  currency: string;
  notifyUrl: string;
  returnUrl: string;
  paymentType: string;
}

export function normalizeEpusdtConfig(raw: Record<string, any>): EpusdtConfig {
  let orderMode = str(raw.order_mode).toLowerCase();
  if (!orderMode) orderMode = 'transaction';
  let token = str(raw.token).toLowerCase();
  let network = str(raw.network).toLowerCase();
  let paymentType = str(raw.payment_type);
  if (orderMode === 'cashier') {
    token = '';
    network = '';
    paymentType = '';
  }
  return {
    gatewayUrl: trimSlash(str(raw.gateway_url)),
    pid: str(raw.pid),
    secretKey: str(raw.secret_key),
    orderMode,
    token,
    network,
    currency: str(raw.currency).toLowerCase() || 'cny',
    notifyUrl: str(raw.notify_url),
    returnUrl: str(raw.return_url),
    paymentType,
  };
}

export function validateEpusdtConfig(cfg: EpusdtConfig): void {
  if (!cfg.gatewayUrl) throw configInvalid();
  if (!cfg.pid) throw configInvalid();
  if (!cfg.secretKey) throw configInvalid();
  if (!cfg.notifyUrl) throw configInvalid();
  if (!cfg.returnUrl) throw configInvalid();
  if (cfg.orderMode !== 'transaction' && cfg.orderMode !== 'cashier') throw configInvalid();
  if (cfg.orderMode === 'transaction') {
    if (!cfg.token) throw configInvalid();
    if (!cfg.network) throw configInvalid();
  }
}

function isEmptySignValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.trim() === '';
  return false;
}

function formatSignValue(v: unknown): string {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return '0';
    return Number.isInteger(v) ? String(v) : String(v);
  }
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'bigint') return v.toString();
  return String(v ?? '');
}

export async function signEpusdt(params: Record<string, unknown>, secretKey: string): Promise<string> {
  const keys = Object.keys(params)
    .filter((k) => k !== 'signature' && !isEmptySignValue(params[k]))
    .sort();
  const content = keys.map((k) => `${k}=${formatSignValue(params[k])}`).join('&');
  return hmacSha256HexRaw(secretKey, content);
}

function toFloat(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function toPaymentStatus(status: number): string {
  if (status === 2) return 'success';
  if (status === 3) return 'expired';
  return 'pending';
}

export async function createEpusdtPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizeEpusdtConfig(rawConfig);
  validateEpusdtConfig(cfg);
  const orderNo = str(input.orderNo);
  const amountStr = str(input.amount);
  if (!orderNo || !amountStr) throw configInvalid();
  if (orderNo.length > 32) throw configInvalid();
  const amount = Number(amountStr);
  if (!Number.isFinite(amount)) throw configInvalid();
  if (amount <= 0.01) throw configInvalid();

  const notifyUrl = pickFirstNonEmpty(
    input.notifyUrl,
    cfg.notifyUrl,
    input.siteUrl ? `${trimSlash(input.siteUrl)}/api/v1/payments/callback` : '',
  );
  const baseReturnUrl = pickFirstNonEmpty(
    input.returnUrl,
    cfg.returnUrl,
    input.fallbackReturnUrl,
    input.siteUrl ? `${trimSlash(input.siteUrl)}/pay` : '',
  );
  const returnUrl = appendQueryParams(baseReturnUrl, input.returnUrlQuery);

  const params: Record<string, unknown> = {
    pid: cfg.pid,
    order_id: orderNo,
    currency: cfg.currency,
    amount,
    notify_url: notifyUrl,
    redirect_url: returnUrl,
  };
  if (cfg.orderMode !== 'cashier') {
    params.token = cfg.token;
    params.network = cfg.network;
  }
  if (str(input.subject)) params.name = str(input.subject);
  if (cfg.paymentType) params.payment_type = cfg.paymentType;
  params.signature = await signEpusdt(params, cfg.secretKey);

  const res = await postJsonRaw(`${cfg.gatewayUrl}/payments/gmpay/v1/order/create-transaction`, params);
  if (res.status < 200 || res.status >= 300) throw requestFailed();
  const raw = parseJsonObject(res.text);
  let tradeId = readString(raw, 'trade_id');
  if (!tradeId) {
    const data = readMap(raw, 'data');
    tradeId = readString(data, 'trade_id') || readString(data, 'id');
  }
  if (!tradeId) throw responseInvalid();
  const paymentUrl = `${cfg.gatewayUrl}/pay/checkout-counter/${tradeId}`;
  const displayChannelType = cfg.orderMode === 'cashier' ? '' : `${cfg.token}.${cfg.network}`;
  return {
    payUrl: paymentUrl,
    qrCode: paymentUrl,
    providerRef: tradeId,
    payload: raw,
    displayChannelType,
    amountSent: '',
    currencySent: '',
  };
}

export async function verifyEpusdtCallback(
  rawConfig: Record<string, any>,
  body: string,
): Promise<GatewayCallbackResult> {
  const cfg = normalizeEpusdtConfig(rawConfig);
  const raw = parseJsonObject(body);
  const status = readInt(raw, 'status');
  if (status !== 2) throw responseInvalid();
  const pid = readString(raw, 'pid');
  const tradeId = readString(raw, 'trade_id');
  const orderId = readString(raw, 'order_id');
  const amount = toFloat(raw.amount);
  const actualAmount = toFloat(raw.actual_amount);
  const receiveAddress = readString(raw, 'receive_address');
  const token = readString(raw, 'token');
  const blockTx = readString(raw, 'block_transaction_id');
  const signature = readString(raw, 'signature');
  if (!cfg.secretKey) throw configInvalid();
  const params: Record<string, unknown> = {
    pid,
    trade_id: tradeId,
    order_id: orderId,
    amount,
    actual_amount: actualAmount,
    receive_address: receiveAddress,
    token,
    block_transaction_id: blockTx,
    status,
  };
  const expected = await signEpusdt(params, cfg.secretKey);
  if (expected.toLowerCase() !== signature.toLowerCase()) throw signatureInvalid();

  const payload: Record<string, unknown> = {
    pid,
    trade_id: tradeId,
    order_id: orderId,
    amount: raw.amount,
    actual_amount: raw.actual_amount,
    receive_address: receiveAddress,
    token,
    block_transaction_id: blockTx,
    status,
    signature,
  };
  return {
    orderNo: orderId,
    providerRef: tradeId,
    status: toPaymentStatus(status),
    amount: amount > 0 ? String(amount) : '',
    currency: upper(cfg.currency),
    paidAt: null,
    payload,
  };
}
