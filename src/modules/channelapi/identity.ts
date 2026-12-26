import { hashPassword, randomHex } from '../../core/crypto';
import { rowInt, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, channelFail, type Ctx } from '../../core/http';
import { t } from '../../core/i18n';
import { getRegistrationConfig } from '../../core/settings';
import { findUserByEmail, findUserById, inviteCodeUsable, nicknameFromEmail, verifyEmailCode } from '../auth/routes';

export type ChannelIdentityErrorCode =
  | 'payload_invalid'
  | 'invalid_email'
  | 'user_not_found'
  | 'verify_code_invalid'
  | 'verify_code_expired'
  | 'verify_code_attempts_exceeded'
  | 'user_disabled'
  | 'invite_code_required'
  | 'invite_code_invalid'
  | 'registration_disabled'
  | 'identity_exists'
  | 'already_bound';

export class ChannelIdentityError extends Error {
  constructor(public readonly code: ChannelIdentityErrorCode) {
    super(`channel identity error: ${code}`);
    this.name = 'ChannelIdentityError';
  }
}

const IDENTITY_ERROR_RULES: Record<ChannelIdentityErrorCode, [number, number, string, string]> = {
  payload_invalid: [400, 400, 'validation_error', 'error.bad_request'],
  invalid_email: [400, 400, 'validation_error', 'error.email_invalid'],
  user_not_found: [404, 404, 'user_not_found', 'error.user_not_found'],
  verify_code_invalid: [400, 400, 'verify_code_invalid', 'error.verify_code_invalid'],
  verify_code_expired: [400, 400, 'verify_code_expired', 'error.verify_code_expired'],
  verify_code_attempts_exceeded: [400, 400, 'verify_code_invalid', 'error.verify_code_attempts_exceeded'],
  user_disabled: [401, 401, 'user_disabled', 'error.user_disabled'],
  invite_code_required: [403, 403, 'invite_code_required', 'error.invite_code_required'],
  invite_code_invalid: [400, 400, 'invite_code_invalid', 'error.invite_code_invalid'],
  registration_disabled: [403, 403, 'registration_disabled', 'error.registration_disabled'],
  identity_exists: [400, 400, 'channel_identity_conflict', 'error.telegram_bind_conflict'],
  already_bound: [400, 400, 'channel_identity_conflict', 'error.telegram_already_bound'],
};

function identityCodeFromApiError(err: ApiError): ChannelIdentityErrorCode | null {
  switch (err.message) {
    case 'error.verify_code_invalid':
      return 'verify_code_invalid';
    case 'error.verify_code_expired':
      return 'verify_code_expired';
    case 'error.verify_code_attempts_exceeded':
      return 'verify_code_attempts_exceeded';
    case 'error.registration_disabled':
      return 'registration_disabled';
    case 'error.invite_code_required':
      return 'invite_code_required';
    case 'error.invite_code_invalid':
      return 'invite_code_invalid';
    case 'error.email_invalid':
      return 'invalid_email';
    case 'error.user_disabled':
      return 'user_disabled';
    case 'error.user_not_found':
      return 'user_not_found';
    default:
      return null;
  }
}

export function channelIdentityErrorResponse(c: Ctx, err: unknown): Response {
  let code: ChannelIdentityErrorCode | null = null;
  if (err instanceof ChannelIdentityError) code = err.code;
  else if (err instanceof ApiError) code = identityCodeFromApiError(err);
  if (code) {
    const [httpStatus, statusCode, errorCode, key] = IDENTITY_ERROR_RULES[code];
    return channelFail(c, httpStatus, statusCode, t(c.locale, key), errorCode);
  }
  console.error('[channel] identity error', err);
  return channelFail(c, 500, 500, t(c.locale, 'error.internal_error'), 'internal_error');
}

export interface ChannelIdentityInput {
  channelUserId: string;
  username: string;
  firstName: string;
  lastName: string;
  avatarUrl: string;
}

export interface ChannelIdentityRow {
  id: number;
  user_id: number;
  provider: string;
  provider_user_id: string;
  username: string;
  avatar_url: string;
  auth_at: string | null;
}

