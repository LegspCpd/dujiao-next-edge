import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { nowIso, rowInt } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, readJson, type Ctx, type Router } from '../../core/http';
import { reapplyMarkup, reapplyMarkupLocal } from '../catalog/mapping/service';
import {
  categoryMarkupsEqual,
  connectionPresenter,
  decryptConnectionSecret,
  encryptConnectionSecret,
  getAdapterForConnection,
  getConnectionByID,
  normalizeCategoryMarkups,
  normalizeExchangeRate,
  toConnection,
  type SiteConnection,
} from './service';

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function trimRightSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export async function adminListSiteConnections(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const countRow = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM site_connections WHERE deleted_at IS NULL');
  const total = rowInt(countRow?.total);
  const rows = await c.db.all(
    'SELECT * FROM site_connections WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT ? OFFSET ?',
    [pageSize, offset],
  );
  return okPage(c, rows.map((r) => connectionPresenter(toConnection(r))), buildPagination(page, pageSize, total));
}

export async function adminGetSiteConnection(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const conn = await getConnectionByID(c.db, id);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  return ok(c, connectionPresenter(conn));
}

export async function adminCreateSiteConnection(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const name = str(body.name);
  const baseUrl = trimRightSlash(str(body.base_url));
  const apiKey = str(body.api_key);
  const apiSecret = str(body.api_secret);
  if (!name || !baseUrl || !apiKey || !apiSecret) throw new ApiError(400, 'error.connection_invalid');
  const protocol = str(body.protocol) || 'dujiao-next';
  const callbackUrl = str(body.callback_url);
  const retryMax = Number(body.retry_max) > 0 ? Math.trunc(Number(body.retry_max)) : 5;
  const retryIntervals = str(body.retry_intervals) || '[30,60,300]';
  const roundingMode = str(body.price_rounding_mode) || 'none';
  const exchangeRate = normalizeExchangeRate(body.exchange_rate);
  const markupRaw = Number(body.price_markup_percent ?? 0);
  const markupPercent = Number.isFinite(markupRaw) ? markupRaw : 0;
  const categoryMarkups = normalizeCategoryMarkups(body.category_markups);
  const autoSyncPrice = Boolean(body.auto_sync_price);

  let encryptedSecret: string;
  try {
    encryptedSecret = await encryptConnectionSecret(c, apiSecret);
  } catch {
    throw new ApiError(500, 'error.connection_create_failed');
  }
  const id = await c.db.nextId('site_connections');
  const now = nowIso();
  await c.db.run(
    `INSERT INTO site_connections
       (id, name, base_url, api_key, api_secret, protocol, callback_url, status, last_ping_at, last_ping_ok,
        retry_max, retry_intervals, exchange_rate, price_markup_percent, price_rounding_mode, category_markups,
        auto_sync_price, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [
      id,
      name,
      baseUrl,
      apiKey,
      encryptedSecret,
      protocol,
      callbackUrl,
      retryMax,
      retryIntervals,
      exchangeRate,
      markupPercent,
      roundingMode,
      categoryMarkups ? JSON.stringify(categoryMarkups) : null,
      autoSyncPrice ? 1 : 0,
      now,
      now,
    ],
  );
  const conn = await getConnectionByID(c.db, id);
  return ok(c, connectionPresenter(conn!));
}

export async function adminUpdateSiteConnection(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  const conn = await getConnectionByID(c.db, id);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');

  const prevExchangeRate = conn.exchange_rate;
  const prevMarkup = conn.price_markup_percent;
  const prevRounding = conn.price_rounding_mode;
  const prevCategoryMarkups = conn.category_markups;

  let name = conn.name;
  let baseUrl = conn.base_url;
  let apiKey = conn.api_key;
  let apiSecret = conn.api_secret;
  let protocol = conn.protocol;
  let callbackUrl = conn.callback_url;
  let retryMax = conn.retry_max;
  let retryIntervals = conn.retry_intervals;
  let exchangeRate = conn.exchange_rate;
  let markupPercent = conn.price_markup_percent;
  let roundingMode = conn.price_rounding_mode;
  let categoryMarkups = conn.category_markups;
  let autoSyncPrice = conn.auto_sync_price;

  if (str(body.name)) name = str(body.name);
  if (str(body.base_url)) baseUrl = trimRightSlash(str(body.base_url));
  if (str(body.api_key)) apiKey = str(body.api_key);
  if (str(body.api_secret)) {
    try {
      apiSecret = await encryptConnectionSecret(c, str(body.api_secret));
    } catch {
      throw new ApiError(500, 'error.connection_update_failed');
    }
  }
  if (str(body.protocol)) protocol = str(body.protocol);
  if (body.callback_url !== undefined && body.callback_url !== null && String(body.callback_url) !== '') {
    callbackUrl = str(body.callback_url);
  }
  if (Number(body.retry_max) > 0) retryMax = Math.trunc(Number(body.retry_max));
  if (str(body.retry_intervals)) retryIntervals = str(body.retry_intervals);
  if (body.exchange_rate !== undefined && body.exchange_rate !== null) {
    exchangeRate = normalizeExchangeRate(body.exchange_rate);
  }
  if (body.price_markup_percent !== undefined && body.price_markup_percent !== null) {
    const n = Number(body.price_markup_percent);
    markupPercent = Number.isFinite(n) ? String(n) : '0';
  }
  if (body.price_rounding_mode !== undefined && body.price_rounding_mode !== null) {
    roundingMode = str(body.price_rounding_mode) || 'none';
  }
  if (body.category_markups !== undefined && body.category_markups !== null) {
    categoryMarkups = normalizeCategoryMarkups(body.category_markups);
  }
  if (body.auto_sync_price !== undefined && body.auto_sync_price !== null) {
    autoSyncPrice = Boolean(body.auto_sync_price);
  }

  await c.db.run(
    `UPDATE site_connections
     SET name = ?, base_url = ?, api_key = ?, api_secret = ?, protocol = ?, callback_url = ?, retry_max = ?,
         retry_intervals = ?, exchange_rate = ?, price_markup_percent = ?, price_rounding_mode = ?,
         category_markups = ?, auto_sync_price = ?, updated_at = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [
      name,
      baseUrl,
      apiKey,
      apiSecret,
      protocol,
      callbackUrl,
      retryMax,
      retryIntervals,
      exchangeRate,
      markupPercent,
      roundingMode,
      categoryMarkups ? JSON.stringify(categoryMarkups) : null,
      autoSyncPrice ? 1 : 0,
      nowIso(),
      id,
    ],
  );

  const priceConfigChanged =
    Number(exchangeRate) !== Number(prevExchangeRate) ||
    Number(markupPercent) !== Number(prevMarkup) ||
    roundingMode !== prevRounding ||
    !categoryMarkupsEqual(categoryMarkups, prevCategoryMarkups);
  if (priceConfigChanged) {
    try {
      await reapplyMarkupLocal(c, id);
    } catch (err) {
      console.error('[siteconnection] reapply markup local failed', err);
    }
  }

  const updated = await getConnectionByID(c.db, id);
  return ok(c, connectionPresenter(updated!));
}

