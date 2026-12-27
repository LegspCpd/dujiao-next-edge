import { bytesToHex, md5Hex, randomHex, timingSafeEqual, utf8 } from '../../core/crypto';
import { nowIso, rowInt } from '../../core/db';
import type { Ctx } from '../../core/http';
import { readResponseBytesLimited } from '../../core/net';

export const HEADER_API_KEY = 'Dujiao-Next-Api-Key';
export const HEADER_TIMESTAMP = 'Dujiao-Next-Timestamp';
export const HEADER_SIGNATURE = 'Dujiao-Next-Signature';
export const MAX_TIMESTAMP_SKEW = 60;

export class UpstreamHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly rawMessage: string,
    public readonly body: string,
  ) {
    super(code ? `upstream responded with status ${status} (${code}): ${rawMessage}` : `upstream responded with status ${status}: ${body}`);
    this.name = 'UpstreamHttpError';
  }
}

export class UpstreamSentinelError extends Error {
  constructor(public readonly sentinel: 'product_deleted' | 'product_unavailable' | 'cancel_not_allowed', message: string) {
    super(message);
    this.name = 'UpstreamSentinelError';
  }
}

export const ErrUpstreamProductDeleted = new UpstreamSentinelError('product_deleted', 'upstream product deleted');
export const ErrUpstreamProductUnavailable = new UpstreamSentinelError('product_unavailable', 'upstream product unavailable');
export const ErrUpstreamCancelNotAllowed = new UpstreamSentinelError('cancel_not_allowed', 'upstream order cannot be canceled');

export function isUpstreamProductDeleted(err: unknown): boolean {
  return err instanceof UpstreamSentinelError && err.sentinel === 'product_deleted';
}
export function isUpstreamProductUnavailable(err: unknown): boolean {
  return err instanceof UpstreamSentinelError && err.sentinel === 'product_unavailable';
}
export function isUpstreamCancelNotAllowed(err: unknown): boolean {
  return err instanceof UpstreamSentinelError && err.sentinel === 'cancel_not_allowed';
}

export async function signUpstream(
  secret: string,
  method: string,
  path: string,
  timestamp: number,
  body: Uint8Array,
): Promise<string> {
  const bodyMd5 = md5Hex(body);
  const signString = `${method}\n${path}\n${timestamp}\n${bodyMd5}`;
  const key = await crypto.subtle.importKey(
    'raw',
    utf8(secret) as unknown as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, utf8(signString) as unknown as BufferSource);
  return bytesToHex(new Uint8Array(sig));
}

export async function verifyUpstreamSignature(
  secret: string,
  method: string,
  path: string,
  signature: string,
  timestamp: number,
  body: Uint8Array,
): Promise<boolean> {
  const expected = await signUpstream(secret, method, path, timestamp, body);
  return timingSafeEqual(expected, signature);
}

export function isTimestampValid(timestamp: number): boolean {
  const now = Math.floor(Date.now() / 1000);
  return Math.abs(now - timestamp) <= MAX_TIMESTAMP_SKEW;
}

export function parseTimestamp(raw: string): number {
  const s = String(raw ?? '').trim();
  if (!/^-?\d+$/.test(s)) return 0;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : 0;
}

// ---------- request pacing (per isolate, best-effort) ----------

const PACER_BURST = 10;
const PACER_INTERVAL_MS = 1250;

interface Pacer {
  tokens: number;
  last: number;
}

const pacers = new Map<string, Pacer>();

