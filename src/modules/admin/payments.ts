import { rowBool, rowInt, rowJson, rowString, rowTime } from '../../core/db';
import {
  ApiError,
  badRequest,
  buildPagination,
  fail,
  ok,
  okPage,
  pageParams,
  q,
  readJson,
  type Ctx,
} from '../../core/http';
import { t } from '../../core/i18n';
import { formatMoney, parseMoney } from '../../core/money';
import { getCheckoutConfig, getSetting, setSetting, SETTING_KEYS } from '../../core/settings';
import { mapChannel, type PaymentChannel } from '../payment/channels';
import { testWechatPayPublicKey, validateGatewayConfig } from '../payment/gateway';
import {
  getPaymentById,
  manualConfirmPayment,
  mapPayment,
  redactAdminPayment,
  type PaymentRow,
} from '../payment/service';

const REDACTED_CONFIG_VALUE = '••••••••';
const SENSITIVE_CONFIG_KEYS = new Set([
  'api_secret',
  'api_v3_key',
  'auth_token',
  'client_secret',
  'merchant_key',
  'merchant_private_key',
  'merchant_token',
  'notify_secret',
  'private_key',
  'secret_key',
  'webhook_secret',
]);
const AMOUNT_OVERFLOW_CENTS = 100000000000000000000n;

function isSensitiveConfigKey(key: string): boolean {
  return SENSITIVE_CONFIG_KEYS.has(key.trim().toLowerCase());
}

function asConfigString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function redactChannelConfig(config: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!config || typeof config !== 'object') return out;
  for (const [key, value] of Object.entries(config)) {
    if (isSensitiveConfigKey(key)) {
      if (asConfigString(value).trim() !== '') out[key] = REDACTED_CONFIG_VALUE;
      continue;
    }
    out[key] = value;
  }
  return out;
}

function mergeChannelConfig(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const explicitlyCleared = new Set<string>();
  for (const [key, value] of Object.entries(incoming)) {
    if (isSensitiveConfigKey(key)) {
      if (value === null || value === undefined) {
        explicitlyCleared.add(key);
        continue;
      }
      const trimmed = asConfigString(value).trim();
      if (trimmed === '' || trimmed === REDACTED_CONFIG_VALUE) {
        if (existing && Object.prototype.hasOwnProperty.call(existing, key)) merged[key] = existing[key];
        continue;
      }
    }
    merged[key] = value;
  }
  if (existing) {
    for (const [key, value] of Object.entries(existing)) {
      if (!isSensitiveConfigKey(key)) continue;
      if (explicitlyCleared.has(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(merged, key)) merged[key] = value;
    }
  }
  return merged;
}

function channelResp(row: Record<string, unknown>): Record<string, unknown> {
  const ch = mapChannel(row);
  return {
    id: ch.id,
    name: ch.name,
    icon: ch.icon,
    provider_type: ch.provider_type,
    channel_type: ch.channel_type,
    interaction_mode: ch.interaction_mode,
    fee_rate: ch.fee_rate,
    fixed_fee: ch.fixed_fee,
    min_amount: ch.min_amount,
    max_amount: ch.max_amount,
    hide_amount_out_range: ch.hide_amount_out_range,
    payment_roles: ch.payment_roles,
    member_levels: ch.member_levels,
    payment_types: ch.payment_types,
    config_json: redactChannelConfig(ch.config_json),
    is_active: ch.is_active,
    sort_order: ch.sort_order,
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function checkoutEligible(channel: PaymentChannel | null): boolean {
  if (!channel || !channel.is_active) return false;
  return channel.payment_types.length === 0 || channel.payment_types.includes('order');
}

function parseChannelIdParam(c: Ctx): number {
  const raw = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(raw)) throw new ApiError(400, 'error.payment_channel_invalid');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(400, 'error.payment_channel_invalid');
  return id;
}

function parseOptionalMoney(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) throw badRequest('error.bad_request');
    if (/[eE]/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n)) throw badRequest('error.bad_request');
      return formatMoney(parseMoney(n));
    }
    return formatMoney(parseMoney(s));
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw badRequest('error.bad_request');
    return formatMoney(parseMoney(value));
  }
  throw badRequest('error.bad_request');
}

