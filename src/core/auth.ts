import { verifyJwt, signJwt, sha256Hex, type JwtClaims } from './crypto';
import { rowBool, rowInt, rowJson, rowString, rowTime, type Db } from './db';
import {
  ApiError,
  clientIp,
  forbidden,
  unauthorized,
  type AdminAuth,
  type Ctx,
  type Middleware,
  type UserAuth,
} from './http';
import { t } from './i18n';
import { adminApiTokenRateLimit } from './ratelimit';
import { BUILTIN_ROLE_SEEDS } from './rbac-seeds';
import { serverConfig } from './runtime';
import { getSetting } from './settings';

// ---------- Password policy ----------

export interface PasswordPolicy {
  minLength: number;
  requireUpper: boolean;
  requireLower: boolean;
  requireNumber: boolean;
  requireSpecial: boolean;
}

export const DEFAULT_PASSWORD_POLICY: PasswordPolicy = {
  minLength: 8,
  requireUpper: true,
  requireLower: true,
  requireNumber: true,
  requireSpecial: false,
};

export interface PasswordPolicyViolation {
  key: string;
  args?: Array<string | number>;
}

function envBoolValue(env: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const value = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return fallback;
}

function envBoolFirst(env: Record<string, unknown>, keys: string[], fallback: boolean): boolean {
  for (const key of keys) {
    const raw = env[key];
    if (raw !== undefined && raw !== null && raw !== '') return envBoolValue(env, key, fallback);
  }
  return fallback;
}

export function passwordPolicyFromEnv(env: Record<string, unknown>): PasswordPolicy {
  const rawMin = env.PASSWORD_MIN_LENGTH ?? env.SECURITY_PASSWORD_POLICY_MIN_LENGTH;
  const parsedMin = rawMin === undefined || rawMin === null || rawMin === '' ? 8 : Number(rawMin);
  return {
    minLength: Number.isFinite(parsedMin) ? Math.max(0, Math.trunc(parsedMin)) : 8,
    requireUpper: envBoolFirst(env, ['PASSWORD_REQUIRE_UPPER', 'SECURITY_PASSWORD_POLICY_REQUIRE_UPPER'], true),
    requireLower: envBoolFirst(env, ['PASSWORD_REQUIRE_LOWER', 'SECURITY_PASSWORD_POLICY_REQUIRE_LOWER'], true),
    requireNumber: envBoolFirst(env, ['PASSWORD_REQUIRE_NUMBER', 'SECURITY_PASSWORD_POLICY_REQUIRE_NUMBER'], true),
    requireSpecial: envBoolFirst(env, ['PASSWORD_REQUIRE_SPECIAL', 'SECURITY_PASSWORD_POLICY_REQUIRE_SPECIAL'], false),
  };
}

export function validatePassword(
  password: string,
  policy: PasswordPolicy = DEFAULT_PASSWORD_POLICY,
): PasswordPolicyViolation | null {
  const chars = Array.from(password ?? '');
  if (policy.minLength > 0 && chars.length < policy.minLength) {
    return { key: 'error.password_min_length', args: [policy.minLength] };
  }
  let hasUpper = false;
  let hasLower = false;
  let hasNumber = false;
  let hasSpecial = false;
  for (const ch of chars) {
    if (/\p{Lu}/u.test(ch)) hasUpper = true;
    else if (/\p{Ll}/u.test(ch)) hasLower = true;
    else if (/\p{Nd}/u.test(ch)) hasNumber = true;
    else hasSpecial = true;
  }
  if (policy.requireUpper && !hasUpper) return { key: 'error.password_require_upper' };
  if (policy.requireLower && !hasLower) return { key: 'error.password_require_lower' };
  if (policy.requireNumber && !hasNumber) return { key: 'error.password_require_number' };
  if (policy.requireSpecial && !hasSpecial) return { key: 'error.password_require_special' };
  return null;
}

// ---------- JWT issuing ----------

