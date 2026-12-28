import type { Cache, Storage } from './cache';
import type { Db } from './db';
import { resolveLocale, t, type Locale } from './i18n';
import { uuid } from './crypto';

export interface AppEnv {
  // Platform bindings
  DB?: any;
  KV?: any;
  BLOB?: any;
  ASSETS?: any;
  // Runtime configuration (wrangler vars / EdgeOne env vars)
  DB_DRIVER?: string;
  DATABASE_URL?: string;
  KV_DRIVER?: string;
  KV_BINDING?: string;
  STORAGE_DRIVER?: string;
  JWT_SECRET?: string;
  USER_JWT_SECRET?: string;
  APP_SECRET_KEY?: string;
  TOTP_ISSUER?: string;
  ADMIN_PATH?: string;
  JWT_EXPIRE_HOURS?: string;
  JWT_MAX_SESSION_HOURS?: string;
  USER_JWT_EXPIRE_HOURS?: string;
  USER_JWT_REMEMBER_HOURS?: string;
  SITE_URL?: string;
  [key: string]: unknown;
}

export interface UserAuth {
  userId: number;
  email: string;
  tokenVersion: number;
  resellerId: number;
}

export interface AdminAuth {
  adminId: number;
  username: string;
  tokenVersion: number;
  isSuper: boolean;
  sessionStartedAt: number;
  viaApiToken?: boolean;
  apiTokenId?: number;
}

export interface ChannelAuth {
  clientId: number;
  channelKey: string;
  channelType: string;
  identity?: { provider: string; providerUserId: string; userId?: number };
}

export interface UpstreamAuth {
  credentialId: number;
  userId: number;
  name: string;
}

export interface ResellerTenant {
  resellerId: number;
  domain: string;
  profileId?: number;
}

export interface Ctx {
  request: Request;
  url: URL;
  method: string;
  params: Record<string, string>;
  query: URLSearchParams;
  env: AppEnv;
  db: Db;
  cache: Cache;
  storage: Storage;
  locale: Locale;
  requestId: string;
  ip: string;
  userAgent: string;
  waitUntil: (promise: Promise<unknown>) => void;
  user?: UserAuth;
  admin?: AdminAuth;
  channel?: ChannelAuth;
  upstream?: UpstreamAuth;
  reseller?: ResellerTenant;
  state: Record<string, unknown>;
  rawBody?: Uint8Array;
}

export type Handler = (c: Ctx) => Promise<Response | void> | Response | void;
export type Middleware = (c: Ctx, next: () => Promise<Response>) => Promise<Response>;

export class ApiError extends Error {
  retryAfter = 0;
  headers?: Record<string, string>;

  constructor(
    public readonly statusCode: number,
    public readonly message: string,
    public readonly httpStatus = 200,
    public readonly data: unknown = undefined,
    public readonly messageArgs?: Array<string | number>,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function apiError(statusCode: number, messageKeyOrText: string, httpStatus = 200): ApiError {
  return new ApiError(statusCode, messageKeyOrText, httpStatus);
}

export function badRequest(messageKey = 'error.bad_request'): ApiError {
  return new ApiError(400, messageKey);
}

export function unauthorized(messageKey = 'error.token_invalid'): ApiError {
  return new ApiError(401, messageKey);
}

export function forbidden(messageKey = 'error.forbidden'): ApiError {
  return new ApiError(403, messageKey);
}

export function notFound(messageKey = 'error.not_found'): ApiError {
  return new ApiError(404, messageKey);
}

export function tooManyRequests(messageKey = 'error.rate_limited'): ApiError {
  return new ApiError(429, messageKey);
}

export function internalError(messageKey = 'error.internal_error'): ApiError {
  return new ApiError(500, messageKey);
}

// ---------- Response helpers ----------

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });
}

export function ok(c: Ctx, data: unknown, headers: Record<string, string> = {}): Response {
  return jsonResponse({ status_code: 0, msg: 'success', data: data ?? null }, 200, headers);
}

export interface Pagination {
  page: number;
  page_size: number;
  total: number;
  total_page: number;
}

export function buildPagination(page: number, pageSize: number, total: number): Pagination {
  const p = page < 1 ? 1 : page;
  const ps = pageSize <= 0 ? 20 : pageSize;
  return { page: p, page_size: ps, total, total_page: Math.ceil(total / ps) };
}

