import { cacheGetJson, cacheSetJson, type Cache } from '../../core/cache';
import { sha256Hex } from '../../core/crypto';
import { rowInt, type Db, type Tx } from '../../core/db';
import { ApiError } from '../../core/http';
import { getSetting, parseBool, SETTING_KEYS } from '../../core/settings';

export interface OrderRateLimitConfig {
  enabled: boolean;
  window_seconds: number;
  max_requests: number;
  block_seconds: number;
}

export interface OrderRiskGuestPolicy {
  enabled: boolean;
  max_pending_orders_per_ip: number;
  max_quantity_per_product_per_order: number;
  max_pending_quantity_per_ip_product: number;
  payment_expire_minutes: number;
  rate_limit: OrderRateLimitConfig;
}

export interface OrderRiskMemberPolicy {
  enabled: boolean;
  max_pending_orders_per_user: number;
  max_pending_orders_per_ip: number;
  max_quantity_per_product_per_order: number;
  rate_limit: OrderRateLimitConfig;
}

export interface OrderRiskControlConfig {
  version: number;
  enabled: boolean;
  common: { ip_blacklist: string[] };
  guest: OrderRiskGuestPolicy;
  member: OrderRiskMemberPolicy;
}

export function defaultOrderRiskControlConfig(): OrderRiskControlConfig {
  return {
    version: 2,
    enabled: false,
    common: { ip_blacklist: [] },
    guest: {
      enabled: true,
      max_pending_orders_per_ip: 2,
      max_quantity_per_product_per_order: 1,
      max_pending_quantity_per_ip_product: 2,
      payment_expire_minutes: 10,
      rate_limit: { enabled: true, window_seconds: 60, max_requests: 3, block_seconds: 120 },
    },
    member: {
      enabled: true,
      max_pending_orders_per_user: 5,
      max_pending_orders_per_ip: 0,
      max_quantity_per_product_per_order: 0,
      rate_limit: { enabled: false, window_seconds: 60, max_requests: 10, block_seconds: 120 },
    },
  };
}

