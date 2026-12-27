import type { Cache } from './cache';
import { channelFail, clientIp, fail, readBodyBytes, type Ctx, type Middleware } from './http';
import { t } from './i18n';

export interface RateLimitRule {
  prefix: string;
  windowSeconds: number;
  maxRequests: number;
  blockSeconds?: number;
  messageKey?: string;
}

export type RateLimitKeyFunc = (c: Ctx) => string | Promise<string>;

interface RateLimitEntry {
  count: number;
  exp: number;
}

const RATE_LIMIT_CACHE_PREFIX = 'rate:';

async function incrementRateLimit(
  cache: Cache,
  key: string,
  rule: RateLimitRule,
): Promise<{ count: number; ttlSeconds: number }> {
  const now = Date.now();
  const cacheKey = `${RATE_LIMIT_CACHE_PREFIX}${rule.prefix}:${key}`;
  let entry: RateLimitEntry | null = null;
  const raw = await cache.get(cacheKey);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (isObj(parsed) && typeof parsed.count === 'number' && typeof parsed.exp === 'number') {
        entry = { count: parsed.count, exp: parsed.exp };
      }
    } catch {
      /* ignore */
    }
  }
  if (!entry || entry.exp <= now) {
    entry = { count: 0, exp: now + rule.windowSeconds * 1000 };
  }
  entry.count += 1;
  if (rule.blockSeconds && rule.blockSeconds > 0 && entry.count === rule.maxRequests + 1) {
    entry.exp = now + rule.blockSeconds * 1000;
  }
  const ttlSeconds = Math.max(1, Math.ceil((entry.exp - now) / 1000));
  await cache.set(cacheKey, JSON.stringify(entry), ttlSeconds);
  return { count: entry.count, ttlSeconds };
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export type RateLimitRuleSource = RateLimitRule | ((c: Ctx) => RateLimitRule);

export function rateLimit(ruleSource: RateLimitRuleSource, keyFunc?: RateLimitKeyFunc): Middleware {
  return async (c, next) => {
    const rule = typeof ruleSource === 'function' ? ruleSource(c) : ruleSource;
    if (rule.windowSeconds <= 0 || rule.maxRequests <= 0) return next();
    let key = '';
    if (keyFunc) {
      try {
        key = String((await keyFunc(c)) ?? '').trim();
      } catch {
        key = '';
      }
    }
    if (!key) key = clientIp(c) || 'unknown';
    let result: { count: number; ttlSeconds: number };
    try {
      result = await incrementRateLimit(c.cache, key, rule);
    } catch (err) {
      console.error('[ratelimit] failed', err);
      return next();
    }
    if (result.count > rule.maxRequests) {
      const waitSeconds = Math.max(1, result.ttlSeconds);
      const msgKey = rule.messageKey || 'error.rate_limited';
      const msg = t(c.locale, msgKey, [waitSeconds]);
      const headers = { 'Retry-After': String(waitSeconds) };
      if (c.url.pathname.startsWith('/api/v1/channel')) {
        return channelFail(c, 429, 429, msg, 'rate_limit_exceeded', headers);
      }
      return fail(c, 429, msg, 429, undefined, headers);
    }
    return next();
  };
}

// ---------- Key functions ----------

export function keyByIp(c: Ctx): string {
  return clientIp(c) || '';
}

export function keyByIpAndJsonField(field: string): RateLimitKeyFunc {
  return async (c: Ctx) => {
    const ip = clientIp(c) || '';
    let value = '';
    try {
      const bytes = await readBodyBytes(c);
      if (bytes.length) {
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        if (isObj(parsed) && typeof parsed[field] === 'string') value = parsed[field].trim().toLowerCase();
      }
    } catch {
      value = '';
    }
    if (!value) return ip;
    return `${value}|${ip}`;
  };
}

export function keyByUserIdAndIp(c: Ctx): string {
  const ip = clientIp(c) || '';
  if (!c.user) return ip;
  return `${c.user.userId}|${ip}`;
}

export function keyByIpAndHeader(header: string): RateLimitKeyFunc {
  return (c: Ctx) => {
    const ip = clientIp(c) || '';
    let value = c.request.headers.get(header) || '';
    if (value.length > 128) value = value.slice(0, 128);
    if (!value) return ip;
    return `${ip}|${value}`;
  };
}

// ---------- Go config.yml defaults ----------

function envInt(c: Ctx, key: string, fallback: number): number {
  const raw = c.env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
}

function ruleFromEnv(
  c: Ctx,
  prefix: string,
  envPrefix: string,
  defaults: { windowSeconds: number; maxRequests: number; blockSeconds?: number },
  messageKey: string,
): RateLimitRule {
  return {
    prefix,
    windowSeconds: envInt(c, `${envPrefix}_WINDOW_SECONDS`, defaults.windowSeconds),
    maxRequests: envInt(c, `${envPrefix}_MAX_REQUESTS`, defaults.maxRequests),
    blockSeconds: envInt(c, `${envPrefix}_BLOCK_SECONDS`, defaults.blockSeconds ?? 0),
    messageKey,
  };
}

