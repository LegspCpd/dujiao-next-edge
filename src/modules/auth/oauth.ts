import { issueUserToken, requireUser, validatePassword } from '../../core/auth';
import {
  base64UrlDecode,
  base64UrlEncode,
  bytesToHex,
  fromUtf8,
  hashPassword,
  randomBytes,
  randomHex,
  sha256Hex,
  signJwt,
  timingSafeEqual,
  utf8,
  verifyJwt,
  verifyPassword,
} from '../../core/crypto';
import { rowBool, rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, badRequest, forbidden, notFound, ok, readJson, unauthorized, type Ctx, type Router } from '../../core/http';
import { isValidBareEmailAddress } from '../../core/mailer';
import { keyByUserIdAndIp, loginRateLimit } from '../../core/ratelimit';
import { serverConfig } from '../../core/runtime';
import { normalizeHost } from '../reseller/common';
import { tenantFromCtx } from '../reseller/tenant';
import { getGoogleAuthConfig, getRegistrationConfig, getTelegramAuthConfig, parseBool } from '../../core/settings';
import {
  consumeInviteCode,
  findUserByEmail,
  findUserById,
  inviteCodeUsable,
  releaseInviteCode,
  isTelegramPlaceholderEmail,
  nicknameFromEmail,
  normalizeEmail,
  recordUserLogin,
  sendVerifyCode,
  userProfileResponse,
  verifyEmailCode,
} from './routes';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_JWKS_CACHE_KEY = 'google:jwks';
const TELEGRAM_OIDC_AUTH_ENDPOINT = 'https://oauth.telegram.org/auth';
const TELEGRAM_OIDC_TOKEN_ENDPOINT = 'https://oauth.telegram.org/token';
const TELEGRAM_OIDC_JWKS_ENDPOINT = 'https://oauth.telegram.org/.well-known/jwks.json';
const TELEGRAM_OIDC_JWKS_CACHE_KEY = 'telegram:oidc:jwks';
const GOOGLE_REDIRECT_INTENT_COOKIE = '__Host-dujiao_google_state';
const GOOGLE_REDIRECT_HANDOFF_COOKIE = '__Host-dujiao_google_handoff';
const GOOGLE_REDIRECT_INTENT_TTL = 600;
const GOOGLE_REDIRECT_HANDOFF_TTL = 120;

// ---------- small helpers ----------

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

async function hmacSha256Bytes(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', keyBytes as unknown as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, utf8(message) as unknown as BufferSource);
  return new Uint8Array(sig);
}

async function hmacSha256HexBytes(keyBytes: Uint8Array, message: string): Promise<string> {
  return bytesToHex(await hmacSha256Bytes(keyBytes, message));
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', utf8(input) as unknown as BufferSource);
  return new Uint8Array(digest);
}

function parseCookies(request: Request): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    (out[name] ||= []).push(value);
  }
  return out;
}

function singleCookie(request: Request, name: string): string | null {
  const values = parseCookies(request)[name];
  if (!values || values.length !== 1 || !values[0]) return null;
  return values[0];
}

function cookieHeader(name: string, value: string, maxAge: number, sameSite: 'None' | 'Lax'): string {
  const expires = maxAge > 0 ? new Date(Date.now() + maxAge * 1000).toUTCString() : new Date(1000).toUTCString();
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; Expires=${expires}; HttpOnly; Secure; SameSite=${sameSite}`;
}

function appendCookie(headers: Headers, cookie: string): void {
  headers.append('Set-Cookie', cookie);
}

function randomHandle(): string {
  return base64UrlEncode(randomBytes(32));
}

function validHandle(value: string): boolean {
  if (!value || value.length !== 43) return false;
  try {
    const decoded = base64UrlDecode(value);
    return decoded.length === 32 && base64UrlEncode(decoded) === value;
  } catch {
    return false;
  }
}

function displayNameSanitize(name: string): string {
  const clean = String(name || '').replace(/[<>"'`\u0000-\u001f\u007f]/g, '').trim();
  return Array.from(clean).slice(0, 32).join('');
}

function telegramPlaceholderEmail(providerUserId: string): string {
  const id = str(providerUserId) || 'unknown';
  return `telegram_${id}@login.local`;
}

function telegramDisplayName(providerUserId: string, username: string, firstName: string, lastName: string): string {
  const full = `${firstName || ''} ${lastName || ''}`.trim();
  if (full) return displayNameSanitize(full) || 'Telegram User';
  if (username) return displayNameSanitize(username) || 'Telegram User';
  if (providerUserId) return displayNameSanitize(`telegram_${providerUserId}`) || 'Telegram User';
  return 'Telegram User';
}

// ---------- Google config + credential verification ----------

interface GoogleConfig {
  enabled: boolean;
  client_id: string;
}

async function loadGoogleConfig(db: Db): Promise<GoogleConfig> {
  const raw = await getGoogleAuthConfig(db);
  return { enabled: parseBool(raw.enabled, false), client_id: str(raw.client_id) };
}

interface GoogleVerified {
  sub: string;
  email: string;
  name: string;
  picture: string;
  hd: string;
  emailAuthoritative: boolean;
  authAt: string;
  clientId: string;
}

const GOOGLE_JWKS_FORCE_REFRESH_KEY = 'google:jwks:force_refresh';
const GOOGLE_JWKS_FORCE_REFRESH_COOLDOWN_MS = 5000;

async function fetchGoogleJwks(c: Ctx, force = false): Promise<Record<string, { n: string; e: string }>> {
  if (!force) {
    const cached = await c.cache.get(GOOGLE_JWKS_CACHE_KEY);
    if (cached) {
      try {
        const parsed = JSON.parse(cached);
        if (isObj(parsed) && Object.keys(parsed).length) return parsed;
      } catch {
        /* ignore */
      }
    }
  } else {
    const last = await c.cache.get(GOOGLE_JWKS_FORCE_REFRESH_KEY);
    const lastAt = Number(last || 0);
    if (Number.isFinite(lastAt) && lastAt > 0 && Date.now() - lastAt < GOOGLE_JWKS_FORCE_REFRESH_COOLDOWN_MS) {
      const cached = await c.cache.get(GOOGLE_JWKS_CACHE_KEY);
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (isObj(parsed) && Object.keys(parsed).length) return parsed;
        } catch {
          /* ignore */
        }
      }
      return {};
    }
  }
  let res: Response;
  try {
    res = await fetch(GOOGLE_JWKS_URL, { headers: { Accept: 'application/json' } });
  } catch {
    if (force) await c.cache.set(GOOGLE_JWKS_FORCE_REFRESH_KEY, String(Date.now()), 60).catch(() => {});
    throw new ApiError(500, 'error.google_service_unavailable');
  }
  if (!res.ok) {
    if (force) await c.cache.set(GOOGLE_JWKS_FORCE_REFRESH_KEY, String(Date.now()), 60).catch(() => {});
    throw new ApiError(500, 'error.google_service_unavailable');
  }
  let body: any;
  try {
    body = await res.json();
  } catch {
    if (force) await c.cache.set(GOOGLE_JWKS_FORCE_REFRESH_KEY, String(Date.now()), 60).catch(() => {});
    throw new ApiError(500, 'error.google_service_unavailable');
  }
  const keys: Record<string, { n: string; e: string }> = {};
  for (const item of Array.isArray(body?.keys) ? body.keys : []) {
    if (!isObj(item) || item.kty !== 'RSA' || !str(item.kid)) continue;
    if (item.use && item.use !== 'sig') continue;
    if (item.alg && item.alg !== 'RS256') continue;
    if (!str(item.n) || !str(item.e)) continue;
    keys[str(item.kid)] = { n: str(item.n), e: str(item.e) };
  }
  if (!Object.keys(keys).length) {
    if (force) await c.cache.set(GOOGLE_JWKS_FORCE_REFRESH_KEY, String(Date.now()), 60).catch(() => {});
    throw new ApiError(500, 'error.google_service_unavailable');
  }
  let ttl = 3600;
  const m = (res.headers.get('Cache-Control') || '').match(/max-age=(\d+)/i);
  if (m) ttl = Math.max(60, Math.min(Number(m[1]) || 3600, 86400));
  await c.cache.set(GOOGLE_JWKS_CACHE_KEY, JSON.stringify(keys), ttl);
  if (force) await c.cache.set(GOOGLE_JWKS_FORCE_REFRESH_KEY, String(Date.now()), 60).catch(() => {});
  return keys;
}