function cloneConfig(cfg: OrderRiskControlConfig): OrderRiskControlConfig {
  return {
    version: cfg.version,
    enabled: cfg.enabled,
    common: { ip_blacklist: [...cfg.common.ip_blacklist] },
    guest: { ...cfg.guest, rate_limit: { ...cfg.guest.rate_limit } },
    member: { ...cfg.member, rate_limit: { ...cfg.member.rate_limit } },
  };
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function has(src: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(src, key) && src[key] !== null && src[key] !== undefined;
}

function intOr(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function normalizeRiskLimit(value: unknown, maximum: number, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  if (n < 0 || n > maximum) return fallback;
  return n;
}

function normalizeRateLimit(raw: unknown, fallback: OrderRateLimitConfig): OrderRateLimitConfig {
  const src = isObj(raw) ? raw : {};
  const windowSeconds = normalizeRiskLimit(src.window_seconds, 3600, fallback.window_seconds);
  const maxRequests = normalizeRiskLimit(src.max_requests, 100, fallback.max_requests);
  const blockSeconds = normalizeRiskLimit(src.block_seconds, 86400, fallback.block_seconds);
  return {
    enabled: parseBool(src.enabled, fallback.enabled),
    window_seconds: windowSeconds < 10 ? fallback.window_seconds : windowSeconds,
    max_requests: maxRequests < 1 ? fallback.max_requests : maxRequests,
    block_seconds: blockSeconds,
  };
}

export function normalizeOrderRiskControlConfig(cfg: OrderRiskControlConfig): OrderRiskControlConfig {
  const defaults = defaultOrderRiskControlConfig();
  const out = cloneConfig(cfg);
  out.version = 2;
  out.enabled = Boolean(out.enabled);
  out.guest.enabled = Boolean(out.guest.enabled);
  out.member.enabled = Boolean(out.member.enabled);
  out.guest.max_pending_orders_per_ip = normalizeRiskLimit(out.guest.max_pending_orders_per_ip, 100, defaults.guest.max_pending_orders_per_ip);
  out.guest.max_quantity_per_product_per_order = normalizeRiskLimit(
    out.guest.max_quantity_per_product_per_order,
    100000,
    defaults.guest.max_quantity_per_product_per_order,
  );
  out.guest.max_pending_quantity_per_ip_product = normalizeRiskLimit(
    out.guest.max_pending_quantity_per_ip_product,
    100000,
    defaults.guest.max_pending_quantity_per_ip_product,
  );
  out.guest.payment_expire_minutes = normalizeRiskLimit(out.guest.payment_expire_minutes, 10080, defaults.guest.payment_expire_minutes);
  out.guest.rate_limit = normalizeRateLimit(out.guest.rate_limit, defaults.guest.rate_limit);

  out.member.max_pending_orders_per_user = normalizeRiskLimit(
    out.member.max_pending_orders_per_user,
    100,
    defaults.member.max_pending_orders_per_user,
  );
  out.member.max_pending_orders_per_ip = normalizeRiskLimit(out.member.max_pending_orders_per_ip, 100, defaults.member.max_pending_orders_per_ip);
  out.member.max_quantity_per_product_per_order = normalizeRiskLimit(
    out.member.max_quantity_per_product_per_order,
    100000,
    defaults.member.max_quantity_per_product_per_order,
  );
  out.member.rate_limit = normalizeRateLimit(out.member.rate_limit, defaults.member.rate_limit);

  const cleanIps: string[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(out.common.ip_blacklist) ? out.common.ip_blacklist : []) {
    const entry = String(raw ?? '').trim();
    if (!entry || !isValidIpOrCidr(entry) || seen.has(entry)) continue;
    seen.add(entry);
    cleanIps.push(entry);
  }
  out.common.ip_blacklist = cleanIps;
  return out;
}

function overlayRateLimit(base: OrderRateLimitConfig, src: Record<string, unknown>): OrderRateLimitConfig {
  const out = { ...base };
  if (has(src, 'enabled')) out.enabled = parseBool(src.enabled, out.enabled);
  if (has(src, 'window_seconds')) out.window_seconds = intOr(src.window_seconds, out.window_seconds);
  if (has(src, 'max_requests')) out.max_requests = intOr(src.max_requests, out.max_requests);
  if (has(src, 'block_seconds')) out.block_seconds = intOr(src.block_seconds, out.block_seconds);
  return out;
}

function overlayNestedConfig(fallback: OrderRiskControlConfig, src: Record<string, unknown>): OrderRiskControlConfig {
  const out = cloneConfig(fallback);
  if (has(src, 'enabled')) out.enabled = parseBool(src.enabled, out.enabled);
  if (isObj(src.common)) {
    const common = src.common;
    if (Array.isArray(common.ip_blacklist)) out.common.ip_blacklist = common.ip_blacklist.map((x: unknown) => String(x ?? ''));
    else if (common.ip_blacklist === null) out.common.ip_blacklist = [];
  }
  if (isObj(src.guest)) {
    const g = src.guest;
    if (has(g, 'enabled')) out.guest.enabled = parseBool(g.enabled, out.guest.enabled);
    if (has(g, 'max_pending_orders_per_ip')) out.guest.max_pending_orders_per_ip = intOr(g.max_pending_orders_per_ip, out.guest.max_pending_orders_per_ip);
    if (has(g, 'max_quantity_per_product_per_order')) {
      out.guest.max_quantity_per_product_per_order = intOr(g.max_quantity_per_product_per_order, out.guest.max_quantity_per_product_per_order);
    }
    if (has(g, 'max_pending_quantity_per_ip_product')) {
      out.guest.max_pending_quantity_per_ip_product = intOr(g.max_pending_quantity_per_ip_product, out.guest.max_pending_quantity_per_ip_product);
    }
    if (has(g, 'payment_expire_minutes')) out.guest.payment_expire_minutes = intOr(g.payment_expire_minutes, out.guest.payment_expire_minutes);
    if (isObj(g.rate_limit)) out.guest.rate_limit = overlayRateLimit(out.guest.rate_limit, g.rate_limit);
  }
  if (isObj(src.member)) {
    const m = src.member;
    if (has(m, 'enabled')) out.member.enabled = parseBool(m.enabled, out.member.enabled);
    if (has(m, 'max_pending_orders_per_user')) {
      out.member.max_pending_orders_per_user = intOr(m.max_pending_orders_per_user, out.member.max_pending_orders_per_user);
    }
    if (has(m, 'max_pending_orders_per_ip')) out.member.max_pending_orders_per_ip = intOr(m.max_pending_orders_per_ip, out.member.max_pending_orders_per_ip);
    if (has(m, 'max_quantity_per_product_per_order')) {
      out.member.max_quantity_per_product_per_order = intOr(m.max_quantity_per_product_per_order, out.member.max_quantity_per_product_per_order);
    }
    if (isObj(m.rate_limit)) out.member.rate_limit = overlayRateLimit(out.member.rate_limit, m.rate_limit);
  }
  return normalizeOrderRiskControlConfig(out);
}

export function decodeOrderRiskControlConfig(raw: unknown, fallback: OrderRiskControlConfig): OrderRiskControlConfig {
  if (!isObj(raw)) return normalizeOrderRiskControlConfig(fallback);
  if ('guest' in raw) return overlayNestedConfig(fallback, raw);

  const out = cloneConfig(fallback);
  out.guest.max_pending_orders_per_ip = 5;
  out.member.max_pending_orders_per_user = 3;
  out.member.max_pending_orders_per_ip = 5;
  out.guest.max_quantity_per_product_per_order = 0;
  out.guest.max_pending_quantity_per_ip_product = 0;
  out.guest.payment_expire_minutes = 0;
  out.member.max_quantity_per_product_per_order = 0;
  const legacyRateLimit: OrderRateLimitConfig = { enabled: false, window_seconds: 60, max_requests: 5, block_seconds: 120 };
  out.guest.rate_limit = { ...legacyRateLimit };
  out.member.rate_limit = { ...legacyRateLimit };
  if (has(raw, 'enabled')) out.enabled = parseBool(raw.enabled, out.enabled);
  if (has(raw, 'max_pending_orders_per_user')) out.member.max_pending_orders_per_user = intOr(raw.max_pending_orders_per_user, out.member.max_pending_orders_per_user);
  if (has(raw, 'max_pending_orders_per_ip')) {
    const value = intOr(raw.max_pending_orders_per_ip, 0);
    out.guest.max_pending_orders_per_ip = value;
    out.member.max_pending_orders_per_ip = value;
  }
  if (isObj(raw.order_rate_limit)) {
    const rl = raw.order_rate_limit;
    if (has(rl, 'enabled')) legacyRateLimit.enabled = parseBool(rl.enabled, legacyRateLimit.enabled);
    if (has(rl, 'window_seconds')) legacyRateLimit.window_seconds = intOr(rl.window_seconds, legacyRateLimit.window_seconds);
    if (has(rl, 'max_requests')) legacyRateLimit.max_requests = intOr(rl.max_requests, legacyRateLimit.max_requests);
    if (has(rl, 'block_seconds')) legacyRateLimit.block_seconds = intOr(rl.block_seconds, legacyRateLimit.block_seconds);
    out.guest.rate_limit = { ...legacyRateLimit };
    out.member.rate_limit = { ...legacyRateLimit };
  }
  if (Array.isArray(raw.ip_blacklist)) out.common.ip_blacklist = raw.ip_blacklist.map((x: unknown) => String(x ?? ''));
  return normalizeOrderRiskControlConfig(out);
}

export async function getOrderRiskControlConfig(db: Db): Promise<OrderRiskControlConfig> {
  const fallback = defaultOrderRiskControlConfig();
  const raw = await getSetting(db, SETTING_KEYS.orderRiskControlConfig);
  if (raw === null) return normalizeOrderRiskControlConfig(fallback);
  return decodeOrderRiskControlConfig(raw, fallback);
}

// ---------- IP parsing ----------

interface ParsedIp {
  family: 4 | 6;
  bytes: number[];
  text: string;
}

function parseIpv4(input: string): number[] | null {
  const parts = input.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseIpv6(input: string): number[] | null {
  if (!input.includes(':')) return null;
  let text = input;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColon = text.indexOf('::');
  if (doubleColon !== -1 && text.indexOf('::', doubleColon + 1) !== -1) return null;
  let head: string[];
  let tailGroups: string[];
  if (doubleColon !== -1) {
    const left = text.slice(0, doubleColon);
    const right = text.slice(doubleColon + 2);
    head = left ? left.split(':') : [];
    tailGroups = right ? right.split(':') : [];
    if (head.some((g) => g === '') || tailGroups.some((g) => g === '')) return null;
    if (head.length + tailGroups.length > 7) return null;
  } else {
    head = text.split(':');
    if (head.length !== 8) return null;
    if (head.some((g) => g === '')) return null;
    tailGroups = [];
  }
  const groups: number[] = [];
  for (const g of head) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    groups.push(parseInt(g, 16));
  }
  if (doubleColon !== -1) {
    const zeros = 8 - head.length - tailGroups.length;
    for (let i = 0; i < zeros; i++) groups.push(0);
    for (const g of tailGroups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
  }
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) bytes.push((g >> 8) & 0xff, g & 0xff);
  return bytes;
}

function isV4Mapped(bytes: number[]): boolean {
  if (bytes.length !== 16) return false;
  for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

function formatIpv6(bytes: number[]): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1]);
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen++;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) return groups.map((g) => g.toString(16)).join(':');
  const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
  const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(':');
  return `${left}::${right}`;
}