function parseStringArray(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest('error.bad_request');
  for (const item of value) {
    if (typeof item !== 'string') throw badRequest('error.bad_request');
  }
  return value as string[];
}

function parseNumberArray(value: unknown): number[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest('error.bad_request');
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || !Number.isSafeInteger(item)) {
      throw badRequest('error.bad_request');
    }
    if (item > 0) out.push(item);
  }
  return out;
}

function parseOptionalBoolField(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw badRequest('error.bad_request');
  return value;
}

function parseOptionalIntField(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
    throw badRequest('error.bad_request');
  }
  return value;
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function parseConfigObject(value: unknown): Record<string, unknown> {
  if (!isObj(value)) return {};
  return value as Record<string, unknown>;
}

async function validateChannel(channel: PaymentChannel): Promise<void> {
  const feeRate = parseMoney(channel.fee_rate);
  if (feeRate < 0n || feeRate > 10000n) throw new ApiError(400, 'error.payment_channel_config_invalid');
  const fixedFee = parseMoney(channel.fixed_fee);
  if (fixedFee < 0n || fixedFee >= 1000000n) throw new ApiError(400, 'error.payment_channel_config_invalid');
  const minAmount = parseMoney(channel.min_amount);
  const maxAmount = parseMoney(channel.max_amount);
  if (
    minAmount < 0n ||
    minAmount >= AMOUNT_OVERFLOW_CENTS ||
    maxAmount < 0n ||
    maxAmount >= AMOUNT_OVERFLOW_CENTS
  ) {
    throw new ApiError(400, 'error.payment_channel_config_invalid');
  }
  if (maxAmount > 0n && minAmount > maxAmount) throw new ApiError(400, 'error.payment_channel_config_invalid');

  const providerType = channel.provider_type.trim().toLowerCase();
  const channelType = channel.channel_type.trim().toLowerCase();
  if (!providerType) throw new ApiError(400, 'error.payment_channel_config_invalid');
  if (providerType === 'wallet') return;

  if (providerType !== 'official') {
    const mode = channel.interaction_mode.trim().toLowerCase();
    if (mode !== 'qr' && mode !== 'redirect') throw new ApiError(400, 'error.payment_channel_config_invalid');
    if (providerType === 'bepusdt' && mode === 'qr') {
      const orderMode = String(channel.config_json?.order_mode ?? '').trim().toLowerCase();
      if (orderMode === 'cashier') throw new ApiError(400, 'error.payment_channel_config_invalid');
    }
  }

  const validateParam = providerType === 'official' ? channel.interaction_mode.trim().toLowerCase() : channelType;
  try {
    await validateGatewayConfig(providerType, channelType, channel.config_json, validateParam);
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.message === 'error.payment_provider_not_supported') {
        throw new ApiError(400, 'error.payment_provider_not_supported');
      }
      if (err.message === 'error.payment_channel_config_invalid') {
        throw new ApiError(400, 'error.payment_channel_config_invalid');
      }
    }
    throw new ApiError(400, 'error.payment_channel_invalid');
  }
}

export async function adminListPaymentChannels(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const providerType = q(c, 'provider_type').trim();
  if (providerType) {
    where.push('provider_type = ?');
    params.push(providerType);
  }
  const channelType = q(c, 'channel_type').trim();
  if (channelType) {
    where.push('channel_type = ?');
    params.push(channelType);
  }
  const activeOnlyRaw = q(c, 'active_only').trim();
  if (activeOnlyRaw !== '') {
    const lower = activeOnlyRaw.toLowerCase();
    if (['1', 't', 'true'].includes(lower)) {
      where.push('is_active = TRUE');
    } else if (!['0', 'f', 'false'].includes(lower)) {
      throw badRequest('error.bad_request');
    }
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM payment_channels WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM payment_channels WHERE ${whereSql} ORDER BY sort_order DESC, id ASC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(channelResp), buildPagination(page, pageSize, total));
}