export function okPage(c: Ctx, data: unknown, pagination: Pagination): Response {
  return jsonResponse({ status_code: 0, msg: 'success', data: data ?? null, pagination });
}

export function fail(
  c: Ctx,
  statusCode: number,
  message: string,
  httpStatus = 200,
  data?: unknown,
  headers: Record<string, string> = {},
): Response {
  const payload: Record<string, unknown> = {
    status_code: statusCode,
    msg: message,
    data: data !== undefined ? data : { request_id: c.requestId },
  };
  return jsonResponse(payload, httpStatus, headers);
}

export function channelOk(c: Ctx, data: unknown): Response {
  return jsonResponse({ status_code: 0, msg: 'success', data: data ?? undefined, request_id: c.requestId });
}

export function channelFail(
  c: Ctx,
  httpStatus: number,
  statusCode: number,
  message: string,
  errorCode = '',
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(
    { status_code: statusCode, msg: message, error_code: errorCode || undefined, request_id: c.requestId },
    httpStatus,
    headers,
  );
}

// ---------- Request helpers ----------

export class BodyTooLargeError extends Error {
  constructor(message = 'request body too large') {
    super(message);
    this.name = 'BodyTooLargeError';
  }
}

export async function readBodyBytes(c: Ctx, maxBytes?: number): Promise<Uint8Array> {
  if (c.rawBody) {
    if (maxBytes !== undefined && c.rawBody.byteLength > maxBytes) throw new BodyTooLargeError();
    return c.rawBody;
  }
  if (maxBytes !== undefined) {
    const lenHeader = (c.request.headers.get('Content-Length') || '').trim();
    if (/^\d+$/.test(lenHeader) && Number(lenHeader) > maxBytes) throw new BodyTooLargeError();
    const stream = c.request.body;
    if (stream) {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              /* ignore */
            }
            throw new BodyTooLargeError();
          }
          chunks.push(value);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      c.rawBody = out;
      return out;
    }
  }
  const buf = await c.request.arrayBuffer();
  c.rawBody = new Uint8Array(buf);
  return c.rawBody;
}

export async function readJson<T = Record<string, any>>(c: Ctx): Promise<T> {
  const bytes = await readBodyBytes(c);
  if (!bytes.length) return {} as T;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (parsed === null || typeof parsed !== 'object') return {} as T;
    return parsed as T;
  } catch {
    throw badRequest('error.bad_request');
  }
}

export async function readText(c: Ctx): Promise<string> {
  const bytes = await readBodyBytes(c);
  return new TextDecoder().decode(bytes);
}

export function q(c: Ctx, key: string, fallback = ''): string {
  const v = c.query.get(key);
  return v === null ? fallback : v;
}

