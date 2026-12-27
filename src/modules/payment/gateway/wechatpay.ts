import { base64Decode, base64Encode, bytesToHex, utf8 } from '../../../core/crypto';
import { ApiError } from '../../../core/http';
import {
  aesGcmDecrypt,
  configInvalid,
  convertWithExchangeConfig,
  decIsPositive,
  decMul,
  decRound,
  decToFixed,
  headerValue,
  httpRequest,
  importRsaPrivateKey,
  importRsaPublicKey,
  isValidHttpUrl,
  normalizeClientIp,
  parseDec,
  parseJsonObject,
  parseRfc3339,
  pickFirstNonEmpty,
  readInt,
  readMap,
  readString,
  requestFailed,
  responseInvalid,
  rsaSign,
  rsaVerify,
  signatureInvalid,
  str,
  trimSlash,
  upper,
  type GatewayCallbackResult,
  type GatewayCreateInput,
  type GatewayCreateResult,
  type GatewayQueryResult,
} from './common';

export interface WechatpayConfig {
  appid: string;
  mchid: string;
  merchantSerialNo: string;
  merchantPrivateKey: string;
  apiV3Key: string;
  verificationMode: string;
  wechatpayPublicKeyId: string;
  wechatpayPublicKey: string;
  notifyUrl: string;
  h5RedirectUrl: string;
  h5Type: string;
  h5WapUrl: string;
  h5WapName: string;
  baseUrl: string;
  targetCurrency: string;
  exchangeRate: string;
}

const DEFAULT_BASE_URL = 'https://api.mch.weixin.qq.com';
const WEBHOOK_TOLERANCE_SECONDS = 300;

export function normalizeWechatpayConfig(raw: Record<string, any>): WechatpayConfig {
  return {
    appid: str(raw.appid),
    mchid: str(raw.mchid),
    merchantSerialNo: str(raw.merchant_serial_no),
    merchantPrivateKey: str(raw.merchant_private_key),
    apiV3Key: str(raw.api_v3_key),
    verificationMode: str(raw.verification_mode).toLowerCase() || 'platform_certificate',
    wechatpayPublicKeyId: str(raw.wechatpay_public_key_id),
    wechatpayPublicKey: str(raw.wechatpay_public_key),
    notifyUrl: str(raw.notify_url),
    h5RedirectUrl: str(raw.h5_redirect_url),
    h5Type: upper(raw.h5_type) || 'WAP',
    h5WapUrl: str(raw.h5_wap_url),
    h5WapName: str(raw.h5_wap_name),
    baseUrl: trimSlash(str(raw.base_url)) || DEFAULT_BASE_URL,
    targetCurrency: upper(raw.target_currency),
    exchangeRate: str(raw.exchange_rate),
  };
}

function validateVerificationConfig(cfg: WechatpayConfig): void {
  switch (cfg.verificationMode) {
    case 'platform_certificate':
      return;
    case 'wechatpay_public_key':
    case 'combined':
      if (!cfg.wechatpayPublicKeyId) throw configInvalid();
      if (!cfg.wechatpayPublicKey) throw configInvalid();
      return;
    default:
      throw configInvalid();
  }
}

async function validateBaseConfig(cfg: WechatpayConfig): Promise<void> {
  if (!cfg.appid) throw configInvalid();
  if (!cfg.mchid) throw configInvalid();
  if (!cfg.merchantSerialNo) throw configInvalid();
  if (!cfg.merchantPrivateKey) throw configInvalid();
  if (!cfg.apiV3Key) throw configInvalid();
  if (cfg.apiV3Key.length !== 32) throw configInvalid();
  if (!cfg.notifyUrl) throw configInvalid();
  if (!isValidHttpUrl(cfg.notifyUrl)) throw configInvalid();
  if (!isValidHttpUrl(cfg.baseUrl)) throw configInvalid();
  try {
    await importRsaPrivateKey(cfg.merchantPrivateKey, 'SHA-256');
  } catch {
    throw configInvalid();
  }
  validateVerificationConfig(cfg);
  if (cfg.verificationMode !== 'platform_certificate') {
    try {
      await importRsaPublicKey(cfg.wechatpayPublicKey, 'SHA-256');
    } catch {
      throw configInvalid();
    }
  }
}

