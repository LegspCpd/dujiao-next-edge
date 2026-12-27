import { requireAdmin, requireAdminRbac, requireUser } from '../../core/auth';
import { randomHex } from '../../core/crypto';
import { nowIso, rowBool, rowInt, rowString, rowTime, type Db } from '../../core/db';
import {
  ApiError,
  badRequest,
  buildPagination,
  ok,
  okPage,
  pageParams,
  q,
  readJson,
  type Ctx,
  type Router,
} from '../../core/http';
import { adminUser } from '../admin/users';

const STATUS = {
  pendingReview: 'pending_review',
  approved: 'approved',
  rejected: 'rejected',
  disabled: 'disabled',
} as const;

interface CredentialRow {
  id: number;
  user_id: number;
  api_key: string;
  api_secret: string;
  status: string;
  reject_reason: string;
  approved_at: string | null;
  is_active: boolean;
  last_used_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  deleted_at: string | null;
}

function toCredential(row: Record<string, unknown>): CredentialRow {
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    api_key: rowString(row.api_key),
    api_secret: rowString(row.api_secret),
    status: rowString(row.status),
    reject_reason: rowString(row.reject_reason),
    approved_at: rowTime(row.approved_at),
    is_active: rowBool(row.is_active),
    last_used_at: rowTime(row.last_used_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
    deleted_at: rowTime(row.deleted_at),
  };
}

function credentialPresenter(cred: CredentialRow, user?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: cred.id,
    user_id: cred.user_id,
    api_key: cred.api_key,
    status: cred.status,
  };
  if (cred.reject_reason) out.reject_reason = cred.reject_reason;
  if (cred.approved_at) out.approved_at = cred.approved_at;
  out.is_active = cred.is_active;
  if (cred.last_used_at) out.last_used_at = cred.last_used_at;
  out.created_at = cred.created_at;
  out.updated_at = cred.updated_at;
  if (user) out.user = user;
  return out;
}

async function getByID(db: Db, id: number): Promise<CredentialRow | null> {
  const row = await db.get(
    'SELECT * FROM api_credentials WHERE deleted_at IS NULL AND id = ? LIMIT 1',
    [id],
  );
  return row ? toCredential(row) : null;
}

async function getByUserID(db: Db, userId: number): Promise<CredentialRow | null> {
  const row = await db.get(
    'SELECT * FROM api_credentials WHERE deleted_at IS NULL AND user_id = ? ORDER BY id ASC LIMIT 1',
    [userId],
  );
  return row ? toCredential(row) : null;
}

async function getAnyByUserID(db: Db, userId: number): Promise<CredentialRow | null> {
  const row = await db.get(
    'SELECT * FROM api_credentials WHERE user_id = ? ORDER BY id ASC LIMIT 1',
    [userId],
  );
  return row ? toCredential(row) : null;
}

async function resetForReapply(db: Db, cred: CredentialRow): Promise<CredentialRow> {
  const now = nowIso();
  const apiKey = randomHex(32);
  await db.run(
    `UPDATE api_credentials
     SET api_key = ?, api_secret = '', status = ?, reject_reason = '', approved_at = NULL,
         last_used_at = NULL, is_active = ?, deleted_at = NULL, updated_at = ?
     WHERE id = ?`,
    [apiKey, STATUS.pendingReview, 0, now, cred.id],
  );
  return {
    ...cred,
    api_key: apiKey,
    api_secret: '',
    status: STATUS.pendingReview,
    reject_reason: '',
    approved_at: null,
    last_used_at: null,
    is_active: false,
    deleted_at: null,
    updated_at: now,
  };
}