function parseIp(raw: string): ParsedIp | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const v4 = parseIpv4(text);
  if (v4) return { family: 4, bytes: v4, text: v4.join('.') };
  const bytes = parseIpv6(text);
  if (!bytes) return null;
  if (isV4Mapped(bytes)) {
    const mapped = bytes.slice(12);
    return { family: 4, bytes: mapped, text: mapped.join('.') };
  }
  return { family: 6, bytes, text: formatIpv6(bytes) };
}

export function normalizeRiskIp(raw: string): string {
  const ip = parseIp(raw);
  if (!ip) return '';
  if (ip.family === 4) return ip.text;
  const prefix = ip.bytes.slice(0, 8).concat([0, 0, 0, 0, 0, 0, 0, 0]);
  return `${formatIpv6(prefix)}/64`;
}

export function isValidIpOrCidr(value: string): boolean {
  const text = String(value ?? '').trim();
  if (!text) return false;
  const slash = text.indexOf('/');
  if (slash === -1) return parseIp(text) !== null;
  if (text.indexOf('/', slash + 1) !== -1) return false;
  const addr = parseIp(text.slice(0, slash));
  if (!addr) return false;
  const maskText = text.slice(slash + 1);
  if (!/^(0|[1-9]\d{0,2})$/.test(maskText)) return false;
  const bits = Number(maskText);
  return addr.family === 4 ? bits >= 0 && bits <= 32 : bits >= 0 && bits <= 128;
}

