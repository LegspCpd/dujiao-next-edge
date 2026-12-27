import { base64Decode, base64Encode, bytesToHex, hmacSha256Hex, md5Hex, sha256Hex, utf8 } from '../../../core/crypto';
import { ApiError } from '../../../core/http';

export interface GatewayCreateInput {
  paymentId: number;
  orderId: number;
  orderNo: string;
  businessOrderNo: string;
  subject: string;
  amount: string;
  currency: string;
  email: string;
  clientIp: string;
  channelType: string;
  interactionMode: string;
  notifyUrl: string;
  returnUrl: string;
  returnUrlQuery: Record<string, string>;
  orderUserKey: string;
  cancelUrl: string;
  fallbackReturnUrl: string;
  siteUrl: string;
}

export interface GatewayCreateResult {
  payUrl: string;
  qrCode: string;
  providerRef: string;
  payload: Record<string, unknown>;
  displayChannelType: string;
  amountSent: string;
  currencySent: string;
}

export interface GatewayCallbackResult {
  orderNo: string;
  providerRef: string;
  status: string;
  amount: string;
  currency: string;
  paidAt: string | null;
  payload: Record<string, unknown>;
}

export interface GatewayQueryResult {
  providerRef: string;
  status: string;
  amount: string;
  currency: string;
  paidAt: string | null;
  payload: Record<string, unknown>;
}

export interface GatewayPayerIPCheckResult {
  paid: boolean;
  payerIp: string;
  providerRef: string;
  amount: string;
}

export const PAYMENT_STATUS = {
  initiated: 'initiated',
  pending: 'pending',
  success: 'success',
  failed: 'failed',
  expired: 'expired',
} as const;

export function configInvalid(): ApiError {
  return new ApiError(400, 'error.payment_channel_config_invalid');
}

export function requestFailed(): ApiError {
  return new ApiError(400, 'error.payment_gateway_request_failed');
}

export function responseInvalid(): ApiError {
  return new ApiError(400, 'error.payment_gateway_response_invalid');
}

export function signatureInvalid(): ApiError {
  return new ApiError(400, 'error.payment_gateway_response_invalid');
}

export function providerNotSupported(): ApiError {
  return new ApiError(400, 'error.payment_provider_not_supported');
}

export function str(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

export function lower(v: unknown): string {
  return str(v).toLowerCase();
}

export function upper(v: unknown): string {
  return str(v).toUpperCase();
}

export function trimSlash(url: string): string {
  return str(url).replace(/\/+$/, '');
}

export function pickFirstNonEmpty(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    const trimmed = str(value);
    if (trimmed) return trimmed;
  }
  return '';
}

export function sortedQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

export function appendQueryParams(rawUrl: string, params: Record<string, string>): string {
  const url = str(rawUrl);
  if (!url) return '';
  const entries = Object.entries(params ?? {}).filter(([k, v]) => str(k) && str(v));
  if (!entries.length) return url;
  try {
    const parsed = new URL(url);
    for (const [k, v] of entries) parsed.searchParams.set(str(k), str(v));
    return parsed.toString();
  } catch {
    return url;
  }
}

export function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(str(raw));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function httpOrigin(raw: string): string {
  const u = new URL(str(raw));
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('invalid scheme');
  if (!u.host) throw new Error('empty host');
  return `${u.protocol}//${u.host}`;
}

export async function md5HexLower(input: string): Promise<string> {
  return md5Hex(input);
}

export { hmacSha256Hex, sha256Hex };

export async function hmacSha256Raw(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(secret) as unknown as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, utf8(message) as unknown as BufferSource);
  return new Uint8Array(sig);
}

export async function hmacSha256HexRaw(secret: string, message: string): Promise<string> {
  return bytesToHex(await hmacSha256Raw(secret, message));
}

// ---------- decimal helpers (BigInt fixed point) ----------

export interface Dec {
  int: bigint;
  scale: number;
}

export function parseDec(raw: unknown): Dec | null {
  const s = str(raw);
  if (!s) return null;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  let neg = false;
  let body = s;
  if (body.startsWith('-')) {
    neg = true;
    body = body.slice(1);
  } else if (body.startsWith('+')) {
    body = body.slice(1);
  }
  const [ip = '0', fp = ''] = body.split('.');
  const digits = (ip || '0') + fp;
  const int = BigInt(digits);
  return { int: neg ? -int : int, scale: fp.length };
}

