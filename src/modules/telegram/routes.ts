import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { rowInt } from '../../core/db';
import {
  ApiError,
  badRequest,
  buildPagination,
  channelOk,
  ok,
  okPage,
  q,
  qInt,
  readJson,
  type Ctx,
  type Router,
} from '../../core/http';
import { parseRfc3339Strict } from '../../core/reporting';
import { SETTING_KEYS, setSetting } from '../../core/settings';
import { loadTelegramBotConfig, loadTelegramBotRuntimeStatus } from '../admin/settings';
import { decryptBotToken, findChannelClientByID } from '../channelclient/routes';
import { channelInternalError, requireChannel } from '../channelapi/auth';
import {
  createBroadcast,
  deleteBroadcast,
  getBroadcast,
  listBroadcasts,
  listTelegramUsers,
  TelegramBroadcastError,
} from './service';

function normalizePagination(page: number, pageSize: number): { page: number; pageSize: number } {
  let p = Number.isFinite(page) ? Math.trunc(page) : 1;
  if (p < 1) p = 1;
  let ps = Number.isFinite(pageSize) ? Math.trunc(pageSize) : 20;
  if (ps <= 0) ps = 20;
  if (ps > 200) ps = 200;
  return { page: p, pageSize: ps };
}

function parsePositiveId(raw: unknown): number {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n)) return 0;
  const id = Math.trunc(n);
  return id > 0 ? id : 0;
}

function parseOptionalTime(raw: string): string | null | 'invalid' {
  const value = raw.trim();
  if (!value) return null;
  const parsed = parseRfc3339Strict(value);
  return parsed ?? 'invalid';
}

// ---------- admin handlers ----------

export async function adminListTelegramBroadcasts(c: Ctx): Promise<Response> {
  const { page, pageSize } = normalizePagination(qInt(c, 'page', 1), qInt(c, 'page_size', 20));
  try {
    const { items, total } = await listBroadcasts(c, page, pageSize);
    return okPage(c, items, buildPagination(page, pageSize, total));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[telegram] list broadcasts failed', err);
    throw new ApiError(500, 'error.bad_request');
  }
}

export async function adminGetTelegramBroadcast(c: Ctx): Promise<Response> {
  const id = parsePositiveId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  try {
    const broadcast = await getBroadcast(c, id);
    if (!broadcast) throw new ApiError(404, 'error.not_found');
    return ok(c, broadcast);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[telegram] get broadcast failed', err);
    throw new ApiError(500, 'error.bad_request');
  }
}

export async function adminCreateTelegramBroadcast(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  const title = typeof body.title === 'string' ? body.title : '';
  const recipientType = typeof body.recipient_type === 'string' ? body.recipient_type : '';
  const messageHtml = typeof body.message_html === 'string' ? body.message_html : '';
  if (!title.trim() || !recipientType.trim() || !messageHtml.trim()) throw badRequest('error.bad_request');
  if (body.attachment_url !== undefined && body.attachment_url !== null && typeof body.attachment_url !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.attachment_name !== undefined && body.attachment_name !== null && typeof body.attachment_name !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.user_ids !== undefined && body.user_ids !== null) {
    if (!Array.isArray(body.user_ids)) throw badRequest('error.bad_request');
    for (const raw of body.user_ids) {
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) throw badRequest('error.bad_request');
    }
  }
  if (body.filters !== undefined && body.filters !== null) {
    if (typeof body.filters !== 'object' || Array.isArray(body.filters)) throw badRequest('error.bad_request');
  }
  try {
    const result = await createBroadcast(c, {
      title,
      recipient_type: recipientType,
      user_ids: body.user_ids,
      filters: body.filters,
      attachment_url: typeof body.attachment_url === 'string' ? body.attachment_url : '',
      attachment_name: typeof body.attachment_name === 'string' ? body.attachment_name : '',
      message_html: messageHtml,
    });
    return ok(c, result);
  } catch (err) {
    if (err instanceof TelegramBroadcastError) {
      if (err.code === 'invalid' || err.code === 'no_recipients' || err.code === 'token_unavailable') {
        throw badRequest('error.bad_request');
      }
    }
    if (err instanceof ApiError) throw err;
    console.error('[telegram] create broadcast failed', err);
    throw new ApiError(500, 'error.bad_request');
  }
}

