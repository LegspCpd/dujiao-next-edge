import { nowIso, rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import type { Ctx } from '../../core/http';
import { decryptBotToken, findActiveChannelClientByType } from '../channelclient/routes';

export const TELEGRAM_BROADCAST_STATUS = {
  pending: 'pending',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
} as const;

export const TELEGRAM_RECIPIENT_TYPE = {
  all: 'all',
  specific: 'specific',
} as const;

export type TelegramBroadcastErrorCode = 'invalid' | 'no_recipients' | 'token_unavailable';

export class TelegramBroadcastError extends Error {
  constructor(public readonly code: TelegramBroadcastErrorCode, message?: string) {
    super(message || `telegram broadcast ${code}`);
    this.name = 'TelegramBroadcastError';
  }
}

export interface TelegramBroadcastRow {
  id: number;
  title: string;
  recipient_type: string;
  filters_json: Record<string, unknown> | null;
  recipient_chat_ids: string[];
  recipient_count: number;
  success_count: number;
  failed_count: number;
  status: string;
  message_html: string;
  attachment_url: string;
  attachment_name: string;
  started_at: string | null;
  completed_at: string | null;
  last_error: string;
  created_at: string | null;
  updated_at: string | null;
}

function toBroadcast(row: Record<string, unknown>): TelegramBroadcastRow {
  const filters = rowJson<Record<string, unknown> | null>(row.filters_json, null);
  const chatIds = rowJson<unknown>(row.recipient_chat_ids, []);
  return {
    id: rowInt(row.id),
    title: rowString(row.title),
    recipient_type: rowString(row.recipient_type),
    filters_json: filters && typeof filters === 'object' && !Array.isArray(filters) ? filters : null,
    recipient_chat_ids: Array.isArray(chatIds) ? chatIds.map((x) => String(x)) : [],
    recipient_count: rowInt(row.recipient_count),
    success_count: rowInt(row.success_count),
    failed_count: rowInt(row.failed_count),
    status: rowString(row.status) || TELEGRAM_BROADCAST_STATUS.pending,
    message_html: rowString(row.message_html),
    attachment_url: rowString(row.attachment_url),
    attachment_name: rowString(row.attachment_name),
    started_at: rowTime(row.started_at),
    completed_at: rowTime(row.completed_at),
    last_error: rowString(row.last_error),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function broadcastPresenter(b: TelegramBroadcastRow): Record<string, unknown> {
  return {
    id: b.id,
    title: b.title,
    recipient_type: b.recipient_type,
    filters: b.filters_json,
    recipient_count: b.recipient_count,
    success_count: b.success_count,
    failed_count: b.failed_count,
    status: b.status,
    message_html: b.message_html,
    attachment_url: b.attachment_url,
    attachment_name: b.attachment_name,
    started_at: b.started_at,
    completed_at: b.completed_at,
    last_error: b.last_error,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
}

async function getBroadcastRow(db: Db, id: number): Promise<TelegramBroadcastRow | null> {
  if (!id) return null;
  const row = await db.get('SELECT * FROM telegram_broadcasts WHERE deleted_at IS NULL AND id = ? LIMIT 1', [id]);
  return row ? toBroadcast(row) : null;
}

// ---------- user directory ----------

export interface TelegramUserQuery {
  page: number;
  pageSize: number;
  userIds?: number[];
  keyword?: string;
  displayName?: string;
  telegramUsername?: string;
  telegramUserId?: string;
  createdFrom?: string | null;
  createdTo?: string | null;
}

export interface TelegramUserItem {
  user_id: number;
  display_name: string;
  user_email: string;
  telegram_username: string;
  telegram_user_id: string;
  bound_at: string | null;
  user_created_at: string | null;
}

export async function listTelegramUsers(
  db: Db,
  query: TelegramUserQuery,
): Promise<{ items: TelegramUserItem[]; total: number }> {
  const where = ["user_oauth_identities.provider = 'telegram'", 'users.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (query.userIds && query.userIds.length) {
    where.push(`users.id IN (${query.userIds.map(() => '?').join(', ')})`);
    params.push(...query.userIds);
  }
  const keyword = (query.keyword || '').trim();
  if (keyword) {
    const like = `%${keyword}%`;
    where.push(
      '(users.display_name LIKE ? OR user_oauth_identities.username LIKE ? OR user_oauth_identities.provider_user_id LIKE ?)',
    );
    params.push(like, like, like);
  }
  const displayName = (query.displayName || '').trim();
  if (displayName) {
    where.push('users.display_name LIKE ?');
    params.push(`%${displayName}%`);
  }
  const telegramUsername = (query.telegramUsername || '').trim();
  if (telegramUsername) {
    where.push('user_oauth_identities.username LIKE ?');
    params.push(`%${telegramUsername}%`);
  }
  const telegramUserId = (query.telegramUserId || '').trim();
  if (telegramUserId) {
    where.push('user_oauth_identities.provider_user_id LIKE ?');
    params.push(`%${telegramUserId}%`);
  }
  if (query.createdFrom) {
    where.push('user_oauth_identities.created_at >= ?');
    params.push(query.createdFrom);
  }
  if (query.createdTo) {
    where.push('user_oauth_identities.created_at <= ?');
    params.push(query.createdTo);
  }
  const whereSql = where.join(' AND ');
  const countRow = await db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM user_oauth_identities JOIN users ON users.id = user_oauth_identities.user_id WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);

  let sql = `SELECT users.id AS user_id, users.display_name AS display_name, users.email AS user_email,
                    user_oauth_identities.username AS telegram_username,
                    user_oauth_identities.provider_user_id AS telegram_user_id,
                    user_oauth_identities.created_at AS bound_at,
                    users.created_at AS user_created_at
               FROM user_oauth_identities
               JOIN users ON users.id = user_oauth_identities.user_id
              WHERE ${whereSql}
              ORDER BY user_oauth_identities.created_at DESC`;
  const sqlParams = [...params];
  if (query.pageSize > 0) {
    const page = query.page < 1 ? 1 : query.page;
    sql += ' LIMIT ? OFFSET ?';
    sqlParams.push(query.pageSize, (page - 1) * query.pageSize);
  }
  const rows = await db.all(sql, sqlParams);
  const items: TelegramUserItem[] = rows.map((row) => ({
    user_id: rowInt(row.user_id),
    display_name: rowString(row.display_name),
    user_email: rowString(row.user_email),
    telegram_username: rowString(row.telegram_username),
    telegram_user_id: rowString(row.telegram_user_id),
    bound_at: rowTime(row.bound_at),
    user_created_at: rowTime(row.user_created_at),
  }));
  return { items, total };
}

// ---------- bot token + sender ----------

export async function resolveActiveBotToken(c: Ctx): Promise<string> {
  const client = await findActiveChannelClientByType(c.db, 'telegram_bot');
  if (!client) throw new TelegramBroadcastError('token_unavailable');
  let token = '';
  try {
    token = await decryptBotToken(c, client.bot_token);
  } catch {
    token = '';
  }
  token = token.trim();
  if (!token) throw new TelegramBroadcastError('token_unavailable');
  return token;
}

export interface TelegramSendOptions {
  chatId: string;
  message: string;
  parseMode?: string;
  disableWebPagePreview?: boolean;
  attachmentUrl?: string;
  attachmentName?: string;
}

function telegramApiBase(c: Ctx): string {
  const raw = String(c.env.TELEGRAM_API_BASE || '').trim();
  return (raw || 'https://api.telegram.org').replace(/\/+$/, '');
}

function extensionOf(value: string): string {
  const path = value.split('?')[0].split('#')[0];
  const idx = path.lastIndexOf('.');
  if (idx < 0) return '';
  return path.slice(idx).toLowerCase();
}

function isPhotoAttachment(rawUrl: string, displayName: string): boolean {
  for (const candidate of [displayName.trim(), rawUrl.trim()]) {
    if (!candidate) continue;
    let value = candidate;
    try {
      const parsed = new URL(candidate);
      if (parsed.pathname) value = parsed.pathname;
    } catch {
      // not an absolute URL; use raw value
    }
    const ext = extensionOf(value);
    if (TELEGRAM_IMAGE_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

const TELEGRAM_IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.svg',
  '.svgz',
  '.tif',
  '.tiff',
  '.avif',
]);

function localUploadKey(rawUrl: string): string {
  const value = rawUrl.trim();
  if (!value) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return '';
  let normalized = value.replace(/^\/+/, '');
  if (!normalized.startsWith('uploads/')) return '';
  normalized = normalized.slice('uploads/'.length);
  if (!normalized || normalized.includes('..')) return '';
  return normalized;
}

async function checkTelegramResponse(res: Response): Promise<void> {
  const text = await res.text();
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`notification send failed: telegram status=${res.status} body=${text.trim().slice(0, 300)}`);
  }
  let parsed: { ok?: boolean; description?: string };
  try {
    parsed = JSON.parse(text) as { ok?: boolean; description?: string };
  } catch {
    throw new Error('notification send failed: parse telegram response failed');
  }
  if (!parsed.ok) {
    throw new Error(`notification send failed: ${String(parsed.description || '').trim()}`);
  }
}

async function sendTelegramJson(
  base: string,
  token: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${base}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  await checkTelegramResponse(res);
}

export async function sendTelegramWithToken(c: Ctx, token: string, options: TelegramSendOptions): Promise<void> {
  const chatId = (options.chatId || '').trim();
  const message = (options.message || '').trim();
  const botToken = (token || '').trim();
  if (!chatId || !message || !botToken) throw new Error('notification send failed');
  const base = telegramApiBase(c);
  const attachmentUrl = (options.attachmentUrl || '').trim();
  const parseMode = (options.parseMode || '').trim();

  if (attachmentUrl) {
    const photo = isPhotoAttachment(attachmentUrl, options.attachmentName || '');
    const method = photo ? 'sendPhoto' : 'sendDocument';
    const field = photo ? 'photo' : 'document';
    const key = localUploadKey(attachmentUrl);
    if (key) {
      const obj = await c.storage.get(key);
      if (!obj) throw new Error('notification send failed: open attachment failed');
      const form = new FormData();
      form.append('chat_id', chatId);
      form.append('caption', message);
      if (parseMode) form.append('parse_mode', parseMode);
      const filename = key.split('/').pop() || 'file';
      form.append(field, new Blob([obj.body as unknown as BlobPart], { type: obj.contentType || 'application/octet-stream' }), filename);
      const res = await fetch(`${base}/bot${botToken}/${method}`, { method: 'POST', body: form });
      await checkTelegramResponse(res);
      return;
    }
    const payload: Record<string, unknown> = { chat_id: chatId, [field]: attachmentUrl, caption: message };
    if (parseMode) payload.parse_mode = parseMode;
    await sendTelegramJson(base, botToken, method, payload);
    return;
  }

  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text: message,
    disable_web_page_preview: !!options.disableWebPagePreview,
  };
  if (parseMode) payload.parse_mode = parseMode;
  await sendTelegramJson(base, botToken, 'sendMessage', payload);
}

// ---------- broadcast lifecycle ----------

function uniqueUintIds(source: unknown): number[] {
  if (!Array.isArray(source)) return [];
  const seen = new Set<number>();
  const result: number[] = [];
  for (const raw of source) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) continue;
    if (raw <= 0 || seen.has(raw)) continue;
    seen.add(raw);
    result.push(raw);
  }
  return result;
}