export async function adminGetPaymentChannel(c: Ctx): Promise<Response> {
  const id = parseChannelIdParam(c);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.payment_channel_not_found');
  return ok(c, channelResp(row));
}

export async function adminTestWechatPayPublicKey(c: Ctx): Promise<Response> {
  const id = parseChannelIdParam(c);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.payment_channel_not_found');
  const ch = mapChannel(row);
  if (ch.provider_type.trim().toLowerCase() !== 'official' || ch.channel_type.trim().toLowerCase() !== 'wechat') {
    throw new ApiError(400, 'error.wechatpay_key_test_unsupported');
  }
  try {
    const result = await testWechatPayPublicKey(ch.config_json);
    return ok(c, result);
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.message === 'error.wechatpay_key_test_config_invalid') throw err;
      if (err.message === 'error.wechatpay_key_test_request_failed') throw err;
      if (err.message === 'error.wechatpay_key_test_response_invalid') throw err;
      if (err.message === 'error.wechatpay_key_test_unsupported') throw err;
    }
    throw new ApiError(500, 'error.wechatpay_key_test_failed');
  }
}

export async function adminCreatePaymentChannel(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') throw badRequest('error.bad_request');
  if (body.provider_type !== undefined && body.provider_type !== null && typeof body.provider_type !== 'string') throw badRequest('error.bad_request');
  if (body.channel_type !== undefined && body.channel_type !== null && typeof body.channel_type !== 'string') throw badRequest('error.bad_request');
  if (body.interaction_mode !== undefined && body.interaction_mode !== null && typeof body.interaction_mode !== 'string') throw badRequest('error.bad_request');
  if (body.icon !== undefined && body.icon !== null && typeof body.icon !== 'string') throw badRequest('error.bad_request');
  if (body.config_json !== undefined && body.config_json !== null && !isObj(body.config_json)) throw badRequest('error.bad_request');
  const name = String(body.name ?? '').trim();
  const providerType = String(body.provider_type ?? '').trim();
  const channelType = String(body.channel_type ?? '').trim();
  const interactionMode = String(body.interaction_mode ?? '').trim();
  if (!name || !providerType || !channelType || !interactionMode) throw badRequest('error.bad_request');
  const channel: PaymentChannel = {
    id: 0,
    name,
    icon: body.icon === undefined || body.icon === null ? '' : String(body.icon),
    provider_type: providerType,
    channel_type: channelType,
    interaction_mode: interactionMode,
    fee_rate: parseOptionalMoney(body.fee_rate, '0.00'),
    fixed_fee: parseOptionalMoney(body.fixed_fee, '0.00'),
    min_amount: parseOptionalMoney(body.min_amount, '0.00'),
    max_amount: parseOptionalMoney(body.max_amount, '0.00'),
    hide_amount_out_range: parseOptionalBoolField(body.hide_amount_out_range) ?? false,
    payment_roles: parseStringArray(body.payment_roles),
    member_levels: parseNumberArray(body.member_levels),
    payment_types: parseStringArray(body.payment_types),
    config_json: parseConfigObject(body.config_json),
    is_active: parseOptionalBoolField(body.is_active) ?? true,
    sort_order: parseOptionalIntField(body.sort_order) ?? 0,
  };
  await validateChannel(channel);
  const now = new Date().toISOString();
  const id = await c.db.nextId('payment_channels');
  await c.db.run(
    `INSERT INTO payment_channels (id, name, icon, provider_type, channel_type, interaction_mode, fee_rate, fixed_fee, min_amount,
      max_amount, hide_amount_out_range, payment_roles, member_levels, payment_types, config_json, is_active, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      channel.name,
      channel.icon,
      channel.provider_type,
      channel.channel_type,
      channel.interaction_mode,
      channel.fee_rate,
      channel.fixed_fee,
      channel.min_amount,
      channel.max_amount,
      channel.hide_amount_out_range,
      JSON.stringify(channel.payment_roles),
      JSON.stringify(channel.member_levels),
      JSON.stringify(channel.payment_types),
      JSON.stringify(channel.config_json),
      channel.is_active,
      channel.sort_order,
      now,
      now,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ?', [id]);
  return ok(c, channelResp(row!));
}

export async function adminUpdatePaymentChannel(c: Ctx): Promise<Response> {
  const id = parseChannelIdParam(c);
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.payment_channel_not_found');
  const body = await readJson<any>(c);
  if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') throw badRequest('error.bad_request');
  if (body.icon !== undefined && body.icon !== null && typeof body.icon !== 'string') throw badRequest('error.bad_request');
  if (body.provider_type !== undefined && body.provider_type !== null && typeof body.provider_type !== 'string') throw badRequest('error.bad_request');
  if (body.channel_type !== undefined && body.channel_type !== null && typeof body.channel_type !== 'string') throw badRequest('error.bad_request');
  if (body.interaction_mode !== undefined && body.interaction_mode !== null && typeof body.interaction_mode !== 'string') throw badRequest('error.bad_request');
  if (body.config_json !== undefined && body.config_json !== null && !isObj(body.config_json)) throw badRequest('error.bad_request');
  const channel = mapChannel(existing);
  if (typeof body.name === 'string' && body.name !== '') channel.name = body.name;
  if (body.icon !== undefined && body.icon !== null) channel.icon = String(body.icon);
  if (typeof body.provider_type === 'string' && body.provider_type !== '') channel.provider_type = body.provider_type;
  if (typeof body.channel_type === 'string' && body.channel_type !== '') channel.channel_type = body.channel_type;
  if (typeof body.interaction_mode === 'string' && body.interaction_mode !== '') channel.interaction_mode = body.interaction_mode;
  channel.fee_rate = parseOptionalMoney(body.fee_rate, channel.fee_rate);
  channel.fixed_fee = parseOptionalMoney(body.fixed_fee, channel.fixed_fee);
  channel.min_amount = parseOptionalMoney(body.min_amount, channel.min_amount);
  channel.max_amount = parseOptionalMoney(body.max_amount, channel.max_amount);
  if (body.payment_roles !== undefined && body.payment_roles !== null) channel.payment_roles = parseStringArray(body.payment_roles);
  if (body.member_levels !== undefined && body.member_levels !== null) channel.member_levels = parseNumberArray(body.member_levels);
  if (body.payment_types !== undefined && body.payment_types !== null) channel.payment_types = parseStringArray(body.payment_types);
  if (body.config_json !== undefined && body.config_json !== null) {
    channel.config_json = mergeChannelConfig(channel.config_json, body.config_json as Record<string, unknown>);
  }
  const isActiveField = parseOptionalBoolField(body.is_active);
  if (isActiveField !== undefined) channel.is_active = isActiveField;
  const hideRangeField = parseOptionalBoolField(body.hide_amount_out_range);
  if (hideRangeField !== undefined) channel.hide_amount_out_range = hideRangeField;
  const sortOrderField = parseOptionalIntField(body.sort_order);
  if (sortOrderField !== undefined) channel.sort_order = sortOrderField;

  await validateChannel(channel);
  const now = new Date().toISOString();
  await c.db.run(
    `UPDATE payment_channels SET name = ?, icon = ?, provider_type = ?, channel_type = ?, interaction_mode = ?, fee_rate = ?,
      fixed_fee = ?, min_amount = ?, max_amount = ?, hide_amount_out_range = ?, payment_roles = ?, member_levels = ?,
      payment_types = ?, config_json = ?, is_active = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
    [
      channel.name,
      channel.icon,
      channel.provider_type,
      channel.channel_type,
      channel.interaction_mode,
      channel.fee_rate,
      channel.fixed_fee,
      channel.min_amount,
      channel.max_amount,
      channel.hide_amount_out_range,
      JSON.stringify(channel.payment_roles),
      JSON.stringify(channel.member_levels),
      JSON.stringify(channel.payment_types),
      JSON.stringify(channel.config_json),
      channel.is_active,
      channel.sort_order,
      now,
      id,
    ],
  );
  if (!checkoutEligible(channel)) await clearCheckoutDefault(c, id);
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ?', [id]);
  return ok(c, channelResp(row!));
}