export async function adminListTelegramUsers(c: Ctx): Promise<Response> {
  const { page, pageSize } = normalizePagination(qInt(c, 'page', 1), qInt(c, 'page_size', 20));
  const createdFrom = parseOptionalTime(q(c, 'created_from'));
  const createdTo = parseOptionalTime(q(c, 'created_to'));
  if (createdFrom === 'invalid' || createdTo === 'invalid') throw badRequest('error.bad_request');
  try {
    const { items, total } = await listTelegramUsers(c.db, {
      page,
      pageSize,
      keyword: q(c, 'keyword'),
      displayName: q(c, 'display_name'),
      telegramUsername: q(c, 'telegram_username'),
      telegramUserId: q(c, 'telegram_user_id'),
      createdFrom,
      createdTo,
    });
    return okPage(c, items, buildPagination(page, pageSize, total));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[telegram] list users failed', err);
    throw new ApiError(500, 'error.bad_request');
  }
}

export async function adminDeleteTelegramBroadcast(c: Ctx): Promise<Response> {
  const id = parsePositiveId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  try {
    const result = await deleteBroadcast(c, id);
    if (result === 'not_found') throw new ApiError(404, 'error.not_found');
    if (result === 'invalid_status') throw badRequest('error.bad_request');
    return ok(c, { ok: true });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error('[telegram] delete broadcast failed', err);
    throw new ApiError(500, 'error.bad_request');
  }
}

// ---------- channel bot handlers ----------

export async function channelGetTelegramBotConfig(c: Ctx): Promise<Response> {
  try {
    const config = await loadTelegramBotConfig(c.db);
    let botToken = '';
    const clientId = c.channel?.clientId ?? 0;
    if (clientId) {
      try {
        const client = await findChannelClientByID(c.db, clientId);
        if (client && client.bot_token) botToken = await decryptBotToken(c, client.bot_token);
      } catch {
        botToken = '';
      }
    }
    let runtimeStatus: Record<string, unknown>;
    try {
      runtimeStatus = await loadTelegramBotRuntimeStatus(c.db);
    } catch {
      runtimeStatus = { config_version: 0 };
    }
    return channelOk(c, {
      config: { ...config, bot_token: botToken },
      config_version: rowInt(runtimeStatus.config_version),
    });
  } catch (err) {
    console.error('[telegram] channel get config failed', err);
    return channelInternalError(c);
  }
}

export async function channelReportTelegramHeartbeat(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  let current: Record<string, unknown>;
  try {
    current = await loadTelegramBotRuntimeStatus(c.db);
  } catch {
    current = { config_version: 0, last_config_sync_at: '' };
  }
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const updated = {
    connected: true,
    last_seen_at: now,
    bot_version: typeof body.bot_version === 'string' ? body.bot_version : '',
    webhook_status: typeof body.webhook_status === 'string' ? body.webhook_status : '',
    machine_code: typeof body.machine_code === 'string' ? body.machine_code : '',
    license_status: typeof body.license_status === 'string' ? body.license_status : '',
    license_expires_at: typeof body.license_expires_at === 'string' ? body.license_expires_at : '',
    warnings: Array.isArray(body.warnings) ? body.warnings.map((x) => String(x)) : [],
    config_version: rowInt(current.config_version),
    last_config_sync_at: String(current.last_config_sync_at || ''),
  };
  try {
    await setSetting(c.db, SETTING_KEYS.telegramBotRuntimeStatus, updated);
  } catch (err) {
    console.error('[telegram] channel heartbeat update failed', err);
    return channelInternalError(c);
  }
  return channelOk(c, { config_version: updated.config_version });
}

export function registerTelegramRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  const A = '/api/v1/admin';
  router.get(`${A}/telegram-bot/broadcasts`, adminListTelegramBroadcasts, admin);
  router.post(`${A}/telegram-bot/broadcasts`, adminCreateTelegramBroadcast, admin);
  router.get(`${A}/telegram-bot/broadcasts/:id`, adminGetTelegramBroadcast, admin);
  router.delete(`${A}/telegram-bot/broadcasts/:id`, adminDeleteTelegramBroadcast, admin);
  router.get(`${A}/telegram-bot/users`, adminListTelegramUsers, admin);

  const channel = [requireChannel()];
  router.get('/api/v1/channel/telegram/config', channelGetTelegramBotConfig, channel);
  router.post('/api/v1/channel/telegram/heartbeat', channelReportTelegramHeartbeat, channel);
}