function dedupeStrings(source: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of source) {
    const value = String(raw ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export interface CreateBroadcastInput {
  title: string;
  recipient_type: string;
  user_ids?: unknown;
  filters?: unknown;
  attachment_url?: string;
  attachment_name?: string;
  message_html: string;
}

export async function createBroadcast(c: Ctx, input: CreateBroadcastInput): Promise<Record<string, unknown>> {
  const title = (input.title || '').trim();
  const messageHtml = (input.message_html || '').trim();
  const recipientType = (input.recipient_type || '').trim().toLowerCase();
  if (!title || !messageHtml) throw new TelegramBroadcastError('invalid');
  if (recipientType !== TELEGRAM_RECIPIENT_TYPE.all && recipientType !== TELEGRAM_RECIPIENT_TYPE.specific) {
    throw new TelegramBroadcastError('invalid');
  }

  await resolveActiveBotToken(c);

  if (input.filters !== undefined && input.filters !== null) {
    if (typeof input.filters !== 'object' || Array.isArray(input.filters)) {
      throw new TelegramBroadcastError('invalid');
    }
  }
  const filtersSnapshot: Record<string, unknown> =
    input.filters && typeof input.filters === 'object' && !Array.isArray(input.filters)
      ? { ...(input.filters as Record<string, unknown>) }
      : {};

  let items: TelegramUserItem[];
  if (recipientType === TELEGRAM_RECIPIENT_TYPE.all) {
    items = (await listTelegramUsers(c.db, { page: 1, pageSize: 0 })).items;
  } else {
    const uniqueIds = uniqueUintIds(input.user_ids);
    if (!uniqueIds.length) throw new TelegramBroadcastError('no_recipients');
    filtersSnapshot.selected_user_ids = uniqueIds;
    items = (await listTelegramUsers(c.db, { page: 1, pageSize: 0, userIds: uniqueIds })).items;
  }
  const chatIds = dedupeStrings(items.map((item) => item.telegram_user_id));
  if (!chatIds.length) throw new TelegramBroadcastError('no_recipients');

  const id = await c.db.nextId('telegram_broadcasts');
  const now = nowIso();
  await c.db.run(
    `INSERT INTO telegram_broadcasts
       (id, title, recipient_type, filters_json, recipient_chat_ids, recipient_count, success_count, failed_count,
        status, message_html, attachment_url, attachment_name, started_at, completed_at, last_error, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, NULL, NULL, '', ?, ?, NULL)`,
    [
      id,
      title,
      recipientType,
      JSON.stringify(filtersSnapshot),
      JSON.stringify(chatIds),
      chatIds.length,
      TELEGRAM_BROADCAST_STATUS.pending,
      messageHtml,
      (input.attachment_url || '').trim(),
      (input.attachment_name || '').trim(),
      now,
      now,
    ],
  );
  const row = await getBroadcastRow(c.db, id);
  if (!row) throw new Error('telegram broadcast not found after create');

  const task = processBroadcast(c, id).catch((err) => {
    console.error('[telegram] process broadcast failed', id, err);
  });
  c.waitUntil(task);
  return broadcastPresenter(row);
}

async function markBroadcastFailed(c: Ctx, broadcastId: number, reason: string): Promise<void> {
  const completedAt = nowIso();
  await c.db.run(
    `UPDATE telegram_broadcasts SET status = ?, completed_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
    [TELEGRAM_BROADCAST_STATUS.failed, completedAt, reason.trim(), completedAt, broadcastId],
  );
}

export async function processBroadcast(c: Ctx, broadcastId: number): Promise<void> {
  const row = await getBroadcastRow(c.db, broadcastId);
  if (!row) return;
  if (row.status === TELEGRAM_BROADCAST_STATUS.completed) return;

  const now = nowIso();
  const claim = await c.db.run(
    `UPDATE telegram_broadcasts
        SET status = ?, started_at = COALESCE(started_at, ?), completed_at = NULL, last_error = '', updated_at = ?
      WHERE id = ? AND status = ? AND deleted_at IS NULL`,
    [TELEGRAM_BROADCAST_STATUS.running, now, now, broadcastId, row.status],
  );
  if (claim.changes === 0) return;

  let token = '';
  try {
    token = await resolveActiveBotToken(c);
  } catch (err) {
    await markBroadcastFailed(c, broadcastId, err instanceof Error ? err.message : String(err));
    return;
  }

  const chatIds = dedupeStrings(row.recipient_chat_ids);
  if (!chatIds.length) {
    await markBroadcastFailed(c, broadcastId, 'telegram broadcast no recipients');
    return;
  }

  let successCount = 0;
  let failedCount = 0;
  let lastError = '';
  for (const chatId of chatIds) {
    try {
      await sendTelegramWithToken(c, token, {
        chatId,
        message: row.message_html,
        parseMode: 'HTML',
        disableWebPagePreview: true,
        attachmentUrl: row.attachment_url,
        attachmentName: row.attachment_name,
      });
      successCount++;
    } catch (err) {
      failedCount++;
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  const completedAt = nowIso();
  const status =
    successCount === 0 && failedCount > 0 ? TELEGRAM_BROADCAST_STATUS.failed : TELEGRAM_BROADCAST_STATUS.completed;
  await c.db.run(
    `UPDATE telegram_broadcasts
        SET status = ?, success_count = ?, failed_count = ?, completed_at = ?, last_error = ?, updated_at = ?
      WHERE id = ?`,
    [status, successCount, failedCount, completedAt, lastError, completedAt, broadcastId],
  );
}

/** Picks up broadcasts left pending/running (e.g. background task killed by the runtime). */
export async function processPendingBroadcasts(c: Ctx): Promise<number> {
  const now = Date.now();
  const pendingBefore = new Date(now - 2 * 60 * 1000).toISOString();
  const runningBefore = new Date(now - 10 * 60 * 1000).toISOString();
  const rows = await c.db.all(
    `SELECT id FROM telegram_broadcasts
      WHERE deleted_at IS NULL
        AND ((status = ? AND created_at <= ?) OR (status = ? AND started_at IS NOT NULL AND started_at <= ?))
      ORDER BY id ASC LIMIT 5`,
    [TELEGRAM_BROADCAST_STATUS.pending, pendingBefore, TELEGRAM_BROADCAST_STATUS.running, runningBefore],
  );
  let processed = 0;
  for (const row of rows) {
    try {
      await processBroadcast(c, rowInt(row.id));
      processed++;
    } catch (err) {
      console.error('[telegram] process pending broadcast failed', rowInt(row.id), err);
    }
  }
  return processed;
}

// ---------- queries ----------

export async function listBroadcasts(
  c: Ctx,
  page: number,
  pageSize: number,
): Promise<{ items: Array<Record<string, unknown>>; total: number }> {
  const countRow = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM telegram_broadcasts WHERE deleted_at IS NULL');
  const total = rowInt(countRow?.total);
  let sql = 'SELECT * FROM telegram_broadcasts WHERE deleted_at IS NULL ORDER BY created_at DESC';
  const params: unknown[] = [];
  if (pageSize > 0) {
    const p = page < 1 ? 1 : page;
    sql += ' LIMIT ? OFFSET ?';
    params.push(pageSize, (p - 1) * pageSize);
  }
  const rows = await c.db.all(sql, params);
  return { items: rows.map((row) => broadcastPresenter(toBroadcast(row))), total };
}

export async function getBroadcast(c: Ctx, id: number): Promise<Record<string, unknown> | null> {
  const row = await getBroadcastRow(c.db, id);
  return row ? broadcastPresenter(row) : null;
}

export async function deleteBroadcast(c: Ctx, id: number): Promise<'ok' | 'not_found' | 'invalid_status'> {
  const row = await getBroadcastRow(c.db, id);
  if (!row) return 'not_found';
  if (row.status !== TELEGRAM_BROADCAST_STATUS.completed && row.status !== TELEGRAM_BROADCAST_STATUS.failed) {
    return 'invalid_status';
  }
  const now = nowIso();
  await c.db.run('UPDATE telegram_broadcasts SET deleted_at = ?, updated_at = ? WHERE id = ?', [now, now, id]);
  return 'ok';
}