function ipMatchesCidr(ip: ParsedIp, addr: ParsedIp, bits: number): boolean {
  if (ip.family !== addr.family) return false;
  const totalBits = ip.family === 4 ? 32 : 128;
  if (bits < 0 || bits > totalBits) return false;
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (ip.bytes[i] !== addr.bytes[i]) return false;
  }
  if (remBits > 0) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((ip.bytes[fullBytes] & mask) !== (addr.bytes[fullBytes] & mask)) return false;
  }
  return true;
}

export function isIpInBlacklist(clientIp: string, blacklist: string[]): boolean {
  const ip = parseIp(clientIp);
  if (!ip) return false;
  for (const raw of blacklist) {
    const entry = String(raw ?? '').trim();
    if (!entry) continue;
    const slash = entry.indexOf('/');
    if (slash !== -1) {
      const addr = parseIp(entry.slice(0, slash));
      const bits = Number(entry.slice(slash + 1));
      if (!addr || !Number.isInteger(bits)) continue;
      if (ipMatchesCidr(ip, addr, bits)) return true;
      continue;
    }
    const exact = parseIp(entry);
    if (exact && exact.family === ip.family && exact.text === ip.text) return true;
  }
  return false;
}

// ---------- Checks ----------

export interface RiskCheckItem {
  productId: number;
  quantity: number;
}