function mapIdentity(row: Record<string, unknown>): ChannelIdentityRow {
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

async function getIdentityByProviderUserId(db: Db, provider: string, providerUserId: string): Promise<ChannelIdentityRow | null> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM user_oauth_identities WHERE provider = ? AND provider_user_id = ?',
    [provider, providerUserId],
  );
  return row ? mapIdentity(row) : null;
}

async function getIdentityByUserProvider(db: Db, userId: number, provider: string): Promise<ChannelIdentityRow | null> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM user_oauth_identities WHERE user_id = ? AND provider = ? ORDER BY id ASC LIMIT 1',
    [userId, provider],
  );
  return row ? mapIdentity(row) : null;
}

async function createIdentity(
  db: Db,
  input: { userId: number; provider: string; providerUserId: string; username: string; avatarUrl: string; authAt: string },
): Promise<ChannelIdentityRow> {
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

function telegramPlaceholderEmail(providerUserId: string): string {
  const id = String(providerUserId || '').trim() || 'unknown';
  return `telegram_${id}@login.local`;
}

function sanitizeDisplayName(name: string): string {
  const clean = String(name || '').replace(/[<>"'`\u0000-\u001f\u007f]/g, '').trim();
  return Array.from(clean).slice(0, 32).join('');
}

function telegramDisplayName(providerUserId: string, username: string, firstName: string, lastName: string): string {
  const full = `${firstName || ''} ${lastName || ''}`.trim();
  if (full) return sanitizeDisplayName(full) || 'Telegram User';
  if (username) return sanitizeDisplayName(username) || 'Telegram User';
  if (providerUserId) return sanitizeDisplayName(`telegram_${providerUserId}`) || 'Telegram User';
  return 'Telegram User';
}

interface VerifiedIdentity {
  provider: string;
  providerUserId: string;
  username: string;
  firstName: string;
  lastName: string;
  avatarUrl: string;
  authAt: string;
}

function normalizeInput(input: ChannelIdentityInput): VerifiedIdentity {
  const providerUserId = String(input.channelUserId ?? '').trim();
  if (!providerUserId) throw new ChannelIdentityError('payload_invalid');
  return {
    provider: 'telegram',
    providerUserId,
    username: String(input.username ?? '').trim(),
    firstName: String(input.firstName ?? '').trim(),
    lastName: String(input.lastName ?? '').trim(),
    avatarUrl: String(input.avatarUrl ?? '').trim(),
    authAt: new Date().toISOString(),
  };
}

function identityNeedsUpdate(verified: VerifiedIdentity, identity: ChannelIdentityRow): boolean {
  return (
    identity.username !== verified.username ||
    identity.avatar_url !== verified.avatarUrl ||
    identity.provider_user_id !== verified.providerUserId
  );
}

async function applyIdentityUpdate(db: Db, verified: VerifiedIdentity, identity: ChannelIdentityRow): Promise<ChannelIdentityRow> {
  if (!identityNeedsUpdate(verified, identity)) return identity;
  await updateIdentity(db, identity.id, {
    providerUserId: verified.providerUserId,
    username: verified.username,
    avatarUrl: verified.avatarUrl,
    authAt: verified.authAt,
  });
  return { ...identity, provider_user_id: verified.providerUserId, username: verified.username, avatar_url: verified.avatarUrl, auth_at: verified.authAt };
}

async function getActiveUserByID(db: Db, userId: number): Promise<Record<string, unknown>> {
  const user = await findUserById(db, userId);
  if (!user) throw new ChannelIdentityError('user_not_found');
  if (rowString(user.status).toLowerCase() !== 'active') throw new ChannelIdentityError('user_disabled');
  return user;
}

async function resolveVerified(db: Db, verified: VerifiedIdentity): Promise<{ user: Record<string, unknown>; identity: ChannelIdentityRow } | null> {
  const identity = await getIdentityByProviderUserId(db, verified.provider, verified.providerUserId);
  if (!identity) return null;
  const user = await getActiveUserByID(db, identity.user_id);
  const updated = await applyIdentityUpdate(db, verified, identity);
  return { user, identity: updated };
}

async function findOrCreateTelegramUser(
  c: Ctx,
  verified: VerifiedIdentity,
  inviteCode: string,
): Promise<Record<string, unknown>> {
  const email = telegramPlaceholderEmail(verified.providerUserId);
  const existing = await findUserByEmail(c.db, email);
  if (existing) {
    if (rowString(existing.status).toLowerCase() !== 'active') throw new ChannelIdentityError('user_disabled');
    return existing;
  }
  const reg = await getRegistrationConfig(c.db);
  if (!reg.registration_enabled) throw new ChannelIdentityError('registration_disabled');
  let inviteCodeId: number | null = null;
  if (reg.invite_only_enabled) {
    const code = String(inviteCode ?? '').trim().toUpperCase();
    if (!code) throw new ChannelIdentityError('invite_code_required');
    const invite = await c.db.get<Record<string, unknown>>('SELECT * FROM invite_codes WHERE code = ?', [code]);
    if (!invite || !inviteCodeUsable(invite)) throw new ChannelIdentityError('invite_code_invalid');
    inviteCodeId = rowInt(invite.id);
  }
  const now = new Date().toISOString();
  const hash = await hashPassword(`tg_${verified.providerUserId}_${randomHex(8)}`);
  const userId = await c.db.nextId('users');
  const level = await c.db.get<Record<string, unknown>>(
    'SELECT id FROM member_levels WHERE is_default = ? AND is_active = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 1',
    [true, true],
  );
  const displayName =
    sanitizeDisplayName(telegramDisplayName(verified.providerUserId, verified.username, verified.firstName, verified.lastName)) ||
    nicknameFromEmail(email);
  await c.db.run(
    `INSERT INTO users (id, email, password_hash, password_setup_required, display_name, locale, status, member_level_id,
      total_recharged, total_spent, admin_note, token_version, totp_secret, totp_pending_secret, recovery_codes,
      email_verified_at, last_login_at, invite_code_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, '0.00', '0.00', '', 0, '', '', '', NULL, ?, ?, ?, ?)`,
    [userId, email, hash, true, displayName, c.locale, rowInt(level?.id), now, inviteCodeId, now, now],
  );
  if (inviteCodeId) await c.db.run('UPDATE invite_codes SET used_count = used_count + 1 WHERE id = ?', [inviteCodeId]);
  const created = await findUserById(c.db, userId);
  if (!created) throw new ChannelIdentityError('user_not_found');
  return created;
}

export async function resolveTelegramChannelIdentity(
  c: Ctx,
  input: ChannelIdentityInput,
): Promise<{ user: Record<string, unknown>; identity: ChannelIdentityRow } | null> {
  const verified = normalizeInput(input);
  return resolveVerified(c.db, verified);
}

export async function provisionTelegramChannelIdentity(
  c: Ctx,
  input: ChannelIdentityInput,
  inviteCode = '',
): Promise<{ user: Record<string, unknown>; identity: ChannelIdentityRow; created: boolean }> {
  const verified = normalizeInput(input);
  const resolved = await resolveVerified(c.db, verified);
  if (resolved) return { ...resolved, created: false };

  const placeholderEmail = telegramPlaceholderEmail(verified.providerUserId);
  const placeholderUser = await findUserByEmail(c.db, placeholderEmail);
  const created = placeholderUser === null;

  const user = await findOrCreateTelegramUser(c, verified, inviteCode);

  let identity = await getIdentityByUserProvider(c.db, rowInt(user.id), verified.provider);
  if (identity) {
    if (identity.provider_user_id !== verified.providerUserId) throw new ChannelIdentityError('already_bound');
    identity = await applyIdentityUpdate(c.db, verified, identity);
    return { user, identity, created };
  }

  try {
    identity = await createIdentity(c.db, {
      userId: rowInt(user.id),
      provider: verified.provider,
      providerUserId: verified.providerUserId,
      username: verified.username,
      avatarUrl: verified.avatarUrl,
      authAt: verified.authAt,
    });
  } catch (err) {
    const existing = await getIdentityByProviderUserId(c.db, verified.provider, verified.providerUserId);
    if (!existing) throw err;
    const existingUser = await getActiveUserByID(c.db, existing.user_id);
    return { user: existingUser, identity: existing, created: false };
  }
  return { user, identity, created };
}

export async function provisionChannelUserID(c: Ctx, input: ChannelIdentityInput): Promise<number> {
  const result = await provisionTelegramChannelIdentity(c, input, '');
  return rowInt(result.user.id);
}

export async function bindTelegramChannelByEmailCode(
  c: Ctx,
  input: { identity: ChannelIdentityInput; email: string; code: string },
): Promise<{ user: Record<string, unknown>; identity: ChannelIdentityRow; previousUserId: number }> {
  const verified = normalizeInput(input.identity);
  const email = String(input.email ?? '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ChannelIdentityError('invalid_email');
  try {
    await verifyEmailCode(c, email, 'telegram_bind', String(input.code ?? ''));
  } catch (err) {
    if (err instanceof ApiError) {
      const mapped = identityCodeFromApiError(err);
      if (mapped) throw new ChannelIdentityError(mapped);
    }
    throw err;
  }
  const targetUser = await findUserByEmail(c.db, email);
  if (!targetUser) throw new ChannelIdentityError('user_not_found');
  if (rowString(targetUser.status).toLowerCase() !== 'active') throw new ChannelIdentityError('user_disabled');
  const targetUserId = rowInt(targetUser.id);

  const current = await getIdentityByUserProvider(c.db, targetUserId, verified.provider);
  if (current && current.provider_user_id !== verified.providerUserId) throw new ChannelIdentityError('already_bound');

  const occupied = await getIdentityByProviderUserId(c.db, verified.provider, verified.providerUserId);
  if (occupied && occupied.user_id === targetUserId) {
    const updated = await applyIdentityUpdate(c.db, verified, occupied);
    return { user: targetUser, identity: updated, previousUserId: 0 };
  }
  if (occupied) {
    const previousUser = await findUserById(c.db, occupied.user_id);
    if (!previousUser || !isPlaceholderEmail(rowString(previousUser.email))) {
      throw new ChannelIdentityError('identity_exists');
    }
    const previousUserId = occupied.user_id;
    await updateIdentity(c.db, occupied.id, {
      providerUserId: verified.providerUserId,
      username: verified.username,
      avatarUrl: verified.avatarUrl,
      authAt: verified.authAt,
    });
    await c.db.run('UPDATE user_oauth_identities SET user_id = ?, updated_at = ? WHERE id = ?', [
      targetUserId,
      new Date().toISOString(),
      occupied.id,
    ]);
    return {
      user: targetUser,
      identity: { ...occupied, user_id: targetUserId, username: verified.username, avatar_url: verified.avatarUrl, auth_at: verified.authAt },
      previousUserId,
    };
  }

  const identity = await createIdentity(c.db, {
    userId: targetUserId,
    provider: verified.provider,
    providerUserId: verified.providerUserId,
    username: verified.username,
    avatarUrl: verified.avatarUrl,
    authAt: verified.authAt,
  });
  return { user: targetUser, identity, previousUserId: 0 };
}

function isPlaceholderEmail(email: string): boolean {
  return /^telegram_[^@]+@login\.local$/i.test(String(email ?? '').trim());
}

export function channelIdentityResp(
  bound: boolean,
  created: boolean,
  user: Record<string, unknown> | null,
  identity: ChannelIdentityRow | null,
): Record<string, unknown> {
  const resp: Record<string, unknown> = { bound };
  if (identity) {
    resp.identity = {
      provider: identity.provider,
      provider_user_id: identity.provider_user_id,
      username: identity.username,
      avatar_url: identity.avatar_url,
    };
  }
  if (user) {
    resp.user = {
      id: rowInt(user.id),
      email: rowString(user.email),
      display_name: rowString(user.display_name),
      status: rowString(user.status),
      locale: rowString(user.locale),
      email_verified: !!user.email_verified_at,
      password_setup_required: !!user.password_setup_required,
    };
  }
  if (bound) resp.created = created;
  return resp;
}