async function verifyRs256Jwt(
  token: string,
  jwks: Record<string, { n: string; e: string }>,
  options?: { allowSingleKey?: boolean },
): Promise<{ header: Record<string, any>; payload: Record<string, any> } | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header: Record<string, any>;
  let payload: Record<string, any>;
  try {
    header = JSON.parse(fromUtf8(base64UrlDecode(parts[0])));
    payload = JSON.parse(fromUtf8(base64UrlDecode(parts[1])));
  } catch {
    return null;
  }
  if (!isObj(header) || !isObj(payload)) return null;
  if (header.alg !== 'RS256') return null;
  const kid = str(header.kid);
  let jwk = kid ? jwks[kid] : undefined;
  if (!jwk && options?.allowSingleKey) {
    const values = Object.values(jwks);
    if (values.length === 1) jwk = values[0];
  }
  if (!jwk) return null;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      base64UrlDecode(parts[2]) as unknown as BufferSource,
      utf8(`${parts[0]}.${parts[1]}`) as unknown as BufferSource,
    );
    if (!ok) return null;
    return { header, payload };
  } catch {
    return null;
  }
}

async function verifyGoogleCredential(c: Ctx, credentialRaw: unknown): Promise<GoogleVerified> {
  const cfg = await loadGoogleConfig(c.db);
  if (!cfg.enabled) throw new ApiError(400, 'error.google_auth_disabled');
  if (!cfg.client_id) throw new ApiError(500, 'error.google_auth_config_invalid');
  const credential = str(credentialRaw);
  if (!credential || credential.length > 64 * 1024) throw new ApiError(400, 'error.google_credential_invalid');

  let jwks = await fetchGoogleJwks(c);
  let verified = await verifyRs256Jwt(credential, jwks);
  if (!verified) {
    const kid = (() => {
      try {
        return str(JSON.parse(fromUtf8(base64UrlDecode(credential.split('.')[0]))).kid);
      } catch {
        return '';
      }
    })();
    if (kid && !jwks[kid]) {
      jwks = await fetchGoogleJwks(c, true);
      verified = await verifyRs256Jwt(credential, jwks);
    }
  }
  if (!verified) throw new ApiError(400, 'error.google_credential_invalid');
  const { payload } = verified;
  const now = Math.floor(Date.now() / 1000);
  const skew = 60;
  const iss = str(payload.iss);
  if (iss !== 'accounts.google.com' && iss !== 'https://accounts.google.com') {
    throw new ApiError(400, 'error.google_credential_invalid');
  }
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (aud.length !== 1 || str(aud[0]) !== cfg.client_id) throw new ApiError(400, 'error.google_credential_invalid');
  if (payload.azp !== undefined && payload.azp !== null && str(payload.azp) && str(payload.azp) !== cfg.client_id) {
    throw new ApiError(400, 'error.google_credential_invalid');
  }
  if (typeof payload.exp !== 'number' || payload.exp + skew <= now) throw new ApiError(400, 'error.google_credential_expired');
  if (typeof payload.iat !== 'number' || payload.iat > now + skew) throw new ApiError(400, 'error.google_credential_invalid');
  if (typeof payload.nbf === 'number' && payload.nbf - skew > now) throw new ApiError(400, 'error.google_credential_invalid');
  const sub = str(payload.sub);
  if (!sub || sub.length > 255) throw new ApiError(400, 'error.google_credential_invalid');
  const email = String(payload.email ?? '').trim().toLowerCase();
  if (!email || !isValidBareEmailAddress(email)) throw new ApiError(400, 'error.google_credential_invalid');
  if (payload.email_verified !== true) throw new ApiError(400, 'error.google_email_unverified');
  const hd = str(payload.hd).toLowerCase();
  let picture = str(payload.picture);
  if (picture.length > 2048) picture = '';
  if (picture) {
    try {
      const u = new URL(picture);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.host || u.username || u.password) picture = '';
    } catch {
      picture = '';
    }
  }
  return {
    sub,
    email,
    name: str(payload.name),
    picture,
    hd,
    emailAuthoritative: email.endsWith('@gmail.com') || hd !== '',
    authAt: new Date(payload.iat * 1000).toISOString(),
    clientId: cfg.client_id,
  };
}

// ---------- external identity helpers ----------

interface IdentityRow {
  id: number;
  user_id: number;
  provider: string;
  provider_user_id: string;
  username: string;
  avatar_url: string;
  auth_at: string | null;
}

function mapIdentity(row: Record<string, unknown>): IdentityRow {
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    provider: rowString(row.provider),
    provider_user_id: rowString(row.provider_user_id),
    username: rowString(row.username),
    avatar_url: rowString(row.avatar_url),
    auth_at: rowTime(row.auth_at),
  };
}

async function getIdentityByProviderUserId(db: Db, provider: string, providerUserId: string): Promise<IdentityRow | null> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM user_oauth_identities WHERE provider = ? AND provider_user_id = ?',
    [provider, providerUserId],
  );
  return row ? mapIdentity(row) : null;
}

async function getIdentityByUserProvider(db: Db, userId: number, provider: string): Promise<IdentityRow | null> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM user_oauth_identities WHERE user_id = ? AND provider = ? ORDER BY id ASC LIMIT 1',
    [userId, provider],
  );
  return row ? mapIdentity(row) : null;
}

async function listIdentitiesByUser(db: Db, userId: number): Promise<IdentityRow[]> {
  const rows = await db.all<Record<string, unknown>>('SELECT * FROM user_oauth_identities WHERE user_id = ? ORDER BY id ASC', [userId]);
  return rows.map(mapIdentity);
}

async function createIdentity(
  db: Db,
  input: { userId: number; provider: string; providerUserId: string; username: string; avatarUrl: string; authAt: string },
): Promise<IdentityRow> {
  const id = await db.nextId('user_oauth_identities');
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO user_oauth_identities (id, user_id, provider, provider_user_id, username, avatar_url, auth_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.userId, input.provider, input.providerUserId, input.username, input.avatarUrl, input.authAt, now, now],
  );
  return {
    id,
    user_id: input.userId,
    provider: input.provider,
    provider_user_id: input.providerUserId,
    username: input.username,
    avatar_url: input.avatarUrl,
    auth_at: input.authAt,
  };
}

async function updateIdentity(
  db: Db,
  id: number,
  input: { providerUserId?: string; username: string; avatarUrl: string; authAt: string },
): Promise<void> {
  const now = new Date().toISOString();
  if (input.providerUserId !== undefined) {
    await db.run(
      'UPDATE user_oauth_identities SET provider_user_id = ?, username = ?, avatar_url = ?, auth_at = ?, updated_at = ? WHERE id = ?',
      [input.providerUserId, input.username, input.avatarUrl, input.authAt, now, id],
    );
  } else {
    await db.run('UPDATE user_oauth_identities SET username = ?, avatar_url = ?, auth_at = ?, updated_at = ? WHERE id = ?', [
      input.username,
      input.avatarUrl,
      input.authAt,
      now,
      id,
    ]);
  }
}

async function deleteIdentity(db: Db, id: number): Promise<void> {
  await db.run('DELETE FROM user_oauth_identities WHERE id = ?', [id]);
}

function hasUsableLocalPassword(user: Record<string, unknown>): boolean {
  if (rowBool(user.password_setup_required)) return false;
  const hash = rowString(user.password_hash);
  return /^\$2[aby]\$\d{2}\$/.test(hash);
}

async function isUsableExternalIdentity(c: Ctx, identity: IdentityRow): Promise<boolean> {
  if (identity.provider === 'google') {
    const cfg = await loadGoogleConfig(c.db);
    return cfg.enabled && cfg.client_id !== '';
  }
  if (identity.provider === 'telegram') {
    const cfg = await loadTelegramConfig(c.db);
    return cfg.enabled && cfg.bot_username !== '' && (cfg.mode === 'widget' || cfg.mode === 'oidc');
  }
  return false;
}