async function clearCheckoutDefault(c: Ctx, id: number): Promise<void> {
  const cfg = await getCheckoutConfig(c.db);
  if (cfg.default_payment_channel_id !== id) return;
  const current = (await getSetting(c.db, SETTING_KEYS.checkoutConfig)) ?? {};
  await setSetting(c.db, SETTING_KEYS.checkoutConfig, { ...current, default_payment_channel_id: 0 });
}

export async function adminDeletePaymentChannel(c: Ctx): Promise<Response> {
  const id = parseChannelIdParam(c);
  const now = new Date().toISOString();
  await c.db.run('UPDATE payment_channels SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [now, now, id]);
  await clearCheckoutDefault(c, id);
  return ok(c, { deleted: true });
}

export async function adminGetCheckoutDefault(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM payment_channels WHERE deleted_at IS NULL AND is_active = TRUE ORDER BY sort_order DESC, id ASC',
  );
  const cfg = await getCheckoutConfig(c.db);
  const options: Array<{ id: number; name: string }> = [];
  let selected = 0;
  for (const row of rows) {
    const ch = mapChannel(row);
    if (!checkoutEligible(ch)) continue;
    options.push({ id: ch.id, name: ch.name });
    if (ch.id === cfg.default_payment_channel_id) selected = ch.id;
  }
  return ok(c, { default_payment_channel_id: selected, channels: options });
}