async function applyCredential(db: Db, userId: number): Promise<CredentialRow> {
  const existing = await getAnyByUserID(db, userId);
  if (existing) {
    if (existing.deleted_at) {
      return resetForReapply(db, existing);
    }
    switch (existing.status) {
      case STATUS.pendingReview:
        throw new ApiError(400, 'Application is pending review');
      case STATUS.approved:
        throw new ApiError(400, 'API credential already exists');
      case STATUS.rejected:
        return resetForReapply(db, existing);
      case STATUS.disabled:
        throw new ApiError(400, 'API credential already exists');
      default:
        break;
    }
  }

  const id = await db.nextId('api_credentials');
  const now = nowIso();
  const apiKey = randomHex(32);
  await db.run(
    `INSERT INTO api_credentials
       (id, user_id, api_key, api_secret, status, reject_reason, approved_at, is_active, last_used_at, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, '', ?, '', NULL, 0, NULL, ?, ?, NULL)`,
    [id, userId, apiKey, STATUS.pendingReview, now, now],
  );
  return {
    id,
    user_id: userId,
    api_key: apiKey,
    api_secret: '',
    status: STATUS.pendingReview,
    reject_reason: '',
    approved_at: null,
    is_active: false,
    last_used_at: null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
}

async function approveCredential(db: Db, id: number): Promise<CredentialRow> {
  const cred = await getByID(db, id);
  if (!cred) throw new ApiError(404, 'error.api_credential_not_found');
  const apiKey = randomHex(32);
  const apiSecret = randomHex(64);
  const now = nowIso();
  await db.run(
    `UPDATE api_credentials
     SET api_key = ?, api_secret = ?, status = ?, approved_at = ?, is_active = ?, reject_reason = '', updated_at = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [apiKey, apiSecret, STATUS.approved, now, 1, now, id],
  );
  return {
    ...cred,
    api_key: apiKey,
    api_secret: apiSecret,
    status: STATUS.approved,
    approved_at: now,
    is_active: true,
    reject_reason: '',
    updated_at: now,
  };
}

async function rejectCredential(db: Db, id: number, reason: string): Promise<void> {
  const cred = await getByID(db, id);
  if (!cred) throw new ApiError(404, 'error.api_credential_not_found');
  await db.run(
    `UPDATE api_credentials SET status = ?, reject_reason = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    [STATUS.rejected, reason, nowIso(), id],
  );
}

async function setActive(db: Db, cred: CredentialRow, active: boolean): Promise<void> {
  if (cred.status !== STATUS.approved) {
    throw new ApiError(400, 'error.api_credential_not_approved');
  }
  await db.run(
    `UPDATE api_credentials SET is_active = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    [active, nowIso(), cred.id],
  );
}

async function regenerateSecret(db: Db, cred: CredentialRow): Promise<string> {
  if (cred.status !== STATUS.approved) {
    throw new ApiError(400, 'error.api_credential_not_approved');
  }
  const newSecret = randomHex(64);
  await db.run(
    `UPDATE api_credentials SET api_secret = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    [newSecret, nowIso(), cred.id],
  );
  return newSecret;
}

// ---------- user handlers ----------

export async function userGetApiCredential(c: Ctx): Promise<Response> {
  const cred = await getByUserID(c.db, c.user!.userId);
  if (!cred) return ok(c, { status: 'none' });

  const result: Record<string, unknown> = {
    id: cred.id,
    status: cred.status,
    is_active: cred.is_active,
    created_at: cred.created_at,
  };
  if (cred.status === STATUS.rejected) {
    result.reject_reason = cred.reject_reason;
  }
  if (cred.status === STATUS.approved) {
    result.api_key = cred.api_key;
    result.approved_at = cred.approved_at;
    result.last_used_at = cred.last_used_at;
    if (cred.api_secret.length >= 4) {
      result.api_secret_tail = cred.api_secret.slice(-4);
    }
  }
  return ok(c, result);
}

export async function userApplyApiCredential(c: Ctx): Promise<Response> {
  const cred = await applyCredential(c.db, c.user!.userId);
  return ok(c, { id: cred.id, status: cred.status });
}

export async function userRegenerateApiCredential(c: Ctx): Promise<Response> {
  const cred = await getByUserID(c.db, c.user!.userId);
  if (!cred) throw new ApiError(404, 'error.api_credential_not_found');
  if (cred.status !== STATUS.approved) throw new ApiError(400, 'API credential is not approved');
  const apiSecret = await regenerateSecret(c.db, cred);
  return ok(c, { api_secret: apiSecret });
}

export async function userUpdateApiCredentialStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (body.is_active !== undefined && body.is_active !== null && typeof body.is_active !== 'boolean') {
    throw badRequest('error.bad_request');
  }
  const cred = await getByUserID(c.db, c.user!.userId);
  if (!cred) throw new ApiError(404, 'error.api_credential_not_found');
  if (cred.status !== STATUS.approved) throw new ApiError(400, 'API credential is not approved');
  await setActive(c.db, cred, body.is_active === true);
  return ok(c, { updated: true });
}

