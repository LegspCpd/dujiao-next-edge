import { cacheGetJson, cacheSetJson, type Cache } from '../../core/cache';
import { rowInt, rowString, type Db } from '../../core/db';
import { forbidden, jsonResponse, type Ctx, type Middleware } from '../../core/http';
import { normalizeHost, resellerCfg } from './common';

export interface TenantContext {
  host: string;
  isMain: boolean;
  resellerId: number | null;
  resellerUserId: number;
  primaryDomain: string;
  unavailable: boolean;
  unavailableReason: string;
}

export function mainTenant(host = ''): TenantContext {
  return {
    host: normalizeHost(host),
    isMain: true,
    resellerId: null,
    resellerUserId: 0,
    primaryDomain: '',
    unavailable: false,
    unavailableReason: '',
  };
}

export function resellerTenant(
  host: string,
  resellerId: number,
  resellerUserId: number,
  primaryDomain: string,
): TenantContext {
  return {
    host: normalizeHost(host),
    isMain: false,
    resellerId,
    resellerUserId,
    primaryDomain: normalizeHost(primaryDomain),
    unavailable: false,
    unavailableReason: '',
  };
}

export function unavailableTenant(host: string, reason: string): TenantContext {
  return {
    host: normalizeHost(host),
    isMain: false,
    resellerId: null,
    resellerUserId: 0,
    primaryDomain: '',
    unavailable: true,
    unavailableReason: reason.trim(),
  };
}

export function isResellerTenant(tenant?: TenantContext | null): boolean {
  return !!tenant && tenant.resellerId !== null && !tenant.isMain && !tenant.unavailable;
}

export function snapshotDomain(tenant: TenantContext): string {
  const primary = (tenant.primaryDomain || '').trim();
  return normalizeHost(primary || tenant.host);
}

export function requestHost(c: Ctx): string {
  const cfg = resellerCfg(c.env);
  let raw = c.url.hostname || '';
  if (cfg.trustedForwardedHost) {
    const forwarded = (c.request.headers.get('X-Forwarded-Host') || '').trim();
    if (forwarded) raw = forwarded.split(',')[0];
  }
  return normalizeHost(raw);
}

const DOMAIN_CACHE_TTL = 300;
const DOMAIN_MISSING_CACHE_TTL = 60;

export async function resolveTenantHost(
  db: Db,
  cache: Cache,
  env: Record<string, unknown>,
  rawHost: string,
): Promise<TenantContext> {
  const cfg = resellerCfg(env);
  const host = normalizeHost(rawHost);
  if (!cfg.enabled || !host) return mainTenant(host);
  const mainHosts = new Set(cfg.mainHosts.map((h) => normalizeHost(h)).filter(Boolean));
  if (mainHosts.has(host)) return mainTenant(host);

  const cacheKey = `reseller:domain:${host}`;
  const cached = await cacheGetJson<{ resellerId: number; resellerUserId: number; primaryDomain: string }>(cache, cacheKey);
  if (cached && rowInt(cached.resellerId) > 0) {
    return resellerTenant(host, rowInt(cached.resellerId), rowInt(cached.resellerUserId), rowString(cached.primaryDomain));
  }
  const missingKey = `reseller:domain:missing:${host}`;
  if (await cache.get(missingKey)) return unavailableTenant(host, 'not_found');

  const row = await db.get<Record<string, unknown>>(
    `SELECT d.reseller_id AS reseller_id, d.domain AS domain, p.user_id AS user_id
       FROM reseller_domains d
       JOIN reseller_profiles p ON p.id = d.reseller_id AND p.deleted_at IS NULL
      WHERE d.domain = ? AND d.status = 'active' AND d.verification_status = 'verified' AND d.deleted_at IS NULL
        AND p.status = 'active'
      LIMIT 1`,
    [host],
  );
  if (!row) {
    await cache.set(missingKey, '1', DOMAIN_MISSING_CACHE_TTL);
    return unavailableTenant(host, 'not_found');
  }
  const resellerId = rowInt(row.reseller_id);
  const resellerUserId = rowInt(row.user_id);
  const primaryDomain = normalizeHost(rowString(row.domain));
  await cacheSetJson(cache, cacheKey, { resellerId, resellerUserId, primaryDomain }, DOMAIN_CACHE_TTL);
  return resellerTenant(host, resellerId, resellerUserId, primaryDomain);
}

export async function invalidateResellerTenantCache(c: Ctx, resellerId: number, extraHosts: string[] = []): Promise<void> {
  const hosts = new Set<string>();
  for (const raw of extraHosts) {
    const host = normalizeHost(raw);
    if (host) hosts.add(host);
  }
  if (resellerId > 0) {
    try {
      const rows = await c.db.all<Record<string, unknown>>('SELECT domain FROM reseller_domains WHERE reseller_id = ?', [resellerId]);
      for (const row of rows) {
        const host = normalizeHost(rowString(row.domain));
        if (host) hosts.add(host);
      }
    } catch (err) {
      console.warn('[reseller] load domains for cache invalidation failed', resellerId, err);
    }
  }
  for (const host of hosts) {
    await c.cache.delete(`reseller:domain:${host}`).catch(() => undefined);
    await c.cache.delete(`reseller:domain:missing:${host}`).catch(() => undefined);
  }
}

export function tenantFromCtx(c: Ctx): TenantContext {
  const stored = c.state.tenant as TenantContext | undefined;
  if (stored) return stored;
  if (c.reseller) {
    return resellerTenant(c.reseller.domain, c.reseller.resellerId, 0, c.reseller.domain);
  }
  return mainTenant(requestHost(c));
}

const NON_STOREFRONT_PREFIXES = [
  '/api/v1/admin',
  '/api/v1/channel',
  '/api/v1/upstream',
  '/api/v1/payments/callback',
  '/api/v1/payments/webhook',
  '/api/v1/payments/epay-redirect',
  '/health',
  '/uploads',
  '/sitemap.xml',
  '/robots.txt',
];

export function isStorefrontPath(pathname: string): boolean {
  for (const prefix of NON_STOREFRONT_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return false;
  }
  return true;
}

export function resellerTenantMiddleware(): Middleware {
  return async (c, next) => {
    if (!isStorefrontPath(c.url.pathname)) return next();
    const cfg = resellerCfg(c.env);
    if (!cfg.enabled) {
      c.state.tenant = mainTenant(requestHost(c));
      return next();
    }
    let tenant: TenantContext;
    try {
      tenant = await resolveTenantHost(c.db, c.cache, c.env, requestHost(c));
    } catch (err) {
      console.error('[reseller] resolve tenant failed', err);
      return jsonResponse({ code: 'internal_error', message: 'failed to resolve tenant' }, 500);
    }
    if (tenant.unavailable) {
      return jsonResponse({ code: 'not_found', message: 'site unavailable' }, 404);
    }
    c.state.tenant = tenant;
    if (isResellerTenant(tenant)) {
      c.reseller = { resellerId: tenant.resellerId!, domain: tenant.host, profileId: tenant.resellerId! };
    }
    return next();
  };
}

export function requireMainTenant(messageKey: string): Middleware {
  return async (c, next) => {
    if (isResellerTenant(tenantFromCtx(c))) {
      throw forbidden(messageKey);
    }
    return next();
  };
}