export interface RiskCheckInput {
  userId: number;
  clientIp: string;
  riskIp?: string;
  isGuest: boolean;
  skipIpCheck?: boolean;
  consumeRateLimit: boolean;
  items: RiskCheckItem[];
  cache?: Cache;
}

export interface RiskCheckResult {
  riskIp: string;
  paymentExpireMinutes: number;
  config: OrderRiskControlConfig;
}

function aggregateProductQuantities(items: RiskCheckItem[]): Map<number, number> {
  const result = new Map<number, number>();
  for (const item of items) {
    const productId = Number(item.productId) || 0;
    const quantity = Number(item.quantity) || 0;
    if (productId === 0 || quantity <= 0) continue;
    result.set(productId, (result.get(productId) || 0) + quantity);
  }
  return result;
}

function checkProductQuantityLimit(items: RiskCheckItem[], maximum: number): void {
  if (maximum <= 0) return;
  for (const quantity of aggregateProductQuantities(items).values()) {
    if (quantity > maximum) throw new ApiError(400, 'error.risk_product_quantity_limit');
  }
}

function guestPolicyRequiresIp(policy: OrderRiskGuestPolicy): boolean {
  return policy.max_pending_orders_per_ip > 0 || policy.max_pending_quantity_per_ip_product > 0 || policy.rate_limit.enabled;
}

interface RateLimitEntry {
  count: number;
  exp: number;
}

function rateLimitedError(retryAfter: number): ApiError {
  const err = new ApiError(429, 'error.risk_order_rate_limited');
  err.retryAfter = retryAfter > 0 ? Math.trunc(retryAfter) : 0;
  return err;
}

async function checkRateLimit(cache: Cache, key: string, config: OrderRateLimitConfig): Promise<void> {
  const now = Date.now();
  let entry = await cacheGetJson<RateLimitEntry>(cache, key);
  if (!entry || typeof entry.count !== 'number' || typeof entry.exp !== 'number' || entry.exp <= now) {
    entry = { count: 0, exp: now + config.window_seconds * 1000 };
  }
  entry.count += 1;
  if (entry.count === 1) entry.exp = now + config.window_seconds * 1000;
  if (config.max_requests > 0 && config.block_seconds > 0 && entry.count === config.max_requests + 1) {
    entry.exp = now + config.block_seconds * 1000;
  }
  const ttl = Math.max(0, Math.ceil((entry.exp - now) / 1000));
  await cacheSetJson(cache, key, entry, Math.max(1, ttl));
  if (entry.count > config.max_requests) throw rateLimitedError(ttl);
}

async function checkGuestOrder(input: RiskCheckInput, result: RiskCheckResult, policy: OrderRiskGuestPolicy): Promise<void> {
  if (!policy.enabled) return;
  result.paymentExpireMinutes = policy.payment_expire_minutes;
  if (!input.skipIpCheck && guestPolicyRequiresIp(policy) && !result.riskIp) {
    throw new ApiError(403, 'error.risk_client_ip_unavailable');
  }
  checkProductQuantityLimit(input.items, policy.max_quantity_per_product_per_order);
  if (input.consumeRateLimit && policy.rate_limit.enabled && input.cache) {
    if (!input.skipIpCheck && result.riskIp) {
      await checkRateLimit(input.cache, `dj:risk:order_rate:guest_ip:${result.riskIp}`, policy.rate_limit);
    }
  }
}