export async function validateWechatpayConfig(cfg: WechatpayConfig, interactionMode = 'qr'): Promise<void> {
  await validateBaseConfig(cfg);
  if (cfg.h5RedirectUrl && !isValidHttpUrl(cfg.h5RedirectUrl)) throw configInvalid();
  if (cfg.h5WapUrl && !isValidHttpUrl(cfg.h5WapUrl)) throw configInvalid();
  const mode = str(interactionMode).toLowerCase() || 'qr';
  if (mode !== 'qr' && mode !== 'redirect') throw configInvalid();
  if (mode === 'redirect' && !cfg.h5RedirectUrl) throw configInvalid();
  if (cfg.h5Type && !['WAP', 'IOS', 'ANDROID'].includes(cfg.h5Type)) throw configInvalid();
}

function convertAmountToFen(amount: string): number {
  const dec = parseDec(amount);
  if (!dec) throw configInvalid();
  if (!decIsPositive(dec)) throw configInvalid();
  const fen = decRound(decMul(dec, { int: 100n, scale: 0 }), 0);
  const value = Number(fen.int);
  if (!Number.isSafeInteger(value)) throw configInvalid();
  return value;
}

function fenToAmountString(fen: number): string {
  return decToFixed({ int: BigInt(Math.trunc(fen)), scale: 2 }, 2);
}

function buildDescription(description: string, orderNo: string): string {
  const d = str(description);
  if (d) return d;
  const no = str(orderNo);
  if (!no) return '微信支付订单';
  return `订单 ${no}`;
}

function appendRedirectUrl(h5Url: string, redirectUrl: string): string {
  const base = str(h5Url);
  const redirect = str(redirectUrl);
  if (!base || !redirect) return base;
  try {
    const parsed = new URL(base);
    parsed.searchParams.set('redirect_url', redirect);
    return parsed.toString();
  } catch {
    return base;
  }
}