async function pacerWait(key: string): Promise<void> {
  let p = pacers.get(key);
  if (!p) {
    p = { tokens: PACER_BURST, last: Date.now() };
    pacers.set(key, p);
  }
  const now = Date.now();
  p.tokens = Math.min(PACER_BURST, p.tokens + (now - p.last) / PACER_INTERVAL_MS);
  p.last = now;
  if (p.tokens >= 1) {
    p.tokens -= 1;
    return;
  }
  const wait = Math.ceil((1 - p.tokens) * PACER_INTERVAL_MS);
  await sleep(wait);
  p.tokens = 0;
  p.last = Date.now();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- types ----------

export interface UpstreamConnection {
  id?: number;
  baseUrl: string;
  apiKey: string;
  apiSecret: string;
  protocol: string;
}

export interface PingResult {
  site_name: string;
  protocol_version: string;
  user_id: number;
  balance: string;
  currency: string;
  member_level?: Record<string, unknown>;
}

export interface UpstreamCategory {
  id: number;
  parent_id: number;
  slug: string;
  name: Record<string, unknown>;
  icon: string;
  sort_order: number;
}

export interface CategoryListResult {
  supported: boolean;
  categories: UpstreamCategory[];
  product_category_filter: boolean;
}

export interface UpstreamSKU {
  id: number;
  sku_code: string;
  spec_values: Record<string, unknown>;
  price_amount: string;
  original_price?: string;
  member_price?: string;
  stock_status: string;
  stock_quantity: number;
  is_active: boolean;
}

export interface UpstreamWholesaleTier {
  sku_id?: number;
  sku_code?: string;
  min_quantity: number;
  unit_price: string;
}

export interface UpstreamProduct {
  id: number;
  slug: string;
  seo_meta: Record<string, unknown>;
  title: Record<string, unknown>;
  description: Record<string, unknown>;
  content: Record<string, unknown>;
  images: string[];
  tags: string[];
  price_amount: string;
  original_price?: string;
  member_price?: string;
  wholesale_prices?: UpstreamWholesaleTier[];
  currency: string;
  fulfillment_type: string;
  manual_form_schema: Record<string, unknown>;
  is_active: boolean;
  category_id: number;
  skus: UpstreamSKU[];
  updated_at: string;
}

export interface ProductListResult {
  total: number;
  items: UpstreamProduct[];
  category_id?: number;
  page?: number;
  page_size?: number;
  includes_inactive?: boolean;
}

export interface ListProductsOpts {
  page: number;
  pageSize: number;
  categoryId?: number;
  updatedAfter?: string;
  includeInactive?: boolean;
}

export interface CreateUpstreamOrderReq {
  sku_id: number;
  quantity: number;
  manual_form_data?: Record<string, unknown>;
  downstream_order_no: string;
  trace_id: string;
  callback_url: string;
}

export interface CreateUpstreamOrderResp {
  ok: boolean;
  order_id?: number;
  order_no?: string;
  status?: string;
  amount?: string;
  currency?: string;
  error_code?: string;
  error_message?: string;
}

export interface UpstreamFulfillment {
  type: string;
  status: string;
  payload: string;
  delivery_data: Record<string, unknown>;
  delivered_at?: string;
}

export interface UpstreamOrderDetail {
  order_id: number;
  order_no: string;
  status: string;
  amount: string;
  refunded_amount?: string;
  currency: string;
  fulfillment?: UpstreamFulfillment;
  refund_records?: Array<Record<string, unknown>>;
}

// ---------- adapter ----------

const MAX_ATTEMPTS = 3;
const RETRY_WAIT_MAX_MS = 30000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const IMAGE_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function trimRightSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function shouldRetry(status: number, method: string): boolean {
  if (status === 429) return true;
  if (method === 'GET' || method === 'HEAD') {
    return status === 502 || status === 503 || status === 504;
  }
  return false;
}

function retryWaitMs(res: Response, attempt: number): number {
  let wait = attempt * 1000;
  const header = (res.headers.get('Retry-After') || '').trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) wait = seconds * 1000;
  }
  return Math.min(wait, RETRY_WAIT_MAX_MS);
}

export class DujiaoNextAdapter {
  private readonly baseUrl: string;

  constructor(
    private readonly conn: UpstreamConnection,
    private readonly c: Ctx,
  ) {
    this.baseUrl = trimRightSlash(conn.baseUrl);
  }

  private async doRequest(method: string, path: string, body?: unknown, timeoutMs = 30000): Promise<any> {
    const bodyBytes = body !== undefined && body !== null ? utf8(JSON.stringify(body)) : new Uint8Array(0);
    const hasBody = body !== undefined && body !== null;
    const signPath = path.includes('?') ? path.slice(0, path.indexOf('?')) : path;
    const pacerKey = `${this.baseUrl}|${this.conn.apiKey}`;
    const deadline = Date.now() + timeoutMs;

    for (let attempt = 1; ; attempt++) {
      await pacerWait(pacerKey);
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = await signUpstream(this.conn.apiSecret, method, signPath, timestamp, bodyBytes);
      const headers: Record<string, string> = {
        [HEADER_API_KEY]: this.conn.apiKey,
        [HEADER_TIMESTAMP]: String(timestamp),
        [HEADER_SIGNATURE]: signature,
      };
      if (hasBody) headers['Content-Type'] = 'application/json';

      let res: Response;
      try {
        res = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: hasBody ? (bodyBytes as unknown as BodyInit) : undefined,
          signal: AbortSignal.timeout(Math.max(1000, Math.min(timeoutMs, deadline - Date.now()))),
        });
      } catch (err) {
        throw new Error(`send request: ${err instanceof Error ? err.message : String(err)}`);
      }
      const text = await res.text();
      if (res.status === 200) {
        if (!text) return {};
        try {
          return JSON.parse(text);
        } catch {
          throw new Error('unmarshal response: invalid json');
        }
      }