// ---------- admin handlers ----------

export async function adminListApiCredentials(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const status = q(c, 'status').trim();
  const search = q(c, 'search').trim();
  const userId = Number(q(c, 'user_id')) || 0;

  const join = search ? 'JOIN users u ON u.id = c.user_id' : '';
  const where = ['c.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (status) {
    where.push('c.status = ?');
    params.push(status);
  }
  if (userId > 0) {
    where.push('c.user_id = ?');
    params.push(userId);
  }
  if (search) {
    where.push('(u.email LIKE ? OR u.display_name LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  const whereSql = where.join(' AND ');

  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM api_credentials c ${join} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);

  const rows = await c.db.all(
    `SELECT c.* FROM api_credentials c ${join} WHERE ${whereSql}
     ORDER BY c.created_at DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const creds = rows.map(toCredential);

  const userIds = Array.from(new Set(creds.map((x) => x.user_id))).filter((x) => x > 0);
  const users = new Map<number, Record<string, unknown>>();
  if (userIds.length) {
    const placeholders = userIds.map(() => '?').join(', ');
    const userRows = await c.db.all(
      `SELECT * FROM users WHERE deleted_at IS NULL AND id IN (${placeholders})`,
      userIds,
    );
    for (const u of userRows) {
      users.set(rowInt(u.id), adminUser(u));
    }
  }

  const data = creds.map((cred) => credentialPresenter(cred, users.get(cred.user_id)));
  return okPage(c, data, buildPagination(page, pageSize, total));
}

export async function adminGetApiCredential(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const cred = await getByID(c.db, id);
  if (!cred) throw new ApiError(404, 'error.api_credential_not_found');
  return ok(c, credentialPresenter(cred));
}

export async function adminApproveApiCredential(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const cred = await approveCredential(c.db, id);
  return ok(c, { credential: credentialPresenter(cred), approved: true });
}

export async function adminRejectApiCredential(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (typeof body.reason !== 'string' || !body.reason) throw badRequest('error.bad_request');
  await rejectCredential(c.db, id, body.reason);
  return ok(c, { rejected: true });
}

export async function adminUpdateApiCredentialStatus(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (body.is_active !== undefined && body.is_active !== null && typeof body.is_active !== 'boolean') {
    throw badRequest('error.bad_request');
  }
  const cred = await getByID(c.db, id);
  if (!cred) throw new ApiError(404, 'error.api_credential_not_found');
  await setActive(c.db, cred, body.is_active === true);
  return ok(c, { updated: true });
}

export async function adminDeleteApiCredential(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const now = nowIso();
  await c.db.run(
    'UPDATE api_credentials SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
    [now, now, id],
  );
  return ok(c, { deleted: true });
}

// ---------- registration ----------

export function registerApiCredentialRoutes(router: Router): void {
  const user = [requireUser()];
  const admin = [requireAdmin(), requireAdminRbac()];

  router.get('/api/v1/api-credential', userGetApiCredential, user);
  router.post('/api/v1/api-credential/apply', userApplyApiCredential, user);
  router.post('/api/v1/api-credential/regenerate', userRegenerateApiCredential, user);
  router.put('/api/v1/api-credential/status', userUpdateApiCredentialStatus, user);

  router.get('/api/v1/admin/api-credentials', adminListApiCredentials, admin);
  router.get('/api/v1/admin/api-credentials/:id', adminGetApiCredential, admin);
  router.post('/api/v1/admin/api-credentials/:id/approve', adminApproveApiCredential, admin);
  router.post('/api/v1/admin/api-credentials/:id/reject', adminRejectApiCredential, admin);
  router.put('/api/v1/admin/api-credentials/:id/status', adminUpdateApiCredentialStatus, admin);
  router.delete('/api/v1/admin/api-credentials/:id', adminDeleteApiCredential, admin);
}