export function decIsPositive(d: Dec): boolean {
  return d.int > 0n;
}

export function decIsZero(d: Dec): boolean {
  return d.int === 0n;
}

export function decCmp(a: Dec, b: Dec): number {
  const scale = Math.max(a.scale, b.scale);
  const x = a.int * 10n ** BigInt(scale - a.scale);
  const y = b.int * 10n ** BigInt(scale - b.scale);
  return x === y ? 0 : x > y ? 1 : -1;
}

export function decMul(a: Dec, b: Dec): Dec {
  return { int: a.int * b.int, scale: a.scale + b.scale };
}

export function decDivRound(a: Dec, b: Dec, scale: number): Dec {
  if (b.int === 0n) throw new Error('division by zero');
  const negative = (a.int < 0n) !== (b.int < 0n);
  const num = (a.int < 0n ? -a.int : a.int) * 10n ** BigInt(b.scale + scale);
  const den = (b.int < 0n ? -b.int : b.int) * 10n ** BigInt(a.scale);
  let q = num / den;
  const r = num % den;
  if (r * 2n >= den) q += 1n;
  return { int: negative ? -q : q, scale };
}

export function decRound(d: Dec, scale: number): Dec {
  if (d.scale <= scale) return { int: d.int * 10n ** BigInt(scale - d.scale), scale };
  const factor = 10n ** BigInt(d.scale - scale);
  const neg = d.int < 0n;
  const abs = neg ? -d.int : d.int;
  const q = abs / factor;
  const r = abs % factor;
  const rounded = r * 2n >= factor ? q + 1n : q;
  return { int: neg ? -rounded : rounded, scale };
}

export function decToString(d: Dec): string {
  let abs = d.int < 0n ? -d.int : d.int;
  let scale = d.scale;
  const neg = d.int < 0n;
  while (scale > 0 && abs % 10n === 0n) {
    abs /= 10n;
    scale -= 1;
  }
  let s = abs.toString();
  if (scale > 0) {
    if (s.length <= scale) s = '0'.repeat(scale - s.length + 1) + s;
    s = `${s.slice(0, s.length - scale)}.${s.slice(s.length - scale)}`;
  }
  return `${neg && abs !== 0n ? '-' : ''}${s}`;
}

export function decToFixed(d: Dec, scale: number): string {
  const r = decRound(d, scale);
  const neg = r.int < 0n;
  const abs = neg ? -r.int : r.int;
  let s = abs.toString();
  if (scale > 0) {
    if (s.length <= scale) s = '0'.repeat(scale - s.length + 1) + s;
    s = `${s.slice(0, s.length - scale)}.${s.slice(s.length - scale)}`;
  }
  return `${neg ? '-' : ''}${s}`;
}

export function normalizeAmountString(raw: string): string {
  const d = parseDec(raw);
  if (!d) return '';
  return decToString(d);
}

export function convertAmountByRate(amount: string, rate: string, precision: number): { amount: string; currency: string } | null {
  const a = parseDec(amount);
  const r = parseDec(rate);
  if (!a || !r || !decIsPositive(r)) return null;
  return { amount: decToString(decRound(decMul(a, r), precision)), currency: '' };
}

export function needsCurrencyConversion(cfg: Record<string, any>): boolean {
  return str(cfg.target_currency) !== '' && str(cfg.exchange_rate) !== '';
}

export function convertWithExchangeConfig(
  cfg: Record<string, any>,
  amount: string,
  currency: string,
  precision: number,
): { amount: string; currency: string; converted: boolean } {
  if (!needsCurrencyConversion(cfg)) return { amount, currency, converted: false };
  const a = parseDec(amount);
  const r = parseDec(cfg.exchange_rate);
  if (!a) throw configInvalid();
  if (!r || !decIsPositive(r)) throw configInvalid();
  return {
    amount: decToString(decRound(decMul(a, r), precision)),
    currency: upper(cfg.target_currency),
    converted: true,
  };
}

// ---------- PEM / RSA helpers ----------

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

function normalizeKeyText(raw: string): string {
  return str(raw).replace(/\\n/g, '\n').replace(/\r\n/g, '\n');
}