async function buildAuthorization(
  cfg: WechatpayConfig,
  method: string,
  pathWithQuery: string,
  body: string,
): Promise<string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const message = `${method}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = await rsaSign(cfg.merchantPrivateKey, message, 'SHA-256').catch(() => {
    throw configInvalid();
  });
  return `WECHATPAY2-SHA256-RSA2048 mchid="${cfg.mchid}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestamp}",serial_no="${cfg.merchantSerialNo}"`;
}

// ---------- platform certificate loading ----------

interface PlatformCertEntry {
  key: CryptoKey;
  expiresAt: number;
}

const platformCertCache = new Map<string, PlatformCertEntry>();

function readDerElement(der: Uint8Array, offset: number): { tag: number; start: number; contentStart: number; end: number } | null {
  if (offset + 2 > der.length) return null;
  const tag = der[offset];
  const lenByte = der[offset + 1];
  let headerLen = 2;
  let len = 0;
  if (lenByte < 0x80) {
    len = lenByte;
  } else {
    const numBytes = lenByte & 0x7f;
    if (numBytes === 0 || numBytes > 4 || offset + 2 + numBytes > der.length) return null;
    for (let i = 0; i < numBytes; i++) len = (len << 8) | der[offset + 2 + i];
    headerLen = 2 + numBytes;
  }
  const contentStart = offset + headerLen;
  const end = contentStart + len;
  if (end > der.length) return null;
  return { tag, start: offset, contentStart, end };
}

function extractSpkiFromCert(der: Uint8Array): Uint8Array | null {
  const outer = readDerElement(der, 0);
  if (!outer || outer.tag !== 0x30) return null;
  const tbs = readDerElement(der, outer.contentStart);
  if (!tbs || tbs.tag !== 0x30) return null;
  let pos = tbs.contentStart;
  let el = readDerElement(der, pos);
  if (!el) return null;
  if (el.tag === 0xa0) {
    pos = el.end;
    el = readDerElement(der, pos);
  }
  for (let i = 0; i < 5; i++) {
    if (!el) return null;
    pos = el.end;
    el = readDerElement(der, pos);
  }
  if (!el || el.tag !== 0x30) return null;
  return der.slice(el.start, el.end);
}

function pemToDer(pem: string): Uint8Array | null {
  const m = pem.match(/-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/);
  if (!m) return null;
  try {
    return base64Decode(m[1].replace(/\s+/g, ''));
  } catch {
    return null;
  }
}

async function loadPlatformCert(cfg: WechatpayConfig, serial: string): Promise<CryptoKey | null> {
  const cacheKey = `${cfg.mchid}:${serial}`;
  const cached = platformCertCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.key;

  const path = '/v3/certificates';
  const auth = await buildAuthorization(cfg, 'GET', path, '');
  const res = await httpRequest(`${cfg.baseUrl}${path}`, {
    method: 'GET',
    headers: { Accept: 'application/json', Authorization: auth },
  });
  if (res.status < 200 || res.status >= 300) throw signatureInvalid();
  const raw = parseJsonObject(res.text);
  const list = Array.isArray(raw.data) ? raw.data : [];
  const now = Date.now();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const serialNo = str((item as any).serial_no);
    const enc = (item as any).encrypt_certificate;
    if (!serialNo || !enc || typeof enc !== 'object') continue;
    const ciphertext = str(enc.ciphertext);
    const nonce = str(enc.nonce);
    const associatedData = str(enc.associated_data);
    if (!ciphertext || !nonce) continue;
    let pem = '';
    try {
      pem = await aesGcmDecrypt(cfg.apiV3Key, nonce, associatedData, ciphertext);
    } catch {
      continue;
    }
    const der = pemToDer(pem);
    if (!der) continue;
    const spki = extractSpkiFromCert(der);
    if (!spki) continue;
    try {
      const key = await crypto.subtle.importKey(
        'spki',
        spki as unknown as BufferSource,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      const expireRaw = str((item as any).expire_time);
      const expireMs = expireRaw ? new Date(expireRaw).getTime() : 0;
      const expiresAt = Math.min(now + 12 * 3600 * 1000, expireMs > now ? expireMs : now + 3600 * 1000);
      platformCertCache.set(`${cfg.mchid}:${serialNo}`, { key, expiresAt });
    } catch {
      continue;
    }
  }
  const loaded = platformCertCache.get(cacheKey);
  return loaded && loaded.expiresAt > Date.now() ? loaded.key : null;
}

async function verifyWechatSignature(
  cfg: WechatpayConfig,
  serial: string,
  message: string,
  signatureBase64: string,
): Promise<boolean> {
  const sig = str(signatureBase64);
  if (!sig) return false;
  if (cfg.verificationMode === 'wechatpay_public_key') {
    if (serial !== cfg.wechatpayPublicKeyId) return false;
    return rsaVerify(cfg.wechatpayPublicKey, message, sig, 'SHA-256');
  }
  if (cfg.verificationMode === 'combined' && serial === cfg.wechatpayPublicKeyId) {
    return rsaVerify(cfg.wechatpayPublicKey, message, sig, 'SHA-256');
  }
  let key: CryptoKey | null = null;
  try {
    key = await loadPlatformCert(cfg, serial);
  } catch {
    key = null;
  }
  if (!key) return false;
  try {
    const raw = base64Decode(sig);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, raw as unknown as BufferSource, utf8(message) as unknown as BufferSource);
  } catch {
    return false;
  }
}

function wechatTimestampFresh(timestamp: string): boolean {
  if (!/^\d+$/.test(timestamp)) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  return Math.abs(Math.floor(Date.now() / 1000) - ts) <= WEBHOOK_TOLERANCE_SECONDS;
}

async function verifyWechatResponseSignature(
  cfg: WechatpayConfig,
  headers: Headers,
  body: string,
): Promise<void> {
  const serial = str(headers.get('Wechatpay-Serial'));
  const signature = str(headers.get('Wechatpay-Signature'));
  const timestamp = str(headers.get('Wechatpay-Timestamp'));
  const nonce = str(headers.get('Wechatpay-Nonce'));
  if (!serial || !signature || !timestamp || !nonce) throw signatureInvalid();
  if (!wechatTimestampFresh(timestamp)) throw signatureInvalid();
  const message = `${timestamp}\n${nonce}\n${body}\n`;
  const ok = await verifyWechatSignature(cfg, serial, message, signature);
  if (!ok) throw signatureInvalid();
}

async function wechatRequest(
  cfg: WechatpayConfig,
  method: string,
  pathWithQuery: string,
  body: string,
): Promise<Record<string, any>> {
  const auth = await buildAuthorization(cfg, method, pathWithQuery, body);
  const res = await httpRequest(`${cfg.baseUrl}${pathWithQuery}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: auth,
    },
    body: method === 'GET' ? undefined : body,
  });
  if (res.status < 200 || res.status >= 300) throw responseInvalid();
  await verifyWechatResponseSignature(cfg, res.headers, res.text);
  return parseJsonObject(res.text);
}

