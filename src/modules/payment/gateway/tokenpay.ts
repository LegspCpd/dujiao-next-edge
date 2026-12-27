import { md5Hex } from '../../../core/crypto';
import {
  appendQueryParams,
  configInvalid,
  decToString,
  parseDec,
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

export interface TokenpayConfig {
  gatewayUrl: string;
  notifySecret: string;
  currency: string;
  notifyUrl: string;
  redirectUrl: string;
  baseCurrency: string;
}

export function normalizeTokenpayConfig(raw: Record<string, any>): TokenpayConfig {
  return {
    gatewayUrl: trimSlash(str(raw.gateway_url)),
    notifySecret: str(raw.notify_secret),
    currency: str(raw.currency),
    notifyUrl: str(raw.notify_url),
    redirectUrl: str(raw.redirect_url),
    baseCurrency: upper(raw.base_currency) || 'CNY',
  };
}

export function validateTokenpayConfig(cfg: TokenpayConfig): void {
  if (!cfg.gatewayUrl) throw configInvalid();
  if (!cfg.notifySecret) throw configInvalid();
  if (!cfg.currency) throw configInvalid();
}

function isEmptySignValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.trim() === '';
  return false;
}

function normalizeSignValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return '0';
    return Number.isInteger(v) ? String(v) : String(v);
  }
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  try {
    return JSON.stringify(v).trim();
  } catch {
    return String(v);
  }
}

export function signTokenpayPayload(payload: Record<string, unknown>, notifySecret: string): string {
  const keys = Object.keys(payload)
    .filter((k) => k.trim().toLowerCase() !== 'signature' && !isEmptySignValue(payload[k]))
    .sort();
  const parts = keys.map((k) => `${k}=${normalizeSignValue(payload[k])}`);
  const signText = parts.join('&') + str(notifySecret);
  return md5Hex(signText);
}

export async function createTokenpayPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizeTokenpayConfig(rawConfig);
  validateTokenpayConfig(cfg);
  const outOrderId = str(input.orderNo);
  const orderUserKey = str(input.orderUserKey);
  const actualAmount = str(input.amount);
  if (!outOrderId || !orderUserKey || !actualAmount) throw configInvalid();

  const notifyUrl = pickFirstNonEmpty(
    input.notifyUrl,
    cfg.notifyUrl,
    input.siteUrl ? `${trimSlash(input.siteUrl)}/api/v1/payments/callback` : '',
  );
  const baseRedirectUrl = pickFirstNonEmpty(
    input.returnUrl,
    cfg.redirectUrl,
    input.fallbackReturnUrl,
    input.siteUrl ? `${trimSlash(input.siteUrl)}/pay` : '',
  );
  const redirectUrl = appendQueryParams(baseRedirectUrl, input.returnUrlQuery);

  const payload: Record<string, unknown> = {
    OutOrderId: outOrderId,
    OrderUserKey: orderUserKey,
    ActualAmount: actualAmount,
    Currency: cfg.currency,
  };
  if (notifyUrl) payload.NotifyUrl = notifyUrl;
  if (redirectUrl) payload.RedirectUrl = redirectUrl;
  payload.Signature = signTokenpayPayload(payload, cfg.notifySecret);

  const res = await postJsonRaw(`${cfg.gatewayUrl}/CreateOrder`, payload);
  if (res.status < 200 || res.status >= 300) throw requestFailed();
  const raw = parseJsonObject(res.text);
  if (raw.success !== true) throw responseInvalid();
  const dataStr = typeof raw.data === 'string' ? raw.data.trim() : '';
  const info = readMap(raw, 'info') ?? {};
  let payUrl = dataStr;
  if (!payUrl) payUrl = readString(info, 'PaymentUrl');
  const tokenOrderId = readString(info, 'Id');
  const qrCodeBase64 = readString(info, 'QrCodeBase64');
  const qrCodeLink = readString(info, 'QrCodeLink');
  return {
    payUrl,
    qrCode: qrCodeLink || qrCodeBase64,
    providerRef: tokenOrderId,
    payload: raw,
    displayChannelType: '',
    amountSent: '',
    currencySent: '',
  };
}

function pickString(data: Record<string, any>, keys: string[]): string {
  for (const key of keys) {
    if (key in data) {
      const val = data[key];
      if (val === null || val === undefined) continue;
      if (typeof val === 'string') return val.trim();
      if (typeof val === 'number' || typeof val === 'bigint' || typeof val === 'boolean') return String(val).trim();
      return str(val);
    }
  }
  return '';
}

function pickInt(data: Record<string, any>, keys: string[]): number {
  for (const key of keys) {
    if (!(key in data)) continue;
    const val = data[key];
    if (val === null || val === undefined) continue;
    if (typeof val === 'number') return Math.trunc(val);
    if (typeof val === 'string') {
      const n = Number(val.trim());
      if (Number.isFinite(n)) return Math.trunc(n);
    }
  }
  return 0;
}

function parsePaidAt(raw: string): string | null {
  const text = str(raw);
  if (!text) return null;
  const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function toPaymentStatus(status: number): string {
  if (status === 1) return 'success';
  if (status === 2) return 'expired';
  return 'pending';
}

export async function verifyTokenpayCallback(
  rawConfig: Record<string, any>,
  body: string,
): Promise<GatewayCallbackResult> {
  const cfg = normalizeTokenpayConfig(rawConfig);
  const raw = parseJsonObject(body);
  const signature = pickString(raw, ['Signature', 'signature']);
  const tokenOrderId = pickString(raw, ['Id', 'id']);
  const outOrderId = pickString(raw, ['OutOrderId', 'out_order_id']);
  const orderUserKey = pickString(raw, ['OrderUserKey', 'order_user_key']);
  const status = pickInt(raw, ['Status', 'status']);
  const actualAmount = pickString(raw, ['ActualAmount', 'actual_amount']);
  const amount = pickString(raw, ['Amount', 'amount']);
  const baseCurrency = upper(pickString(raw, ['BaseCurrency', 'base_currency']));
  const currency = pickString(raw, ['Currency', 'currency']);
  const payTime = pickString(raw, ['PayTime', 'pay_time']);
  const passThroughInfo = pickString(raw, ['PassThroughInfo', 'pass_through_info']);

  if (!cfg.notifySecret) throw configInvalid();
  const expected = signTokenpayPayload(raw, cfg.notifySecret);
  if (expected.toLowerCase() !== signature.toLowerCase()) throw signatureInvalid();

  const amountDec = parseDec(actualAmount);
  const payload: Record<string, unknown> = {
    Raw: raw,
    Signature: signature,
    TokenOrderID: tokenOrderId,
    OutOrderID: outOrderId,
    OrderUserKey: orderUserKey,
    Status: status,
    ActualAmount: actualAmount,
    Amount: amount,
    BaseCurrency: baseCurrency,
    Currency: currency,
    PayTime: payTime,
    PassThroughInfo: passThroughInfo,
  };
  return {
    orderNo: outOrderId,
    providerRef: tokenOrderId,
    status: toPaymentStatus(status),
    amount: amountDec ? decToString(amountDec) : '',
    currency: baseCurrency || upper(cfg.baseCurrency),
    paidAt: parsePaidAt(payTime),
    payload,
  };
}