export async function issueUserToken(
  c: Ctx,
  user: { id: number; email: string; token_version: number },
  opts: { rememberMe?: boolean; resellerId?: number } = {},
): Promise<{ token: string; expiresAt: string }> {
  const cfg = serverConfig(c.env);
  const baseHours = cfg.userJwtExpireHours > 0 ? cfg.userJwtExpireHours : 24;
  const hours = opts.rememberMe ? (cfg.userJwtRememberHours > 0 ? cfg.userJwtRememberHours : baseHours) : baseHours;
  const now = Math.floor(Date.now() / 1000);
  const exp = now + hours * 3600;
  const claims: JwtClaims = {
    user_id: user.id,
    email: user.email,
    token_version: user.token_version,
    typ: 'access',
    rid: opts.resellerId ?? 0,
    iat: now,
    exp,
  };
  const token = await signJwt(claims, cfg.userJwtSecret);
  return { token, expiresAt: new Date(exp * 1000).toISOString() };
}

export async function issueAdminToken(
  c: Ctx,
  admin: { id: number; username: string; token_version: number },
  sessionStartedAt?: number,
): Promise<{ token: string; expiresAt: string }> {
  const cfg = serverConfig(c.env);
  const now = Math.floor(Date.now() / 1000);
  let sst = sessionStartedAt && sessionStartedAt > 0 ? sessionStartedAt : now;
  if (sst > now) sst = now;
  let exp = now + cfg.jwtExpireHours * 3600;
  if (cfg.jwtMaxSessionHours > 0) {
    const limit = sst + cfg.jwtMaxSessionHours * 3600;
    if (now >= limit) throw new ApiError(401, 'error.session_expired');
    if (limit < exp) exp = limit;
  }
  const claims: JwtClaims = {
    admin_id: admin.id,
    username: admin.username,
    token_version: admin.token_version,
    typ: 'access',
    sst,
    iat: now,
    exp,
  };
  const token = await signJwt(claims, cfg.jwtSecret);
  return { token, expiresAt: new Date(exp * 1000).toISOString() };
}

// ---------- Middleware ----------

function issuedAfterInvalidBefore(iat: unknown, invalidBefore: string | null): boolean {
  if (!invalidBefore) return true;
  if (typeof iat !== 'number') return false;
  const invalidMs = new Date(invalidBefore).getTime();
  if (Number.isNaN(invalidMs)) return true;
  return iat >= Math.floor(invalidMs / 1000);
}