async function checkMemberOrder(input: RiskCheckInput, result: RiskCheckResult, policy: OrderRiskMemberPolicy): Promise<void> {
  if (!policy.enabled) return;
  if (!input.skipIpCheck && policy.max_pending_orders_per_ip > 0 && !result.riskIp) {
    throw new ApiError(403, 'error.risk_client_ip_unavailable');
  }
  checkProductQuantityLimit(input.items, policy.max_quantity_per_product_per_order);
  if (input.consumeRateLimit && policy.rate_limit.enabled && input.cache) {
    if (input.userId > 0) {
      await checkRateLimit(input.cache, `dj:risk:order_rate:user:${input.userId}`, policy.rate_limit);
    }
  }
}

export async function checkOrderAllowed(db: Db, input: RiskCheckInput): Promise<RiskCheckResult> {
  const clientIp = String(input.clientIp ?? '').trim();
  const result: RiskCheckResult = {
    riskIp: normalizeRiskIp(clientIp),
    paymentExpireMinutes: 0,
    config: defaultOrderRiskControlConfig(),
  };
  let cfg: OrderRiskControlConfig;
  try {
    cfg = await getOrderRiskControlConfig(db);
  } catch (err) {
    console.error('[orderrisk] load config failed', err);
    if (input.consumeRateLimit) throw err;
    return result;
  }
  result.config = cfg;
  if (!cfg.enabled) return result;
  if (!input.skipIpCheck && clientIp && cfg.common.ip_blacklist.length > 0 && isIpInBlacklist(clientIp, cfg.common.ip_blacklist)) {
    throw new ApiError(403, 'error.risk_ip_blacklisted');
  }
  if (input.isGuest) {
    await checkGuestOrder(input, result, cfg.guest);
  } else {
    await checkMemberOrder(input, result, cfg.member);
  }
  return result;
}

async function lockRiskKeys(tx: Tx, keys: string[]): Promise<void> {
  if (!keys.length) return;
  const hashes = new Set<string>();
  for (const raw of keys) {
    const key = String(raw ?? '').trim();
    if (!key) continue;
    hashes.add(await sha256Hex(key));
  }
  const sorted = Array.from(hashes).sort();
  const nowIso = new Date().toISOString();
  for (const hash of sorted) {
    await tx.run('INSERT INTO order_risk_lock_keys (key_hash, created_at) VALUES (?, ?) ON CONFLICT (key_hash) DO NOTHING', [hash, nowIso]);
  }
}

async function countPendingByUserId(tx: Tx, userId: number): Promise<number> {
  if (!userId) return 0;
  const row = await tx.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS cnt FROM orders WHERE deleted_at IS NULL AND user_id = ? AND status = 'pending_payment' AND parent_id IS NULL`,
    [userId],
  );
  return rowInt(row?.cnt);
}

async function countPendingGuestByRiskIp(tx: Tx, riskIp: string): Promise<number> {
  if (!riskIp) return 0;
  const row = await tx.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS cnt FROM orders WHERE deleted_at IS NULL AND risk_ip = ? AND user_id = 0 AND status = 'pending_payment' AND parent_id IS NULL`,
    [riskIp],
  );
  return rowInt(row?.cnt);
}