function decodeRawBase64Key(raw: string): Uint8Array | null {
  const lines = normalizeKeyText(raw).split('\n');
  const parts: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('-----BEGIN ') || t.startsWith('-----END ')) continue;
    parts.push(t);
  }
  if (!parts.length) return null;
  try {
    return base64Decode(parts.join(''));
  } catch {
    return null;
  }
}

export type RsaHash = 'SHA-256' | 'SHA-1';

export async function importRsaPrivateKey(raw: string, hash: RsaHash = 'SHA-256'): Promise<CryptoKey> {
  const normalized = normalizeKeyText(raw);
  if (!normalized) throw new Error('empty private key');
  const block = pemBlock(normalized);
  let der: Uint8Array | null = null;
  if (block) {
    if (block.type === 'PRIVATE KEY') der = block.der;
    else if (block.type === 'RSA PRIVATE KEY') der = pkcs1PrivateToPkcs8(block.der);
    else throw new Error('unsupported private key type');
  } else {
    const decoded = decodeRawBase64Key(normalized);
    if (!decoded) throw new Error('invalid private key');
    try {
      return await crypto.subtle.importKey(
        'pkcs8',
        decoded as unknown as BufferSource,
        { name: 'RSASSA-PKCS1-v1_5', hash },
        false,
        ['sign'],
      );
    } catch {
      der = pkcs1PrivateToPkcs8(decoded);
    }
  }
  return crypto.subtle.importKey('pkcs8', der as unknown as BufferSource, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['sign']);
}

export async function importRsaPublicKey(raw: string, hash: RsaHash = 'SHA-256'): Promise<CryptoKey> {
  let normalized = normalizeKeyText(raw);
  if (!normalized) throw new Error('empty public key');
  if (!normalized.includes('BEGIN')) {
    normalized = `-----BEGIN PUBLIC KEY-----\n${normalized}\n-----END PUBLIC KEY-----`;
  }
  const block = pemBlock(normalized);
  if (!block) throw new Error('invalid public key');
  let der: Uint8Array;
  if (block.type === 'PUBLIC KEY') der = block.der;
  else if (block.type === 'RSA PUBLIC KEY') der = pkcs1PublicToSpki(block.der);
  else throw new Error('unsupported public key type');
  return crypto.subtle.importKey('spki', der as unknown as BufferSource, { name: 'RSASSA-PKCS1-v1_5', hash }, false, ['verify']);
}

export async function rsaSign(privateKeyRaw: string, message: string, hash: RsaHash = 'SHA-256'): Promise<string> {
  const key = await importRsaPrivateKey(privateKeyRaw, hash);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8(message) as unknown as BufferSource);
  return base64Encode(new Uint8Array(sig));
}

export async function rsaVerify(publicKeyRaw: string, message: string, signatureBase64: string, hash: RsaHash = 'SHA-256'): Promise<boolean> {
  try {
    const key = await importRsaPublicKey(publicKeyRaw, hash);
    const sig = base64Decode(str(signatureBase64));
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig as unknown as BufferSource, utf8(message) as unknown as BufferSource);
  } catch {
    return false;
  }
}

export async function aesGcmDecrypt(
  keyRaw: string,
  nonce: string,
  associatedData: string,
  ciphertextBase64: string,
): Promise<string> {
  const key = await crypto.subtle.importKey('raw', utf8(keyRaw) as unknown as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']);
  const data = base64Decode(ciphertextBase64);
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: utf8(nonce) as unknown as BufferSource,
      additionalData: utf8(associatedData) as unknown as BufferSource,
    },
    key,
    data as unknown as BufferSource,
  );
  return new TextDecoder().decode(plain);
}

// ---------- HTTP helpers ----------

export interface HttpResult {
  status: number;
  text: string;
  headers: Headers;
}

export async function httpRequest(
  url: string,
  init: RequestInit,
  timeoutMs = 15000,
): Promise<HttpResult> {
  let res: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      res = await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    throw requestFailed();
  }
  let text = '';
  try {
    text = await res.text();
  } catch {
    throw responseInvalid();
  }
  return { status: res.status, text, headers: res.headers };
}