export function requireUser(): Middleware {
  return async (c, next) => {
    const cfg = serverConfig(c.env);
    if (!cfg.userJwtSecret) throw unauthorized('error.jwt_secret_missing');
    const header = c.request.headers.get('Authorization') || '';
    if (!header) throw unauthorized('error.auth_header_missing');
    const parts = header.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') throw unauthorized('error.auth_header_invalid');
    const claims = await verifyJwt(parts[1], cfg.userJwtSecret);
    if (!claims || !claims.user_id) throw unauthorized('error.token_invalid');
    if (claims.typ && claims.typ !== 'access') throw unauthorized('error.token_invalid');
    const rid = Number(claims.rid ?? 0);
    if (rid !== (c.reseller?.resellerId ?? 0)) throw unauthorized('error.token_invalid');
    const row = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [
      rowInt(claims.user_id),
    ]);
    if (!row) throw unauthorized('error.token_invalid');
    if (rowString(row.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');
    if (rowInt(row.token_version) !== Number(claims.token_version ?? 0)) throw unauthorized('error.token_revoked');
    if (!issuedAfterInvalidBefore(claims.iat, rowTime(row.token_invalid_before))) throw unauthorized('error.token_revoked');
    const user: UserAuth = {
      userId: rowInt(row.id),
      email: rowString(row.email),
      tokenVersion: rowInt(row.token_version),
      resellerId: rid,
    };
    c.user = user;
    return next();
  };
}

export function optionalUser(): Middleware {
  return async (c, next) => {
    const header = c.request.headers.get('Authorization') || '';
    if (header) {
      try {
        await requireUser()(c, async () => new Response(null));
      } catch {
        /* ignore invalid token for optional auth */
      }
    }
    return next();
  };
}

const API_TOKEN_PREFIX = 'dj_admin_';

const API_TOKEN_BUSINESS_ROUTES = new Set<string>([
  'GET /api/v1/admin/products',
  'GET /api/v1/admin/products/:id',
  'POST /api/v1/admin/products',
  'PUT /api/v1/admin/products/:id',
  'PATCH /api/v1/admin/products/:id',
  'PATCH /api/v1/admin/products/:id/wholesale-prices',
  'DELETE /api/v1/admin/products/:id',
  'POST /api/v1/admin/products/batch-status',
  'POST /api/v1/admin/products/batch-category',
  'POST /api/v1/admin/products/batch-stock-display',
  'POST /api/v1/admin/products/batch-purchase-type',
  'POST /api/v1/admin/products/batch-delete',
  'GET /api/v1/admin/categories',
  'POST /api/v1/admin/categories',
  'PUT /api/v1/admin/categories/:id',
  'PATCH /api/v1/admin/categories/:id/active',
  'DELETE /api/v1/admin/categories/:id',
  'GET /api/v1/admin/card-secrets',
  'POST /api/v1/admin/card-secrets/batch',
  'POST /api/v1/admin/card-secrets/import',
  'PUT /api/v1/admin/card-secrets/:id',
  'PATCH /api/v1/admin/card-secrets/batch-status',
  'POST /api/v1/admin/card-secrets/batch-delete',
  'POST /api/v1/admin/card-secrets/export',
  'POST /api/v1/admin/card-secrets/export-available',
  'GET /api/v1/admin/card-secrets/stats',
  'GET /api/v1/admin/card-secrets/batches',
  'GET /api/v1/admin/card-secrets/template',
  'GET /api/v1/admin/orders',
  'GET /api/v1/admin/orders/:id',
  'GET /api/v1/admin/orders/:id/fulfillment/download',
  'POST /api/v1/admin/fulfillments',
  'GET /api/v1/admin/order-refunds',
  'GET /api/v1/admin/order-refunds/:id',
  'GET /api/v1/admin/payments',
  'GET /api/v1/admin/payments/:id',
  'GET /api/v1/admin/users/:id/wallet',
  'GET /api/v1/admin/users/:id/wallet/transactions',
  'GET /api/v1/admin/wallet/recharges',
]);

const API_TOKEN_FINANCIAL_ROUTES = new Set<string>([
  'PATCH /api/v1/admin/orders/:id',
  'POST /api/v1/admin/orders/:id/refund-to-wallet',
  'POST /api/v1/admin/orders/:id/manual-refund',
  'POST /api/v1/admin/orders/:id/manual-confirm-payment',
  'PATCH /api/v1/admin/order-refunds/:id/payment-fee',
  'POST /api/v1/admin/users/:id/wallet/adjust',
]);

function parseIpv4(ip: string): bigint | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  let value = 0n;
  for (let i = 1; i <= 4; i++) {
    if (m[i].length > 1 && m[i].startsWith('0')) return null;
    const n = Number(m[i]);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseIpv6(ip: string): bigint | null {
  if (!ip.includes(':')) return null;
  let addr = ip.toLowerCase();
  if (addr.includes('%')) return null;
  let tail: bigint | null = null;
  const lastColon = addr.lastIndexOf(':');
  const tailPart = addr.slice(lastColon + 1);
  if (tailPart.includes('.')) {
    const v4 = parseIpv4(tailPart);
    if (v4 === null) return null;
    tail = v4;
    addr = addr.slice(0, lastColon + 1) + '0:0';
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) | BigInt(parseInt(g, 16));
  }
  if (tail !== null) value = (value & ~0xffffffffn) | tail;
  return value;
}

function ipToBigInt(ip: string): { value: bigint; bits: number } | null {
  const trimmed = ip.trim();
  if (!trimmed) return null;
  const v4 = parseIpv4(trimmed);
  if (v4 !== null) return { value: v4, bits: 32 };
  const v6 = parseIpv6(trimmed);
  if (v6 === null) return null;
  if (v6 >> 32n === 0xffffn) return { value: v6 & 0xffffffffn, bits: 32 };
  return { value: v6, bits: 128 };
}

function parseWhitelistEntry(entry: string): { value: bigint; bits: number; prefix: number } | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  const addrPart = slash >= 0 ? trimmed.slice(0, slash) : trimmed;
  const prefixPart = slash >= 0 ? trimmed.slice(slash + 1) : '';
  if (slash >= 0 && !/^\d{1,3}$/.test(prefixPart)) return null;
  const v4 = parseIpv4(addrPart);
  if (v4 !== null) {
    const prefix = slash >= 0 ? Number(prefixPart) : 32;
    if (prefix > 32) return null;
    const shift = BigInt(32 - prefix);
    return { value: (v4 >> shift) << shift, bits: 32, prefix };
  }
  const v6 = parseIpv6(addrPart);
  if (v6 === null) return null;
  const prefix = slash >= 0 ? Number(prefixPart) : 128;
  if (prefix > 128) return null;
  if (v6 >> 32n === 0xffffn) {
    if (prefix < 96) return null;
    const v4val = v6 & 0xffffffffn;
    const p = prefix - 96;
    const shift = BigInt(32 - p);
    return { value: (v4val >> shift) << shift, bits: 32, prefix: p };
  }
  const shift = BigInt(128 - prefix);
  return { value: (v6 >> shift) << shift, bits: 128, prefix };
}

