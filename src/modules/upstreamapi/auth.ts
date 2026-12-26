import { rowBool, rowInt, rowString, rowTime, type Db } from '../../core/db';
import { jsonResponse, readBodyBytes, type Ctx, type Middleware } from '../../core/http';
import {
  HEADER_API_KEY,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  isTimestampValid,
  parseTimestamp,
  verifyUpstreamSignature,
} from '../upstream/adapter';

const MAX_BODY_BYTES = 10 * 1024 * 1024;

export function upstreamOk(c: Ctx, data: Record<string, unknown> = {}): Response {
  return jsonResponse({ ok: true, ...data }, 200);
}

export function upstreamError(c: Ctx, httpStatus: number, code: string, message: string): Response {
  return jsonResponse({ ok: false, error_code: code, error_message: message }, httpStatus);
}

interface ApiCredentialRow {
  id: number;
  user_id: number;
  api_key: string;
  api_secret: string;
  status: string;
  is_active: boolean;
  last_used_at: string | null;
}

function mapCredential(row: Record<string, unknown>): ApiCredentialRow {
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    api_key: rowString(row.api_key),
    api_secret: rowString(row.api_secret),
    status: rowString(row.status),
    is_active: rowBool(row.is_active),
    last_used_at: rowTime(row.last_used_at),
  };
}

async function findCredentialByKey(db: Db, apiKey: string): Promise<ApiCredentialRow | null> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM api_credentials WHERE api_key = ? AND deleted_at IS NULL LIMIT 1',
    [apiKey],
  );
  return row ? mapCredential(row) : null;
}

/** Upstream API signature auth, mirroring Go middleware.UpstreamAPIAuthMiddleware. */
export function requireUpstream(): Middleware {
  return async (c, next) => {
    const apiKey = (c.request.headers.get(HEADER_API_KEY) || '').trim();
    const timestampStr = (c.request.headers.get(HEADER_TIMESTAMP) || '').trim();
    const signature = (c.request.headers.get(HEADER_SIGNATURE) || '').trim();
    if (!apiKey || !timestampStr || !signature) {
      return upstreamError(c, 401, 'missing_auth_headers', 'missing authentication headers');
    }

    const timestamp = parseTimestamp(timestampStr);
    if (!timestamp) {
      return upstreamError(c, 401, 'invalid_timestamp', 'invalid timestamp');
    }
    if (!isTimestampValid(timestamp)) {
      return upstreamError(c, 401, 'timestamp_expired', 'timestamp expired');
    }

    let cred: ApiCredentialRow | null;
    try {
      cred = await findCredentialByKey(c.db, apiKey);
    } catch (err) {
      console.error('[upstream] auth credential lookup failed', err);
      return upstreamError(c, 500, 'internal_error', 'internal error');
    }
    if (!cred || cred.status !== 'approved' || !cred.is_active) {
      return upstreamError(c, 403, 'invalid_api_key', 'api key is invalid or disabled');
    }

    const user = await c.db.get<Record<string, unknown>>('SELECT id, status FROM users WHERE id = ? AND deleted_at IS NULL', [cred.user_id]);
    if (!user || rowString(user.status).toLowerCase() !== 'active') {
      return upstreamError(c, 403, 'user_disabled', 'user account is disabled');
    }

    const body = await readBodyBytes(c);
    if (body.length > MAX_BODY_BYTES) {
      return upstreamError(c, 400, 'bad_request', 'failed to read request body');
    }

    const valid = await verifyUpstreamSignature(cred.api_secret, c.method, c.url.pathname, signature, timestamp, body);
    if (!valid) {
      return upstreamError(c, 401, 'invalid_signature', 'signature verification failed');
    }

    const now = Date.now();
    const lastUsed = cred.last_used_at ? new Date(cred.last_used_at).getTime() : 0;
    if (!lastUsed || now - lastUsed > 60000) {
      const nowIso = new Date(now).toISOString();
      c.waitUntil(
        c.db
          .run('UPDATE api_credentials SET last_used_at = ? WHERE id = ?', [nowIso, cred.id])
          .catch((err) => console.warn('[upstream] touch last_used_at failed', cred!.id, err)),
      );
    }

    c.upstream = { credentialId: cred.id, userId: cred.user_id, name: '' };
    return next();
  };
}