export async function postFormRaw(
  url: string,
  form: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) {
    if (v === undefined || v === null || v === '') continue;
    body.set(k, v);
  }
  return httpRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json, text/plain, */*', ...headers },
    body: body.toString(),
  });
}

export async function postJsonRaw(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  return httpRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

export async function getRaw(url: string, headers: Record<string, string> = {}): Promise<HttpResult> {
  return httpRequest(url, { method: 'GET', headers: { Accept: 'application/json', ...headers } });
}

export function parseJsonObject(text: string): Record<string, any> {
  const trimmed = str(text);
  if (!trimmed) throw responseInvalid();
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    return parsed as Record<string, any>;
  } catch {
    throw responseInvalid();
  }
}

export function normalizeResponseBody(text: string): string {
  const trimmed = str(text);
  if (!trimmed) return trimmed;
  if (!trimmed.startsWith('"')) return trimmed;
  try {
    const inner = JSON.parse(trimmed);
    return typeof inner === 'string' ? inner.trim() : trimmed;
  } catch {
    return trimmed;
  }
}

export function readString(raw: Record<string, any> | null | undefined, ...keys: string[]): string {
  if (!raw) return '';
  let cur: any = raw;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object') return '';
    cur = cur[key];
  }
  if (cur === null || cur === undefined) return '';
  if (typeof cur === 'string') return cur.trim();
  if (typeof cur === 'number' || typeof cur === 'bigint' || typeof cur === 'boolean') return String(cur).trim();
  return '';
}

export function readInt(raw: Record<string, any> | null | undefined, ...keys: string[]): number {
  if (!raw) return 0;
  let cur: any = raw;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object') return 0;
    cur = cur[key];
  }
  if (cur === null || cur === undefined) return 0;
  if (typeof cur === 'number') return Math.trunc(cur);
  if (typeof cur === 'string') {
    const n = Number(cur.trim());
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  return 0;
}

export function readMap(raw: Record<string, any> | null | undefined, key: string): Record<string, any> | null {
  if (!raw) return null;
  const v = raw[key];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return v as Record<string, any>;
}

export function readArray(raw: Record<string, any> | null | undefined, ...keys: string[]): any[] {
  if (!raw) return [];
  let cur: any = raw;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object') return [];
    cur = cur[key];
  }
  return Array.isArray(cur) ? cur : [];
}

export function headerValue(headers: Record<string, string>, name: string): string {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === target) return str(v);
  }
  return '';
}

export function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export function formToJson(form: Record<string, string[]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, values] of Object.entries(form)) {
    if (values && values.length) out[k] = values[0];
  }
  return out;
}

export function parseFormBody(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const params = new URLSearchParams(text);
  for (const [k, v] of params.entries()) {
    if (!out[k]) out[k] = [];
    out[k].push(v);
  }
  return out;
}

export function formFirst(form: Record<string, string[]>, key: string): string {
  const values = form[key];
  if (!values || !values.length) return '';
  return str(values[0]);
}

export function parseRfc3339(raw: string): string | null {
  const s = str(raw);
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

export function unixToIso(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString();
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function randomNonceHex(bytes = 16): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function normalizeClientIp(raw: string): string {
  const s = str(raw);
  if (!s) return '127.0.0.1';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return s;
  if (s.includes(':')) {
    const host = s.startsWith('[') ? s.slice(1, s.indexOf(']')) : s.split(':')[0];
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  }
  return '127.0.0.1';
}

export function normalizeClientIpStrict(raw: string): { ip: string; valid: boolean } {
  let s = str(raw);
  if (!s) return { ip: '', valid: false };
  const comma = s.indexOf(',');
  if (comma >= 0) s = s.slice(0, comma).trim();
  if (!s) return { ip: '', valid: false };
  // IPv4
  const v4 = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const parts = v4.slice(1).map((x) => Number(x));
    if (parts.every((n) => n >= 0 && n <= 255)) return { ip: parts.join('.'), valid: true };
    return { ip: '', valid: false };
  }
  // IPv4:port
  const v4p = s.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):\d+$/);
  if (v4p) return normalizeClientIpStrict(v4p[1]);
  // IPv6 (basic validation)
  if (s.includes(':')) {
    const host = s.startsWith('[') ? s.slice(1, s.indexOf(']')) : s;
    if (/^[0-9a-fA-F:]+$/.test(host) && host.split('::').length <= 2) {
      const lowerHost = host.toLowerCase();
      if (lowerHost.startsWith('::ffff:')) {
        const mapped = lowerHost.slice(7);
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(mapped)) return normalizeClientIpStrict(mapped);
      }
      return { ip: lowerHost, valid: true };
    }
  }
  return { ip: '', valid: false };
}