      if (attempt < MAX_ATTEMPTS && shouldRetry(res.status, method)) {
        const wait = retryWaitMs(res, attempt);
        if (Date.now() + wait >= deadline) {
          throw new UpstreamHttpError(res.status, parseErrorCode(text), parseErrorMessage(text), text);
        }
        await sleep(wait);
        continue;
      }
      throw new UpstreamHttpError(res.status, parseErrorCode(text), parseErrorMessage(text), text);
    }
  }

  async ping(): Promise<PingResult> {
    const result = await this.doRequest('POST', '/api/v1/upstream/ping', undefined, 15000);
    if (!result || result.ok !== true) throw new Error('ping failed');
    return {
      site_name: String(result.site_name ?? ''),
      protocol_version: String(result.protocol_version ?? ''),
      user_id: Number(result.user_id ?? 0) || 0,
      balance: String(result.balance ?? ''),
      currency: String(result.currency ?? ''),
      ...(result.member_level ? { member_level: result.member_level } : {}),
    };
  }

  async listCategories(): Promise<CategoryListResult> {
    try {
      const result = await this.doRequest('GET', '/api/v1/upstream/categories', undefined, 15000);
      return {
        supported: true,
        categories: Array.isArray(result?.categories) ? result.categories : [],
        product_category_filter: Boolean(result?.product_category_filter),
      };
    } catch (err) {
      if (err instanceof UpstreamHttpError && err.status === 404) {
        return { supported: false, categories: [], product_category_filter: false };
      }
      throw err;
    }
  }

  async listProducts(opts: ListProductsOpts): Promise<ProductListResult> {
    let path = `/api/v1/upstream/products?page=${opts.page}&page_size=${opts.pageSize}`;
    if (opts.categoryId) path += `&category_id=${opts.categoryId}`;
    if (opts.updatedAfter) path += `&updated_after=${encodeURIComponent(opts.updatedAfter)}`;
    if (opts.includeInactive) path += '&include_inactive=true';
    const result = await this.doRequest('GET', path, undefined, 120000);
    return {
      total: Number(result?.total ?? 0) || 0,
      items: Array.isArray(result?.items) ? result.items : [],
      ...(result?.category_id !== undefined ? { category_id: Number(result.category_id) || 0 } : {}),
      ...(result?.page !== undefined ? { page: Number(result.page) || 0 } : {}),
      ...(result?.page_size !== undefined ? { page_size: Number(result.page_size) || 0 } : {}),
      includes_inactive: Boolean(result?.includes_inactive),
    };
  }

  async getProduct(productId: number): Promise<UpstreamProduct> {
    try {
      const result = await this.doRequest('GET', `/api/v1/upstream/products/${productId}`, undefined, 30000);
      return result?.product as UpstreamProduct;
    } catch (err) {
      if (err instanceof UpstreamHttpError) {
        if (err.code === 'product_deleted' || err.code === 'product_not_found') throw ErrUpstreamProductDeleted;
        if (err.code === 'product_unavailable') throw ErrUpstreamProductUnavailable;
      }
      throw err;
    }
  }

  async createOrder(req: CreateUpstreamOrderReq): Promise<CreateUpstreamOrderResp> {
    try {
      const result = await this.doRequest('POST', '/api/v1/upstream/orders', req, 30000);
      return result as CreateUpstreamOrderResp;
    } catch (err) {
      if (err instanceof UpstreamHttpError && err.code) {
        return { ok: false, error_code: err.code, error_message: err.rawMessage || err.message };
      }
      throw err;
    }
  }

  async getOrder(orderId: number): Promise<UpstreamOrderDetail> {
    const result = await this.doRequest('GET', `/api/v1/upstream/orders/${orderId}`, undefined, 30000);
    return result as UpstreamOrderDetail;
  }

  async cancelOrder(orderId: number): Promise<void> {
    try {
      const result = await this.doRequest('POST', `/api/v1/upstream/orders/${orderId}/cancel`, undefined, 30000);
      if (!result || result.ok !== true) throw new Error('cancel order failed');
    } catch (err) {
      if (err instanceof UpstreamHttpError && err.code === 'cancel_not_allowed') {
        throw new UpstreamSentinelError('cancel_not_allowed', `upstream order cannot be canceled: ${err.message}`);
      }
      throw err;
    }
  }

  async downloadImage(imageUrl: string): Promise<string> {
    const fullUrl = imageUrl.startsWith('/') ? this.baseUrl + imageUrl : imageUrl;
    let base: URL;
    let target: URL;
    try {
      base = new URL(this.baseUrl);
      target = new URL(fullUrl);
    } catch {
      throw new Error(`download image: invalid url: ${fullUrl}`);
    }
    if (target.host.toLowerCase() !== base.host.toLowerCase()) {
      throw new Error(`download image: host not allowed: ${fullUrl}`);
    }
    let res: Response | null = null;
    let current = target;
    for (let hop = 0; hop <= 3; hop++) {
      let next: Response;
      try {
        next = await fetch(current.toString(), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(30000) });
      } catch (err) {
        throw new Error(`download image: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (next.status >= 300 && next.status < 400) {
        const location = next.headers.get('location') || '';
        if (!location) throw new Error(`download image: redirect without location`);
        let redirectUrl: URL;
        try {
          redirectUrl = new URL(location, current);
        } catch {
          throw new Error(`download image: invalid redirect: ${location}`);
        }
        if (redirectUrl.host.toLowerCase() !== base.host.toLowerCase()) {
          throw new Error(`download image: redirect host not allowed: ${redirectUrl.host}`);
        }
        current = redirectUrl;
        continue;
      }
      res = next;
      break;
    }
    if (!res) throw new Error('download image: too many redirects');
    if (res.status !== 200) throw new Error(`download image: status ${res.status}`);
    let buf: Uint8Array;
    try {
      buf = await readResponseBytesLimited(res, MAX_IMAGE_BYTES);
    } catch (err) {
      throw new Error(`download image: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (buf.length === 0) throw new Error('download image: empty body');

    let ext = '';
    const dotIdx = target.pathname.lastIndexOf('.');
    if (dotIdx >= 0) ext = target.pathname.slice(dotIdx).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) ext = '.jpg';
    const filename = randomHex(16) + ext;
    const key = `upstream/${filename}`;
    await this.c.storage.put(key, buf, IMAGE_MIME[ext] || 'image/jpeg');
    try {
      const mediaId = await this.c.db.nextId('media');
      await this.c.db.run(
        `INSERT INTO media (id, name, filename, path, mime_type, size, scene, width, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'upstream', 0, 0, ?)`,
        [mediaId, filename, filename, `/uploads/${key}`, IMAGE_MIME[ext] || 'image/jpeg', buf.length, nowIso()],
      );
    } catch (err) {
      console.error('[upstream] record media failed', err);
    }
    return `/uploads/${key}`;
  }
}

