import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { decryptSecret, encryptSecret, randomHex } from '../../core/crypto';
import { nowIso, rowInt, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, badRequest, ok, readJson, type Ctx, type Router } from '../../core/http';
import { serverConfig } from '../../core/runtime';

export interface ChannelClientRow {
  id: number;
  name: string;
  channel_type: string;
  channel_key: string;
  channel_secret: string;
  bot_token: string;
  callback_url: string;
  status: number;
  description: string;
  last_used_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

function toClient(row: Record<string, unknown>): ChannelClientRow {
  return {
    id: rowInt(row.id),
    name: rowString(row.name),
    channel_type: rowString(row.channel_type),
    channel_key: rowString(row.channel_key),
    channel_secret: rowString(row.channel_secret),
    bot_token: rowString(row.bot_token),
    callback_url: rowString(row.callback_url),
    status: rowInt(row.status),
    description: rowString(row.description),
    last_used_at: rowTime(row.last_used_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function maskBotToken(token: string): string {
  if (!token) return '';
  if (token.length <= 12) return '*'.repeat(token.length);
  return token.slice(0, 4) + '*'.repeat(token.length - 8) + token.slice(-4);
}

export async function findChannelClientByID(db: Db, id: number): Promise<ChannelClientRow | null> {
  const row = await db.get('SELECT * FROM channel_clients WHERE deleted_at IS NULL AND id = ? LIMIT 1', [id]);
  return row ? toClient(row) : null;
}

export async function findChannelClientByKey(db: Db, key: string): Promise<ChannelClientRow | null> {
  const row = await db.get('SELECT * FROM channel_clients WHERE deleted_at IS NULL AND channel_key = ? LIMIT 1', [key]);
  return row ? toClient(row) : null;
}

export async function findActiveChannelClientByType(db: Db, channelType: string): Promise<ChannelClientRow | null> {
  const row = await db.get(
    'SELECT * FROM channel_clients WHERE deleted_at IS NULL AND channel_type = ? AND status = 1 ORDER BY id ASC LIMIT 1',
    [channelType],
  );
  return row ? toClient(row) : null;
}

export async function decryptChannelSecret(c: Ctx, encrypted: string): Promise<string> {
  if (!encrypted) return '';
  return decryptSecret(serverConfig(c.env).appSecretKey, encrypted);
}

export async function decryptBotToken(c: Ctx, encrypted: string): Promise<string> {
  if (!encrypted) return '';
  return decryptSecret(serverConfig(c.env).appSecretKey, encrypted);
}

async function buildDetail(c: Ctx, client: ChannelClientRow, plainSecretOverride?: string): Promise<Record<string, unknown>> {
  let plainSecret = plainSecretOverride;
  if (plainSecret === undefined) {
    try {
      plainSecret = await decryptChannelSecret(c, client.channel_secret);
    } catch {
      plainSecret = '';
    }
  }
  let botToken = '';
  if (client.bot_token) {
    try {
      botToken = maskBotToken(await decryptBotToken(c, client.bot_token));
    } catch {
      botToken = '';
    }
  }
  return {
    id: client.id,
    name: client.name,
    channel_type: client.channel_type,
    channel_key: client.channel_key,
    channel_secret: plainSecret,
    bot_token: botToken,
    bot_token_set: client.bot_token !== '',
    callback_url: client.callback_url,
    description: client.description,
    status: client.status,
  };
}

// ---------- admin handlers ----------

export async function adminListChannelClients(c: Ctx): Promise<Response> {
  const rows = await c.db.all('SELECT * FROM channel_clients WHERE deleted_at IS NULL ORDER BY created_at DESC');
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    out.push(await buildDetail(c, toClient(row)));
  }
  return ok(c, out);
}

export async function adminCreateChannelClient(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const name = String(body.name ?? '').trim();
  const channelType = String(body.channel_type ?? '').trim();
  if (!name || !channelType) throw badRequest('error.bad_request');
  const description = body.description === undefined || body.description === null ? '' : String(body.description);
  const botToken = body.bot_token === undefined || body.bot_token === null ? '' : String(body.bot_token);
  const callbackUrl = body.callback_url === undefined || body.callback_url === null ? '' : String(body.callback_url);

  const appSecretKey = serverConfig(c.env).appSecretKey;
  const channelKey = randomHex(32);
  const plainSecret = randomHex(32);
  let encryptedSecret: string;
  let encryptedToken = '';
  try {
    encryptedSecret = await encryptSecret(appSecretKey, plainSecret);
    if (botToken) encryptedToken = await encryptSecret(appSecretKey, botToken);
  } catch {
    throw new ApiError(500, 'error.channel_client_create_failed');
  }

  const id = await c.db.nextId('channel_clients');
  const now = nowIso();
  await c.db.run(
    `INSERT INTO channel_clients
       (id, name, channel_type, channel_key, channel_secret, bot_token, callback_url, status, description, last_used_at, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?, ?, NULL)`,
    [id, name, channelType, channelKey, encryptedSecret, encryptedToken, callbackUrl, description, now, now],
  );
  return ok(c, {
    id,
    name,
    channel_type: channelType,
    channel_key: channelKey,
    channel_secret: plainSecret,
    bot_token: maskBotToken(botToken),
    bot_token_set: botToken !== '',
    callback_url: callbackUrl,
    description,
    status: 1,
  });
}

export async function adminGetChannelClient(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const client = await findChannelClientByID(c.db, id);
  if (!client) throw new ApiError(404, 'error.not_found');
  let plainSecret: string;
  try {
    plainSecret = await decryptChannelSecret(c, client.channel_secret);
  } catch {
    throw new ApiError(500, 'error.channel_client_fetch_failed');
  }
  return ok(c, await buildDetail(c, client, plainSecret));
}

export async function adminUpdateChannelClient(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  const client = await findChannelClientByID(c.db, id);
  if (!client) throw new ApiError(404, 'error.not_found');

  const name = body.name === undefined || body.name === null ? '' : String(body.name);
  const description = body.description === undefined || body.description === null ? '' : String(body.description);
  const nextName = name !== '' ? name : client.name;
  const nextDescription = description;
  const nextCallbackUrl =
    body.callback_url === undefined || body.callback_url === null ? client.callback_url : String(body.callback_url);

  let nextBotToken = client.bot_token;
  if (body.bot_token !== undefined && body.bot_token !== null) {
    const rawToken = String(body.bot_token);
    if (rawToken !== '') {
      try {
        nextBotToken = await encryptSecret(serverConfig(c.env).appSecretKey, rawToken);
      } catch {
        throw new ApiError(500, 'error.channel_client_update_failed');
      }
    } else {
      nextBotToken = '';
    }
  }

  await c.db.run(
    `UPDATE channel_clients
     SET name = ?, description = ?, callback_url = ?, bot_token = ?, updated_at = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [nextName, nextDescription, nextCallbackUrl, nextBotToken, nowIso(), id],
  );
  const updated: ChannelClientRow = {
    ...client,
    name: nextName,
    description: nextDescription,
    callback_url: nextCallbackUrl,
    bot_token: nextBotToken,
  };
  let plainSecret: string;
  try {
    plainSecret = await decryptChannelSecret(c, updated.channel_secret);
  } catch {
    throw new ApiError(500, 'error.channel_client_update_failed');
  }
  return ok(c, await buildDetail(c, updated, plainSecret));
}

export async function adminUpdateChannelClientStatus(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  const status = Number(body.status);
  if (status !== 0 && status !== 1) throw badRequest('error.bad_request');
  const client = await findChannelClientByID(c.db, id);
  if (!client) throw new ApiError(404, 'error.not_found');
  await c.db.run('UPDATE channel_clients SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
    status,
    nowIso(),
    id,
  ]);
  return ok(c, null);
}

export async function adminResetChannelClientSecret(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const client = await findChannelClientByID(c.db, id);
  if (!client) throw new ApiError(404, 'error.not_found');
  const plainSecret = randomHex(32);
  let encryptedSecret: string;
  try {
    encryptedSecret = await encryptSecret(serverConfig(c.env).appSecretKey, plainSecret);
  } catch {
    throw new ApiError(500, 'error.channel_client_reset_secret_failed');
  }
  await c.db.run('UPDATE channel_clients SET channel_secret = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
    encryptedSecret,
    nowIso(),
    id,
  ]);
  return ok(c, await buildDetail(c, { ...client, channel_secret: encryptedSecret }, plainSecret));
}

export async function adminDeleteChannelClient(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const client = await findChannelClientByID(c.db, id);
  if (!client) throw new ApiError(404, 'error.not_found');
  const now = nowIso();
  await c.db.run('UPDATE channel_clients SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
    now,
    now,
    id,
  ]);
  return ok(c, null);
}

// ---------- registration ----------

export function registerChannelClientRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  const A = '/api/v1/admin';
  router.get(`${A}/channel-clients`, adminListChannelClients, admin);
  router.post(`${A}/channel-clients`, adminCreateChannelClient, admin);
  router.get(`${A}/channel-clients/:id`, adminGetChannelClient, admin);
  router.put(`${A}/channel-clients/:id`, adminUpdateChannelClient, admin);
  router.put(`${A}/channel-clients/:id/status`, adminUpdateChannelClientStatus, admin);
  router.post(`${A}/channel-clients/:id/reset-secret`, adminResetChannelClientSecret, admin);
  router.delete(`${A}/channel-clients/:id`, adminDeleteChannelClient, admin);
}