export async function createWechatpayPayment(
  rawConfig: Record<string, any>,
  input: GatewayCreateInput,
): Promise<GatewayCreateResult> {
  const cfg = normalizeWechatpayConfig(rawConfig);
  const mode = str(input.interactionMode).toLowerCase() || 'qr';
  await validateWechatpayConfig(cfg, mode);
  const orderNo = str(input.orderNo);
  const amountRaw = str(input.amount);
  if (!orderNo || !amountRaw) throw configInvalid();
  const amountFen = convertAmountToFen(amountRaw);

  const originalAmount = amountRaw;
  const originalCurrency = str(input.currency);
  const converted = convertWithExchangeConfig(cfg, originalAmount, originalCurrency, 2);
  const payAmount = converted.amount;
  const payCurrency = converted.currency;
  const payFen = converted.converted ? convertAmountToFen(payAmount) : amountFen;

  const notifyUrl = pickFirstNonEmpty(input.notifyUrl, cfg.notifyUrl);
  const payload: Record<string, unknown> = {
    appid: cfg.appid,
    mchid: cfg.mchid,
    description: buildDescription(input.subject, orderNo),
    out_trade_no: orderNo,
    notify_url: notifyUrl,
    amount: { total: payFen, currency: 'CNY' },
  };
  const clientIp = normalizeClientIp(input.clientIp);
  let endpoint = '';
  if (mode === 'redirect') {
    endpoint = '/v3/pay/transactions/h5';
    const h5Info: Record<string, string> = { type: cfg.h5Type };
    if (cfg.h5WapName) h5Info.app_name = cfg.h5WapName;
    if (cfg.h5WapUrl) h5Info.app_url = cfg.h5WapUrl;
    payload.scene_info = { payer_client_ip: clientIp, h5_info: h5Info };
  } else {
    endpoint = '/v3/pay/transactions/native';
    payload.scene_info = { payer_client_ip: clientIp };
  }

  const raw = await wechatRequest(cfg, 'POST', endpoint, JSON.stringify(payload));
  const prepayId = readString(raw, 'prepay_id');
  let payUrl = '';
  let qrCode = '';
  if (mode === 'redirect') {
    const h5Url = readString(raw, 'h5_url');
    if (!h5Url) throw responseInvalid();
    payUrl = appendRedirectUrl(h5Url, cfg.h5RedirectUrl);
  } else {
    const codeUrl = readString(raw, 'code_url');
    if (!codeUrl) throw responseInvalid();
    qrCode = codeUrl;
  }
  const outPayload: Record<string, unknown> = { prepay_id: prepayId, raw };
  if (converted.converted) {
    outPayload.exchange_rate = cfg.exchangeRate;
    outPayload.original_amount = originalAmount;
    outPayload.original_currency = originalCurrency;
  }
  return {
    payUrl,
    qrCode,
    providerRef: '',
    payload: outPayload,
    displayChannelType: '',
    amountSent: payAmount,
    currencySent: payCurrency,
  };
}

function wechatToPaymentStatus(tradeState: string): string | null {
  switch (upper(tradeState)) {
    case 'SUCCESS':
    case 'REFUND':
      return 'success';
    case 'NOTPAY':
    case 'USERPAYING':
      return 'pending';
    case 'CLOSED':
    case 'REVOKED':
    case 'PAYERROR':
      return 'failed';
    default:
      return null;
  }
}

