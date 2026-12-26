import {
  issueAdminToken,
  issueUserToken,
  requireAdmin,
  requireUser,
  validatePassword,
} from '../../core/auth';
import { generateImageCaptcha, verifyCaptcha } from '../../core/captcha';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  randomHex,
  signJwt,
  uuid,
  verifyJwt,
  verifyPassword,
  verifyTotp,
  generateTotpSecret,
  totpOtpauthUrl,
} from '../../core/crypto';
import { addDaysIso, addSecondsIso, jsonParam, rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import {
  ApiError,
  badRequest,
  forbidden,
  notFound,
  ok,
  q,
  readJson,
  unauthorized,
  type Ctx,
  type Router,
} from '../../core/http';
import { sendMail, verifyCodeEmailHtml, type SmtpConfig } from '../../core/mailer';
import { serverConfig } from '../../core/runtime';
import {
  getRegistrationConfig,
  getSiteConfig,
  getSmtpConfig,
  invalidatePublicConfigCache,
  parseBool,
} from '../../core/settings';
import { t } from '../../core/i18n';
import { registerOAuthRoutes } from './oauth';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function inviteCodeUsable(row: Record<string, unknown>, now = Date.now()): boolean {
  if (rowString(row.status) !== 'active') return false;
  const maxUses = rowInt(row.max_uses);
  if (maxUses > 0 && rowInt(row.used_count) >= maxUses) return false;
  const expiresAt = rowTime(row.expires_at);
  if (expiresAt && new Date(expiresAt).getTime() <= now) return false;
  return true;
}

export function normalizeEmail(raw: unknown): string {
  const email = String(raw ?? '').trim().toLowerCase();
  if (!email || !EMAIL_RE.test(email)) throw badRequest('error.email_invalid');
  return email;
}

export function nicknameFromEmail(email: string): string {
  const prefix = email.split('@')[0] || 'user';
  return prefix.slice(0, 32);
}

function validDisplayName(name: string): boolean {
  if (!name || Array.from(name).length > 32) return false;
  return !/[<>"'`\u0000-\u001f\u007f]/.test(name);
}

export async function findUserByEmail(db: Db, email: string): Promise<Record<string, unknown> | null> {
  return db.get<Record<string, unknown>>('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL', [email]);
}

export async function findUserById(db: Db, id: number): Promise<Record<string, unknown> | null> {
  return db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
}

export async function recordUserLogin(
  c: Ctx,
  email: string,
  userId: number,
  status: string,
  failReason: string,
  source = 'web',
): Promise<void> {
  try {
    const id = await c.db.nextId('user_login_logs');
    await c.db.run(
      `INSERT INTO user_login_logs (id, user_id, email, status, fail_reason, client_ip, user_agent, login_source, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, email, status, failReason, c.ip || '', c.userAgent || '', source, new Date().toISOString()],
    );
  } catch (err) {
    console.error('[auth] record login log failed', err);
  }
}

async function recordAdminLogin(
  c: Ctx,
  adminId: number,
  username: string,
  eventType: string,
  status: string,
  failReason: string,
  operatorId: number | null = null,
): Promise<void> {
  try {
    const id = await c.db.nextId('admin_login_logs');
    await c.db.run(
      `INSERT INTO admin_login_logs (id, admin_id, username, event_type, status, fail_reason, client_ip, user_agent, request_id, operator_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, adminId, username, eventType, status, failReason, c.ip || '', c.userAgent || '', c.requestId, operatorId, new Date().toISOString()],
    );
  } catch (err) {
    console.error('[auth] record admin login log failed', err);
  }
}

// ---------- Email verification codes ----------

export async function sendVerifyCode(c: Ctx, email: string, purpose: string, locale: string): Promise<void> {
  const smtp = (await getSmtpConfig(c.db)) as SmtpConfig;
  const vc = smtp.verify_code ?? {};
  const expireMinutes = Number(vc.expire_minutes ?? 10) || 10;
  const intervalSeconds = Number(vc.send_interval_seconds ?? 60) || 60;
  const length = Math.min(Math.max(Number(vc.length ?? 6) || 6, 4), 10);

  const latest = await c.db.get<Record<string, unknown>>(
    `SELECT * FROM email_verify_codes WHERE email = ? AND purpose = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
    [email, purpose],
  );
  if (latest) {
    const sentAt = rowTime(latest.sent_at);
    if (sentAt && Date.now() - new Date(sentAt).getTime() < intervalSeconds * 1000) {
      throw new ApiError(429, 'error.verify_code_too_frequent');
    }
  }

  let code = '';
  for (let i = 0; i < length; i++) code += String(Math.floor(Math.random() * 10));
  const now = new Date();
  const id = await c.db.nextId('email_verify_codes');
  await c.db.run(
    `INSERT INTO email_verify_codes (id, email, purpose, code, expires_at, attempt_count, sent_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    [id, email, purpose, code, new Date(now.getTime() + expireMinutes * 60000).toISOString(), now.toISOString(), now.toISOString()],
  );

  const site = await getSiteConfig(c.db);
  const brand = site.brand?.site_name || 'Dujiao-Next';
  const mail = verifyCodeEmailHtml(brand, code, purpose);
  try {
    await sendMail(c.env, smtp, { to: email, subject: mail.subject, html: mail.html, text: mail.text });
  } catch (err) {
    await c.db.run('DELETE FROM email_verify_codes WHERE id = ?', [id]);
    if (err instanceof Error && err.name === 'MailNotConfiguredError') {
      throw new ApiError(500, 'error.email_service_not_configured');
    }
    console.error('[auth] send verify code failed', err);
    throw new ApiError(500, 'error.send_verify_code_failed');
  }
}

export async function verifyEmailCode(c: Ctx, email: string, purpose: string, code: string): Promise<void> {
  const clean = String(code ?? '').trim();
  if (!clean) throw badRequest('error.verify_code_invalid');
  const row = await c.db.get<Record<string, unknown>>(
    `SELECT * FROM email_verify_codes WHERE email = ? AND purpose = ? AND verified_at IS NULL AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
    [email, purpose],
  );
  if (!row) throw badRequest('error.verify_code_invalid');
  const expiresAt = rowTime(row.expires_at);
  if (expiresAt && new Date(expiresAt).getTime() < Date.now()) throw badRequest('error.verify_code_expired');
  const smtp = (await getSmtpConfig(c.db)) as SmtpConfig;
  const maxAttempts = Number(smtp.verify_code?.max_attempts ?? 5) || 5;
  if (rowInt(row.attempt_count) >= maxAttempts) throw badRequest('error.verify_code_attempts_exceeded');
  if (rowString(row.code) !== clean) {
    await c.db.run('UPDATE email_verify_codes SET attempt_count = attempt_count + 1 WHERE id = ?', [rowInt(row.id)]);
    throw badRequest('error.verify_code_invalid');
  }
  await c.db.run('UPDATE email_verify_codes SET verified_at = ? WHERE id = ?', [new Date().toISOString(), rowInt(row.id)]);
}

// ---------- User auth handlers ----------

export async function userRegister(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const reg = await getRegistrationConfig(c.db);
  if (!reg.registration_enabled) throw forbidden('error.registration_disabled');
  if (!body.agreement_accepted) throw badRequest('error.agreement_required');
  const email = normalizeEmail(body.email);
  const password = String(body.password ?? '');
  if (!password) throw badRequest('error.bad_request');

  if (reg.email_domain_allowlist_enabled && reg.allowed_email_domains.length) {
    const domain = email.split('@')[1] || '';
    if (!reg.allowed_email_domains.includes(domain)) throw badRequest('error.email_domain_not_allowed');
  }
  let inviteCodeId: number | null = null;
  if (reg.invite_only_enabled) {
    const inviteCode = String(body.invite_code ?? '').trim().toUpperCase();
    if (!inviteCode) throw badRequest('error.invite_code_required');
    const invite = await c.db.get<Record<string, unknown>>('SELECT * FROM invite_codes WHERE code = ?', [inviteCode]);
    if (!invite || !inviteCodeUsable(invite)) throw badRequest('error.invite_code_invalid');
    inviteCodeId = rowInt(invite.id);
  }

  const weak = validatePassword(password);
  if (weak) throw new ApiError(400, weak);

  const existing = await findUserByEmail(c.db, email);
  if (existing) throw badRequest('error.email_exists');

  if (reg.email_verification_enabled) {
    await verifyEmailCode(c, email, 'register', String(body.code ?? ''));
  }

  const now = new Date().toISOString();
  const hash = await hashPassword(password);
  const userId = await c.db.nextId('users');
  const defaultLevel = await c.db.get<Record<string, unknown>>(
    'SELECT id FROM member_levels WHERE is_default = ? AND is_active = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 1',
    [true, true],
  );
  await c.db.run(
    `INSERT INTO users (id, email, password_hash, password_setup_required, display_name, locale, status, member_level_id,
      total_recharged, total_spent, admin_note, token_version, totp_secret, totp_pending_secret, recovery_codes,
      email_verified_at, last_login_at, invite_code_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, '0.00', '0.00', '', 0, '', '', '', ?, ?, ?, ?, ?)`,
    [
      userId,
      email,
      hash,
      false,
      nicknameFromEmail(email),
      c.locale,
      rowInt(defaultLevel?.id),
      now,
      now,
      inviteCodeId,
      now,
      now,
    ],
  );
  if (inviteCodeId) {
    await c.db.run('UPDATE invite_codes SET used_count = used_count + 1 WHERE id = ?', [inviteCodeId]);
  }
  const user = await findUserById(c.db, userId);
  const { token, expiresAt } = await issueUserToken(c, { id: userId, email, token_version: 0 }, { resellerId: c.reseller?.resellerId ?? 0 });
  await recordUserLogin(c, email, userId, 'success', '');
  return ok(c, {
    user: { id: userId, email, nickname: nicknameFromEmail(email), email_verified_at: now },
    token,
    expires_at: expiresAt,
  });
}

export async function userLogin(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const emailRaw = String(body.email ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  if (!emailRaw || !password) throw badRequest('error.bad_request');
  try {
    await verifyCaptcha(c, 'login', body.captcha_payload);
  } catch (err) {
    await recordUserLogin(c, emailRaw, 0, 'failed', 'captcha_invalid');
    throw err;
  }
  let email: string;
  try {
    email = normalizeEmail(emailRaw);
  } catch {
    await recordUserLogin(c, emailRaw, 0, 'failed', 'invalid_email');
    throw badRequest('error.email_invalid');
  }
  const user = await findUserByEmail(c.db, email);
  if (!user) {
    await verifyPassword('$2a$10$dummyhashtopreventtimingattacksxxxxxxxxxxxxxxxxxx', password);
    await recordUserLogin(c, email, 0, 'failed', 'invalid_credentials');
    throw new ApiError(401, 'error.login_invalid');
  }
  const okPass = await verifyPassword(rowString(user.password_hash), password);
  if (!okPass) {
    await recordUserLogin(c, email, rowInt(user.id), 'failed', 'invalid_credentials');
    throw new ApiError(401, 'error.login_invalid');
  }
  if (rowString(user.status).toLowerCase() !== 'active') {
    await recordUserLogin(c, email, rowInt(user.id), 'failed', 'user_disabled');
    throw new ApiError(401, 'error.user_disabled');
  }
  const reg = await getRegistrationConfig(c.db);
  if (reg.email_verification_enabled && !user.email_verified_at) {
    await recordUserLogin(c, email, rowInt(user.id), 'failed', 'email_not_verified');
    throw new ApiError(401, 'error.email_not_verified');
  }

  if (user.totp_enabled_at) {
    const jti = uuid();
    const exp = Math.floor(Date.now() / 1000) + 600;
    const challengeToken = await signJwt(
      {
        user_id: rowInt(user.id),
        jti,
        purpose: 'login',
        remember_me: Boolean(body.remember_me),
        typ: '2fa_challenge',
        iat: Math.floor(Date.now() / 1000),
        exp,
      },
      serverConfig(c.env).userJwtSecret,
    );
    await c.cache.set(`2fa:user:challenge:${jti}`, JSON.stringify({ fails: 0, revoked: false }), 600);
    await recordUserLogin(c, email, rowInt(user.id), 'success', 'password_ok_2fa_pending');
    return ok(c, {
      requires_totp: true,
      challenge_token: challengeToken,
      challenge_expires_at: new Date(exp * 1000).toISOString(),
    });
  }

  const { token, expiresAt } = await issueUserToken(
    c,
    { id: rowInt(user.id), email, token_version: rowInt(user.token_version) },
    { rememberMe: Boolean(body.remember_me), resellerId: c.reseller?.resellerId ?? 0 },
  );
  await c.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', [new Date().toISOString(), rowInt(user.id)]);
  await recordUserLogin(c, email, rowInt(user.id), 'success', '');
  return ok(c, {
    requires_totp: false,
    user: {
      id: rowInt(user.id),
      email,
      nickname: rowString(user.display_name),
      email_verified_at: rowTime(user.email_verified_at),
    },
    token,
    expires_at: expiresAt,
  });
}

async function consumeRecoveryCode(c: Ctx, userId: number, rawCodes: string, code: string): Promise<boolean> {
  const entries = rowJson<Array<{ hash: string; used_at?: string | null }>>(rawCodes, []);
  const clean = code.trim().toLowerCase();
  if (!clean) return false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.used_at) continue;
    if (await verifyPassword(entry.hash, clean)) {
      entries[i].used_at = new Date().toISOString();
      await c.db.run('UPDATE users SET recovery_codes = ? WHERE id = ?', [JSON.stringify(entries), userId]);
      return true;
    }
  }
  return false;
}

export async function userVerify2FA(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const challengeToken = String(body.challenge_token ?? '').trim();
  const code = String(body.code ?? '').trim();
  const recoveryCode = String(body.recovery_code ?? '').trim();
  if (!challengeToken) throw badRequest('error.bad_request');
  if (!code && !recoveryCode) throw badRequest('error.totp_code_required');
  const claims = await verifyJwt(challengeToken, serverConfig(c.env).userJwtSecret);
  if (!claims || claims.typ !== '2fa_challenge' || claims.purpose !== 'login' || !claims.user_id || !claims.jti) {
    throw badRequest('error.totp_challenge_invalid');
  }
  const jti = String(claims.jti);
  const stateRaw = await c.cache.get(`2fa:user:challenge:${jti}`);
  const state = stateRaw ? JSON.parse(stateRaw) : { fails: 0, revoked: false };
  if (state.revoked) throw badRequest('error.totp_challenge_invalid');
  if (state.fails >= 5) throw badRequest('error.totp_too_many_attempts');
  const user = await findUserById(c.db, Number(claims.user_id));
  if (!user) throw unauthorized('error.token_invalid');
  if (rowString(user.status).toLowerCase() !== 'active') throw unauthorized('error.user_disabled');

  let verified = false;
  if (recoveryCode) {
    verified = await consumeRecoveryCode(c, rowInt(user.id), rowString(user.recovery_codes), recoveryCode);
    if (!verified) {
      state.fails += 1;
      await c.cache.set(`2fa:user:challenge:${jti}`, JSON.stringify(state), 600);
      await recordUserLogin(c, rowString(user.email), rowInt(user.id), 'failed', 'invalid_recovery_code');
      throw badRequest('error.recovery_code_invalid');
    }
  } else {
    const secret = await decryptSecret(serverConfig(c.env).appSecretKey, rowString(user.totp_secret));
    verified = await verifyTotp(secret, code);
    if (!verified) {
      state.fails += 1;
      await c.cache.set(`2fa:user:challenge:${jti}`, JSON.stringify(state), 600);
      await recordUserLogin(c, rowString(user.email), rowInt(user.id), 'failed', 'invalid_totp_code');
      throw badRequest('error.totp_code_invalid');
    }
  }
  await c.cache.set(`2fa:user:challenge:${jti}`, JSON.stringify({ ...state, revoked: true }), 600);
  const { token, expiresAt } = await issueUserToken(
    c,
    { id: rowInt(user.id), email: rowString(user.email), token_version: rowInt(user.token_version) },
    { rememberMe: Boolean(claims.remember_me), resellerId: c.reseller?.resellerId ?? 0 },
  );
  await c.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', [new Date().toISOString(), rowInt(user.id)]);
  await recordUserLogin(c, rowString(user.email), rowInt(user.id), 'success', '');
  return ok(c, {
    requires_totp: false,
    user: {
      id: rowInt(user.id),
      email: rowString(user.email),
      nickname: rowString(user.display_name),
      email_verified_at: rowTime(user.email_verified_at),
    },
    token,
    expires_at: expiresAt,
  });
}

export async function userSendVerifyCode(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const reg = await getRegistrationConfig(c.db);
  if (!reg.email_verification_enabled) throw forbidden('error.email_verification_disabled');
  const purpose = String(body.purpose ?? '').trim().toLowerCase();
  if (!['register', 'reset', 'change_email_old', 'change_email_new'].includes(purpose)) {
    throw badRequest('error.verify_purpose_invalid');
  }
  if (purpose === 'register' && !reg.registration_enabled) throw forbidden('error.registration_disabled');
  const email = normalizeEmail(body.email);
  if (purpose === 'register') {
    if (reg.email_domain_allowlist_enabled && reg.allowed_email_domains.length) {
      const domain = email.split('@')[1] || '';
      if (!reg.allowed_email_domains.includes(domain)) throw badRequest('error.email_domain_not_allowed');
    }
    const existing = await findUserByEmail(c.db, email);
    if (existing) throw badRequest('error.email_exists');
  }
  if (purpose === 'reset') {
    const user = await findUserByEmail(c.db, email);
    if (!user) throw notFound('error.user_not_found');
  }
  if (purpose === 'register') await verifyCaptcha(c, 'register_send_code', body.captcha_payload);
  if (purpose === 'reset') await verifyCaptcha(c, 'reset_send_code', body.captcha_payload);
  await sendVerifyCode(c, email, purpose, c.locale);
  return ok(c, { sent: true });
}

export async function userForgotPassword(c: Ctx): Promise<Response> {
  const reg = await getRegistrationConfig(c.db);
  if (!reg.email_verification_enabled) throw forbidden('error.password_reset_disabled');
  const body = await readJson<any>(c);
  const email = normalizeEmail(body.email);
  const code = String(body.code ?? '').trim();
  const newPassword = String(body.new_password ?? '');
  if (!code || !newPassword) throw badRequest('error.bad_request');
  const weak = validatePassword(newPassword);
  if (weak) throw new ApiError(400, weak);
  const user = await findUserByEmail(c.db, email);
  if (!user) throw notFound('error.user_not_found');
  await verifyEmailCode(c, email, 'reset', code);
  const hash = await hashPassword(newPassword);
  const now = new Date().toISOString();
  await c.db.run(
    'UPDATE users SET password_hash = ?, password_setup_required = ?, token_version = token_version + 1, token_invalid_before = ?, updated_at = ? WHERE id = ?',
    [hash, false, now, now, rowInt(user.id)],
  );
  return ok(c, { reset: true });
}

export async function userChangePassword(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const newPassword = String(body.new_password ?? '');
  if (!newPassword) throw badRequest('error.bad_request');
  const user = await findUserById(c.db, c.user!.userId);
  if (!user) throw notFound('error.user_not_found');
  if (!rowBool(user.password_setup_required)) {
    const okOld = await verifyPassword(rowString(user.password_hash), String(body.old_password ?? ''));
    if (!okOld) throw badRequest('error.password_old_invalid');
  }
  const weak = validatePassword(newPassword);
  if (weak) throw new ApiError(400, weak);
  const hash = await hashPassword(newPassword);
  const now = new Date().toISOString();
  await c.db.run(
    'UPDATE users SET password_hash = ?, password_setup_required = ?, token_version = token_version + 1, token_invalid_before = ?, updated_at = ? WHERE id = ?',
    [hash, false, now, now, rowInt(user.id)],
  );
  return ok(c, { updated: true });
}

export function isTelegramPlaceholderEmail(email: string): boolean {
  const normalized = String(email || '').trim().toLowerCase();
  return normalized.startsWith('telegram_') && normalized.endsWith('@login.local');
}

export function userProfileResponse(user: Record<string, unknown>) {
  return {
    id: rowInt(user.id),
    email: rowString(user.email),
    nickname: rowString(user.display_name),
    email_verified_at: rowTime(user.email_verified_at),
    locale: rowString(user.locale) || 'zh-CN',
    member_level_id: rowInt(user.member_level_id),
    total_recharged: rowString(user.total_recharged) || '0.00',
    total_spent: rowString(user.total_spent) || '0.00',
    email_change_mode: isTelegramPlaceholderEmail(rowString(user.email)) ? 'bind_only' : 'change_with_old_and_new',
    password_change_mode: rowBool(user.password_setup_required) ? 'set_without_old' : 'change_with_old',
  };
}

export async function userGetMe(c: Ctx): Promise<Response> {
  const user = await findUserById(c.db, c.user!.userId);
  if (!user) throw notFound('error.user_not_found');
  return ok(c, userProfileResponse(user));
}

export async function userUpdateProfile(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const user = await findUserById(c.db, c.user!.userId);
  if (!user) throw notFound('error.user_not_found');
  let updated = false;
  let displayName = rowString(user.display_name);
  let locale = rowString(user.locale) || 'zh-CN';
  if (body.nickname !== undefined && body.nickname !== null) {
    const trimmed = String(body.nickname).trim();
    if (trimmed) {
      if (!validDisplayName(trimmed)) throw badRequest('error.nickname_invalid');
      displayName = trimmed;
      updated = true;
    }
  }
  if (body.locale !== undefined && body.locale !== null) {
    const trimmed = String(body.locale).trim();
    if (trimmed) {
      locale = trimmed;
      updated = true;
    }
  }
  if (!updated) throw badRequest('error.profile_empty');
  await c.db.run('UPDATE users SET display_name = ?, locale = ?, updated_at = ? WHERE id = ?', [
    displayName,
    locale,
    new Date().toISOString(),
    rowInt(user.id),
  ]);
  const fresh = await findUserById(c.db, rowInt(user.id));
  return ok(c, userProfileResponse(fresh!));
}

export async function userLoginLogs(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM user_login_logs WHERE user_id = ? ORDER BY id DESC LIMIT 50',
    [c.user!.userId],
  );
  return ok(
    c,
    rows.map((r) => ({
      id: rowInt(r.id),
      user_id: rowInt(r.user_id),
      email: rowString(r.email),
      status: rowString(r.status),
      fail_reason: rowString(r.fail_reason),
      client_ip: rowString(r.client_ip),
      user_agent: rowString(r.user_agent),
      login_source: rowString(r.login_source),
      created_at: rowTime(r.created_at),
    })),
  );
}

// ---------- 2FA management (user + admin) ----------

interface TotpSubject {
  table: 'users' | 'admins';
  id: number;
  accountName: string;
  row: Record<string, unknown>;
}

async function totpStatus(c: Ctx, subject: TotpSubject) {
  const entries = rowJson<Array<{ hash: string; used_at?: string | null }>>(subject.row.recovery_codes, []);
  return {
    enabled: Boolean(subject.row.totp_enabled_at),
    ...(subject.row.totp_enabled_at ? { enabled_at: rowTime(subject.row.totp_enabled_at) } : {}),
    recovery_codes_remaining: entries.filter((e) => !e.used_at).length,
    recovery_codes_total: entries.length,
  };
}

async function totpSetup(c: Ctx, subject: TotpSubject) {
  if (subject.row.totp_enabled_at) throw badRequest('error.totp_already_enabled');
  const cfg = serverConfig(c.env);
  const secret = generateTotpSecret();
  const encrypted = await encryptSecret(cfg.appSecretKey, secret);
  const expiresAt = new Date(Date.now() + 10 * 60000).toISOString();
  await c.db.run(`UPDATE ${subject.table} SET totp_pending_secret = ?, totp_pending_expires_at = ? WHERE id = ?`, [
    encrypted,
    expiresAt,
    subject.id,
  ]);
  return { secret, otpauth_url: totpOtpauthUrl(cfg.totpIssuer, subject.accountName, secret), expires_at: expiresAt };
}

async function generateRecoveryCodes(count = 10): Promise<{ plain: string[]; json: string }> {
  const plain: string[] = [];
  const entries: Array<{ hash: string; used_at?: string | null }> = [];
  for (let i = 0; i < count; i++) {
    const raw = randomHex(5);
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    plain.push(formatted);
    entries.push({ hash: await hashPassword(formatted, 10) });
  }
  return { plain, json: JSON.stringify(entries) };
}

async function totpEnable(c: Ctx, subject: TotpSubject, code: string) {
  if (subject.row.totp_enabled_at) throw badRequest('error.totp_already_enabled');
  const pending = rowString(subject.row.totp_pending_secret);
  const pendingExp = rowTime(subject.row.totp_pending_expires_at);
  if (!pending || !pendingExp || new Date(pendingExp).getTime() < Date.now()) throw badRequest('error.totp_pending_expired');
  const secret = await decryptSecret(serverConfig(c.env).appSecretKey, pending);
  if (!(await verifyTotp(secret, code))) throw badRequest('error.totp_code_invalid');
  const encrypted = await encryptSecret(serverConfig(c.env).appSecretKey, secret);
  const { plain, json } = await generateRecoveryCodes(10);
  const now = new Date().toISOString();
  await c.db.run(
    `UPDATE ${subject.table} SET totp_secret = ?, totp_enabled_at = ?, totp_pending_secret = '', totp_pending_expires_at = NULL, recovery_codes = ?, updated_at = ? WHERE id = ?`,
    [encrypted, now, json, now, subject.id],
  );
  return { enabled_at: now, recovery_codes: plain };
}

async function totpDisable(c: Ctx, subject: TotpSubject, code: string, recoveryCode: string) {
  if (!subject.row.totp_enabled_at) throw badRequest('error.totp_not_enabled');
  if (recoveryCode) {
    const entries = rowJson<Array<{ hash: string; used_at?: string | null }>>(subject.row.recovery_codes, []);
    const clean = recoveryCode.trim().toLowerCase();
    let matched = -1;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].used_at) continue;
      if (await verifyPassword(entries[i].hash, clean)) {
        matched = i;
        break;
      }
    }
    if (matched < 0) throw badRequest('error.recovery_code_invalid');
  } else {
    const secret = await decryptSecret(serverConfig(c.env).appSecretKey, rowString(subject.row.totp_secret));
    if (!(await verifyTotp(secret, code))) throw badRequest('error.totp_code_invalid');
  }
  await c.db.run(
    `UPDATE ${subject.table} SET totp_secret = '', totp_enabled_at = NULL, totp_pending_secret = '', totp_pending_expires_at = NULL, recovery_codes = '', updated_at = ? WHERE id = ?`,
    [new Date().toISOString(), subject.id],
  );
}

async function totpRegenerate(c: Ctx, subject: TotpSubject, code: string) {
  if (!subject.row.totp_enabled_at) throw badRequest('error.totp_not_enabled');
  const secret = await decryptSecret(serverConfig(c.env).appSecretKey, rowString(subject.row.totp_secret));
  if (!(await verifyTotp(secret, code))) throw badRequest('error.totp_code_invalid');
  const { plain, json } = await generateRecoveryCodes(10);
  await c.db.run(`UPDATE ${subject.table} SET recovery_codes = ?, updated_at = ? WHERE id = ?`, [
    json,
    new Date().toISOString(),
    subject.id,
  ]);
  return plain;
}

async function userTotpSubject(c: Ctx): Promise<TotpSubject> {
  const row = await findUserById(c.db, c.user!.userId);
  if (!row) throw notFound('error.user_not_found');
  return { table: 'users', id: rowInt(row.id), accountName: rowString(row.email), row };
}

async function adminTotpSubject(c: Ctx): Promise<TotpSubject> {
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [c.admin!.adminId]);
  if (!row) throw notFound('error.user_not_found');
  return { table: 'admins', id: rowInt(row.id), accountName: rowString(row.username), row };
}

// ---------- Admin auth handlers ----------

export async function adminLogin(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const username = String(body.username ?? '').trim();
  const password = String(body.password ?? '');
  if (!username || !password) throw badRequest('error.bad_request');
  try {
    await verifyCaptcha(c, 'login', body.captcha_payload);
  } catch (err) {
    await recordAdminLogin(c, 0, username, 'login_password', 'failed', 'captcha_invalid');
    throw err;
  }
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE username = ? AND deleted_at IS NULL', [username]);
  if (!admin) {
    await verifyPassword('$2a$10$dummyhashtopreventtimingattacksxxxxxxxxxxxxxxxxxx', password);
    await recordAdminLogin(c, 0, username, 'login_password', 'failed', 'invalid_credentials');
    throw new ApiError(401, 'error.admin_login_invalid');
  }
  const okPass = await verifyPassword(rowString(admin.password_hash), password);
  if (!okPass) {
    await recordAdminLogin(c, rowInt(admin.id), username, 'login_password', 'failed', 'invalid_credentials');
    throw new ApiError(401, 'error.admin_login_invalid');
  }
  if (admin.totp_enabled_at) {
    const jti = uuid();
    const exp = Math.floor(Date.now() / 1000) + 600;
    const challengeToken = await signJwt(
      {
        admin_id: rowInt(admin.id),
        jti,
        purpose: '2fa',
        typ: '2fa_challenge',
        iat: Math.floor(Date.now() / 1000),
        exp,
      },
      serverConfig(c.env).jwtSecret,
    );
    await c.cache.set(`2fa:admin:challenge:${jti}`, JSON.stringify({ fails: 0, revoked: false }), 600);
    await recordAdminLogin(c, rowInt(admin.id), username, 'login_password', 'success', '');
    return ok(c, {
      requires_totp: true,
      challenge_token: challengeToken,
      challenge_expires_at: new Date(exp * 1000).toISOString(),
    });
  }
  const { token, expiresAt } = await issueAdminToken(c, {
    id: rowInt(admin.id),
    username,
    token_version: rowInt(admin.token_version),
  });
  await c.db.run('UPDATE admins SET last_login_at = ? WHERE id = ?', [new Date().toISOString(), rowInt(admin.id)]);
  await recordAdminLogin(c, rowInt(admin.id), username, 'login_password', 'success', '');
  return ok(c, {
    requires_totp: false,
    token,
    user: { id: rowInt(admin.id), username },
    expires_at: expiresAt,
  });
}

export async function adminVerify2FA(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const challengeToken = String(body.challenge_token ?? '').trim();
  const code = String(body.code ?? '').trim();
  const recoveryCode = String(body.recovery_code ?? '').trim();
  if (!challengeToken) throw badRequest('error.bad_request');
  if (!code && !recoveryCode) throw badRequest('error.totp_code_required');
  const claims = await verifyJwt(challengeToken, serverConfig(c.env).jwtSecret);
  if (!claims || claims.typ !== '2fa_challenge' || claims.purpose !== '2fa' || !claims.admin_id || !claims.jti) {
    throw badRequest('error.totp_challenge_invalid');
  }
  const jti = String(claims.jti);
  const stateRaw = await c.cache.get(`2fa:admin:challenge:${jti}`);
  const state = stateRaw ? JSON.parse(stateRaw) : { fails: 0, revoked: false };
  if (state.revoked) throw badRequest('error.totp_challenge_invalid');
  if (state.fails >= 5) throw badRequest('error.totp_too_many_attempts');
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [Number(claims.admin_id)]);
  if (!admin) throw unauthorized('error.token_invalid');
  let verified = false;
  if (recoveryCode) {
    const entries = rowJson<Array<{ hash: string; used_at?: string | null }>>(admin.recovery_codes, []);
    const clean = recoveryCode.trim().toLowerCase();
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].used_at) continue;
      if (await verifyPassword(entries[i].hash, clean)) {
        entries[i].used_at = new Date().toISOString();
        await c.db.run('UPDATE admins SET recovery_codes = ? WHERE id = ?', [JSON.stringify(entries), rowInt(admin.id)]);
        verified = true;
        break;
      }
    }
    if (!verified) {
      state.fails += 1;
      await c.cache.set(`2fa:admin:challenge:${jti}`, JSON.stringify(state), 600);
      await recordAdminLogin(c, rowInt(admin.id), rowString(admin.username), 'login_recovery_code', 'failed', 'invalid_recovery_code');
      throw badRequest('error.recovery_code_invalid');
    }
  } else {
    const secret = await decryptSecret(serverConfig(c.env).appSecretKey, rowString(admin.totp_secret));
    verified = await verifyTotp(secret, code);
    if (!verified) {
      state.fails += 1;
      await c.cache.set(`2fa:admin:challenge:${jti}`, JSON.stringify(state), 600);
      await recordAdminLogin(c, rowInt(admin.id), rowString(admin.username), 'login_2fa_verify', 'failed', 'invalid_totp_code');
      throw badRequest('error.totp_code_invalid');
    }
  }
  await c.cache.set(`2fa:admin:challenge:${jti}`, JSON.stringify({ ...state, revoked: true }), 600);
  const { token, expiresAt } = await issueAdminToken(c, {
    id: rowInt(admin.id),
    username: rowString(admin.username),
    token_version: rowInt(admin.token_version),
  });
  await c.db.run('UPDATE admins SET last_login_at = ? WHERE id = ?', [new Date().toISOString(), rowInt(admin.id)]);
  await recordAdminLogin(c, rowInt(admin.id), rowString(admin.username), 'login_2fa_verify', 'success', '');
  return ok(c, {
    requires_totp: false,
    token,
    user: { id: rowInt(admin.id), username: rowString(admin.username) },
    expires_at: expiresAt,
  });
}

export async function adminRefresh(c: Ctx): Promise<Response> {
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [c.admin!.adminId]);
  if (!admin) throw unauthorized('error.token_invalid');
  const { token, expiresAt } = await issueAdminToken(
    c,
    { id: rowInt(admin.id), username: rowString(admin.username), token_version: rowInt(admin.token_version) },
    c.admin!.sessionStartedAt,
  );
  return ok(c, { token, expires_at: expiresAt });
}

export async function adminChangePassword(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const oldPassword = String(body.old_password ?? '');
  const newPassword = String(body.new_password ?? '');
  if (!oldPassword || !newPassword) throw badRequest('error.bad_request');
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [c.admin!.adminId]);
  if (!admin) throw notFound('error.user_not_found');
  if (!(await verifyPassword(rowString(admin.password_hash), oldPassword))) throw badRequest('error.password_old_invalid');
  const weak = validatePassword(newPassword);
  if (weak) throw new ApiError(400, weak);
  const hash = await hashPassword(newPassword);
  await c.db.run('UPDATE admins SET password_hash = ?, token_version = token_version + 1 WHERE id = ?', [
    hash,
    rowInt(admin.id),
  ]);
  return ok(c, null);
}

export async function adminAuthzMe(c: Ctx): Promise<Response> {
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [c.admin!.adminId]);
  if (!admin) throw unauthorized('error.token_invalid');
  const adminId = rowInt(admin.id);
  const isSuper = rowBool(admin.is_super);
  const groupRows = await c.db.all<Record<string, unknown>>(`SELECT v0, v1 FROM casbin_rule WHERE ptype = 'g'`);
  const policyRows = await c.db.all<Record<string, unknown>>(`SELECT v0, v1, v2 FROM casbin_rule WHERE ptype = 'p'`);
  const roles = new Set<string>();
  const queue = [`admin:${adminId}`];
  const visited = new Set<string>(queue);
  while (queue.length) {
    const cur = queue.shift()!;
    for (const g of groupRows) {
      if (rowString(g.v0) !== cur) continue;
      const role = rowString(g.v1);
      if (!role || role === 'role:__anchor__' || visited.has(role)) continue;
      visited.add(role);
      queue.push(role);
      if (role.startsWith('role:')) roles.add(role.slice(5));
    }
  }
  const subjects = new Set<string>([`admin:${adminId}`, ...[...roles].map((r) => `role:${r}`)]);
  const policies: Array<{ subject: string; object: string; action: string }> = [];
  const seen = new Set<string>();
  for (const p of policyRows) {
    const subject = rowString(p.v0);
    if (!subjects.has(subject)) continue;
    const object = rowString(p.v1);
    const action = rowString(p.v2);
    const key = `${subject}|${object}|${action}`;
    if (seen.has(key)) continue;
    seen.add(key);
    policies.push({ subject, object, action });
  }
  return ok(c, {
    admin_id: adminId,
    is_super: isSuper,
    roles: [...roles],
    policies,
  });
}

// ---------- Route registration ----------

export function registerAuthRoutes(router: Router): void {
  router.get('/api/v1/public/captcha/image', async (c) => ok(c, await generateImageCaptcha(c)));

  router.post('/api/v1/auth/register', userRegister);
  router.post('/api/v1/auth/login', userLogin);
  router.post('/api/v1/auth/login/verify-2fa', userVerify2FA);
  router.post('/api/v1/auth/send-verify-code', userSendVerifyCode);
  router.post('/api/v1/auth/forgot-password', userForgotPassword);
  registerOAuthRoutes(router);

  router.get('/api/v1/me', userGetMe, [requireUser()]);
  router.put('/api/v1/me/profile', userUpdateProfile, [requireUser()]);
  router.put('/api/v1/me/password', userChangePassword, [requireUser()]);
  router.get('/api/v1/me/login-logs', userLoginLogs, [requireUser()]);

  router.get('/api/v1/me/2fa/status', async (c) => ok(c, await totpStatus(c, await userTotpSubject(c))), [requireUser()]);
  router.post('/api/v1/me/2fa/setup', async (c) => ok(c, await totpSetup(c, await userTotpSubject(c))), [requireUser()]);
  router.post(
    '/api/v1/me/2fa/enable',
    async (c) => {
      const body = await readJson<any>(c);
      const res = await totpEnable(c, await userTotpSubject(c), String(body.code ?? ''));
      const user = await findUserById(c.db, c.user!.userId);
      const { token, expiresAt } = await issueUserToken(
        c,
        { id: rowInt(user!.id), email: rowString(user!.email), token_version: rowInt(user!.token_version) },
        { resellerId: c.reseller?.resellerId ?? 0 },
      );
      return ok(c, { ...res, token, expires_at: expiresAt });
    },
    [requireUser()],
  );
  router.post(
    '/api/v1/me/2fa/disable',
    async (c) => {
      const body = await readJson<any>(c);
      const code = String(body.code ?? '');
      const recovery = String(body.recovery_code ?? '');
      if (!code && !recovery) throw badRequest('error.totp_code_required');
      await totpDisable(c, await userTotpSubject(c), code, recovery);
      return ok(c, null);
    },
    [requireUser()],
  );
  router.post(
    '/api/v1/me/2fa/recovery-codes/regenerate',
    async (c) => {
      const body = await readJson<any>(c);
      const codes = await totpRegenerate(c, await userTotpSubject(c), String(body.code ?? ''));
      return ok(c, { recovery_codes: codes });
    },
    [requireUser()],
  );

  // Admin auth
  router.post('/api/v1/admin/login', adminLogin);
  router.post('/api/v1/admin/login/verify-2fa', adminVerify2FA);
  router.post('/api/v1/admin/auth/refresh', adminRefresh, [requireAdmin()]);
  router.put('/api/v1/admin/password', adminChangePassword, [requireAdmin()]);
  router.get('/api/v1/admin/authz/me', adminAuthzMe, [requireAdmin()]);

  router.get('/api/v1/admin/2fa/status', async (c) => ok(c, await totpStatus(c, await adminTotpSubject(c))), [requireAdmin()]);
  router.post('/api/v1/admin/2fa/setup', async (c) => ok(c, await totpSetup(c, await adminTotpSubject(c))), [requireAdmin()]);
  router.post(
    '/api/v1/admin/2fa/enable',
    async (c) => {
      const body = await readJson<any>(c);
      const res = await totpEnable(c, await adminTotpSubject(c), String(body.code ?? ''));
      const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ?', [c.admin!.adminId]);
      const { token, expiresAt } = await issueAdminToken(c, {
        id: rowInt(admin!.id),
        username: rowString(admin!.username),
        token_version: rowInt(admin!.token_version),
      });
      return ok(c, { ...res, token, expires_at: expiresAt });
    },
    [requireAdmin()],
  );
  router.post(
    '/api/v1/admin/2fa/disable',
    async (c) => {
      const body = await readJson<any>(c);
      const code = String(body.code ?? '');
      const recovery = String(body.recovery_code ?? '');
      if (!code && !recovery) throw badRequest('error.totp_code_required');
      await totpDisable(c, await adminTotpSubject(c), code, recovery);
      return ok(c, null);
    },
    [requireAdmin()],
  );
  router.post(
    '/api/v1/admin/2fa/recovery-codes/regenerate',
    async (c) => {
      const body = await readJson<any>(c);
      const codes = await totpRegenerate(c, await adminTotpSubject(c), String(body.code ?? ''));
      return ok(c, { recovery_codes: codes });
    },
    [requireAdmin()],
  );
}

function rowBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v === '1' || v.toLowerCase() === 'true';
  return false;
}