function parseErrorCode(text: string): string {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.error_code === 'string' ? parsed.error_code : '';
  } catch {
    return '';
  }
}

function parseErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.error_message === 'string' ? parsed.error_message : '';
  } catch {
    return '';
  }
}

export function newUpstreamAdapter(conn: UpstreamConnection, c: Ctx): DujiaoNextAdapter {
  if (conn.protocol !== 'dujiao-next') {
    throw new Error(`unsupported protocol: ${conn.protocol}`);
  }
  return new DujiaoNextAdapter(conn, c);
}

// ---------- pagination helpers ----------

const MAX_UPSTREAM_PRODUCT_PAGES = 1000;
const UPSTREAM_PRODUCT_PAGE_SIZE = 200;

export async function listAllUpstreamProducts(adapter: DujiaoNextAdapter): Promise<UpstreamProduct[]> {
  return listUpstreamProducts(adapter, 0);
}

export async function listUpstreamProductsByCategory(adapter: DujiaoNextAdapter, categoryId: number): Promise<UpstreamProduct[]> {
  return listUpstreamProducts(adapter, categoryId);
}

async function listUpstreamProducts(adapter: DujiaoNextAdapter, categoryId: number): Promise<UpstreamProduct[]> {
  const products: UpstreamProduct[] = [];
  const seen = new Set<number>();
  for (let page = 1; page <= MAX_UPSTREAM_PRODUCT_PAGES; page++) {
    const result = await adapter.listProducts({
      page,
      pageSize: UPSTREAM_PRODUCT_PAGE_SIZE,
      categoryId: categoryId || undefined,
    });
    if (!result.items.length) return products;
    let added = 0;
    for (const p of result.items) {
      const id = rowInt(p.id);
      if (seen.has(id)) continue;
      seen.add(id);
      products.push(p);
      added++;
    }
    if (added === 0) return products;
    if (result.total > 0 && products.length >= result.total) return products;
    if (result.total <= 0) {
      const effectivePageSize = result.page_size && result.page_size > 0 ? result.page_size : UPSTREAM_PRODUCT_PAGE_SIZE;
      if (result.items.length < effectivePageSize) return products;
    }
  }
  throw new Error(`upstream products exceed ${MAX_UPSTREAM_PRODUCT_PAGES} pages`);
}