export async function adminSetCheckoutDefault(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (body.default_payment_channel_id === undefined || body.default_payment_channel_id === null) {
    throw badRequest('error.bad_request');
  }
  const id = Number(body.default_payment_channel_id);
  if (!Number.isSafeInteger(id) || id < 0) throw badRequest('error.bad_request');
  if (id !== 0) {
    const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!row || !checkoutEligible(mapChannel(row))) throw new ApiError(400, 'error.payment_channel_invalid');
  }
  const current = (await getSetting(c.db, SETTING_KEYS.checkoutConfig)) ?? {};
  await setSetting(c.db, SETTING_KEYS.checkoutConfig, { ...current, default_payment_channel_id: id });
  return ok(c, { default_payment_channel_id: id });
}

// ---------- Payments ----------

function parseQueryUint(c: Ctx, key: string): number {
  const raw = q(c, key).trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) throw badRequest('error.bad_request');
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n === 0) throw badRequest('error.bad_request');
  return n;
}

function parseQueryTime(c: Ctx, key: string): string {
  const raw = q(c, key).trim();
  if (!raw) return '';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) {
    throw badRequest('error.bad_request');
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw badRequest('error.bad_request');
  return d.toISOString();
}

interface AdminPaymentFilter {
  page: number;
  pageSize: number;
  userId: number;
  orderId: number;
  channelId: number;
  providerType: string;
  channelType: string;
  status: string;
  createdFrom: string;
  createdTo: string;
}

function buildAdminPaymentFilter(c: Ctx, page: number, pageSize: number): AdminPaymentFilter {
  return {
    page,
    pageSize,
    userId: parseQueryUint(c, 'user_id'),
    orderId: parseQueryUint(c, 'order_id'),
    channelId: parseQueryUint(c, 'channel_id'),
    providerType: q(c, 'provider_type').trim(),
    channelType: q(c, 'channel_type').trim(),
    status: q(c, 'status').trim(),
    createdFrom: parseQueryTime(c, 'created_from'),
    createdTo: parseQueryTime(c, 'created_to'),
  };
}

