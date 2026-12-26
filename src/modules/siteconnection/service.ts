import { decryptSecret, encryptSecret } from '../../core/crypto';
import { nowIso, rowBool, rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import type { Ctx } from '../../core/http';
import { serverConfig } from '../../core/runtime';
import { newUpstreamAdapter, type DujiaoNextAdapter, type UpstreamConnection } from '../upstream/adapter';

export interface SiteConnection {
  id: number;
  name: string;
  base_url: string;
  api_key: string;
  api_secret: string;
  protocol: string;
  callback_url: string;
  status: string;
  last_ping_at: string | null;
  last_ping_ok: boolean;
  retry_max: number;
  retry_intervals: string;
  exchange_rate: string;
  price_markup_percent: string;
  price_rounding_mode: string;
  category_markups: Record<string, unknown> | null;
  auto_sync_price: boolean;
  created_at: string | null;
  updated_at: string | null;
}

export function decimalStr(value: unknown, scale: number): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return (0).toFixed(scale);
  let s = n.toFixed(scale);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

export function toConnection(row: Record<string, unknown>): SiteConnection {
  const markups = rowJson<Record<string, unknown> | null>(row.category_markups, null);
  return {
    id: rowInt(row.id),
    name: rowString(row.name),
    base_url: rowString(row.base_url),
    api_key: rowString(row.api_key),
    api_secret: rowString(row.api_secret),
    protocol: rowString(row.protocol) || 'dujiao-next',
    callback_url: rowString(row.callback_url),
    status: rowString(row.status) || 'pending',
    last_ping_at: rowTime(row.last_ping_at),
    last_ping_ok: rowBool(row.last_ping_ok),
    retry_max: rowInt(row.retry_max) || 5,
    retry_intervals: rowString(row.retry_intervals) || '[30,60,300]',
    exchange_rate: decimalStr(row.exchange_rate ?? 1, 6),
    price_markup_percent: decimalStr(row.price_markup_percent ?? 0, 4),
    price_rounding_mode: rowString(row.price_rounding_mode) || 'none',
    category_markups: markups && typeof markups === 'object' && Object.keys(markups).length ? markups : null,
    auto_sync_price: rowBool(row.auto_sync_price),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function connectionPresenter(conn: SiteConnection): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: conn.id,
    name: conn.name,
    base_url: conn.base_url,
    api_key: conn.api_key,
    protocol: conn.protocol,
    callback_url: conn.callback_url,
    status: conn.status,
  };
  if (conn.last_ping_at) out.last_ping_at = conn.last_ping_at;
  out.last_ping_ok = conn.last_ping_ok;
  out.retry_max = conn.retry_max;
  out.retry_intervals = conn.retry_intervals;
  out.exchange_rate = conn.exchange_rate;
  out.price_markup_percent = conn.price_markup_percent;
  out.price_rounding_mode = conn.price_rounding_mode;
  out.category_markups = conn.category_markups;
  out.auto_sync_price = conn.auto_sync_price;
  out.created_at = conn.created_at;
  out.updated_at = conn.updated_at;
  return out;
}

export async function getConnectionByID(db: Db, id: number): Promise<SiteConnection | null> {
  const row = await db.get('SELECT * FROM site_connections WHERE deleted_at IS NULL AND id = ? LIMIT 1', [id]);
  return row ? toConnection(row) : null;
}

export async function decryptConnectionSecret(c: Ctx, encrypted: string): Promise<string> {
  return decryptSecret(serverConfig(c.env).appSecretKey, encrypted);
}

export async function encryptConnectionSecret(c: Ctx, plain: string): Promise<string> {
  return encryptSecret(serverConfig(c.env).appSecretKey, plain);
}

export async function getAdapterForConnection(c: Ctx, conn: SiteConnection): Promise<DujiaoNextAdapter> {
  const secret = await decryptConnectionSecret(c, conn.api_secret);
  const upstreamConn: UpstreamConnection = {
    id: conn.id,
    baseUrl: conn.base_url,
    apiKey: conn.api_key,
    apiSecret: secret,
    protocol: conn.protocol,
  };
  return newUpstreamAdapter(upstreamConn, c);
}

export function normalizeCategoryMarkups(input: unknown): Record<string, number> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const result: Record<string, number> = {};
  for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
    const id = Number(String(key).trim());
    const percent = Number(raw);
    if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(percent) || percent < 0) continue;
    result[String(id)] = percent;
  }
  return Object.keys(result).length ? result : null;
}

export function normalizeExchangeRate(value: unknown): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '1';
  return decimalStr(n, 6);
}

export function categoryMarkupsEqual(a: Record<string, unknown> | null, b: Record<string, unknown> | null): boolean {
  const aKeys = a ? Object.keys(a) : [];
  const bKeys = b ? Object.keys(b) : [];
  if (!aKeys.length && !bKeys.length) return true;
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!b || !(k in b)) return false;
    if (Number(a![k]) !== Number(b[k])) return false;
  }
  return true;
}

export function nowForDb(): string {
  return nowIso();
}