export async function queryWechatpayPayment(
  rawConfig: Record<string, any>,
  providerRef: string,
): Promise<GatewayQueryResult> {
  const cfg = normalizeWechatpayConfig(rawConfig);
  await validateBaseConfig(cfg);
  const orderNo = str(providerRef);
  if (!orderNo) throw configInvalid();
  const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(orderNo)}?mchid=${encodeURIComponent(cfg.mchid)}`;
  const raw = await wechatRequest(cfg, 'GET', path, '');
  const status = wechatToPaymentStatus(readString(raw, 'trade_state'));
  if (!status) throw responseInvalid();
  const total = readInt(raw, 'amount', 'total');
  const amount = total > 0 ? fenToAmountString(total) : '';
  return {
    providerRef: readString(raw, 'transaction_id'),
    status,
    amount,
    currency: upper(readString(raw, 'amount', 'currency')),
    paidAt: parseRfc3339(readString(raw, 'success_time')),
    payload: raw,
  };
}

export async function parseWechatpayWebhook(
  rawConfig: Record<string, any>,
  headers: Record<string, string>,
  body: string,
  nowMs: number = Date.now(),
): Promise<GatewayCallbackResult> {
  const cfg = normalizeWechatpayConfig(rawConfig);
  await validateBaseConfig(cfg);
  if (!str(body)) throw responseInvalid();
  const timestamp = headerValue(headers, 'Wechatpay-Timestamp');
  const nonce = headerValue(headers, 'Wechatpay-Nonce');
  const signature = headerValue(headers, 'Wechatpay-Signature');
  const serial = headerValue(headers, 'Wechatpay-Serial');
  if (!timestamp || !nonce || !signature || !serial) throw signatureInvalid();
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) throw signatureInvalid();
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > WEBHOOK_TOLERANCE_SECONDS) throw signatureInvalid();
  const message = `${timestamp}\n${nonce}\n${body}\n`;
  const ok = await verifyWechatSignature(cfg, serial, message, signature);
  if (!ok) throw signatureInvalid();

  const raw = parseJsonObject(body);
  const resource = readMap(raw, 'resource');
  if (!resource) throw responseInvalid();
  const ciphertext = readString(resource, 'ciphertext');
  const resourceNonce = readString(resource, 'nonce');
  const associatedData = readString(resource, 'associated_data');
  if (!ciphertext || !resourceNonce) throw responseInvalid();
  let plaintext = '';
  try {
    plaintext = await aesGcmDecrypt(cfg.apiV3Key, resourceNonce, associatedData, ciphertext);
  } catch {
    throw signatureInvalid();
  }
  const transaction = parseJsonObject(plaintext);
  const status = wechatToPaymentStatus(readString(transaction, 'trade_state'));
  if (!status) throw responseInvalid();
  const total = readInt(transaction, 'amount', 'total');
  const amount = total > 0 ? fenToAmountString(total) : '';
  const outPayload: Record<string, unknown> = { ...raw, resource_plaintext: transaction };
  return {
    orderNo: readString(transaction, 'out_trade_no'),
    providerRef: readString(transaction, 'transaction_id'),
    status,
    amount,
    currency: upper(readString(transaction, 'amount', 'currency')),
    paidAt: parseRfc3339(readString(transaction, 'success_time')),
    payload: outPayload,
  };
}

export async function testWechatPayPublicKey(config: Record<string, any>): Promise<Record<string, unknown>> {
  const cfg = normalizeWechatpayConfig(config);
  const configInvalidErr = () => new ApiError(400, 'error.wechatpay_key_test_config_invalid');
  if (
    !cfg.appid ||
    !cfg.mchid ||
    !cfg.merchantSerialNo ||
    !cfg.merchantPrivateKey ||
    !cfg.apiV3Key ||
    cfg.apiV3Key.length !== 32 ||
    !cfg.notifyUrl
  ) {
    throw configInvalidErr();
  }
  if (!isValidHttpUrl(cfg.notifyUrl) || !isValidHttpUrl(cfg.baseUrl)) throw configInvalidErr();
  try {
    await importRsaPrivateKey(cfg.merchantPrivateKey, 'SHA-256');
  } catch {
    throw configInvalidErr();
  }
  if (!['platform_certificate', 'wechatpay_public_key', 'combined'].includes(cfg.verificationMode)) {
    throw configInvalidErr();
  }
  if (cfg.verificationMode !== 'wechatpay_public_key' && cfg.verificationMode !== 'combined') {
    throw configInvalidErr();
  }
  if (!cfg.wechatpayPublicKeyId || !cfg.wechatpayPublicKey) throw configInvalidErr();
  try {
    await importRsaPublicKey(cfg.wechatpayPublicKey, 'SHA-256');
  } catch {
    throw configInvalidErr();
  }
  if (!cfg.wechatpayPublicKeyId.startsWith('PUB_KEY_ID_')) throw configInvalidErr();

  const echoMessage = `dujiao-next-${bytesToHex(crypto.getRandomValues(new Uint8Array(16)))}`;
  const path = '/v3/security/echo';
  const body = JSON.stringify({ echo_message: echoMessage });
  const auth = await buildAuthorization(cfg, 'POST', path, body);
  let res;
  try {
    res = await httpRequest(
      `${cfg.baseUrl}${path}`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: auth,
          'Wechatpay-Serial': cfg.wechatpayPublicKeyId,
        },
        body,
      },
      15000,
    );
  } catch {
    throw new ApiError(400, 'error.wechatpay_key_test_request_failed');
  }
  if (res.status < 200 || res.status >= 300 || !res.text) {
    throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  }
  const respSerial = str(res.headers.get('Wechatpay-Serial'));
  const respTimestamp = str(res.headers.get('Wechatpay-Timestamp'));
  const respNonce = str(res.headers.get('Wechatpay-Nonce'));
  const respSignature = str(res.headers.get('Wechatpay-Signature'));
  if (!respSerial || !respTimestamp || !respNonce || !respSignature) {
    throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  }
  if (!wechatTimestampFresh(respTimestamp)) {
    throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  }
  const verifyMessage = `${respTimestamp}\n${respNonce}\n${res.text}\n`;
  const signatureValid = await rsaVerify(cfg.wechatpayPublicKey, verifyMessage, respSignature, 'SHA-256');
  if (!signatureValid) throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  if (respSerial !== cfg.wechatpayPublicKeyId) throw new ApiError(400, 'error.wechatpay_key_test_response_invalid');
  let raw: any;
  try {
    raw = JSON.parse(res.text);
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

export { base64Encode, requestFailed };