function buildAdminPaymentWhere(filter: AdminPaymentFilter): { whereSql: string; params: unknown[] } {
  const where = ['p.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (filter.userId !== 0) {
    where.push('(o.user_id = ? OR wr.user_id = ?)');
    params.push(filter.userId, filter.userId);
  }
  if (filter.orderId !== 0) {
    where.push('p.order_id = ?');
    params.push(filter.orderId);
  }
  if (filter.channelId !== 0) {
    where.push('p.channel_id = ?');
    params.push(filter.channelId);
  }
  if (filter.providerType) {
    where.push('p.provider_type = ?');
    params.push(filter.providerType);
  }
  if (filter.channelType) {
    where.push('p.channel_type = ?');
    params.push(filter.channelType);
  }
  if (filter.status) {
    where.push('p.status = ?');
    params.push(filter.status);
  }
  if (filter.createdFrom) {
    where.push('p.created_at >= ?');
    params.push(filter.createdFrom);
  }
  if (filter.createdTo) {
    where.push('p.created_at <= ?');
    params.push(filter.createdTo);
  }
  return { whereSql: where.join(' AND '), params };
}

const ADMIN_PAYMENT_FROM = `FROM payments p
  LEFT JOIN orders o ON o.id = p.order_id AND o.deleted_at IS NULL
  LEFT JOIN payment_channels ch ON ch.id = p.channel_id
  LEFT JOIN wallet_recharge_orders wr ON wr.payment_id = p.id AND wr.deleted_at IS NULL`;

function paymentDisplayChannelType(p: PaymentRow): string {
  return String(p.provider_payload?.display_channel_type ?? '').trim();
}

function adminPaymentItem(row: Record<string, unknown>): Record<string, unknown> {
  const p = mapPayment(row);
  const displayChannelType = paymentDisplayChannelType(p);
  const rechargeNo = rowString(row.recharge_no).trim();
  const rechargeStatus = rowString(row.recharge_status).trim();
  const rechargeUserId = rowInt(row.recharge_user_id);
  const orderNo = rowString(row.order_no).trim();
  const item: Record<string, unknown> = {
    ...redactAdminPayment(p),
    channel_name: rowString(row.channel_name),
  };
  if (displayChannelType) item.display_channel_type = displayChannelType;
  if (orderNo) item.order_no = orderNo;
  if (rechargeNo) item.recharge_no = rechargeNo;
  if (rechargeStatus) item.recharge_status = rechargeStatus;
  if (rechargeUserId) item.recharge_user_id = rechargeUserId;
  return item;
}

export async function adminListPayments(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const filter = buildAdminPaymentFilter(c, page, pageSize);
  const { whereSql, params } = buildAdminPaymentWhere(filter);
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total ${ADMIN_PAYMENT_FROM} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT p.*, o.order_no AS order_no, ch.name AS channel_name, wr.recharge_no AS recharge_no,
      wr.status AS recharge_status, wr.user_id AS recharge_user_id
     ${ADMIN_PAYMENT_FROM}
     WHERE ${whereSql} ORDER BY p.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(adminPaymentItem), buildPagination(page, pageSize, total));
}

export async function adminGetPayment(c: Ctx): Promise<Response> {
  const raw = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(raw)) throw new ApiError(400, 'error.payment_invalid');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(400, 'error.payment_invalid');
  const row = await c.db.get<Record<string, unknown>>(
    `SELECT p.*, o.order_no AS order_no, ch.name AS channel_name, wr.recharge_no AS recharge_no,
      wr.status AS recharge_status, wr.user_id AS recharge_user_id
     ${ADMIN_PAYMENT_FROM}
     WHERE p.id = ? AND p.deleted_at IS NULL`,
    [id],
  );
  if (!row) throw new ApiError(404, 'error.payment_not_found');
  return ok(c, adminPaymentItem(row));
}

const ADMIN_MANUAL_CONFIRM_ERROR_RULES: Array<{ key: string; status: number }> = [
  { key: 'error.payment_invalid', status: 400 },
  { key: 'error.payment_not_found', status: 404 },
  { key: 'error.order_not_found', status: 404 },
  { key: 'error.order_status_invalid', status: 400 },
  { key: 'error.payment_amount_mismatch', status: 400 },
  { key: 'error.payment_currency_mismatch', status: 400 },
  { key: 'error.card_secret_insufficient', status: 400 },
  { key: 'error.manual_stock_insufficient', status: 400 },
  { key: 'error.payment_underpaid_credited', status: 400 },
  { key: 'error.payment_canceled_order_underpaid', status: 400 },
];

