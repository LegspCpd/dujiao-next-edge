import { nowIso } from '../../core/db';
import { BodyTooLargeError, channelFail, readBodyBytes, type Ctx, type Middleware } from '../../core/http';
import { t } from '../../core/i18n';
import { isTimestampValid, parseTimestamp, verifyUpstreamSignature } from '../upstream/adapter';
import { decryptChannelSecret, findChannelClientByKey } from '../channelclient/routes';

export const CHANNEL_HEADER_KEY = 'Dujiao-Next-Channel-Key';
export const CHANNEL_HEADER_TIMESTAMP = 'Dujiao-Next-Channel-Timestamp';
export const CHANNEL_HEADER_SIGNATURE = 'Dujiao-Next-Channel-Signature';

export function channelUnauthorized(c: Ctx): Response {
  return channelFail(c, 401, 401, t(c.locale, 'error.unauthorized'), 'channel_client_unauthorized');
}

export function channelForbidden(c: Ctx): Response {
  return channelFail(c, 403, 403, t(c.locale, 'error.forbidden'), 'channel_client_disabled');
}

export function channelBadRequest(c: Ctx, message?: string): Response {
  return channelFail(c, 400, 400, message || t(c.locale, 'error.bad_request'), 'validation_error');
}

export function channelInternalError(c: Ctx): Response {
  return channelFail(c, 500, 500, t(c.locale, 'error.internal_error'), 'internal_error');
}

/** Channel API signature auth, mirroring Go middleware.ChannelAPIAuthMiddleware. */
export function requireChannel(): Middleware {
  return async (c, next) => {
    const key = (c.request.headers.get(CHANNEL_HEADER_KEY) || '').trim();
    const tsRaw = (c.request.headers.get(CHANNEL_HEADER_TIMESTAMP) || '').trim();
    const signature = (c.request.headers.get(CHANNEL_HEADER_SIGNATURE) || '').trim();
    if (!key || !tsRaw || !signature) return channelUnauthorized(c);

    const timestamp = parseTimestamp(tsRaw);
    if (!timestamp) return channelUnauthorized(c);

    let body: Uint8Array;
    try {
      body = await readBodyBytes(c, 10 * 1024 * 1024);
    } catch (err) {
      if (err instanceof BodyTooLargeError) return channelBadRequest(c);
      throw err;
    }
    if (!isTimestampValid(timestamp)) return channelUnauthorized(c);

    const client = await findChannelClientByKey(c.db, key);
    if (!client) return channelUnauthorized(c);
    if (client.status !== 1) return channelForbidden(c);

    let secret = '';
    try {
      secret = await decryptChannelSecret(c, client.channel_secret);
    } catch {
      secret = '';
    }
    const valid = secret
      ? await verifyUpstreamSignature(secret, c.method, c.url.pathname, signature, timestamp, body)
      : false;
    if (!valid) return channelUnauthorized(c);

    c.channel = { clientId: client.id, channelKey: client.channel_key, channelType: client.channel_type };
    const now = nowIso();
    c.waitUntil(
      c.db
        .run('UPDATE channel_clients SET last_used_at = ?, updated_at = ? WHERE id = ?', [now, now, client.id])
        .catch((err) => console.warn('[channel] mark used failed', client.id, err)),
    );
    return next();
  };
}