async function countPendingMemberByRiskIp(tx: Tx, riskIp: string): Promise<number> {
  if (!riskIp) return 0;
  const row = await tx.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS cnt FROM orders WHERE deleted_at IS NULL AND risk_ip = ? AND user_id > 0 AND status = 'pending_payment' AND parent_id IS NULL`,
    [riskIp],
  );
  return rowInt(row?.cnt);
}

async function sumPendingGuestQuantityByRiskIp(tx: Tx, riskIp: string, productIds: number[]): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (!riskIp || !productIds.length) return result;
  const placeholders = productIds.map(() => '?').join(',');
  const rows = await tx.all<Record<string, unknown>>(
    `SELECT oi.product_id AS product_id, COALESCE(SUM(oi.quantity), 0) AS quantity
     FROM order_items AS oi
     JOIN orders AS child ON child.id = oi.order_id AND child.deleted_at IS NULL
     JOIN orders AS parent ON parent.id = child.parent_id AND parent.deleted_at IS NULL
     WHERE oi.deleted_at IS NULL AND parent.risk_ip = ? AND parent.user_id = 0
       AND parent.status = 'pending_payment' AND child.status = 'pending_payment'
       AND oi.product_id IN (${placeholders})
     GROUP BY oi.product_id`,
    [riskIp, ...productIds],
  );
  for (const row of rows) result.set(rowInt(row.product_id), rowInt(row.quantity));
  return result;
}

async function checkGuestPendingOrder(tx: Tx, input: RiskCheckInput, riskIp: string, policy: OrderRiskGuestPolicy): Promise<void> {
  if (!policy.enabled || input.skipIpCheck) return;
  if (!guestPolicyRequiresIp(policy)) return;
  if (!riskIp) throw new ApiError(403, 'error.risk_client_ip_unavailable');
  await lockRiskKeys(tx, [`guest:ip:${riskIp}`]);
  if (policy.max_pending_orders_per_ip > 0) {
    const count = await countPendingGuestByRiskIp(tx, riskIp);
    if (count >= policy.max_pending_orders_per_ip) throw new ApiError(429, 'error.risk_too_many_pending_orders');
  }
  if (policy.max_pending_quantity_per_ip_product <= 0) return;
  const requested = aggregateProductQuantities(input.items);
  const productIds = Array.from(requested.keys()).sort((a, b) => a - b);
  const pending = await sumPendingGuestQuantityByRiskIp(tx, riskIp, productIds);
  for (const [productId, quantity] of requested) {
    if ((pending.get(productId) || 0) + quantity > policy.max_pending_quantity_per_ip_product) {
      throw new ApiError(429, 'error.risk_pending_product_quantity_limit');
    }
  }
}

async function checkMemberPendingOrder(tx: Tx, input: RiskCheckInput, riskIp: string, policy: OrderRiskMemberPolicy): Promise<void> {
  if (!policy.enabled) return;
  const keys: string[] = [];
  if (input.userId > 0 && policy.max_pending_orders_per_user > 0) keys.push(`member:user:${input.userId}`);
  if (!input.skipIpCheck && riskIp && policy.max_pending_orders_per_ip > 0) keys.push(`member:ip:${riskIp}`);
  if (keys.length) await lockRiskKeys(tx, keys);
  if (input.userId > 0 && policy.max_pending_orders_per_user > 0) {
    const count = await countPendingByUserId(tx, input.userId);
    if (count >= policy.max_pending_orders_per_user) throw new ApiError(429, 'error.risk_too_many_pending_orders');
  }
  if (!input.skipIpCheck && riskIp && policy.max_pending_orders_per_ip > 0) {
    const count = await countPendingMemberByRiskIp(tx, riskIp);
    if (count >= policy.max_pending_orders_per_ip) throw new ApiError(429, 'error.risk_too_many_pending_orders');
  }
}

export async function checkPendingOrderAllowed(tx: Tx, input: RiskCheckInput, prepared: RiskCheckResult): Promise<void> {
  const cfg = prepared.config;
  if (!cfg || !cfg.enabled) return;
  let riskIp = String(input.riskIp ?? '').trim();
  if (!riskIp) {
    riskIp = prepared.riskIp || normalizeRiskIp(input.clientIp);
  }
  if (input.isGuest) {
    await checkGuestPendingOrder(tx, input, riskIp, cfg.guest);
    return;
  }
  await checkMemberPendingOrder(tx, input, riskIp, cfg.member);
}