async function canUnbindIdentity(c: Ctx, user: Record<string, unknown>, identity: IdentityRow): Promise<boolean> {
  if (hasUsableLocalPassword(user)) return true;
  const identities = await listIdentitiesByUser(c.db, rowInt(user.id));
  for (const other of identities) {
    if (other.id !== identity.id && (await isUsableExternalIdentity(c, other))) return true;
  }
  return false;
}

async function unbindIdentity(c: Ctx, userId: number, provider: string, notBoundKey: string, lockedKey: string): Promise<void> {
  const user = await findUserById(c.db, userId);
  if (!user) throw notFound('error.user_not_found');
  if (rowString(user.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');
  const identity = await getIdentityByUserProvider(c.db, userId, provider);
  if (!identity) throw badRequest(notBoundKey);
  if (!(await canUnbindIdentity(c, user, identity))) throw badRequest(lockedKey);
  await deleteIdentity(c.db, identity.id);
}

// ---------- login result / invite tickets ----------

async function completeExternalLogin(c: Ctx, user: Record<string, unknown>, source: string): Promise<Response> {
  const userId = rowInt(user.id);
  const email = rowString(user.email);
  if (user.totp_enabled_at) {
    const jti = randomHex(16);
    const exp = Math.floor(Date.now() / 1000) + 600;
    const challengeToken = await signJwt(
      {
        user_id: userId,
        jti,
        purpose: 'login',
        remember_me: false,
        typ: '2fa_challenge',
        iat: Math.floor(Date.now() / 1000),
        exp,
      },
      serverConfig(c.env).userJwtSecret,
    );
    await c.cache.set(`2fa:user:challenge:${jti}`, JSON.stringify({ fails: 0, revoked: false }), 600);
    await recordUserLogin(c, email, userId, 'success', 'password_ok_2fa_pending', source);
    return ok(c, {
      requires_totp: true,
      challenge_token: challengeToken,
      challenge_expires_at: new Date(exp * 1000).toISOString(),
    });
  }
  const { token, expiresAt } = await issueUserToken(
    c,
    { id: userId, email, token_version: rowInt(user.token_version) },
    { resellerId: c.reseller?.resellerId ?? 0 },
  );
  const now = new Date().toISOString();
  await c.db.run('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [now, now, userId]);
  await recordUserLogin(c, email, userId, 'success', '', source);
  return ok(c, {
    requires_totp: false,
    user: { id: userId, email, nickname: rowString(user.display_name), email_verified_at: rowTime(user.email_verified_at) },
    token,
    expires_at: expiresAt,
  });
}

async function inviteTicketKey(secret: string): Promise<string> {
  return sha256Hex(`dujiao-invite-ticket:${secret}`);
}

async function issueInviteTicket(c: Ctx, provider: 'google' | 'telegram', payload: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const secret = await inviteTicketKey(serverConfig(c.env).userJwtSecret);
  return signJwt(
    {
      provider,
      ...(provider === 'google' ? { google: payload } : { telegram: payload }),
      aud: 'invite_registration',
      iat: now,
      exp: now + 600,
    },
    secret,
  );
}

async function inviteRequiredResponse(c: Ctx, provider: 'google' | 'telegram', payload: Record<string, unknown>): Promise<Response> {
  const ticket = await issueInviteTicket(c, provider, payload);
  return ok(c, { invite_required: true, invite_ticket: ticket });
}

async function parseInviteTicket(c: Ctx, ticket: string): Promise<Record<string, any> | null> {
  const secret = await inviteTicketKey(serverConfig(c.env).userJwtSecret);
  const claims = await verifyJwt<Record<string, any>>(ticket, secret);
  if (!claims || claims.aud !== 'invite_registration') return null;
  if (claims.provider !== 'google' && claims.provider !== 'telegram') return null;
  return claims;
}

async function assignDefaultMemberLevel(db: Db, userId: number): Promise<void> {
  const level = await db.get<Record<string, unknown>>(
    'SELECT id FROM member_levels WHERE is_default = ? AND is_active = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 1',
    [true, true],
  );
  if (level) await db.run('UPDATE users SET member_level_id = ? WHERE id = ?', [rowInt(level.id), userId]);
}

async function createExternalUser(
  c: Ctx,
  input: {
    email: string;
    displayName: string;
    emailVerifiedAt: string | null;
    inviteCode: string;
    passwordSeed: string;
  },
): Promise<{ user: Record<string, unknown>; inviteCodeId: number | null }> {
  const reg = await getRegistrationConfig(c.db);
  if (!reg.registration_enabled) throw forbidden('error.registration_disabled');
  if (!isTelegramPlaceholderEmail(input.email) && reg.email_domain_allowlist_enabled) {
    const domain = input.email.split('@')[1] || '';
    if (!reg.allowed_email_domains.includes(domain)) throw badRequest('error.email_domain_not_allowed');
  }
  let inviteCodeId: number | null = null;
  if (reg.invite_only_enabled) {
    const code = str(input.inviteCode).toUpperCase();
    if (!code) throw new ApiError(409, 'error.invite_code_required');
    const invite = await c.db.get<Record<string, unknown>>('SELECT * FROM invite_codes WHERE code = ?', [code]);
    if (!invite || !inviteCodeUsable(invite)) throw badRequest('error.invite_code_invalid');
    inviteCodeId = rowInt(invite.id);
  }
  const now = new Date().toISOString();
  const hash = await hashPassword(`${input.passwordSeed}_${randomHex(12)}`);
  const userId = await c.db.nextId('users');
  const level = await c.db.get<Record<string, unknown>>(
    'SELECT id FROM member_levels WHERE is_default = ? AND is_active = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 1',
    [true, true],
  );
  if (inviteCodeId) await consumeInviteCode(c.db, inviteCodeId, now);
  try {
    await c.db.run(
      `INSERT INTO users (id, email, password_hash, password_setup_required, display_name, locale, status, member_level_id,
        total_recharged, total_spent, admin_note, token_version, totp_secret, totp_pending_secret, recovery_codes,
        email_verified_at, last_login_at, invite_code_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, '0.00', '0.00', '', 0, '', '', '', ?, ?, ?, ?, ?)`,
      [
        userId,
        input.email,
        hash,
        true,
        input.displayName || nicknameFromEmail(input.email),
        c.locale,
        rowInt(level?.id),
        input.emailVerifiedAt,
        now,
        inviteCodeId,
        now,
        now,
      ],
    );
  } catch (err) {
    if (inviteCodeId) await releaseInviteCode(c.db, inviteCodeId, now).catch(() => undefined);
    throw err;
  }
  const user = await findUserById(c.db, userId);
  return { user: user!, inviteCodeId };
}

// ---------- Google login / bind / unbind ----------

async function loginWithVerifiedGoogle(c: Ctx, verified: GoogleVerified, inviteCode = ''): Promise<Response> {
  const identity = await getIdentityByProviderUserId(c.db, 'google', verified.sub);
  if (identity) {
    const user = await findUserById(c.db, identity.user_id);
    if (!user) throw notFound('error.user_not_found');
    if (rowString(user.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');
    await updateIdentity(c.db, identity.id, {
      username: verified.email,
      avatarUrl: verified.picture,
      authAt: verified.authAt,
    });
    return completeExternalLogin(c, user, 'google');
  }

  let user = await findUserByEmail(c.db, verified.email);
  if (user) {
    if (!verified.emailAuthoritative) throw forbidden('error.google_auto_link_forbidden');
    if (rowString(user.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');
    if (!user.email_verified_at) {
      const now = new Date().toISOString();
      await c.db.run('UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ?', [now, now, rowInt(user.id)]);
      user = { ...user, email_verified_at: now };
    }
  } else {
    if (!verified.emailAuthoritative) throw forbidden('error.google_auto_link_forbidden');
    const reg = await getRegistrationConfig(c.db);
    if (reg.registration_enabled && reg.invite_only_enabled && !str(inviteCode)) {
      return inviteRequiredResponse(c, 'google', verified as unknown as Record<string, unknown>);
    }
    const created = await createExternalUser(c, {
      email: verified.email,
      displayName: displayNameSanitize(verified.name) || nicknameFromEmail(verified.email),
      emailVerifiedAt: new Date().toISOString(),
      inviteCode,
      passwordSeed: `google_${verified.sub}`,
    });
    user = created.user;
  }

  const current = await getIdentityByUserProvider(c.db, rowInt(user.id), 'google');
  if (current && current.provider_user_id !== verified.sub) throw badRequest('error.google_already_bound');
  if (!current) {
    await createIdentity(c.db, {
      userId: rowInt(user.id),
      provider: 'google',
      providerUserId: verified.sub,
      username: verified.email,
      avatarUrl: verified.picture,
      authAt: verified.authAt,
    });
  } else {
    await updateIdentity(c.db, current.id, {
      username: verified.email,
      avatarUrl: verified.picture,
      authAt: verified.authAt,
    });
  }
  return completeExternalLogin(c, user, 'google');
}

async function googleBindingResponse(c: Ctx, userId: number): Promise<Record<string, unknown>> {
  const user = await findUserById(c.db, userId);
  if (!user) throw notFound('error.user_not_found');
  const identity = await getIdentityByUserProvider(c.db, userId, 'google');
  if (!identity) return { bound: false, can_unbind: false };
  return {
    bound: true,
    provider: identity.provider,
    provider_user_id: identity.provider_user_id,
    username: identity.username,
    email: identity.username || rowString(user.email),
    display_name: rowString(user.display_name),
    avatar_url: identity.avatar_url,
    auth_at: identity.auth_at,
    can_unbind: await canUnbindIdentity(c, user, identity),
  };
}

async function bindGoogle(c: Ctx, userId: number, verified: GoogleVerified): Promise<Response> {
  const user = await findUserById(c.db, userId);
  if (!user) throw notFound('error.user_not_found');
  if (rowString(user.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');
  const occupied = await getIdentityByProviderUserId(c.db, 'google', verified.sub);
  if (occupied && occupied.user_id !== userId) throw badRequest('error.google_bind_conflict');
  const current = await getIdentityByUserProvider(c.db, userId, 'google');
  if (current && current.provider_user_id !== verified.sub) throw badRequest('error.google_already_bound');
  if (!current) {
    await createIdentity(c.db, {
      userId,
      provider: 'google',
      providerUserId: verified.sub,
      username: verified.email,
      avatarUrl: verified.picture,
      authAt: verified.authAt,
    });
  } else {
    await updateIdentity(c.db, current.id, {
      username: verified.email,
      avatarUrl: verified.picture,
      authAt: verified.authAt,
    });
  }
  return ok(c, await googleBindingResponse(c, userId));
}

export async function googleLogin(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  try {
    const verified = await verifyGoogleCredential(c, body.credential);
    return await loginWithVerifiedGoogle(c, verified);
  } catch (err) {
    if (err instanceof ApiError && err.message.startsWith('error.google_')) {
      await recordUserLogin(c, '', 0, 'failed', 'google_invalid', 'google');
    }
    throw err;
  }
}

export async function googleGetBinding(c: Ctx): Promise<Response> {
  return ok(c, await googleBindingResponse(c, c.user!.userId));
}

export async function googleBind(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const verified = await verifyGoogleCredential(c, body.credential);
  return bindGoogle(c, c.user!.userId, verified);
}

export async function googleUnbind(c: Ctx): Promise<Response> {
  await unbindIdentity(c, c.user!.userId, 'google', 'error.google_not_bound', 'error.google_unbind_locked');
  return ok(c, { unbound: true });
}

// ---------- Google redirect mode ----------

function googleRedirectErrorCode(err: unknown): string {
  if (!(err instanceof ApiError)) return 'internal_error';
  const key = err.message;
  if (key === 'error.google_redirect_session_expired') return 'session_expired';
  if (key === 'error.google_redirect_context_mismatch') return 'tenant_mismatch';
  if (key === 'error.google_auth_disabled') return 'auth_disabled';
  if (key === 'error.google_auth_config_invalid') return 'configuration_error';
  if (key === 'error.google_credential_expired') return 'credential_expired';
  if (key === 'error.google_email_unverified') return 'email_unverified';
  if (key === 'error.google_credential_invalid') return 'credential_invalid';
  if (key === 'error.google_service_unavailable') return 'service_unavailable';
  return 'internal_error';
}

function googleCallbackRedirect(flow: string, errorCode: string, cookies: string[] = []): Response {
  const safeFlow = flow === 'bind' ? 'bind' : 'login';
  let location = `/auth/google/callback?flow=${safeFlow}`;
  if (errorCode) {
    const allowed = new Set([
      'invalid_request',
      'csrf_mismatch',
      'session_expired',
      'tenant_mismatch',
      'auth_disabled',
      'configuration_error',
      'credential_invalid',
      'credential_expired',
      'email_unverified',
      'service_unavailable',
      'internal_error',
    ]);
    location += `&error=${allowed.has(errorCode) ? errorCode : 'internal_error'}`;
  }
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store', Pragma: 'no-cache', 'Referrer-Policy': 'no-referrer' });
  for (const cookie of cookies) appendCookie(headers, cookie);
  return new Response(null, { status: 303, headers });
}

interface GoogleRedirectTenant {
  host: string;
  isMain: boolean;
  hasResellerId: boolean;
  resellerId: number;
}

function googleRedirectTenant(c: Ctx): GoogleRedirectTenant | null {
  const tenant = tenantFromCtx(c);
  if (tenant.unavailable) return null;
  const host = normalizeHost(tenant.host);
  if (!host) return null;
  if (tenant.isMain) {
    if (tenant.resellerId !== null) return null;
    return { host, isMain: true, hasResellerId: false, resellerId: 0 };
  }
  if (tenant.resellerId === null || tenant.resellerId === 0) return null;
  return { host, isMain: false, hasResellerId: true, resellerId: tenant.resellerId };
}

function sameGoogleRedirectTenant(raw: unknown, current: GoogleRedirectTenant): boolean {
  if (!isObj(raw)) return false;
  const host = normalizeHost(str(raw.host));
  if (!host || host !== current.host) return false;
  return (
    Boolean(raw.isMain) === current.isMain &&
    Boolean(raw.hasResellerId) === current.hasResellerId &&
    rowInt(raw.resellerId) === current.resellerId
  );
}

async function createGoogleRedirectIntent(c: Ctx, flow: 'login' | 'bind', userId: number): Promise<Response> {
  const cfg = await loadGoogleConfig(c.db);
  if (!cfg.enabled) throw new ApiError(400, 'error.google_auth_disabled');
  if (!cfg.client_id) throw new ApiError(500, 'error.google_auth_config_invalid');
  const tenant = googleRedirectTenant(c);
  if (!tenant) throw forbidden('error.google_redirect_context_mismatch');
  const state = randomHandle();
  const storedUserId = flow === 'login' ? 0 : userId;
  await c.cache.set(
    `google:redirect:intent:${state}`,
    JSON.stringify({ flow, userId: storedUserId, tenant }),
    GOOGLE_REDIRECT_INTENT_TTL,
  );
  return ok(
    c,
    { state, expires_in: GOOGLE_REDIRECT_INTENT_TTL, issued_at: new Date().toISOString() },
    {
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'Referrer-Policy': 'no-referrer',
      'Set-Cookie': cookieHeader(GOOGLE_REDIRECT_INTENT_COOKIE, state, GOOGLE_REDIRECT_INTENT_TTL, 'None'),
    },
  );
}

export async function googleRedirectLoginIntent(c: Ctx): Promise<Response> {
  return createGoogleRedirectIntent(c, 'login', 0);
}

export async function googleRedirectBindIntent(c: Ctx): Promise<Response> {
  return createGoogleRedirectIntent(c, 'bind', c.user!.userId);
}

export async function googleRedirectCallback(c: Ctx): Promise<Response> {
  const contentType = (c.request.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.includes('application/x-www-form-urlencoded')) {
    return googleCallbackRedirect('login', 'invalid_request');
  }
  const raw = await c.request.text();
  if (raw.length > 64 * 1024) return googleCallbackRedirect('login', 'invalid_request');
  const form = new URLSearchParams(raw);
  const credential = form.getAll('credential');
  const state = form.getAll('state');
  const formCsrf = form.getAll('g_csrf_token');
  const cookieCsrf = singleCookie(c.request, 'g_csrf_token');
  const validCsrf = formCsrf.length === 1 && !!cookieCsrf && formCsrf[0] !== '' && timingSafeEqual(formCsrf[0], cookieCsrf);
  if (!validCsrf) return googleCallbackRedirect('login', 'csrf_mismatch');

  const intentState = singleCookie(c.request, GOOGLE_REDIRECT_INTENT_COOKIE);
  const clearIntent = cookieHeader(GOOGLE_REDIRECT_INTENT_COOKIE, '', -1, 'None');
  if (!intentState) return googleCallbackRedirect('login', 'session_expired', [clearIntent]);
  if (state.length !== 1 || !state[0] || credential.length !== 1 || !credential[0].trim()) {
    return googleCallbackRedirect('login', 'invalid_request', [clearIntent]);
  }
  if (!timingSafeEqual(state[0], intentState)) return googleCallbackRedirect('login', 'csrf_mismatch', [clearIntent]);
  if (!validHandle(state[0])) return googleCallbackRedirect('login', 'session_expired', [clearIntent]);

  const intentRaw = await c.cache.get(`google:redirect:intent:${state[0]}`);
  await c.cache.delete(`google:redirect:intent:${state[0]}`);
  if (!intentRaw) return googleCallbackRedirect('login', 'session_expired', [clearIntent]);
  let intent: Record<string, any>;
  try {
    intent = JSON.parse(intentRaw);
  } catch {
    return googleCallbackRedirect('login', 'session_expired', [clearIntent]);
  }
  const flow = intent.flow === 'bind' ? 'bind' : 'login';
  const currentTenant = googleRedirectTenant(c);
  if (!currentTenant || !sameGoogleRedirectTenant(intent.tenant, currentTenant)) {
    return googleCallbackRedirect(flow, 'tenant_mismatch', [clearIntent]);
  }
  try {
    const verified = await verifyGoogleCredential(c, credential[0]);
    const handle = randomHandle();
    await c.cache.set(
      `google:redirect:handoff:${handle}`,
      JSON.stringify({ flow, userId: rowInt(intent.userId), tenant: currentTenant, verified }),
      GOOGLE_REDIRECT_HANDOFF_TTL,
    );
    const handoffCookie = cookieHeader(GOOGLE_REDIRECT_HANDOFF_COOKIE, handle, GOOGLE_REDIRECT_HANDOFF_TTL, 'Lax');
    return googleCallbackRedirect(flow, '', [clearIntent, handoffCookie]);
  } catch (err) {
    return googleCallbackRedirect(flow, googleRedirectErrorCode(err), [clearIntent]);
  }
}

async function takeGoogleHandoff(c: Ctx): Promise<{ handle: string; data: Record<string, any> } | null> {
  const handle = singleCookie(c.request, GOOGLE_REDIRECT_HANDOFF_COOKIE);
  if (!handle || !validHandle(handle)) return null;
  const raw = await c.cache.get(`google:redirect:handoff:${handle}`);
  await c.cache.delete(`google:redirect:handoff:${handle}`);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (!isObj(data)) return null;
    return { handle, data };
  } catch {
    return null;
  }
}

function clearHandoffCookie(): string {
  return cookieHeader(GOOGLE_REDIRECT_HANDOFF_COOKIE, '', -1, 'Lax');
}

async function validateGoogleRedirectHandoffRuntime(c: Ctx, verified: GoogleVerified): Promise<void> {
  const cfg = await loadGoogleConfig(c.db);
  if (!cfg.enabled) throw new ApiError(400, 'error.google_auth_disabled');
  if (!cfg.client_id) throw new ApiError(500, 'error.google_auth_config_invalid');
  if (!verified || !verified.clientId || verified.clientId !== cfg.client_id) {
    throw badRequest('error.google_redirect_session_expired');
  }
}

export async function googleRedirectExchangeLogin(c: Ctx): Promise<Response> {
  const handoff = await takeGoogleHandoff(c);
  if (!handoff) throw badRequest('error.google_redirect_session_expired');
  const { data } = handoff;
  const currentTenant = googleRedirectTenant(c);
  if (!currentTenant || !sameGoogleRedirectTenant(data.tenant, currentTenant)) {
    throw forbidden('error.google_redirect_context_mismatch');
  }
  if (data.flow !== 'login' || rowInt(data.userId) !== 0) throw badRequest('error.google_redirect_session_expired');
  const verified = data.verified as GoogleVerified;
  await validateGoogleRedirectHandoffRuntime(c, verified);
  const res = await loginWithVerifiedGoogle(c, verified);
  const headers = new Headers(res.headers);
  appendCookie(headers, clearHandoffCookie());
  return new Response(res.body, { status: res.status, headers });
}

export async function googleRedirectExchangeBind(c: Ctx): Promise<Response> {
  const handoff = await takeGoogleHandoff(c);
  if (!handoff) throw badRequest('error.google_redirect_session_expired');
  const { data } = handoff;
  const currentTenant = googleRedirectTenant(c);
  if (!currentTenant || !sameGoogleRedirectTenant(data.tenant, currentTenant)) {
    throw forbidden('error.google_redirect_context_mismatch');
  }
  if (data.flow !== 'bind') throw badRequest('error.google_redirect_session_expired');
  if (rowInt(data.userId) !== c.user!.userId) throw forbidden('error.google_redirect_context_mismatch');
  const verified = data.verified as GoogleVerified;
  await validateGoogleRedirectHandoffRuntime(c, verified);
  const res = await bindGoogle(c, c.user!.userId, verified);
  const headers = new Headers(res.headers);
  appendCookie(headers, clearCookieHeader());
  return new Response(res.body, { status: res.status, headers });
}

function clearCookieHeader(): string {
  return clearHandoffCookie();
}

// ---------- Telegram config + verification ----------

interface TelegramConfig {
  enabled: boolean;
  bot_username: string;
  bot_token: string;
  client_secret: string;
  oidc_redirect_uri: string;
  mini_app_url: string;
  login_expire_seconds: number;
  replay_ttl_seconds: number;
  mode: 'disabled' | 'widget' | 'oidc';
}

function telegramBotIdFromToken(token: string): string {
  const idx = token.indexOf(':');
  if (idx <= 0) return '';
  const id = token.slice(0, idx);
  return /^\d+$/.test(id) ? id : '';
}

async function loadTelegramConfig(db: Db): Promise<TelegramConfig> {
  const raw = await getTelegramAuthConfig(db);
  const enabled = parseBool(raw.enabled, false);
  const botUsername = str(raw.bot_username).replace(/^@+/, '');
  const botToken = str(raw.bot_token);
  const clientSecret = str(raw.client_secret);
  const oidcRedirectUri = str(raw.oidc_redirect_uri).replace(/\/+$/, '');
  const loginExpire = Math.min(Math.max(Number(raw.login_expire_seconds ?? 300) || 300, 30), 86400);
  const replayTtl = Math.min(Math.max(Number(raw.replay_ttl_seconds ?? loginExpire) || loginExpire, 60), 86400);
  let mode: TelegramConfig['mode'] = 'disabled';
  if (enabled) {
    if (clientSecret && oidcRedirectUri && telegramBotIdFromToken(botToken)) mode = 'oidc';
    else if (botToken) mode = 'widget';
  }
  return {
    enabled,
    bot_username: botUsername,
    bot_token: botToken,
    client_secret: clientSecret,
    oidc_redirect_uri: oidcRedirectUri,
    mini_app_url: str(raw.mini_app_url),
    login_expire_seconds: loginExpire,
    replay_ttl_seconds: replayTtl,
    mode,
  };
}

interface TelegramVerified {
  provider: string;
  providerUserId: string;
  providerUserIdAliases: string[];
  username: string;
  avatarUrl: string;
  firstName: string;
  lastName: string;
  authAt: string;
}

async function markTelegramReplay(c: Ctx, userId: string, hash: string, ttlSeconds: number): Promise<void> {
  const key = `telegram:auth:replay:${userId}:${hash}`;
  const existing = await c.cache.get(key);
  if (existing) throw badRequest('error.telegram_auth_replayed');
  await c.cache.set(key, '1', ttlSeconds);
}

function validateTelegramAuthTime(authDate: number, expireSeconds: number): void {
  const now = Date.now();
  const authMs = authDate * 1000;
  if (authMs > now + 60_000) throw badRequest('error.telegram_auth_payload_invalid');
  if (now - authMs > expireSeconds * 1000) throw badRequest('error.telegram_auth_expired');
}

async function verifyTelegramWidget(c: Ctx, payload: Record<string, any>): Promise<TelegramVerified> {
  const cfg = await loadTelegramConfig(c.db);
  if (!cfg.enabled) throw badRequest('error.telegram_auth_disabled');
  if (!cfg.bot_token) throw new ApiError(500, 'error.telegram_auth_config_invalid');
  const id = Number(payload.id ?? 0);
  const authDate = Number(payload.auth_date ?? 0);
  const hash = str(payload.hash).toLowerCase();
  if (!Number.isFinite(id) || id <= 0 || !Number.isFinite(authDate) || authDate <= 0 || !hash) {
    throw badRequest('error.telegram_auth_payload_invalid');
  }
  const firstName = str(payload.first_name);
  const lastName = str(payload.last_name);
  const username = str(payload.username);
  const photoUrl = str(payload.photo_url);
  validateTelegramAuthTime(authDate, cfg.login_expire_seconds);
  const values: Record<string, string> = { auth_date: String(authDate), id: String(id) };
  if (firstName) values.first_name = firstName;
  if (lastName) values.last_name = lastName;
  if (username) values.username = username;
  if (photoUrl) values.photo_url = photoUrl;
  const dataCheck = Object.keys(values)
    .sort()
    .map((k) => `${k}=${values[k]}`)
    .join('\n');
  const secret = await sha256Bytes(cfg.bot_token);
  const expected = await hmacSha256HexBytes(secret, dataCheck);
  if (!timingSafeEqual(expected, hash)) throw badRequest('error.telegram_auth_signature_invalid');
  await markTelegramReplay(c, String(id), hash, cfg.replay_ttl_seconds);
  return {
    provider: 'telegram',
    providerUserId: String(id),
    providerUserIdAliases: [],
    username,
    avatarUrl: photoUrl,
    firstName,
    lastName,
    authAt: new Date(authDate * 1000).toISOString(),
  };
}

async function verifyTelegramMiniApp(c: Ctx, initDataRaw: unknown): Promise<TelegramVerified> {
  const cfg = await loadTelegramConfig(c.db);
  if (!cfg.enabled) throw badRequest('error.telegram_auth_disabled');
  if (!cfg.bot_token) throw new ApiError(500, 'error.telegram_auth_config_invalid');
  const raw = str(initDataRaw);
  if (!raw) throw badRequest('error.telegram_auth_payload_invalid');
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(raw);
  } catch {
    throw badRequest('error.telegram_auth_payload_invalid');
  }
  const hash = str(params.get('hash')).toLowerCase();
  const authDateText = str(params.get('auth_date'));
  const userRaw = str(params.get('user'));
  if (!hash || !authDateText || !userRaw) throw badRequest('error.telegram_auth_payload_invalid');
  const authDate = Number(authDateText);
  if (!Number.isFinite(authDate) || authDate <= 0) throw badRequest('error.telegram_auth_payload_invalid');
  let user: Record<string, any>;
  try {
    user = JSON.parse(userRaw);
  } catch {
    throw badRequest('error.telegram_auth_payload_invalid');
  }
  const id = Number(user?.id ?? 0);
  if (!Number.isFinite(id) || id <= 0) throw badRequest('error.telegram_auth_payload_invalid');
  validateTelegramAuthTime(authDate, cfg.login_expire_seconds);
  const keys: string[] = [];
  for (const key of params.keys()) {
    if (key !== 'hash' && !keys.includes(key)) keys.push(key);
  }
  keys.sort();
  const dataCheck = keys.map((k) => `${k}=${params.get(k) ?? ''}`).join('\n');
  const secret = await hmacSha256Bytes(utf8('WebAppData'), cfg.bot_token);
  const expected = await hmacSha256HexBytes(secret, dataCheck);
  if (!timingSafeEqual(expected, hash)) throw badRequest('error.telegram_auth_signature_invalid');
  await markTelegramReplay(c, String(id), hash, cfg.replay_ttl_seconds);
  return {
    provider: 'telegram',
    providerUserId: String(id),
    providerUserIdAliases: [],
    username: str(user.username),
    avatarUrl: str(user.photo_url),
    firstName: str(user.first_name),
    lastName: str(user.last_name),
    authAt: new Date(authDate * 1000).toISOString(),
  };
}

async function getTelegramIdentityByVerified(c: Ctx, verified: TelegramVerified): Promise<IdentityRow | null> {
  const direct = await getIdentityByProviderUserId(c.db, 'telegram', verified.providerUserId);
  if (direct) return direct;
  for (const alias of verified.providerUserIdAliases) {
    if (!alias || alias === verified.providerUserId) continue;
    const found = await getIdentityByProviderUserId(c.db, 'telegram', alias);
    if (found) return found;
  }
  return null;
}

async function loginVerifiedTelegram(c: Ctx, verified: TelegramVerified, inviteCode = ''): Promise<Response> {
  let identity = await getTelegramIdentityByVerified(c, verified);
  let user: Record<string, unknown> | null = null;
  if (identity) {
    user = await findUserById(c.db, identity.user_id);
    if (!user) throw notFound('error.user_not_found');
    if (rowString(user.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');
    if (identity.provider_user_id !== verified.providerUserId) {
      const occupied = await getIdentityByProviderUserId(c.db, 'telegram', verified.providerUserId);
      if (occupied && occupied.id !== identity.id) throw badRequest('error.telegram_bind_conflict');
    }
    await updateIdentity(c.db, identity.id, {
      providerUserId: verified.providerUserId,
      username: verified.username,
      avatarUrl: verified.avatarUrl,
      authAt: verified.authAt,
    });
  } else {
    const email = telegramPlaceholderEmail(verified.providerUserId);
    user = await findUserByEmail(c.db, email);
    if (user) {
      if (rowString(user.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');
    } else {
      const reg = await getRegistrationConfig(c.db);
      if (!reg.registration_enabled) throw forbidden('error.registration_disabled');
      if (reg.invite_only_enabled && !str(inviteCode)) {
        return inviteRequiredResponse(c, 'telegram', verified as unknown as Record<string, unknown>);
      }
      const created = await createExternalUser(c, {
        email,
        displayName: telegramDisplayName(verified.providerUserId, verified.username, verified.firstName, verified.lastName),
        emailVerifiedAt: null,
        inviteCode,
        passwordSeed: `tg_${verified.providerUserId}`,
      });
      user = created.user;
    }
    identity = await createIdentity(c.db, {
      userId: rowInt(user.id),
      provider: 'telegram',
      providerUserId: verified.providerUserId,
      username: verified.username,
      avatarUrl: verified.avatarUrl,
      authAt: verified.authAt,
    });
  }
  return completeExternalLogin(c, user!, 'telegram');
}

async function telegramBindingResponse(c: Ctx, userId: number): Promise<Record<string, unknown>> {
  const user = await findUserById(c.db, userId);
  if (!user) throw notFound('error.user_not_found');
  const identity = await getIdentityByUserProvider(c.db, userId, 'telegram');
  if (!identity) return { bound: false, can_unbind: false };
  return {
    bound: true,
    provider: identity.provider,
    provider_user_id: identity.provider_user_id,
    username: identity.username,
    avatar_url: identity.avatar_url,
    auth_at: identity.auth_at,
    can_unbind: await canUnbindIdentity(c, user, identity),
  };
}

async function bindTelegram(c: Ctx, userId: number, verified: TelegramVerified): Promise<Response> {
  const user = await findUserById(c.db, userId);
  if (!user) throw notFound('error.user_not_found');
  if (rowString(user.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');
  const occupied = await getTelegramIdentityByVerified(c, verified);
  if (occupied && occupied.user_id !== userId) throw badRequest('error.telegram_bind_conflict');
  const current = await getIdentityByUserProvider(c.db, userId, 'telegram');
  if (current) {
    const matches =
      current.provider_user_id === verified.providerUserId || verified.providerUserIdAliases.includes(current.provider_user_id);
    if (!matches) throw badRequest('error.telegram_already_bound');
    await updateIdentity(c.db, current.id, {
      providerUserId: verified.providerUserId,
      username: verified.username,
      avatarUrl: verified.avatarUrl,
      authAt: verified.authAt,
    });
  } else {
    await createIdentity(c.db, {
      userId,
      provider: 'telegram',
      providerUserId: verified.providerUserId,
      username: verified.username,
      avatarUrl: verified.avatarUrl,
      authAt: verified.authAt,
    });
  }
  return ok(c, await telegramBindingResponse(c, userId));
}

export async function telegramLogin(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  try {
    const verified = await verifyTelegramWidget(c, body);
    return await loginVerifiedTelegram(c, verified);
  } catch (err) {
    if (err instanceof ApiError && err.message.startsWith('error.telegram_')) {
      await recordUserLogin(c, '', 0, 'failed', 'telegram_invalid', 'telegram');
    }
    throw err;
  }
}

export async function telegramMiniAppLogin(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const initData = str(body.init_data) || str(body.initData);
  if (!initData) throw badRequest('error.bad_request');
  try {
    const verified = await verifyTelegramMiniApp(c, initData);
    return await loginVerifiedTelegram(c, verified);
  } catch (err) {
    if (err instanceof ApiError && err.message.startsWith('error.telegram_')) {
      await recordUserLogin(c, '', 0, 'failed', 'telegram_invalid', 'telegram');
    }
    throw err;
  }
}

export async function telegramGetBinding(c: Ctx): Promise<Response> {
  return ok(c, await telegramBindingResponse(c, c.user!.userId));
}

export async function telegramBind(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const verified = await verifyTelegramWidget(c, body);
  return bindTelegram(c, c.user!.userId, verified);
}

export async function telegramMiniAppBind(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const initData = str(body.init_data) || str(body.initData);
  if (!initData) throw badRequest('error.bad_request');
  const verified = await verifyTelegramMiniApp(c, initData);
  return bindTelegram(c, c.user!.userId, verified);
}

export async function telegramUnbind(c: Ctx): Promise<Response> {
  await unbindIdentity(c, c.user!.userId, 'telegram', 'error.telegram_not_bound', 'error.telegram_unbind_requires_email');
  return ok(c, { unbound: true });
}

// ---------- Telegram OIDC ----------

async function fetchTelegramJwks(c: Ctx): Promise<Record<string, { n: string; e: string }>> {
  const cached = await c.cache.get(TELEGRAM_OIDC_JWKS_CACHE_KEY);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (isObj(parsed) && Object.keys(parsed).length) return parsed;
    } catch {
      /* ignore */
    }
  }
  let res: Response;
  try {
    res = await fetch(TELEGRAM_OIDC_JWKS_ENDPOINT, { headers: { Accept: 'application/json' } });
  } catch {
    throw badRequest('error.telegram_oidc_id_token_invalid');
  }
  if (!res.ok) throw badRequest('error.telegram_oidc_id_token_invalid');
  let body: any;
  try {
    body = await res.json();
  } catch {
    throw badRequest('error.telegram_oidc_id_token_invalid');
  }
  const keys: Record<string, { n: string; e: string }> = {};
  for (const item of Array.isArray(body?.keys) ? body.keys : []) {
    if (!isObj(item) || String(item.kty || '').toUpperCase() !== 'RSA') continue;
    const kid = str(item.kid) || '_default';
    if (!str(item.n) || !str(item.e)) continue;
    keys[kid] = { n: str(item.n).replace(/=+$/, ''), e: str(item.e).replace(/=+$/, '') };
  }
  if (!Object.keys(keys).length) throw badRequest('error.telegram_oidc_id_token_invalid');
  await c.cache.set(TELEGRAM_OIDC_JWKS_CACHE_KEY, JSON.stringify(keys), 600);
  return keys;
}

async function startTelegramOidc(c: Ctx, intent: 'login' | 'bind', userId: number): Promise<Response> {
  const cfg = await loadTelegramConfig(c.db);
  if (cfg.mode === 'disabled') throw badRequest('error.telegram_auth_disabled');
  if (cfg.mode !== 'oidc') throw new ApiError(500, 'error.telegram_auth_config_invalid');
  const clientId = telegramBotIdFromToken(cfg.bot_token);
  if (!clientId) throw new ApiError(500, 'error.telegram_auth_config_invalid');
  const state = base64UrlEncode(randomBytes(32));
  const verifier = base64UrlEncode(randomBytes(48));
  const challenge = base64UrlEncode(await sha256Bytes(verifier));
  await c.cache.set(`telegram:oidc:state:${state}`, JSON.stringify({ v: verifier, i: intent, u: userId }), 600);
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: cfg.oidc_redirect_uri,
    response_type: 'code',
    scope: 'openid profile',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return ok(c, { auth_url: `${TELEGRAM_OIDC_AUTH_ENDPOINT}?${params.toString()}` });
}

async function completeTelegramOidc(
  c: Ctx,
  codeRaw: unknown,
  stateRaw: unknown,
): Promise<{ verified: TelegramVerified; intent: string; userId: number }> {
  const code = str(codeRaw);
  const state = str(stateRaw);
  if (!code || !state) throw badRequest('error.telegram_auth_payload_invalid');
  const cfg = await loadTelegramConfig(c.db);
  if (cfg.mode === 'disabled') throw badRequest('error.telegram_auth_disabled');
  if (cfg.mode !== 'oidc') throw new ApiError(500, 'error.telegram_auth_config_invalid');
  const clientId = telegramBotIdFromToken(cfg.bot_token);
  if (!clientId) throw new ApiError(500, 'error.telegram_auth_config_invalid');
  const rawState = await c.cache.get(`telegram:oidc:state:${state}`);
  await c.cache.delete(`telegram:oidc:state:${state}`);
  if (!rawState) throw badRequest('error.telegram_oidc_state_invalid');
  let st: Record<string, any>;
  try {
    st = JSON.parse(rawState);
  } catch {
    throw badRequest('error.telegram_oidc_state_invalid');
  }
  if (!isObj(st) || !str(st.v)) throw badRequest('error.telegram_oidc_state_invalid');

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: cfg.oidc_redirect_uri,
    client_id: clientId,
    code_verifier: str(st.v),
  });
  let tokenRes: Response;
  try {
    tokenRes = await fetch(TELEGRAM_OIDC_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${btoa(`${clientId}:${cfg.client_secret}`)}`,
      },
      body: form.toString(),
    });
  } catch {
    throw badRequest('error.telegram_oidc_token_exchange_failed');
  }
  if (!tokenRes.ok) throw badRequest('error.telegram_oidc_token_exchange_failed');
  let tokenBody: any;
  try {
    tokenBody = await tokenRes.json();
  } catch {
    throw badRequest('error.telegram_oidc_token_exchange_failed');
  }
  const idToken = str(tokenBody?.id_token);
  if (!idToken) throw badRequest('error.telegram_oidc_token_exchange_failed');

  let jwks = await fetchTelegramJwks(c);
  let verifiedJwt = await verifyRs256Jwt(idToken, jwks, { allowSingleKey: true });
  if (!verifiedJwt) {
    const kid = (() => {
      try {
        return str(JSON.parse(fromUtf8(base64UrlDecode(idToken.split('.')[0]))).kid) || '_default';
      } catch {
        return '';
      }
    })();
    if (kid && !jwks[kid]) {
      await c.cache.delete(TELEGRAM_OIDC_JWKS_CACHE_KEY);
      jwks = await fetchTelegramJwks(c);
      verifiedJwt = await verifyRs256Jwt(idToken, jwks, { allowSingleKey: true });
    }
  }
  if (!verifiedJwt) throw badRequest('error.telegram_oidc_id_token_invalid');
  const payload = verifiedJwt.payload;
  const now = Math.floor(Date.now() / 1000);
  if (str(payload.iss) !== 'https://oauth.telegram.org') throw badRequest('error.telegram_oidc_id_token_invalid');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.map(String).includes(clientId)) throw badRequest('error.telegram_oidc_id_token_invalid');
  if (typeof payload.exp !== 'number' || payload.exp <= now) throw badRequest('error.telegram_oidc_id_token_invalid');
  const idNum = Number(payload.id ?? 0);
  if (!Number.isFinite(idNum) || idNum <= 0) throw badRequest('error.telegram_oidc_id_token_invalid');
  const providerUserId = String(Math.trunc(idNum));
  const subject = str(payload.sub);
  const aliases = subject && subject !== providerUserId ? [subject] : [];
  const name = str(payload.name);
  const spaceIdx = name.indexOf(' ');
  const firstName = spaceIdx > 0 ? name.slice(0, spaceIdx).trim() : name;
  const lastName = spaceIdx > 0 ? name.slice(spaceIdx + 1).trim() : '';
  const authAt = typeof payload.iat === 'number' ? new Date(payload.iat * 1000).toISOString() : new Date().toISOString();
  const fingerprint = (await sha256Hex(idToken)).slice(0, 16);
  await markTelegramReplay(c, providerUserId, fingerprint, cfg.replay_ttl_seconds);
  return {
    verified: {
      provider: 'telegram',
      providerUserId,
      providerUserIdAliases: aliases,
      username: str(payload.preferred_username),
      avatarUrl: str(payload.picture),
      firstName,
      lastName,
      authAt,
    },
    intent: str(st.i),
    userId: rowInt(st.u),
  };
}

export async function telegramOidcStartLogin(c: Ctx): Promise<Response> {
  return startTelegramOidc(c, 'login', 0);
}

export async function telegramOidcStartBind(c: Ctx): Promise<Response> {
  return startTelegramOidc(c, 'bind', c.user!.userId);
}

export async function telegramOidcCallbackLogin(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  try {
    const result = await completeTelegramOidc(c, body.code, body.state);
    if (result.intent !== 'login') throw badRequest('error.telegram_auth_payload_invalid');
    return await loginVerifiedTelegram(c, result.verified);
  } catch (err) {
    if (err instanceof ApiError && err.message.startsWith('error.telegram_')) {
      await recordUserLogin(c, '', 0, 'failed', 'telegram_invalid', 'telegram');
    }
    throw err;
  }
}

export async function telegramOidcCallbackBind(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const result = await completeTelegramOidc(c, body.code, body.state);
  if (result.intent !== 'bind' || result.userId !== c.user!.userId) throw badRequest('error.telegram_auth_payload_invalid');
  return bindTelegram(c, c.user!.userId, result.verified);
}

// ---------- Email change ----------

export async function userSendChangeEmailCode(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const kind = str(body.kind).toLowerCase();
  const user = await findUserById(c.db, c.user!.userId);
  if (!user) throw notFound('error.user_not_found');
  const bindOnly = isTelegramPlaceholderEmail(rowString(user.email));
  const locale = rowString(user.locale) || c.locale;
  if (kind === 'old') {
    if (bindOnly) throw badRequest('error.email_change_invalid');
    await sendVerifyCode(c, rowString(user.email), 'change_email_old', locale);
    return ok(c, { sent: true });
  }
  if (kind === 'new') {
    const newEmail = normalizeEmail(body.new_email);
    if (newEmail === rowString(user.email).toLowerCase()) throw badRequest('error.email_change_invalid');
    if (isTelegramPlaceholderEmail(newEmail)) throw badRequest('error.email_invalid');
    const existing = await findUserByEmail(c.db, newEmail);
    if (existing) throw badRequest('error.email_change_exists');
    await sendVerifyCode(c, newEmail, 'change_email_new', locale);
    return ok(c, { sent: true });
  }
  throw badRequest('error.email_change_invalid');
}

export async function userChangeEmail(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const user = await findUserById(c.db, c.user!.userId);
  if (!user) throw notFound('error.user_not_found');
  const newEmail = normalizeEmail(body.new_email);
  if (isTelegramPlaceholderEmail(newEmail)) throw badRequest('error.email_invalid');
  if (newEmail === rowString(user.email).toLowerCase()) throw badRequest('error.email_change_invalid');
  const existing = await findUserByEmail(c.db, newEmail);
  if (existing) throw badRequest('error.email_change_exists');
  const bindOnly = isTelegramPlaceholderEmail(rowString(user.email));
  if (!bindOnly) {
    await verifyEmailCode(c, rowString(user.email), 'change_email_old', str(body.old_code));
  }
  await verifyEmailCode(c, newEmail, 'change_email_new', str(body.new_code));
  const now = new Date().toISOString();
  await c.db.run('UPDATE users SET email = ?, email_verified_at = ?, updated_at = ? WHERE id = ?', [
    newEmail,
    now,
    now,
    rowInt(user.id),
  ]);
  const fresh = await findUserById(c.db, rowInt(user.id));
  return ok(c, userProfileResponse(fresh!));
}

// ---------- Invite registration completion ----------

export async function userCompleteInviteRegistration(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ticket = str(body.invite_ticket);
  const inviteCode = str(body.invite_code).toUpperCase();
  if (!ticket) throw badRequest('error.invite_ticket_invalid');
  if (!inviteCode) throw badRequest('error.invite_code_required');
  const claims = await parseInviteTicket(c, ticket);
  if (!claims) throw badRequest('error.invite_ticket_invalid');
  if (claims.provider === 'google' && isObj(claims.google)) {
    const verified = claims.google as GoogleVerified;
    const identity = await getIdentityByProviderUserId(c.db, 'google', verified.sub);
    const existing = await findUserByEmail(c.db, verified.email);
    if (identity || existing) throw badRequest('error.invite_ticket_invalid');
    return loginWithVerifiedGoogle(c, verified, inviteCode);
  }
  if (claims.provider === 'telegram' && isObj(claims.telegram)) {
    const verified = claims.telegram as TelegramVerified;
    const identity = await getTelegramIdentityByVerified(c, verified);
    const existing = await findUserByEmail(c.db, telegramPlaceholderEmail(verified.providerUserId));
    if (identity || existing) throw badRequest('error.invite_ticket_invalid');
    return loginVerifiedTelegram(c, verified, inviteCode);
  }
  throw badRequest('error.invite_ticket_invalid');
}

// ---------- route registration ----------

export function registerOAuthRoutes(router: Router): void {
  const user = [requireUser()];
  const loginLimit = [loginRateLimit()];
  const bindLimit = [requireUser(), loginRateLimit(keyByUserIdAndIp)];

  router.post('/api/v1/auth/google/login', googleLogin, loginLimit);
  router.post('/api/v1/auth/google/redirect/intent', googleRedirectLoginIntent, loginLimit);
  router.post('/api/v1/auth/google/redirect/callback', googleRedirectCallback);
  router.post('/api/v1/auth/google/redirect/exchange', googleRedirectExchangeLogin);
  router.get('/api/v1/me/google', googleGetBinding, user);
  router.post('/api/v1/me/google/bind', googleBind, bindLimit);
  router.delete('/api/v1/me/google/unbind', googleUnbind, user);
  router.post('/api/v1/me/google/redirect/intent', googleRedirectBindIntent, bindLimit);
  router.post('/api/v1/me/google/redirect/exchange', googleRedirectExchangeBind, user);

  router.post('/api/v1/auth/telegram/login', telegramLogin, loginLimit);
  router.post('/api/v1/auth/telegram/miniapp/login', telegramMiniAppLogin, loginLimit);
  router.get('/api/v1/auth/telegram/oidc/start', telegramOidcStartLogin, loginLimit);
  router.post('/api/v1/auth/telegram/oidc/callback', telegramOidcCallbackLogin, loginLimit);
  router.get('/api/v1/me/telegram', telegramGetBinding, user);
  router.post('/api/v1/me/telegram/bind', telegramBind, user);
  router.post('/api/v1/me/telegram/miniapp/bind', telegramMiniAppBind, user);
  router.delete('/api/v1/me/telegram/unbind', telegramUnbind, user);
  router.get('/api/v1/me/telegram/oidc/start', telegramOidcStartBind, user);
  router.post('/api/v1/me/telegram/oidc/callback', telegramOidcCallbackBind, user);

  router.post('/api/v1/me/email/send-verify-code', userSendChangeEmailCode, user);
  router.post('/api/v1/me/email/change', userChangeEmail, user);
  router.post('/api/v1/auth/invite/complete', userCompleteInviteRegistration, loginLimit);
}