export async function adminManualConfirmPayment(c: Ctx): Promise<Response> {
  const rawOrderId = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(rawOrderId)) throw new ApiError(400, 'error.order_item_invalid');
  const orderId = Number(rawOrderId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new ApiError(400, 'error.order_item_invalid');
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('error.bad_request');
  if (typeof body.payment_id !== 'number' || !Number.isInteger(body.payment_id) || body.payment_id <= 0) {
    throw badRequest('error.bad_request');
  }
  const paymentId = body.payment_id;
  if (body.provider_ref !== undefined && body.provider_ref !== null && typeof body.provider_ref !== 'string') {
    throw badRequest('error.bad_request');
  }
  if (body.remark !== undefined && body.remark !== null && typeof body.remark !== 'string') {
    throw badRequest('error.bad_request');
  }
  const providerRef = (typeof body.provider_ref === 'string' ? body.provider_ref : '').trim();
  const remark = (typeof body.remark === 'string' ? body.remark : '').trim();
  if ([...providerRef].length > 255 || [...remark].length > 500) throw badRequest('error.bad_request');
  try {
    const payment = await manualConfirmPayment(
      c.db,
      {
        orderId,
        paymentId,
        adminId: c.admin?.adminId ?? 0,
        providerRef,
        remark,
      },
      c,
    );
    return ok(c, redactAdminPayment(payment));
  } catch (err) {
    if (err instanceof ApiError) {
      const rule = ADMIN_MANUAL_CONFIRM_ERROR_RULES.find((r) => r.key === err.message);
      if (rule) return fail(c, rule.status, t(c.locale, rule.key), 200);
    }
    return fail(c, 500, t(c.locale, 'error.payment_callback_failed'), 200);
  }
}

function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function formatLocalTimestamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export async function adminExportPayments(c: Ctx): Promise<Response> {
  const filter = buildAdminPaymentFilter(c, 1, 500);
  const { whereSql, params } = buildAdminPaymentWhere(filter);
  const header = [
    'id',
    'order_id',
    'recharge_no',
    'recharge_status',
    'recharge_user_id',
    'channel_id',
    'provider_type',
    'channel_type',
    'display_channel_type',
    'status',
    'amount',
    'currency',
    'created_at',
    'paid_at',
    'expired_at',
    'provider_ref',
  ];
  const lines: string[] = [header.join(',')];
  let page = 1;
  for (;;) {
    const rows = await c.db.all<Record<string, unknown>>(
      `SELECT p.*, wr.recharge_no AS recharge_no, wr.status AS recharge_status, wr.user_id AS recharge_user_id
       ${ADMIN_PAYMENT_FROM}
       WHERE ${whereSql} ORDER BY p.id DESC LIMIT ? OFFSET ?`,
      [...params, 500, (page - 1) * 500],
    );
    for (const row of rows) {
      const p = mapPayment(row);
      const rechargeNo = rowString(row.recharge_no).trim();
      const rechargeStatus = rowString(row.recharge_status).trim();
      const rechargeUserId = rowInt(row.recharge_user_id);
      lines.push(
        [
          String(p.id),
          String(p.order_id),
          rechargeNo,
          rechargeStatus,
          String(rechargeUserId),
          String(p.channel_id),
          p.provider_type,
          p.channel_type,
          paymentDisplayChannelType(p),
          p.status,
          p.amount,
          p.currency,
          p.created_at ?? '',
          p.paid_at ?? '',
          p.expired_at ?? '',
          p.provider_ref,
        ]
          .map((v) => csvEscape(String(v)))
          .join(','),
      );
    }
    if (rows.length < 500) break;
    page++;
  }
  const filename = `payments_${formatLocalTimestamp(new Date())}.csv`;
  return new Response(lines.join('\n') + '\n', {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}

export { rowJson };
