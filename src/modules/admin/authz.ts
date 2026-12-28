import { canonicalizeIpOrCidr, invalidateRbacCache, passwordPolicyFromEnv, validatePassword } from '../../core/auth';
import { hashPassword, randomBytes, sha256Hex } from '../../core/crypto';
import { rowBool, rowInt, rowIntOrNull, rowJson, rowJsonOrNull, rowString, rowTime } from '../../core/db';
import { ApiError, badRequest, buildPagination, forbidden, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { getSetting, setSetting } from '../../core/settings';
import { BUILTIN_ROLE_SEEDS } from '../../core/rbac-seeds';
import { sendOrderStatusEmailForOrder } from '../order/email';
import { getOrderById, syncParentStatus } from '../order/service';
import { notifyBotOrderFulfilled } from '../botnotify/service';
import { enqueueDownstreamCallback } from '../downstreamcallback/service';

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

const BUILTIN_ROLE_NAMES = new Set(BUILTIN_ROLE_SEEDS.map((s) => s.role));

function isImmutableBuiltinRole(role: string): boolean {
  const normalized = role.startsWith('role:') ? role : `role:${role}`;
  return BUILTIN_ROLE_NAMES.has(normalized.slice(5));
}

function normalizeRoleName(raw: string): string {
  let role = str(raw).replace(/ /g, '_');
  if (!role) throw badRequest('error.bad_request');
  if (!role.startsWith('role:')) role = `role:${role}`;
  if (role === 'role:') throw badRequest('error.bad_request');
  return role;
}

async function ensureRole(c: Ctx, raw: string): Promise<string> {
  const role = normalizeRoleName(raw);
  if (role === 'role:__anchor__') throw badRequest('error.bad_request');
  const existing = await c.db.get(`SELECT id FROM casbin_rule WHERE ptype = 'g' AND v0 = ? AND v1 = 'role:__anchor__'`, [role]);
  if (!existing) {
    await c.db.run(`INSERT INTO casbin_rule (ptype, v0, v1) VALUES ('g', ?, 'role:__anchor__')`, [role]);
    await invalidateRbacCache(c);
  }
  return role;
}

function parseGoQueryBool(c: Ctx, key: string): boolean {
  const raw = q(c, key).trim();
  if (!raw) return false;
  if (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(raw)) return true;
  if (['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(raw)) return false;
  throw badRequest('error.bad_request');
}

function normalizeObject(raw: string): string {
  let normalized = str(raw);
  if (!normalized) return '/';
  if (!normalized.startsWith('/')) normalized = '/' + normalized;
  if (normalized.startsWith('/api/v1/')) normalized = normalized.slice('/api/v1'.length);
  else if (normalized === '/api/v1') normalized = '/';
  return normalized;
}

export async function recordAuthzAudit(
  c: Ctx,
  input: {
    action: string;
    role?: string;
    object?: string;
    method?: string;
    targetAdminId?: number | null;
    targetUsername?: string;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  if (!c.admin || !input.action) return;
  try {
    const id = await c.db.nextId('authz_audit_logs');
    await c.db.run(
      `INSERT INTO authz_audit_logs (id, operator_admin_id, operator_username, target_admin_id, target_username, action, role, object, method, request_id, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        c.admin.adminId,
        c.admin.username,
        input.targetAdminId ?? null,
        input.targetUsername ?? '',
        input.action,
        input.role ?? '',
        input.object ?? '',
        (input.method ?? '').toUpperCase(),
        c.requestId,
        JSON.stringify(input.detail ?? {}),
        new Date().toISOString(),
      ],
    );
  } catch (err) {
    console.error('[authz:audit]', err);
  }
}

async function loadRbacRules(c: Ctx): Promise<{ groups: Array<{ v0: string; v1: string }>; policies: Array<{ v0: string; v1: string; v2: string }> }> {
  const rows = await c.db.all<Record<string, unknown>>('SELECT ptype, v0, v1, v2 FROM casbin_rule');
  const groups: Array<{ v0: string; v1: string }> = [];
  const policies: Array<{ v0: string; v1: string; v2: string }> = [];
  for (const r of rows) {
    const ptype = rowString(r.ptype);
    if (ptype === 'g') groups.push({ v0: rowString(r.v0), v1: rowString(r.v1) });
    else if (ptype === 'p') policies.push({ v0: rowString(r.v0), v1: rowString(r.v1), v2: rowString(r.v2) });
  }
  return { groups, policies };
}

async function ensureRbacSeeded(c: Ctx): Promise<void> {
  const { seedBuiltinRoles } = await import('../../core/auth');
  await seedBuiltinRoles(c);
}

// ---------- Roles & policies ----------

export async function listAuthzRoles(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const { groups } = await loadRbacRules(c);
  const roleSet = new Set<string>();
  for (const g of groups) {
    if (g.v0.startsWith('role:') && g.v0 !== 'role:__anchor__') roleSet.add(g.v0);
    if (g.v1.startsWith('role:') && g.v1 !== 'role:__anchor__') roleSet.add(g.v1);
  }
  const roles = [...roleSet].sort();
  const includeMetadata = parseGoQueryBool(c, 'include_metadata');
  if (!includeMetadata) return ok(c, roles);
  return ok(c, roles.map((role) => ({ role, immutable: isImmutableBuiltinRole(role) })));
}

export async function createAuthzRole(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const body = await readJson<any>(c);
  const role = await ensureRole(c, str(body.role));
  await invalidateRbacCache(c);
  await recordAuthzAudit(c, { action: 'role_create', role, detail: { role } });
  return ok(c, { role });
}

export async function deleteAuthzRole(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const role = normalizeRoleName(c.params.role ?? '');
  if (role === 'role:__anchor__') throw badRequest('error.bad_request');
  if (isImmutableBuiltinRole(role)) throw new ApiError(400, 'error.authz_builtin_role_immutable');
  await c.db.run(`DELETE FROM casbin_rule WHERE (ptype = 'g' AND (v0 = ? OR v1 = ?)) OR (ptype = 'p' AND v0 = ?)`, [role, role, role]);
  await invalidateRbacCache(c);
  await recordAuthzAudit(c, { action: 'role_delete', role, detail: { role } });
  return ok(c, null);
}

export async function getAuthzRolePolicies(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const role = normalizeRoleName(c.params.role ?? '');
  const rows = await c.db.all<Record<string, unknown>>(`SELECT v1, v2 FROM casbin_rule WHERE ptype = 'p' AND v0 = ? ORDER BY v1, v2`, [role]);
  return ok(
    c,
    rows.map((r) => ({ subject: role, object: normalizeObject(rowString(r.v1)), action: rowString(r.v2).toUpperCase() })),
  );
}

export async function grantAuthzPolicy(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const body = await readJson<any>(c);
  if (isImmutableBuiltinRole(str(body.role))) throw new ApiError(400, 'error.authz_builtin_role_immutable');
  const role = await ensureRole(c, str(body.role));
  const object = normalizeObject(str(body.object));
  const action = str(body.action).toUpperCase();
  if (!action) throw badRequest('error.bad_request');
  const existing = await c.db.get(`SELECT id FROM casbin_rule WHERE ptype = 'p' AND v0 = ? AND v1 = ? AND v2 = ?`, [role, object, action]);
  if (!existing) {
    await c.db.run(`INSERT INTO casbin_rule (ptype, v0, v1, v2) VALUES ('p', ?, ?, ?)`, [role, object, action]);
  }
  await invalidateRbacCache(c);
  await recordAuthzAudit(c, { action: 'policy_grant', role, object, method: action, detail: { role, object, method: action } });
  return ok(c, null);
}

export async function revokeAuthzPolicy(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const body = await readJson<any>(c);
  const role = normalizeRoleName(str(body.role));
  if (isImmutableBuiltinRole(role)) throw new ApiError(400, 'error.authz_builtin_role_immutable');
  const object = normalizeObject(str(body.object));
  const action = str(body.action).toUpperCase();
  if (!action) throw badRequest('error.bad_request');
  await c.db.run(`DELETE FROM casbin_rule WHERE ptype = 'p' AND v0 = ? AND v1 = ? AND v2 = ?`, [role, object, action]);
  await invalidateRbacCache(c);
  await recordAuthzAudit(c, { action: 'policy_revoke', role, object, method: action, detail: { role, object, method: action } });
  return ok(c, null);
}

// ---------- Admins ----------

function mapAdmin(admin: Record<string, unknown>, roles: string[]): Record<string, unknown> {
  return {
    id: rowInt(admin.id),
    username: rowString(admin.username),
    is_super: rowBool(admin.is_super),
    last_login_at: rowTime(admin.last_login_at),
    created_at: rowTime(admin.created_at),
    roles,
    totp_enabled: Boolean(rowTime(admin.totp_enabled_at)),
    totp_enabled_at: rowTime(admin.totp_enabled_at),
  };
}

function mapRawAdmin(admin: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: rowInt(admin.id),
    username: rowString(admin.username),
    is_super: rowBool(admin.is_super),
    last_login_at: rowTime(admin.last_login_at),
    created_at: rowTime(admin.created_at),
  };
  const totpEnabledAt = rowTime(admin.totp_enabled_at);
  if (totpEnabledAt) out.totp_enabled_at = totpEnabledAt;
  return out;
}

async function adminRolesMap(c: Ctx): Promise<Map<number, string[]>> {
  const { groups } = await loadRbacRules(c);
  const map = new Map<number, Set<string>>();
  for (const g of groups) {
    if (!g.v0.startsWith('admin:')) continue;
    const adminId = Number(g.v0.slice(6));
    if (!Number.isFinite(adminId)) continue;
    if (!g.v1.startsWith('role:') || g.v1 === 'role:__anchor__') continue;
    if (!map.has(adminId)) map.set(adminId, new Set());
    map.get(adminId)!.add(g.v1);
  }
  const out = new Map<number, string[]>();
  for (const [id, set] of map) out.set(id, [...set].sort());
  return out;
}

export async function listAuthzAdmins(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const rows = await c.db.all<Record<string, unknown>>('SELECT * FROM admins WHERE deleted_at IS NULL ORDER BY id ASC');
  const rolesMap = await adminRolesMap(c);
  return ok(c, rows.map((r) => mapAdmin(r, rolesMap.get(rowInt(r.id)) ?? [])));
}

function normalizeAdminUsername(raw: string): string {
  const username = str(raw);
  if (Array.from(username).length < 3 || Array.from(username).length > 64 || /\s/.test(username)) {
    throw new ApiError(400, 'error.admin_username_invalid');
  }
  return username;
}

function rejectNonSuperEscalation(c: Ctx, targetIsSuper: boolean): void {
  if (targetIsSuper && !c.admin?.isSuper) throw forbidden('error.forbidden');
}

export async function createAuthzAdmin(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!isObj(body)) throw badRequest('error.bad_request');
  if (body.username !== undefined && body.username !== null && typeof body.username !== 'string') throw badRequest('error.bad_request');
  if (body.password !== undefined && body.password !== null && typeof body.password !== 'string') throw badRequest('error.bad_request');
  if (body.is_super !== undefined && typeof body.is_super !== 'boolean') throw badRequest('error.bad_request');
  const username = normalizeAdminUsername(str(body.username));
  const isSuperRequested = body.is_super === true || username.toLowerCase() === 'admin';
  rejectNonSuperEscalation(c, isSuperRequested);
  const password = str(body.password);
  if (!password) throw new ApiError(400, 'error.password_weak');
  const existing = await c.db.get('SELECT id FROM admins WHERE username = ?', [username]);
  if (existing) throw new ApiError(400, 'error.admin_username_exists');
  const weak = validatePassword(password, passwordPolicyFromEnv(c.env));
  if (weak) throw new ApiError(400, weak.key, 200, undefined, weak.args);
  const hash = await hashPassword(password);
  const now = new Date().toISOString();
  const id = await c.db.nextId('admins');
  const isSuper = isSuperRequested || username.toLowerCase() === 'admin';
  await c.db.run(
    `INSERT INTO admins (id, username, password_hash, token_version, is_super, created_at) VALUES (?, ?, ?, 0, ?, ?)`,
    [id, username, hash, isSuper, now],
  );
  await recordAuthzAudit(c, {
    action: 'admin_create',
    targetAdminId: id,
    targetUsername: username,
    detail: { target_admin_id: id, target_username: username, is_super: isSuper },
  });
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ?', [id]);
  return ok(c, mapRawAdmin(row!));
}

export async function updateAuthzAdmin(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!admin) throw new ApiError(400, 'error.admin_id_invalid');
  const body = await readJson<any>(c);
  if (!isObj(body)) throw badRequest('error.bad_request');
  if (body.username !== undefined && body.username !== null && typeof body.username !== 'string') throw badRequest('error.bad_request');
  if (body.password !== undefined && body.password !== null && typeof body.password !== 'string') throw badRequest('error.bad_request');
  if (body.is_super !== undefined && typeof body.is_super !== 'boolean') throw badRequest('error.bad_request');
  const currentIsSuper = rowBool(admin.is_super);
  rejectNonSuperEscalation(c, currentIsSuper || body.is_super === true || (body.username !== undefined && str(body.username).toLowerCase() === 'admin'));
  const updatedFields: string[] = [];
  let username = rowString(admin.username);
  if (body.username !== undefined) {
    const next = normalizeAdminUsername(str(body.username));
    if (next !== username) {
      const dup = await c.db.get('SELECT id FROM admins WHERE username = ? AND id <> ?', [next, id]);
      if (dup) throw new ApiError(400, 'error.admin_username_exists');
      username = next;
      updatedFields.push('username');
    }
  }
  let isSuper = currentIsSuper;
  if (body.is_super !== undefined) {
    let next = body.is_super === true;
    if (username.toLowerCase() === 'admin') next = true;
    if (next !== isSuper) {
      isSuper = next;
      updatedFields.push('is_super');
    }
  }
  let passwordHash = rowString(admin.password_hash);
  let tokenVersion = rowInt(admin.token_version);
  let tokenInvalidBefore = rowTime(admin.token_invalid_before);
  if (body.password !== undefined) {
    const password = str(body.password);
    if (!password) throw new ApiError(400, 'error.password_weak');
    const weak = validatePassword(password, passwordPolicyFromEnv(c.env));
    if (weak) throw new ApiError(400, weak.key, 200, undefined, weak.args);
    passwordHash = await hashPassword(password);
    tokenVersion += 1;
    tokenInvalidBefore = new Date().toISOString();
    updatedFields.push('password');
  }
  if (!updatedFields.length) throw badRequest('error.bad_request');
  if (updatedFields.includes('is_super')) tokenVersion += 1;
  await c.db.run(
    `UPDATE admins SET username = ?, is_super = ?, password_hash = ?, token_version = ?, token_invalid_before = ? WHERE id = ?`,
    [username, isSuper, passwordHash, tokenVersion, tokenInvalidBefore, id],
  );
  await recordAuthzAudit(c, {
    action: 'admin_update',
    targetAdminId: id,
    targetUsername: username,
    detail: { target_admin_id: id, target_username: username, updated_fields: [...updatedFields].sort(), is_super: isSuper },
  });
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ?', [id]);
  return ok(c, mapRawAdmin(row!));
}

export async function deleteAuthzAdmin(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!admin) throw new ApiError(400, 'error.admin_id_invalid');
  if (c.admin?.adminId === id) throw new ApiError(400, 'error.admin_delete_self_forbidden');
  rejectNonSuperEscalation(c, rowBool(admin.is_super));
  if (rowString(admin.username).toLowerCase() === 'admin') throw new ApiError(400, 'error.admin_delete_protected');
  const countRow = await c.db.get<{ cnt: unknown }>('SELECT COUNT(*) AS cnt FROM admins WHERE deleted_at IS NULL');
  if (rowInt(countRow?.cnt) <= 1) throw new ApiError(400, 'error.admin_delete_last_forbidden');
  await c.db.run(`DELETE FROM casbin_rule WHERE ptype = 'g' AND v0 = ?`, [`admin:${id}`]);
  await c.db.run('UPDATE admins SET deleted_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  await invalidateRbacCache(c);
  await recordAuthzAudit(c, {
    action: 'admin_delete',
    targetAdminId: id,
    targetUsername: rowString(admin.username),
    detail: { target_admin_id: id, target_username: rowString(admin.username) },
  });
  return ok(c, null);
}

export async function getAuthzAdminRoles(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const rawId = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(rawId)) throw new ApiError(400, 'error.admin_id_invalid');
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(400, 'error.admin_id_invalid');
  const rolesMap = await adminRolesMap(c);
  return ok(c, rolesMap.get(id) ?? []);
}

export async function setAuthzAdminRoles(c: Ctx): Promise<Response> {
  await ensureRbacSeeded(c);
  const rawId = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(rawId)) throw new ApiError(400, 'error.admin_id_invalid');
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(400, 'error.admin_id_invalid');
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!admin) throw new ApiError(400, 'error.admin_id_invalid');
  rejectNonSuperEscalation(c, rowBool(admin.is_super));
  const body = await readJson<any>(c);
  const rawRoles: unknown[] = Array.isArray(body.roles) ? body.roles : [];
  const roles: string[] = [];
  for (const r of rawRoles) {
    const role = await ensureRole(c, String(r ?? ''));
    if (!roles.includes(role)) roles.push(role);
  }
  await c.db.run(`DELETE FROM casbin_rule WHERE ptype = 'g' AND v0 = ?`, [`admin:${id}`]);
  for (const role of roles) {
    await c.db.run(`INSERT INTO casbin_rule (ptype, v0, v1) VALUES ('g', ?, ?)`, [`admin:${id}`, role]);
  }
  await invalidateRbacCache(c);
  await recordAuthzAudit(c, {
    action: 'admin_roles_update',
    targetAdminId: id,
    targetUsername: rowString(admin.username),
    detail: { target_admin_id: id, target_username: rowString(admin.username), roles: rawRoles },
  });
  return ok(c, null);
}

// ---------- Admin API tokens ----------

function normalizeIpWhitelist(entries: unknown): string[] {
  if (!Array.isArray(entries)) return [];
  if (entries.length > 100) throw new ApiError(400, 'error.admin_api_token_ip_whitelist');
  const out: string[] = [];
  for (const raw of entries) {
    const canonical = canonicalizeIpOrCidr(str(raw));
    if (!canonical) throw new ApiError(400, 'error.admin_api_token_ip_whitelist');
    if (!out.includes(canonical)) out.push(canonical);
  }
  return out;
}

function mapApiToken(row: Record<string, unknown>, admin: Record<string, unknown> | null, now: number): Record<string, unknown> {
  const expiresAt = rowTime(row.expires_at);
  const revokedAt = rowTime(row.revoked_at);
  const whitelist = rowJson<unknown>(row.ip_whitelist, []);
  let status = 'active';
  if (revokedAt) status = 'revoked';
  else if (!expiresAt || now >= new Date(expiresAt).getTime()) status = 'expired';
  else if (!admin || rowBool(admin.is_super) || rowInt(admin.token_version) !== rowInt(row.admin_token_version)) status = 'invalidated';
  else {
    const invalidBefore = rowTime(admin.token_invalid_before);
    const createdAt = rowTime(row.created_at);
    if (invalidBefore && createdAt && new Date(createdAt).getTime() <= new Date(invalidBefore).getTime()) status = 'invalidated';
    const totpEnabledAt = rowTime(admin.totp_enabled_at);
    if (totpEnabledAt && createdAt && new Date(createdAt).getTime() <= new Date(totpEnabledAt).getTime()) status = 'invalidated';
  }
  return {
    id: rowInt(row.id),
    admin_id: rowInt(row.admin_id),
    name: rowString(row.name),
    ip_whitelist: Array.isArray(whitelist) ? whitelist.map((x) => String(x)) : [],
    expires_at: expiresAt,
    last_used_at: rowTime(row.last_used_at),
    revoked_at: revokedAt,
    created_at: rowTime(row.created_at),
    status,
  };
}

function generateApiTokenSecret(): string {
  return 'dj_admin_' + randomBytes(32).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
}

export async function listAdminApiTokens(c: Ctx): Promise<Response> {
  if (c.admin?.viaApiToken) throw forbidden('error.forbidden');
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw new ApiError(400, 'error.admin_id_invalid');
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [id]);
  const rows = await c.db.all<Record<string, unknown>>('SELECT * FROM admin_api_tokens WHERE admin_id = ? ORDER BY id DESC', [id]);
  const now = Date.now();
  return ok(c, rows.map((r) => mapApiToken(r, admin, now)));
}

export async function createAdminApiToken(c: Ctx): Promise<Response> {
  if (c.admin?.viaApiToken) throw forbidden('error.forbidden');
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw new ApiError(400, 'error.admin_id_invalid');
  const body = await readJson<any>(c);
  const name = str(body.name);
  const expiresRaw = str(body.expires_at);
  const expiresDate = expiresRaw ? new Date(expiresRaw) : null;
  const now = Date.now();
  if (!name || Array.from(name).length > 80 || !expiresDate || Number.isNaN(expiresDate.getTime()) || expiresDate.getTime() <= now || expiresDate.getTime() > now + 365 * 86400 * 1000) {
    throw new ApiError(400, 'error.admin_api_token_input');
  }
  const ipWhitelist = normalizeIpWhitelist(body.ip_whitelist);
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!admin || rowBool(admin.is_super)) throw new ApiError(400, 'error.admin_api_token_subaccount');
  const secret = generateApiTokenSecret();
  const digest = await sha256Hex(secret);
  const tokenId = await c.db.nextId('admin_api_tokens');
  const nowIso = new Date().toISOString();
  await c.db.run(
    `INSERT INTO admin_api_tokens (id, admin_id, name, digest, admin_token_version, ip_whitelist, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [tokenId, id, name, digest, rowInt(admin.token_version), JSON.stringify(ipWhitelist), expiresDate.toISOString(), nowIso],
  );
  await recordAuthzAudit(c, { action: 'admin_api_token_create', targetAdminId: id, targetUsername: rowString(admin.username), detail: { token_id: tokenId } });
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM admin_api_tokens WHERE id = ?', [tokenId]);
  return ok(c, { token: mapApiToken(row!, admin, now), secret });
}

export async function revokeAdminApiToken(c: Ctx): Promise<Response> {
  if (c.admin?.viaApiToken) throw forbidden('error.forbidden');
  const id = Number(c.params.id ?? 0) || 0;
  const tokenId = Number(c.params.token_id ?? 0) || 0;
  if (!id) throw new ApiError(400, 'error.admin_id_invalid');
  if (!tokenId) throw badRequest('error.bad_request');
  const now = new Date().toISOString();
  const res = await c.db.run('UPDATE admin_api_tokens SET revoked_at = ? WHERE id = ? AND admin_id = ? AND revoked_at IS NULL', [now, tokenId, id]);
  if (!res.changes) throw new ApiError(404, 'error.admin_api_token_not_found');
  await recordAuthzAudit(c, { action: 'admin_api_token_revoke', targetAdminId: id, detail: { token_id: tokenId } });
  return ok(c, null);
}

export async function rotateAdminApiToken(c: Ctx): Promise<Response> {
  if (c.admin?.viaApiToken) throw forbidden('error.forbidden');
  const id = Number(c.params.id ?? 0) || 0;
  const tokenId = Number(c.params.token_id ?? 0) || 0;
  if (!id) throw new ApiError(400, 'error.admin_id_invalid');
  if (!tokenId) throw badRequest('error.bad_request');
  const token = await c.db.get<Record<string, unknown>>('SELECT * FROM admin_api_tokens WHERE id = ? AND admin_id = ?', [tokenId, id]);
  if (!token) throw new ApiError(404, 'error.admin_api_token_not_found');
  const admin = await c.db.get<Record<string, unknown>>('SELECT * FROM admins WHERE id = ? AND deleted_at IS NULL', [id]);
  const now = Date.now();
  const expiresAt = rowTime(token.expires_at);
  const createdAt = rowTime(token.created_at);
  const createdMs = createdAt ? new Date(createdAt).getTime() : NaN;
  const invalidBefore = admin ? rowTime(admin.token_invalid_before) : null;
  const totpEnabledAt = admin ? rowTime(admin.totp_enabled_at) : null;
  const staleByInvalidBefore = Boolean(invalidBefore) && (!Number.isFinite(createdMs) || createdMs <= new Date(invalidBefore!).getTime());
  const staleByTotp = Boolean(totpEnabledAt) && (!Number.isFinite(createdMs) || createdMs <= new Date(totpEnabledAt!).getTime());
  const invalid =
    Boolean(rowTime(token.revoked_at)) ||
    !expiresAt ||
    now >= new Date(expiresAt).getTime() ||
    !admin ||
    rowBool(admin.is_super) ||
    rowInt(admin.token_version) !== rowInt(token.admin_token_version) ||
    staleByInvalidBefore ||
    staleByTotp;
  if (invalid) throw new ApiError(400, 'error.admin_api_token_rotation');
  const secret = generateApiTokenSecret();
  const digest = await sha256Hex(secret);
  const res = await c.db.run(
    'UPDATE admin_api_tokens SET digest = ?, last_used_at = NULL WHERE id = ? AND admin_id = ? AND digest = ? AND revoked_at IS NULL',
    [digest, tokenId, id, rowString(token.digest)],
  );
  if (!res.changes) throw new ApiError(400, 'error.admin_api_token_rotation');
  await recordAuthzAudit(c, { action: 'admin_api_token_rotate', targetAdminId: id, detail: { token_id: tokenId } });
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM admin_api_tokens WHERE id = ?', [tokenId]);
  return ok(c, { token: mapApiToken(row!, admin, now), secret });
}

// ---------- Audit logs ----------

const AUDIT_RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function parseAuditQueryUint(c: Ctx, key: string): number {
  const raw = q(c, key).trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) throw badRequest('error.bad_request');
  return Number(raw);
}

function parseAuditQueryTime(c: Ctx, key: string): string | null {
  const raw = q(c, key).trim();
  if (!raw) return null;
  if (!AUDIT_RFC3339_RE.test(raw)) throw badRequest('error.bad_request');
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw badRequest('error.bad_request');
  return d.toISOString();
}

export async function listAuthzAuditLogs(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where = ['1 = 1'];
  const params: unknown[] = [];
  const operatorId = parseAuditQueryUint(c, 'operator_admin_id');
  if (operatorId > 0) {
    where.push('operator_admin_id = ?');
    params.push(operatorId);
  }
  const targetId = parseAuditQueryUint(c, 'target_admin_id');
  if (targetId > 0) {
    where.push('target_admin_id = ?');
    params.push(targetId);
  }
  for (const [param, col] of [
    ['action', 'action'],
    ['role', 'role'],
    ['object', 'object'],
    ['method', 'method'],
  ] as const) {
    const v = q(c, param).trim();
    if (v) {
      where.push(`${col} = ?`);
      params.push(v);
    }
  }
  const from = parseAuditQueryTime(c, 'created_from');
  if (from) {
    where.push('created_at >= ?');
    params.push(from);
  }
  const to = parseAuditQueryTime(c, 'created_to');
  if (to) {
    where.push('created_at <= ?');
    params.push(to);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM authz_audit_logs WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM authz_audit_logs WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((r) => {
    const out: Record<string, unknown> = {
      id: rowInt(r.id),
      operator_admin_id: rowInt(r.operator_admin_id),
      operator_username: rowString(r.operator_username),
      target_username: rowString(r.target_username),
      action: rowString(r.action),
      role: rowString(r.role),
      object: rowString(r.object),
      method: rowString(r.method),
      request_id: rowString(r.request_id),
      detail: rowJsonOrNull(r.detail_json),
      created_at: rowTime(r.created_at),
    };
    const targetAdminId = rowIntOrNull(r.target_admin_id);
    if (targetAdminId !== null) out.target_admin_id = targetAdminId;
    return out;
  });
  return okPage(c, items, buildPagination(page, pageSize, total));
}

// ---------- Permission catalog ----------

export async function getAuthzPermissionCatalog(c: Ctx): Promise<Response> {
  const routes = (c.state.routerRoutes as Array<{ method: string; pattern: string }> | undefined) ?? [];
  const seen = new Set<string>();
  const items: Array<{ module: string; method: string; object: string; permission: string }> = [];
  for (const r of routes) {
    const method = r.method.toUpperCase();
    if (method === 'OPTIONS' || method === 'HEAD') continue;
    if (!r.pattern.startsWith('/api/v1/admin/')) continue;
    if (r.pattern === '/api/v1/admin/login' || r.pattern === '/api/v1/admin/login/verify-2fa') continue;
    const object = normalizeObject(r.pattern);
    const permission = `${method}:${object}`;
    if (seen.has(permission)) continue;
    seen.add(permission);
    const segments = object.replace(/^\//, '').split('/');
    let module = segments[0] || 'system';
    if (segments[0] === 'admin') module = segments[1] === 'authz' ? 'authz' : segments[1] || 'system';
    items.push({ module, method, object, permission });
  }
  items.sort((a, b) => (a.module === b.module ? (a.object === b.object ? a.method.localeCompare(b.method) : a.object.localeCompare(b.object)) : a.module.localeCompare(b.module)));
  return ok(c, items);
}

// ---------- Compliance ----------

const COMPLIANCE_SETTING_KEY = 'compliance.acknowledgement.v1';
const COMPLIANCE_VERSION = 'v1';
const EXPECTED_SEGMENT_1 = '我已阅读并理解上述合规声明提醒';
const EXPECTED_SEGMENT_2 = '知悉相关法律风险';
const EXPECTED_SEGMENT_3 = '并确认自行承担部署运营和收费行为产生的法律责任';
const EXPECTED_FULL_TEXT = '我已阅读并理解上述合规声明提醒，知悉相关法律风险，并确认自行承担部署、运营和收费行为产生的法律责任';

export async function getComplianceStatus(c: Ctx): Promise<Response> {
  const value = await getSetting(c.db, COMPLIANCE_SETTING_KEY);
  if (!value) return ok(c, { acknowledged: false });
  return ok(c, {
    acknowledged: value.acknowledged === true,
    acknowledged_at: str(value.acknowledged_at) || undefined,
    acknowledged_by_admin_id: Number(value.acknowledged_by_admin_id) || undefined,
    acknowledged_by_username: str(value.acknowledged_by_username) || undefined,
    version: str(value.version) || undefined,
  });
}

export async function acknowledgeCompliance(c: Ctx): Promise<Response> {
  if (!c.admin?.isSuper) throw forbidden('compliance.error.super_admin_required');
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  const s1 = body.segment1;
  const s2 = body.segment2;
  const s3 = body.segment3;
  if (typeof s1 !== 'string' || typeof s2 !== 'string' || typeof s3 !== 'string' || !s1 || !s2 || !s3) {
    throw badRequest('error.bad_request');
  }
  if (s1 !== EXPECTED_SEGMENT_1 || s2 !== EXPECTED_SEGMENT_2 || s3 !== EXPECTED_SEGMENT_3) {
    throw new ApiError(400, 'compliance.error.text_mismatch');
  }
  const current = await getSetting(c.db, COMPLIANCE_SETTING_KEY);
  if (current && current.acknowledged === true) return ok(c, { already_acknowledged: true });
  await setSetting(c.db, COMPLIANCE_SETTING_KEY, {
    acknowledged: true,
    acknowledged_at: new Date().toISOString(),
    acknowledged_by_admin_id: c.admin.adminId,
    acknowledged_by_username: c.admin.username,
    acknowledged_text: EXPECTED_FULL_TEXT,
    version: COMPLIANCE_VERSION,
    client_ip: c.ip,
    user_agent: c.userAgent,
  });
  return ok(c, { already_acknowledged: false });
}

// ---------- System ----------

const APP_VERSION = 'edge-1.0.0';

function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

export async function checkSystemVersion(c: Ctx): Promise<Response> {
  let release: any = null;
  try {
    const res = await fetch('https://api.github.com/repos/dujiao-next/dujiao-next/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dujiao-next-edge' },
    });
    if (res.status === 403 || res.status === 429) throw new ApiError(429, 'error.update_check_rate_limited');
    if (!res.ok) throw new Error(`github ${res.status}`);
    release = await res.json();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.update_check_failed');
  }
  const latest = str(release?.tag_name);
  const hasUpdate = latest ? compareVersions(latest, APP_VERSION) > 0 : false;
  return ok(c, {
    current_version: APP_VERSION,
    latest_version: latest,
    has_update: hasUpdate,
    release_url: str(release?.html_url) || undefined,
    release_name: str(release?.name) || undefined,
    release_notes: str(release?.body) || undefined,
    published_at: release?.published_at ?? undefined,
    source: 'github',
  });
}

function updateCapability(): Record<string, unknown> {
  return {
    can_update: false,
    can_restart: false,
    block_reason: 'unsupported_platform',
    deployment: 'serverless',
    supervisor: 'none',
    build_type: 'edge',
    platform: 'edge',
    has_backup: false,
    rollback_unsafe: false,
  };
}

function updateState(): Record<string, unknown> {
  return { status: 'idle', stage: 'idle', percent: 0, restart_required: false };
}

export async function getUpdateCapability(c: Ctx): Promise<Response> {
  return ok(c, { capability: updateCapability(), state: updateState() });
}

export async function getUpdateStatus(c: Ctx): Promise<Response> {
  return ok(c, updateState());
}

export async function startUpdate(c: Ctx): Promise<Response> {
  throw new ApiError(400, 'error.update_not_supported');
}

export async function rollbackUpdate(c: Ctx): Promise<Response> {
  throw new ApiError(400, 'error.update_no_backup');
}

export async function restartService(c: Ctx): Promise<Response> {
  throw new ApiError(400, 'error.restart_not_supported');
}

// ---------- Fulfillment ----------

function manualDeliveryToString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return '';
}

function normalizeManualDeliveryEntries(raw: unknown): Array<Record<string, string>> {
  if (!Array.isArray(raw)) return [];
  const entries: Array<Record<string, string>> = [];
  for (const item of raw) {
    if (!isObj(item)) continue;
    const key = manualDeliveryToString(item.key).trim();
    const value = manualDeliveryToString(item.value).trim();
    if (!key && !value) continue;
    const entry: Record<string, string> = {};
    if (key) entry.key = key;
    if (value) entry.value = value;
    entries.push(entry);
  }
  return entries;
}

function normalizeManualDeliveryPrimitive(raw: unknown): string | number | boolean | null {
  if (typeof raw === 'string') {
    const text = raw.trim();
    return text ? text : null;
  }
  if (typeof raw === 'boolean' || typeof raw === 'number') return raw;
  return null;
}

function normalizeManualDeliveryData(raw: unknown): Record<string, unknown> {
  if (!isObj(raw) || !Object.keys(raw).length) return {};
  const normalized: Record<string, unknown> = {};
  const note = manualDeliveryToString(raw.note).trim();
  if (note) normalized.note = note;
  if (raw.entries !== undefined) {
    const entries = normalizeManualDeliveryEntries(raw.entries);
    if (entries.length) normalized.entries = entries;
  }
  const keys = Object.keys(raw)
    .filter((key) => key !== 'note' && key !== 'entries')
    .sort();
  for (const key of keys) {
    const value = normalizeManualDeliveryPrimitive(raw[key]);
    if (value === null) continue;
    normalized[key] = value;
  }
  return normalized;
}

function buildManualDeliveryPayload(data: Record<string, unknown>): string {
  if (!Object.keys(data).length) return '';
  const lines: string[] = [];
  if (typeof data.note === 'string' && data.note.trim()) lines.push(data.note);
  if (Array.isArray(data.entries)) {
    for (const item of data.entries) {
      if (!isObj(item)) continue;
      const key = manualDeliveryToString(item.key).trim();
      const value = manualDeliveryToString(item.value).trim();
      if (!key && !value) continue;
      if (!key) {
        lines.push(value);
        continue;
      }
      if (!value) {
        lines.push(key);
        continue;
      }
      lines.push(`${key}: ${value}`);
    }
  }
  const extraKeys = Object.keys(data)
    .filter((key) => key !== 'note' && key !== 'entries')
    .sort();
  for (const key of extraKeys) {
    const valueText = manualDeliveryToString(data[key]).trim();
    if (!valueText) continue;
    lines.push(`${key}: ${valueText}`);
  }
  return lines.join('\n').trim();
}

export async function adminCreateFulfillment(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const orderId = Number(body.order_id ?? 0) || 0;
  const rawPayload = String(body.payload ?? '').trim();
  const deliveryData = normalizeManualDeliveryData(body.delivery_data);
  if (!orderId) throw badRequest('error.bad_request');
  const order = await getOrderById(c.db, orderId);
  if (!order) throw new ApiError(404, 'error.order_not_found');
  if (order.parent_id === null && order.children.length > 0) throw new ApiError(400, 'error.fulfillment_invalid');
  if (order.status !== 'paid' && order.status !== 'fulfilling') throw new ApiError(400, 'error.order_status_invalid');
  if (!rawPayload && !Object.keys(deliveryData).length) throw new ApiError(400, 'error.fulfillment_invalid');
  const payload = rawPayload || buildManualDeliveryPayload(deliveryData);
  const now = new Date().toISOString();
  const id = await c.db.nextId('fulfillments');
  await c.db.tx(async (tx) => {
    const locked = await tx.get<Record<string, unknown>>('SELECT status FROM orders WHERE id = ? AND deleted_at IS NULL', [orderId]);
    if (!locked) throw new ApiError(404, 'error.order_not_found');
    const lockedStatus = rowString(locked.status);
    if (lockedStatus !== 'paid' && lockedStatus !== 'fulfilling') throw new ApiError(400, 'error.order_status_invalid');
    const existing = await tx.get('SELECT id FROM fulfillments WHERE order_id = ? AND deleted_at IS NULL LIMIT 1', [orderId]);
    if (existing) throw new ApiError(400, 'error.fulfillment_exists');
    await tx.run(
      `INSERT INTO fulfillments (id, order_id, type, status, payload, logistics_json, delivered_by, delivered_at, created_at, updated_at)
       VALUES (?, ?, 'manual', 'delivered', ?, ?, ?, ?, ?, ?)`,
      [id, orderId, payload, JSON.stringify(deliveryData), c.admin?.adminId ?? null, now, now, now],
    );
    await tx.run(`UPDATE orders SET status = 'delivered', updated_at = ? WHERE id = ?`, [now, orderId]);
    await tx.guard(`(SELECT status FROM orders WHERE id = ${orderId}) = 'delivered'`);
  });
  if (order.parent_id !== null) {
    const parentStatus = await syncParentStatus(c, order.parent_id, now);
    const status = parentStatus || 'delivered';
    if (status !== 'canceled') await sendOrderStatusEmailForOrder(c, order.parent_id, status);
  } else {
    await sendOrderStatusEmailForOrder(c, orderId, 'delivered');
  }
  const notifyOrderId = order.parent_id !== null ? order.parent_id : orderId;
  await notifyBotOrderFulfilled(c, { id: notifyOrderId, user_id: order.user_id });
  await enqueueDownstreamCallback(c.db, orderId, c);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM fulfillments WHERE id = ?', [id]);
  return ok(c, {
    id: rowInt(row!.id),
    order_id: rowInt(row!.order_id),
    type: rowString(row!.type),
    status: rowString(row!.status),
    payload: rowString(row!.payload),
    payload_line_count: 0,
    delivery_data: rowJsonOrNull(row!.logistics_json),
    ...(rowIntOrNull(row!.delivered_by) !== null ? { delivered_by: rowIntOrNull(row!.delivered_by) } : {}),
    ...(rowTime(row!.delivered_at) !== null ? { delivered_at: rowTime(row!.delivered_at) } : {}),
    created_at: rowTime(row!.created_at),
    updated_at: rowTime(row!.updated_at),
  });
}

export async function adminDownloadFulfillment(c: Ctx): Promise<Response> {
  const orderId = Number(c.params.id ?? 0) || 0;
  const order = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [orderId]);
  if (!order) throw new ApiError(404, 'error.order_not_found');
  const parts: string[] = [];
  const own = await c.db.get<Record<string, unknown>>('SELECT payload FROM fulfillments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 1', [orderId]);
  if (own && rowString(own.payload)) parts.push(rowString(own.payload));
  if (!parts.length) {
    const children = await c.db.all<{ id: unknown }>('SELECT id FROM orders WHERE parent_id = ? AND deleted_at IS NULL ORDER BY id ASC', [orderId]);
    for (const child of children) {
      const f = await c.db.get<Record<string, unknown>>('SELECT payload FROM fulfillments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 1', [
        rowInt(child.id),
      ]);
      if (f && rowString(f.payload)) parts.push(rowString(f.payload));
    }
  }
  const payload = parts.join('\n');
  if (!payload) throw new ApiError(404, 'error.fulfillment_not_found');
  return new Response(payload, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="fulfillment-${rowString(order.order_no)}.txt"`,
    },
  });
}

// ---------- Admin 2FA reset ----------

export async function adminResetTargetAdmin2FA(c: Ctx): Promise<Response> {
  if (!c.admin?.isSuper) throw forbidden('error.forbidden');
  const targetId = Number(c.params.id ?? 0) || 0;
  if (!targetId) throw badRequest('error.bad_request');
  if (c.admin.adminId === targetId) throw new ApiError(400, 'error.totp_cannot_reset_self');
  const target = await c.db.get<Record<string, unknown>>(
    'SELECT id, username FROM admins WHERE id = ? AND deleted_at IS NULL',
    [targetId],
  );
  if (!target) throw new ApiError(404, 'error.user_not_found');
  const now = new Date().toISOString();
  await c.db.run(
    `UPDATE admins
     SET totp_secret = '', totp_enabled_at = NULL, totp_pending_secret = '', totp_pending_expires_at = NULL,
         recovery_codes = '', token_version = token_version + 1, token_invalid_before = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [now, targetId],
  );
  try {
    const logId = await c.db.nextId('admin_login_logs');
    await c.db.run(
      `INSERT INTO admin_login_logs (id, admin_id, username, event_type, status, fail_reason, client_ip, user_agent, request_id, operator_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        logId,
        targetId,
        rowString(target.username),
        '2fa_reset_by_admin',
        'success',
        '',
        c.ip || '',
        c.userAgent || '',
        c.requestId,
        c.admin.adminId,
        now,
      ],
    );
  } catch (err) {
    console.error('[authz] record 2fa reset log failed', err);
  }
  return ok(c, null);
}