function formatIp(value: bigint, bits: number): string {
  if (bits === 32) {
    const parts: string[] = [];
    for (let i = 3; i >= 0; i--) parts.push(String((value >> BigInt(i * 8)) & 0xffn));
    return parts.join('.');
  }
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((value >> BigInt(i * 16)) & 0xffffn));
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  if (bestLen < 2) return groups.map((g) => g.toString(16)).join(':');
  const head = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
  const tail = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
  return `${head}::${tail}`;
}

export function canonicalizeIpOrCidr(entry: string): string | null {
  const parsed = parseWhitelistEntry(entry);
  if (!parsed) return null;
  const addr = formatIp(parsed.value, parsed.bits);
  if (parsed.prefix === parsed.bits) return addr;
  return `${addr}/${parsed.prefix}`;
}

function ipAllowedByWhitelist(entries: string[], source: string): boolean {
  if (!entries.length) return true;
  if (entries.length > 100) return false;
  const src = ipToBigInt(source);
  if (!src) return false;
  let matched = false;
  for (const entry of entries) {
    const parsed = parseWhitelistEntry(entry);
    if (!parsed) return false;
    if (parsed.bits !== src.bits) continue;
    const shift = BigInt(parsed.bits - parsed.prefix);
    if (parsed.value >> shift === src.value >> shift) matched = true;
  }
  return matched;
}