export function qInt(c: Ctx, key: string, fallback = 0): number {
  const v = c.query.get(key);
  if (v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function qBool(c: Ctx, key: string, fallback = false): boolean {
  const v = c.query.get(key);
  if (v === null || v === '') return fallback;
  return v === '1' || v === 'true' || v === 'yes';
}

export function pageParams(c: Ctx, defaultSize = 20, maxSize = 200): { page: number; pageSize: number; offset: number } {
  let page = qInt(c, 'page', 1);
  if (page < 1) page = 1;
  let pageSize = qInt(c, 'page_size', defaultSize);
  if (pageSize <= 0) pageSize = defaultSize;
  if (pageSize > maxSize) pageSize = maxSize;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function ipv4ToBigInt(ip: string): bigint | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  let value = 0n;
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i]);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function ipv6ToBigInt(ip: string): bigint | null {
  let value = ip.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (!value.includes(':')) return null;
  const mapped = value.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) return ipv4ToBigInt(mapped[1]);
  const parts = value.split('::');
  if (parts.length > 2) return null;
  const parseGroups = (raw: string): number[] | null => {
    if (!raw) return [];
    const out: number[] = [];
    for (const group of raw.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = parseGroups(parts[0]);
  const tail = parts.length === 2 ? parseGroups(parts[1]) : [];
  if (!head || !tail) return null;
  let groups: number[];
  if (parts.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  let result = 0n;
  for (const group of groups) result = (result << 16n) | BigInt(group);
  return result;
}

function ipInCidr(ip: string, entry: string): boolean {
  const slash = entry.indexOf('/');
  const network = (slash >= 0 ? entry.slice(0, slash) : entry).trim();
  const prefixRaw = slash >= 0 ? entry.slice(slash + 1).trim() : '';
  const ip4 = ipv4ToBigInt(ip);
  const net4 = ipv4ToBigInt(network);
  if (ip4 !== null && net4 !== null) {
    const bits = 32;
    const prefix = prefixRaw === '' ? bits : Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return false;
    const shift = BigInt(bits - prefix);
    return ip4 >> shift === net4 >> shift;
  }
  const ip6 = ipv6ToBigInt(ip);
  const net6 = ipv6ToBigInt(network);
  if (ip6 !== null && net6 !== null) {
    const bits = 128;
    const prefix = prefixRaw === '' ? bits : Number(prefixRaw);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return false;
    const shift = BigInt(bits - prefix);
    return ip6 >> shift === net6 >> shift;
  }
  return false;
}

export function trustedProxyList(env: Record<string, unknown>): string[] {
  const raw = String(env.TRUSTED_PROXIES ?? '').trim();
  if (!raw) return ['127.0.0.1/32', '::1/128'];
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function isTrustedProxyIp(ip: string, env: Record<string, unknown>): boolean {
  if (!ip) return false;
  return trustedProxyList(env).some((entry) => ipInCidr(ip, entry));
}

export function clientIp(c: Ctx): string {
  const peer = (c.ip || '').trim();
  if (typeof __EDGE_TARGET__ !== 'undefined' && __EDGE_TARGET__ === 'cloudflare') {
    const cf = c.request.headers.get('CF-Connecting-IP');
    if (cf && cf.trim()) return cf.trim();
    return peer || '127.0.0.1';
  }
  if (peer && isTrustedProxyIp(peer, c.env)) {
    const xff = c.request.headers.get('X-Forwarded-For');
    if (xff) {
      const chain = xff
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      for (let i = chain.length - 1; i >= 0; i--) {
        if (!isTrustedProxyIp(chain[i], c.env)) return chain[i];
      }
      if (chain.length) return chain[0];
    }
    const real = c.request.headers.get('X-Real-IP');
    if (real && real.trim()) return real.trim();
  }
  return peer || '127.0.0.1';
}

export function bearerToken(c: Ctx): string {
  const header = c.request.headers.get('Authorization') || '';
  if (!header) return '';
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return '';
  return parts[1];
}

// ---------- Router ----------

interface Route {
  method: string;
  pattern: string;
  segments: string[];
  handler: Handler;
  middlewares: Middleware[];
  wildcard: boolean;
  paramCount: number;
}

function splitPath(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

export class Router {
  private readonly routes: Route[] = [];
  private readonly globalMiddlewares: Middleware[] = [];
  private fallbackHandler: Handler | null = null;

  use(mw: Middleware): this {
    this.globalMiddlewares.push(mw);
    return this;
  }

  setFallback(handler: Handler): this {
    this.fallbackHandler = handler;
    return this;
  }

  listRoutes(): Array<{ method: string; pattern: string }> {
    return this.routes.map((r) => ({ method: r.method, pattern: r.pattern }));
  }

  add(method: string, pattern: string, handler: Handler, middlewares: Middleware[] = []): this {
    const segments = splitPath(pattern);
    const wildcard = segments[segments.length - 1] === '*';
    const paramCount = segments.filter((s) => s.startsWith(':')).length;
    this.routes.push({
      method: method.toUpperCase(),
      pattern,
      segments,
      handler,
      middlewares,
      wildcard,
      paramCount,
    });
    return this;
  }

  get(pattern: string, handler: Handler, mw: Middleware[] = []): this {
    return this.add('GET', pattern, handler, mw);
  }
  post(pattern: string, handler: Handler, mw: Middleware[] = []): this {
    return this.add('POST', pattern, handler, mw);
  }
  put(pattern: string, handler: Handler, mw: Middleware[] = []): this {
    return this.add('PUT', pattern, handler, mw);
  }
  patch(pattern: string, handler: Handler, mw: Middleware[] = []): this {
    return this.add('PATCH', pattern, handler, mw);
  }
  delete(pattern: string, handler: Handler, mw: Middleware[] = []): this {
    return this.add('DELETE', pattern, handler, mw);
  }

  private match(method: string, path: string): { route: Route; params: Record<string, string> } | null {
    const segs = splitPath(path);
    let best: { route: Route; params: Record<string, string>; score: number } | null = null;
    for (const route of this.routes) {
      if (route.method !== method && !(method === 'HEAD' && route.method === 'GET')) continue;
      if (route.wildcard) {
        const prefix = route.segments.slice(0, -1);
        if (segs.length < prefix.length) continue;
        const params: Record<string, string> = {};
        let ok = true;
        for (let i = 0; i < prefix.length; i++) {
          const p = prefix[i];
          if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(segs[i]);
          else if (p !== segs[i]) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        params['*'] = segs.slice(prefix.length).map(decodeURIComponent).join('/');
        const score = 1000 + prefix.length * 10 - route.paramCount;
        if (!best || score > best.score) best = { route, params, score };
        continue;
      }
      if (route.segments.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = route.segments[i];
        if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(segs[i]);
        else if (p !== segs[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      // Prefer static routes over parameterized ones.
      const score = route.segments.length * 10 - route.paramCount * 5;
      if (!best || score > best.score) best = { route, params, score };
    }
    return best ? { route: best.route, params: best.params } : null;
  }

  async handle(c: Ctx): Promise<Response | null> {
    const matched = this.match(c.method, c.url.pathname);
    const apiFallback =
      !matched && this.fallbackHandler !== null && (c.url.pathname === '/api' || c.url.pathname.startsWith('/api/'));
    if (!matched && !apiFallback) return null;
    if (matched) {
      c.params = matched.params;
      c.state.routePattern = matched.route.pattern;
      c.state.routeMethod = matched.route.method;
    } else {
      c.params = {};
    }
    const chain = matched ? [...this.globalMiddlewares, ...matched.route.middlewares] : [...this.globalMiddlewares];
    let index = -1;
    const dispatch = async (i: number): Promise<Response> => {
      if (i <= index) throw new Error('next() called multiple times');
      index = i;
      if (i < chain.length) {
        return chain[i](c, () => dispatch(i + 1));
      }
      if (!matched) {
        const result = await this.fallbackHandler!(c);
        if (result instanceof Response) return result;
        return ok(c, result ?? null);
      }
      const result = await matched.route.handler(c);
      if (result instanceof Response) return result;
      return ok(c, result ?? null);
    };
    return dispatch(0);
  }
}

export function errorToResponse(c: Ctx, err: unknown): Response {
  const baseHeaders: Record<string, string> = c.admin?.viaApiToken ? { 'Cache-Control': 'no-store' } : {};
  if (err instanceof ApiError) {
    let msg =
      err.message.startsWith('error.') || err.message.includes('.')
        ? t(c.locale, err.message, err.messageArgs)
        : err.message;
    const headers: Record<string, string> = { ...baseHeaders, ...(err.headers || {}) };
    if (err.retryAfter > 0) {
      msg = `${msg} (${err.retryAfter}s)`;
      headers['Retry-After'] = String(err.retryAfter);
    }
    return fail(c, err.statusCode, msg, err.httpStatus, err.data, headers);
  }
  const message = err instanceof Error ? err.message : String(err);
  console.error('[unhandled]', c.requestId, c.method, c.url.pathname, message, err instanceof Error ? err.stack : '');
  return fail(c, 500, t(c.locale, 'error.internal_error'), 200, undefined, baseHeaders);
}

export function createBaseCtx(opts: {
  request: Request;
  env: AppEnv;
  db: Db;
  cache: Cache;
  storage: Storage;
  waitUntil?: (p: Promise<unknown>) => void;
  ip?: string;
}): Ctx {
  const url = new URL(opts.request.url);
  const requestId = (opts.request.headers.get('X-Request-ID') || '').trim() || uuid();
  return {
    request: opts.request,
    url,
    method: opts.request.method.toUpperCase(),
    params: {},
    query: url.searchParams,
    env: opts.env,
    db: opts.db,
    cache: opts.cache,
    storage: opts.storage,
    locale: resolveLocale(opts.request),
    requestId,
    ip: opts.ip || '',
    userAgent: opts.request.headers.get('User-Agent') || '',
    waitUntil: opts.waitUntil || (() => {}),
    state: {},
  };
}