function loginRule(c: Ctx, prefix: string): RateLimitRule {
  return {
    prefix,
    windowSeconds: envInt(c, 'LOGIN_RATE_LIMIT_WINDOW_SECONDS', 300),
    maxRequests: envInt(c, 'LOGIN_RATE_LIMIT_MAX_ATTEMPTS', 5),
    blockSeconds: envInt(c, 'LOGIN_RATE_LIMIT_BLOCK_SECONDS', 900),
    messageKey: 'error.login_too_many',
  };
}

export function loginRateLimit(keyFunc: RateLimitKeyFunc = keyByIp): Middleware {
  return rateLimit((c) => loginRule(c, 'dujiao:rate:login'), keyFunc);
}

export function adminLoginRateLimit(): Middleware {
  return rateLimit((c) => loginRule(c, 'dujiao:rate:admin_login'), keyByIp);
}

export function authRateLimit(): Middleware {
  return rateLimit(
    (c) =>
      ruleFromEnv(
        c,
        'dujiao:rate:login:auth',
        'AUTH_RATE_LIMIT',
        { windowSeconds: 300, maxRequests: 20, blockSeconds: 300 },
        'error.rate_limited',
      ),
    keyByIp,
  );
}

export function guestReadRateLimit(): Middleware {
  return rateLimit(
    (c) =>
      ruleFromEnv(
        c,
        'dujiao:rate:guest_orders:read',
        'GUEST_READ_RATE_LIMIT',
        { windowSeconds: 60, maxRequests: 120, blockSeconds: 60 },
        'error.rate_limited',
      ),
    keyByIp,
  );
}

export function guestWriteRateLimit(): Middleware {
  return rateLimit(
    (c) =>
      ruleFromEnv(
        c,
        'dujiao:rate:guest_orders:write',
        'GUEST_WRITE_RATE_LIMIT',
        { windowSeconds: 60, maxRequests: 20, blockSeconds: 300 },
        'error.rate_limited',
      ),
    keyByIp,
  );
}

export function upstreamApiRateLimit(): Middleware {
  return rateLimit(
    (c) =>
      ruleFromEnv(
        c,
        'dujiao:rate:upstream_api',
        'UPSTREAM_API_RATE_LIMIT',
        { windowSeconds: 60, maxRequests: 60, blockSeconds: 30 },
        'error.rate_limited',
      ),
    keyByIpAndHeader('Dujiao-Next-Api-Key'),
  );
}

export function channelApiRateLimit(): Middleware {
  return rateLimit(
    (c) =>
      ruleFromEnv(
        c,
        'dujiao:rate:channel_api',
        'CHANNEL_API_RATE_LIMIT',
        { windowSeconds: 60, maxRequests: 600, blockSeconds: 30 },
        'error.rate_limited',
      ),
    keyByIpAndHeader('Dujiao-Next-Channel-Key'),
  );
}

export function callbackRateLimit(): Middleware {
  return rateLimit(
    (c) =>
      ruleFromEnv(
        c,
        'dujiao:rate:callback',
        'CALLBACK_RATE_LIMIT',
        { windowSeconds: 60, maxRequests: 120, blockSeconds: 60 },
        'error.rate_limited',
      ),
    keyByIp,
  );
}

export function giftCardRedeemRateLimit(): Middleware {
  return rateLimit(
    (c) =>
      ruleFromEnv(
        c,
        'dujiao:rate:gift_card_redeem',
        'GIFT_CARD_REDEEM_RATE_LIMIT',
        { windowSeconds: 60, maxRequests: 10, blockSeconds: 300 },
        'error.rate_limited',
      ),
    keyByUserIdAndIp,
  );
}

function adminApiRule(c: Ctx, prefix: string): RateLimitRule {
  return {
    prefix,
    windowSeconds: envInt(c, 'ADMIN_API_RATE_LIMIT_WINDOW_SECONDS', 60),
    maxRequests: envInt(c, 'ADMIN_API_RATE_LIMIT_MAX_REQUESTS', 120),
    messageKey: 'error.rate_limited',
  };
}

export function adminApiTokenRateLimit(authenticated: boolean): Middleware {
  if (authenticated) {
    return rateLimit(
      (c) => adminApiRule(c, 'dujiao:rate:admin_api_token'),
      (c: Ctx) => (c.admin?.viaApiToken && c.admin.apiTokenId ? String(c.admin.apiTokenId) : ''),
    );
  }
  return rateLimit((c) => adminApiRule(c, 'dujiao:rate:admin_api_token_ip'), keyByIp);
}