async function recordAdminApiTokenAudit(
  c: Ctx,
  admin: AdminAuth,
  tokenId: number,
  detail: Record<string, unknown>,
): Promise<void> {
  try {
    const id = await c.db.nextId('authz_audit_logs');
    await c.db.run(
      `INSERT INTO authz_audit_logs (id, operator_admin_id, operator_username, target_admin_id, target_username, action, role, object, method, request_id, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        admin.adminId,
        admin.username,
        admin.adminId,
        '',
        'admin_api_token_request',
        '',
        String(c.state.routePattern || c.url.pathname),
        c.method,
        c.requestId,
        JSON.stringify(detail),
        new Date().toISOString(),
      ],
    );
  } catch (err) {
    console.error('[authz:api-token-audit]', err);
  }
}

async function authenticateAdminApiToken(c: Ctx, secret: string): Promise<AdminAuth | null> {
  if (secret.length !== API_TOKEN_PREFIX.length + 64 || !secret.startsWith(API_TOKEN_PREFIX)) return null;
  const hexPart = secret.slice(API_TOKEN_PREFIX.length);
  if (!/^[0-9a-f]{64}$/.test(hexPart)) return null;
  const digest = await sha256Hex(secret);
  const token = await c.db.get<Record<string, unknown>>('SELECT * FROM admin_api_tokens WHERE digest = ?', [digest]);
  if (!token) return null;
  if (rowTime(token.revoked_at)) return null;
  const expiresAt = rowTime(token.expires_at);
  if (!expiresAt || Date.now() >= new Date(expiresAt).getTime()) return null;
  const adminRow = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [
    rowInt(token.admin_id),
  ]);
  if (!adminRow) return null;
  if (rowBool(adminRow.is_super)) return null;
  if (rowInt(adminRow.token_version) !== rowInt(token.admin_token_version)) return null;
  const invalidBefore = rowTime(adminRow.token_invalid_before);
  const createdAt = rowTime(token.created_at);
  if (invalidBefore && createdAt && new Date(createdAt).getTime() <= new Date(invalidBefore).getTime()) return null;
  const totpEnabledAt = rowTime(adminRow.totp_enabled_at);
  if (totpEnabledAt && createdAt && new Date(createdAt).getTime() <= new Date(totpEnabledAt).getTime()) return null;
  const admin: AdminAuth = {
    adminId: rowInt(adminRow.id),
    username: rowString(adminRow.username),
    tokenVersion: rowInt(adminRow.token_version),
    isSuper: false,
    sessionStartedAt: 0,
    viaApiToken: true,
    apiTokenId: rowInt(token.id),
  };
  const whitelist = rowJson<unknown>(token.ip_whitelist, []);
  const entries = Array.isArray(whitelist) ? whitelist.map((x) => String(x)) : [];
  const sourceIp = clientIp(c);
  if (!ipAllowedByWhitelist(entries, sourceIp)) {
    await recordAdminApiTokenAudit(c, admin, admin.apiTokenId!, {
      token_id: admin.apiTokenId,
      http_status: 403,
      status_code: 403,
      client_ip: sourceIp,
      denial_reason: 'ip_not_allowed',
    });
    throw new ApiError(403, 'error.admin_api_token_ip_forbidden', 403);
  }
  await c.db.run('UPDATE admin_api_tokens SET last_used_at = ? WHERE id = ?', [new Date().toISOString(), rowInt(token.id)]);
  return admin;
}

export function requireAdmin(): Middleware {
  return async (c, next) => {
    const cfg = serverConfig(c.env);
    if (!cfg.jwtSecret) throw unauthorized('error.jwt_secret_missing');
    const header = c.request.headers.get('Authorization') || '';
    if (!header) throw unauthorized('error.auth_header_missing');
    const parts = header.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') throw unauthorized('error.auth_header_invalid');
    if (parts[1].startsWith(API_TOKEN_PREFIX)) {
      const preLimited = await adminApiTokenRateLimit(false)(c, async () => new Response(null, { status: 204 }));
      if (preLimited.status === 429) return preLimited;
      const apiAdmin = await authenticateAdminApiToken(c, parts[1]);
      if (!apiAdmin) throw unauthorized('error.token_invalid');
      c.admin = apiAdmin;
      const postLimited = await adminApiTokenRateLimit(true)(c, async () => new Response(null, { status: 204 }));
      if (postLimited.status === 429) return postLimited;
      const sourceIp = clientIp(c);
      let res: Response | null = null;
      let failure: unknown = null;
      try {
        res = await next();
      } catch (err) {
        failure = err;
      }
      const isGet = c.method.toUpperCase() === 'GET';
      const errStatus = failure instanceof ApiError ? failure.httpStatus : failure ? 500 : 0;
      const errCode = failure instanceof ApiError ? failure.statusCode : failure ? 500 : 0;
      const httpStatus = res ? res.status : errStatus;
      const forbidden = httpStatus === 403 || errCode === 403;
      if (!isGet || forbidden) {
        await recordAdminApiTokenAudit(c, apiAdmin, apiAdmin.apiTokenId!, {
          token_id: apiAdmin.apiTokenId,
          http_status: httpStatus,
          status_code: errCode,
          client_ip: sourceIp,
          denial_reason: '',
        });
      }
      if (failure) throw failure;
      const headers = new Headers(res!.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(res!.body, { status: res!.status, headers });
    }
    const claims = await verifyJwt(parts[1], cfg.jwtSecret);
    if (!claims || !claims.admin_id) throw unauthorized('error.token_invalid');
    if (claims.typ && claims.typ !== 'access') throw unauthorized('error.token_invalid');
    const row = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [
      rowInt(claims.admin_id),
    ]);
    if (!row) throw unauthorized('error.token_invalid');
    if (rowInt(row.token_version) !== Number(claims.token_version ?? 0)) throw unauthorized('error.token_revoked');
    if (!issuedAfterInvalidBefore(claims.iat, rowTime(row.token_invalid_before))) throw unauthorized('error.token_revoked');
    const admin: AdminAuth = {
      adminId: rowInt(row.id),
      username: rowString(row.username),
      tokenVersion: rowInt(row.token_version),
      isSuper: rowBool(row.is_super),
      sessionStartedAt: Number(claims.sst ?? 0),
    };
    c.admin = admin;
    return next();
  };
}

// ---------- RBAC (Casbin-compatible rules in casbin_rule) ----------

interface PolicyRule {
  subject: string;
  object: string;
  action: string;
}

interface GroupRule {
  subject: string;
  role: string;
}

interface RbacState {
  policies: PolicyRule[];
  groups: GroupRule[];
}

const RBAC_CACHE_KEY = 'rbac:state';

async function loadRbacState(c: Ctx): Promise<RbacState> {
  const cached = await c.cache.get(RBAC_CACHE_KEY);
  if (cached) {
    try {
      return JSON.parse(cached) as RbacState;
    } catch {
      /* ignore */
    }
  }
  const state = await reconcileBuiltinRoles(c);
  await c.cache.set(RBAC_CACHE_KEY, JSON.stringify(state), 30);
  return state;
}

async function reconcileBuiltinRoles(c: Ctx): Promise<RbacState> {
  const anchor = 'role:__anchor__';
  const desiredGroups = new Set<string>();
  const desiredPolicies = new Set<string>();
  const immutableRoles = new Set<string>();
  for (const seed of BUILTIN_ROLE_SEEDS) {
    const role = `role:${seed.role}`;
    desiredGroups.add(`${role}|${anchor}`);
    for (const parent of seed.inherits) desiredGroups.add(`${role}|role:${parent}`);
    for (const p of seed.policies) {
      desiredPolicies.add(`${role}|${normalizeRbacObject(p.object)}|${p.action.toUpperCase()}`);
    }
    if (seed.immutable) immutableRoles.add(role);
  }
  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = await c.db.all<Record<string, unknown>>('SELECT id, ptype, v0, v1, v2 FROM casbin_rule');
  } catch {
    rows = [];
  }
  const existingGroups = new Set<string>();
  const existingPolicies = new Set<string>();
  const staleIds: number[] = [];
  const normalizeIds: Array<{ id: number; object: string; action: string }> = [];
  for (const row of rows) {
    const ptype = rowString(row.ptype);
    const v0 = rowString(row.v0);
    const v1 = rowString(row.v1);
    const v2 = rowString(row.v2);
    if (ptype === 'g') {
      const key = `${v0}|${v1}`;
      existingGroups.add(key);
      if (immutableRoles.has(v0) && !desiredGroups.has(key)) staleIds.push(rowInt(row.id));
    } else if (ptype === 'p') {
      const object = normalizeRbacObject(v1);
      const action = v2.toUpperCase();
      const key = `${v0}|${object}|${action}`;
      existingPolicies.add(key);
      if (immutableRoles.has(v0)) {
        if (!desiredPolicies.has(key)) staleIds.push(rowInt(row.id));
        else if (object !== v1 || action !== v2) normalizeIds.push({ id: rowInt(row.id), object, action });
      }
    }
  }
  let changed = false;
  try {
    for (const id of staleIds) {
      await c.db.run('DELETE FROM casbin_rule WHERE id = ?', [id]);
      changed = true;
    }
    for (const item of normalizeIds) {
      await c.db.run('UPDATE casbin_rule SET v1 = ?, v2 = ? WHERE id = ?', [item.object, item.action, item.id]);
      changed = true;
    }
    for (const key of desiredGroups) {
      if (existingGroups.has(key)) continue;
      const sep = key.indexOf('|');
      const subject = key.slice(0, sep);
      const role = key.slice(sep + 1);
      await c.db.run(
        `INSERT INTO casbin_rule (ptype, v0, v1) SELECT 'g', ?, ? WHERE NOT EXISTS (SELECT 1 FROM casbin_rule WHERE ptype = 'g' AND v0 = ? AND v1 = ?)`,
        [subject, role, subject, role],
      );
      changed = true;
    }
    for (const key of desiredPolicies) {
      if (existingPolicies.has(key)) continue;
      const [subject, object, action] = key.split('|');
      await c.db.run(
        `INSERT INTO casbin_rule (ptype, v0, v1, v2) SELECT 'p', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM casbin_rule WHERE ptype = 'p' AND v0 = ? AND v1 = ? AND v2 = ?)`,
        [subject, object, action, subject, object, action],
      );
      changed = true;
    }
  } catch (err) {
    console.error('[rbac] reconcile failed', err);
  }
  if (changed) await c.cache.delete(RBAC_CACHE_KEY);
  let finalRows: Array<Record<string, unknown>> = [];
  try {
    finalRows = await c.db.all<Record<string, unknown>>('SELECT ptype, v0, v1, v2 FROM casbin_rule');
  } catch {
    finalRows = rows;
  }
  const policies: PolicyRule[] = [];
  const groups: GroupRule[] = [];
  for (const row of finalRows) {
    const ptype = rowString(row.ptype);
    if (ptype === 'p') policies.push({ subject: rowString(row.v0), object: rowString(row.v1), action: rowString(row.v2) });
    else if (ptype === 'g') groups.push({ subject: rowString(row.v0), role: rowString(row.v1) });
  }
  return { policies, groups };
}

export async function seedBuiltinRoles(c: Ctx): Promise<RbacState> {
  const state = await reconcileBuiltinRoles(c);
  await c.cache.delete(RBAC_CACHE_KEY);
  return state;
}

export async function invalidateRbacCache(c: Ctx): Promise<void> {
  await c.cache.delete(RBAC_CACHE_KEY);
}

export function keyMatch2(path: string, pattern: string): boolean {
  if (pattern === '*') return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/:([^/]+)/g, '/[^/]+')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(path);
}

function collectRoles(state: RbacState, subject: string): Set<string> {
  const roles = new Set<string>();
  const queue = [subject];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const g of state.groups) {
      if (g.subject === cur && !roles.has(g.role)) {
        roles.add(g.role);
        queue.push(g.role);
      }
    }
  }
  return roles;
}

export function normalizeRbacObject(raw: string): string {
  let normalized = (raw || '').trim();
  if (!normalized) return '/';
  if (!normalized.startsWith('/')) normalized = '/' + normalized;
  if (normalized.startsWith('/api/v1/')) return normalized.slice('/api/v1'.length);
  if (normalized === '/api/v1') return '/';
  return normalized;
}

export async function enforceAdmin(c: Ctx, adminId: number, path: string, method: string): Promise<boolean> {
  const state = await loadRbacState(c);
  const subject = `admin:${adminId}`;
  const roles = collectRoles(state, subject);
  roles.add(subject);
  const act = method.toUpperCase();
  const obj = normalizeRbacObject(path);
  for (const p of state.policies) {
    if (!roles.has(p.subject)) continue;
    if (p.action !== '*' && p.action.toUpperCase() !== act) continue;
    if (keyMatch2(obj, p.object)) return true;
  }
  return false;
}

const PAYMENT_PROTECTED_ROUTES = new Set<string>([
  'GET /api/v1/admin/affiliates/commissions',
  'GET /api/v1/admin/affiliates/withdraws',
  'POST /api/v1/admin/affiliates/withdraws/:id/reject',
  'POST /api/v1/admin/affiliates/withdraws/:id/pay',
  'GET /api/v1/admin/resellers/operations/finance',
  'GET /api/v1/admin/resellers/ledger-entries',
  'GET /api/v1/admin/resellers/balance-accounts',
  'GET /api/v1/admin/resellers/withdraws',
  'POST /api/v1/admin/resellers/withdraws/:id/reject',
  'POST /api/v1/admin/resellers/withdraws/:id/pay',
  'POST /api/v1/admin/payment-channels',
  'GET /api/v1/admin/payment-channels',
  'GET /api/v1/admin/payment-channels/checkout-default',
  'PUT /api/v1/admin/payment-channels/checkout-default',
  'GET /api/v1/admin/payment-channels/:id',
  'POST /api/v1/admin/payment-channels/:id/wechatpay-public-key-test',
  'PUT /api/v1/admin/payment-channels/:id',
  'DELETE /api/v1/admin/payment-channels/:id',
  'GET /api/v1/admin/payments',
  'GET /api/v1/admin/payments/export',
  'GET /api/v1/admin/payments/:id',
  'POST /api/v1/admin/orders/:id/manual-confirm-payment',
  'GET /api/v1/admin/users/:id/wallet',
  'GET /api/v1/admin/users/:id/wallet/transactions',
  'POST /api/v1/admin/users/:id/wallet/adjust',
  'GET /api/v1/admin/wallet/recharges',
  'GET /api/v1/admin/wallet/recharges/:id',
  'POST /api/v1/admin/wallet/recharges/:id/manual-confirm-payment',
  'POST /api/v1/admin/wallet/recharges/:id/manual-refund',
  'POST /api/v1/admin/reconciliation/run',
  'GET /api/v1/admin/reconciliation/jobs',
  'GET /api/v1/admin/reconciliation/jobs/:id',
  'PUT /api/v1/admin/reconciliation/items/:id/resolve',
]);

const COMPLIANCE_SETTING_KEY = 'compliance.acknowledgement.v1';

async function enforcePaymentCompliance(c: Ctx): Promise<void> {
  const value = await getSetting(c.db, COMPLIANCE_SETTING_KEY);
  if (value && value.acknowledged === true) return;
  if (c.admin?.isSuper) throw new ApiError(403, 'compliance_required');
  throw new ApiError(403, 'compliance_required_by_super_admin');
}

export function requireAdminRbac(): Middleware {
  return async (c, next) => {
    if (!c.admin) throw unauthorized('error.unauthorized');
    const resource = String(c.state.routePattern || c.url.pathname);
    if (!c.admin.isSuper) {
      const allowed = await enforceAdmin(c, c.admin.adminId, resource, c.method);
      if (!allowed) throw forbidden('error.forbidden');
    }
    const routeKey = `${String(c.state.routeMethod || c.method).toUpperCase()} ${resource}`;
    if (c.admin.viaApiToken) {
      if (API_TOKEN_FINANCIAL_ROUTES.has(routeKey)) {
        await enforcePaymentCompliance(c);
      } else if (!API_TOKEN_BUSINESS_ROUTES.has(routeKey)) {
        throw new ApiError(403, 'error.admin_api_token_access', 403);
      }
    }
    if (PAYMENT_PROTECTED_ROUTES.has(routeKey)) {
      await enforcePaymentCompliance(c);
    }
    return next();
  };
}

export async function assignAdminRole(c: Ctx, adminId: number, role: string): Promise<void> {
  const normalized = role.startsWith('role:') ? role : `role:${role}`;
  await c.db.run(`INSERT INTO casbin_rule (ptype, v0, v1) VALUES ('g', ?, ?)`, [`admin:${adminId}`, normalized]);
  await invalidateRbacCache(c);
}

export async function listAdminRoles(c: Ctx, adminId: number): Promise<string[]> {
  const state = await loadRbacState(c);
  const roles = collectRoles(state, `admin:${adminId}`);
  return [...roles].filter((r) => r.startsWith('role:') && r !== 'role:__anchor__').map((r) => r.slice(5));
}

export function localizedError(c: Ctx, err: unknown): string {
  if (err instanceof ApiError) return t(c.locale, err.message);
  return t(c.locale, 'error.internal_error');
}