export async function adminDeleteSiteConnection(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const conn = await getConnectionByID(c.db, id);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  const now = nowIso();
  await c.db.run('UPDATE site_connections SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, id]);
  return ok(c, { deleted: true });
}

export async function adminPingSiteConnection(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const conn = await getConnectionByID(c.db, id);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  let result: Record<string, unknown> | null = null;
  let pingError: unknown = null;
  try {
    const secret = await decryptConnectionSecret(c, conn.api_secret);
    const adapter = await getAdapterForConnection(c, { ...conn, api_secret: conn.api_secret });
    void secret;
    result = (await adapter.ping()) as unknown as Record<string, unknown>;
  } catch (err) {
    pingError = err;
  }
  const now = nowIso();
  const okFlag = pingError === null;
  const nextStatus = okFlag && conn.status === 'pending' ? 'active' : conn.status;
  await c.db.run(
    'UPDATE site_connections SET last_ping_at = ?, last_ping_ok = ?, status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
    [now, okFlag ? 1 : 0, nextStatus, now, id],
  );
  if (pingError) {
    const message = pingError instanceof Error ? pingError.message : String(pingError);
    throw new ApiError(500, message);
  }
  if (!result) return ok(c, null);
  const out: Record<string, unknown> = {
    site_name: result.site_name ?? '',
    protocol_version: result.protocol_version ?? '',
    user_id: result.user_id ?? 0,
    balance: result.balance ?? '',
    currency: result.currency ?? '',
  };
  if (result.member_level) out.member_level = result.member_level;
  return ok(c, out);
}

export async function adminUpdateSiteConnectionStatus(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  const status = str(body.status);
  if (!status) throw badRequest('error.bad_request');
  const conn = await getConnectionByID(c.db, id);
  if (!conn) throw new ApiError(404, 'error.connection_not_found');
  await c.db.run('UPDATE site_connections SET status = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
    status,
    nowIso(),
    id,
  ]);
  return ok(c, { updated: true });
}

export async function adminReapplyConnectionMarkup(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  try {
    const count = await reapplyMarkup(c, id);
    return ok(c, { updated_products: count });
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.message === 'error.connection_not_found') throw err;
      throw new ApiError(500, 'error.reapply_markup_failed');
    }
    throw new ApiError(500, 'error.reapply_markup_failed');
  }
}

export function registerSiteConnectionRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  const A = '/api/v1/admin';
  router.get(`${A}/site-connections`, adminListSiteConnections, admin);
  router.get(`${A}/site-connections/:id`, adminGetSiteConnection, admin);
  router.post(`${A}/site-connections`, adminCreateSiteConnection, admin);
  router.put(`${A}/site-connections/:id`, adminUpdateSiteConnection, admin);
  router.delete(`${A}/site-connections/:id`, adminDeleteSiteConnection, admin);
  router.post(`${A}/site-connections/:id/ping`, adminPingSiteConnection, admin);
  router.put(`${A}/site-connections/:id/status`, adminUpdateSiteConnectionStatus, admin);
  router.post(`${A}/site-connections/:id/reapply-markup`, adminReapplyConnectionMarkup, admin);
}

export type { SiteConnection };
