import { rowInt, type Db } from '../../core/db';
import { ApiError, channelFail, channelOk, clientIp, q, readJson, type Ctx } from '../../core/http';
import { t } from '../../core/i18n';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import { getWalletConfig } from '../../core/settings';
import { ensureOrderCanceledIfExpired, ensureOrderRefundStatusSynced, getOrderById, getOrderByUserOrderNo, type OrderEntity } from '../order/service';
import {
  getChannelById,
  listActiveChannels,
  matchesChannelMemberLevel,
  matchesChannelPaymentType,
  matchesChannelRole,
  type PaymentChannel,
} from '../payment/channels';
import { createPayment, getPaymentById, type PaymentRow } from '../payment/service';
import { channelUserIdFromQuery, channelUserIdValue } from './catalog';
import { channelIdentityErrorResponse, provisionChannelUserID } from './identity';

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function identityFromChannelUserID(channelUserId: string) {
  return { channelUserId, username: '', firstName: '', lastName: '', avatarUrl: '' };
}

function readPayloadString(payload: Record<string, unknown> | null | undefined, keys: string[]): string {
  if (!payload || typeof payload !== 'object') return '';
  let cur: unknown = payload;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return '';
    cur = (cur as Record<string, unknown>)[key];
  }
  if (typeof cur === 'string') return cur;
  if (typeof cur === 'number' || typeof cur === 'bigint') return String(cur);
  return '';
}

function firstNonEmpty(values: string[]): string {
  for (const value of values) {
    if (value) return value;
  }
  return '';
}

function extractCryptoWalletInfo(
  providerType: string,
  interactionMode: string,
  payload: Record<string, unknown>,
): { address: string; chainAmount: string; chain: string; tokenId: string } {
  const empty = { address: '', chainAmount: '', chain: '', tokenId: '' };
  if (interactionMode.trim().toLowerCase() !== 'qr') return empty;
  switch (providerType.trim().toLowerCase()) {
    case 'bepusdt':
      return {
        address: firstNonEmpty([readPayloadString(payload, ['data', 'token']), readPayloadString(payload, ['raw', 'token'])]),
        chainAmount: firstNonEmpty([readPayloadString(payload, ['data', 'actual_amount']), readPayloadString(payload, ['raw', 'actual_amount'])]),
        chain: firstNonEmpty([readPayloadString(payload, ['data', 'chain']), readPayloadString(payload, ['raw', 'chain'])]),
        tokenId: firstNonEmpty([readPayloadString(payload, ['data', 'token_id']), readPayloadString(payload, ['raw', 'token_id'])]),
      };
    case 'epusdt':
      return {
        address: firstNonEmpty([readPayloadString(payload, ['data', 'receive_address']), readPayloadString(payload, ['raw', 'receive_address'])]),
        chainAmount: firstNonEmpty([readPayloadString(payload, ['data', 'actual_amount']), readPayloadString(payload, ['raw', 'actual_amount'])]),
        chain: '',
        tokenId: '',
      };
    case 'dujiaopay':
      return {
        address: firstNonEmpty([
          readPayloadString(payload, ['pay_address']),
          readPayloadString(payload, ['data', 'pay_address']),
          readPayloadString(payload, ['raw', 'pay_address']),
        ]),
        chainAmount: firstNonEmpty([
          readPayloadString(payload, ['payable_amount']),
          readPayloadString(payload, ['data', 'payable_amount']),
          readPayloadString(payload, ['raw', 'payable_amount']),
        ]),
        chain: firstNonEmpty([
          readPayloadString(payload, ['chain']),
          readPayloadString(payload, ['data', 'chain']),
          readPayloadString(payload, ['raw', 'chain']),
        ]),
        tokenId: firstNonEmpty([
          readPayloadString(payload, ['token_id']),
          readPayloadString(payload, ['data', 'token_id']),
          readPayloadString(payload, ['raw', 'token_id']),
        ]),
      };
    default:
      return empty;
  }
}

function channelOrderPaidAmount(order: OrderEntity): string {
  return formatMoney(parseMoney(order.wallet_paid_amount) + parseMoney(order.online_paid_amount));
}

export function buildChannelPaymentResponse(order: OrderEntity | null, payment: PaymentRow): Record<string, unknown> {
  const resp: Record<string, unknown> = {
    payment_id: payment.id,
    order_id: payment.order_id,
    channel_id: payment.channel_id,
    status: payment.status,
    provider_type: payment.provider_type,
    channel_type: payment.channel_type,
    interaction_mode: payment.interaction_mode,
    amount: moneyStr(payment.amount),
    fee_rate: moneyStr(payment.fee_rate),
    fee_amount: moneyStr(payment.fee_amount),
    fee_policy: payment.fee_policy,
    currency: payment.currency,
    pay_url: payment.pay_url,
    qr_code: payment.qr_code,
    paid_at: payment.paid_at,
    expires_at: payment.expired_at,
    callback_at: payment.callback_at,
    created_at: payment.created_at,
    updated_at: payment.updated_at,
  };
  const info = extractCryptoWalletInfo(payment.provider_type, payment.interaction_mode, payment.provider_payload);
  if (info.address) resp.wallet_address = info.address;
  if (info.chainAmount) resp.chain_amount = info.chainAmount;
  if (info.chain) resp.chain = info.chain;
  if (info.tokenId) resp.token_id = info.tokenId;
  if (order) {
    resp.order_no = order.order_no;
    resp.fee_currency = order.currency;
    resp.total_amount = moneyStr(order.total_amount);
    resp.wallet_paid_amount = moneyStr(order.wallet_paid_amount);
    resp.online_paid_amount = moneyStr(order.online_paid_amount);
    resp.paid_amount = channelOrderPaidAmount(order);
  }
  return resp;
}

async function loadUserForChannel(db: Db, userId: number): Promise<{ id: number; memberLevelId: number } | null> {
  const row = await db.get<Record<string, unknown>>('SELECT id, member_level_id FROM users WHERE id = ? AND deleted_at IS NULL', [userId]);
  if (!row) return null;
  return { id: rowInt(row.id), memberLevelId: rowInt(row.member_level_id) };
}

function computeProductChannelIntersection(products: Array<Record<string, unknown>>): number[] | null {
  let intersection: Set<number> | null = null;
  let hasRestriction = false;
  for (const product of products) {
    const raw = product.payment_channel_ids;
    let allowed: number[] = [];
    if (Array.isArray(raw)) {
      allowed = raw.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
    } else if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) allowed = parsed.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
      } catch {
        allowed = [];
      }
    }
    if (!allowed.length) continue;
    hasRestriction = true;
    const allowedSet = new Set(allowed);
    if (intersection === null) {
      intersection = allowedSet;
    } else {
      for (const id of Array.from(intersection)) {
        if (!allowedSet.has(id)) intersection.delete(id);
      }
    }
  }
  if (!hasRestriction) return null;
  return Array.from(intersection ?? []);
}

async function getAllowedChannelsForProducts(db: Db, productIds: number[], walletOnlyPayment: boolean): Promise<PaymentChannel[]> {
  if (walletOnlyPayment) return [];
  const channels = await listActiveChannels(db);
  if (!productIds.length) return channels;
  const placeholders = productIds.map(() => '?').join(',');
  const products = await db.all<Record<string, unknown>>(
    `SELECT id, payment_channel_ids FROM products WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
    productIds,
  );
  const allowed = computeProductChannelIntersection(products);
  if (allowed === null) return channels;
  const allowedSet = new Set(allowed);
  return channels.filter((ch) => allowedSet.has(ch.id));
}

function filterOrderEligibleChannels(channels: PaymentChannel[], order: OrderEntity): PaymentChannel[] {
  const user = order.user_id > 0 ? { id: order.user_id, memberLevelId: order.member_level_id ?? 0 } : null;
  return channels.filter(
    (channel) =>
      matchesChannelRole(channel, user) &&
      matchesChannelMemberLevel(channel, user) &&
      matchesChannelPaymentType(channel, 'order'),
  );
}

export async function channelGetPaymentChannels(c: Ctx): Promise<Response> {
  const contextParam = q(c, 'context').trim();
  const orderNo = q(c, 'order_no').trim();
  const walletCfg = await getWalletConfig(c.db);
  let channels: PaymentChannel[];

  if (contextParam === 'recharge') {
    channels = (await listActiveChannels(c.db)).slice(0, 200);
    if (walletCfg.wallet_recharge_channel_ids.length) {
      const allowedSet = new Set(walletCfg.wallet_recharge_channel_ids);
      channels = channels.filter((ch) => allowedSet.has(ch.id));
    }
    const channelUserID = channelUserIdFromQuery(c);
    if (channelUserID) {
      try {
        const userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
        const user = await loadUserForChannel(c.db, userId);
        if (user) {
          channels = channels.filter(
            (channel) =>
              matchesChannelRole(channel, user) &&
              matchesChannelMemberLevel(channel, user) &&
              matchesChannelPaymentType(channel, 'wallet'),
          );
        }
      } catch (err) {
        console.warn('[channel] payment channels resolve user failed', channelUserID, err);
      }
    }
  } else if (orderNo) {
    const channelUserID = channelUserIdFromQuery(c);
    if (!channelUserID) {
      channels = (await listActiveChannels(c.db)).slice(0, 50);
    } else {
      let resolved: PaymentChannel[] | null = null;
      try {
        const userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
        const order = await getOrderByUserOrderNo(c.db, orderNo, userId);
        const allItems = [...order.items, ...order.children.flatMap((child) => child.items)];
        const productIds = Array.from(new Set(allItems.map((item) => item.product_id).filter((id) => id > 0)));
        const allowed = await getAllowedChannelsForProducts(c.db, productIds, walletCfg.wallet_only_payment);
        resolved = filterOrderEligibleChannels(allowed, order).slice(0, 200);
      } catch (err) {
        console.warn('[channel] payment channels order filter failed', orderNo, err);
        resolved = null;
      }
      channels = resolved ?? (await listActiveChannels(c.db)).slice(0, 50);
    }
  } else {
    channels = (await listActiveChannels(c.db)).slice(0, 50);
  }

  const items = channels
    .filter((ch) => ch.provider_type !== 'balance' && ch.provider_type !== 'wallet')
    .map((ch) => ({
      id: ch.id,
      name: ch.name,
      provider_type: ch.provider_type,
      channel_type: ch.channel_type,
      interaction_mode: ch.interaction_mode,
      fee_rate: moneyStr(ch.fee_rate),
      fixed_fee: moneyStr(ch.fixed_fee),
    }));

  const resp: Record<string, unknown> = { items };
  if (walletCfg.wallet_only_payment) resp.wallet_only_payment = true;
  return channelOk(c, resp);
}

async function findChannelOrderByUser(db: Db, orderId: number, userId: number): Promise<OrderEntity | null> {
  const order = await getOrderById(db, orderId);
  if (!order) return null;
  if (order.user_id !== userId || order.parent_id !== null) return null;
  await ensureOrderCanceledIfExpired(db, order);
  await ensureOrderRefundStatusSynced(db, order);
  return order;
}

async function findLatestPendingPayment(db: Db, orderId: number, nowIso: string): Promise<PaymentRow | null> {
  const row = await db.get<Record<string, unknown>>(
    `SELECT * FROM payments
     WHERE deleted_at IS NULL AND order_id = ?
       AND status IN ('initiated', 'pending')
       AND superseded_at IS NULL
       AND fee_policy IN ('none', 'merchant_absorbed', 'customer_surcharge')
       AND (expired_at IS NULL OR expired_at = '' OR expired_at > ?)
       AND ((pay_url IS NOT NULL AND pay_url <> '') OR (qr_code IS NOT NULL AND qr_code <> ''))
     ORDER BY id DESC LIMIT 1`,
    [orderId, nowIso],
  );
  if (!row) return null;
  return (await getPaymentById(db, rowInt(row.id))) ?? null;
}

export async function channelGetLatestPayment(c: Ctx): Promise<Response> {
  const orderIdRaw = q(c, 'order_id').trim();
  if (!orderIdRaw) {
    return channelFail(c, 400, 400, `OrderID: ${t(c.locale, 'validation.rule.required')}`, 'validation_error');
  }
  const orderId = Number(orderIdRaw);
  if (!Number.isFinite(orderId) || orderId <= 0 || !Number.isInteger(orderId)) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }

  const channelUserID = channelUserIdFromQuery(c);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }

  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }

  const order = await findChannelOrderByUser(c.db, orderId, userId);
  if (!order) {
    return channelFail(c, 404, 404, t(c.locale, 'error.order_not_found'), 'order_not_found');
  }
  if (order.parent_id !== null) {
    return channelFail(c, 400, 400, t(c.locale, 'error.payment_invalid'), 'payment_invalid');
  }
  if (order.status !== 'pending_payment') {
    return channelFail(c, 400, 400, t(c.locale, 'error.order_status_invalid'), 'order_status_invalid');
  }
  if (order.expires_at && new Date(order.expires_at).getTime() <= Date.now()) {
    return channelFail(c, 400, 400, t(c.locale, 'error.order_status_invalid'), 'order_status_invalid');
  }

  const payment = await findLatestPendingPayment(c.db, order.id, new Date().toISOString());
  if (!payment) {
    return channelFail(c, 404, 404, t(c.locale, 'error.payment_not_found'), 'payment_not_found');
  }
  return channelOk(c, buildChannelPaymentResponse(order, payment));
}

const PAYMENT_CREATE_ERROR_RULES: Record<string, [number, number, string, string]> = {
  'error.payment_invalid': [400, 400, 'validation_error', 'error.payment_invalid'],
  'error.order_not_found': [404, 404, 'order_not_found', 'error.order_not_found'],
  'error.order_status_invalid': [400, 400, 'order_status_invalid', 'error.order_status_invalid'],
  'error.payment_channel_not_found': [404, 404, 'payment_method_unavailable', 'error.payment_channel_not_found'],
  'error.payment_channel_inactive': [400, 400, 'payment_method_unavailable', 'error.payment_channel_inactive'],
  'error.payment_provider_not_supported': [400, 400, 'payment_method_unavailable', 'error.payment_provider_not_supported'],
  'error.payment_channel_config_invalid': [400, 400, 'payment_method_unavailable', 'error.payment_channel_config_invalid'],
  'error.payment_gateway_request_failed': [400, 400, 'payment_create_failed', 'error.payment_gateway_request_failed'],
  'error.payment_gateway_response_invalid': [400, 400, 'payment_create_failed', 'error.payment_gateway_response_invalid'],
  'error.payment_currency_mismatch': [400, 400, 'payment_create_failed', 'error.payment_currency_mismatch'],
  'error.wallet_only_payment_required': [400, 400, 'wallet_only_payment_required', 'error.wallet_only_payment_required'],
};

function respondPaymentCreateError(c: Ctx, err: unknown): Response {
  if (err instanceof ApiError) {
    const rule = PAYMENT_CREATE_ERROR_RULES[err.message];
    if (rule) return channelFail(c, rule[0], rule[1], t(c.locale, rule[3]), rule[2]);
  }
  console.error('[channel] payment create error', err);
  return channelFail(c, 400, 400, t(c.locale, 'error.payment_create_failed'), 'payment_create_failed');
}

interface ChannelPaymentBody {
  channel_user_id?: unknown;
  telegram_user_id?: unknown;
  order_id?: unknown;
  channel_id?: unknown;
  use_balance?: unknown;
}

export async function channelCreatePayment(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  for (const key of ['channel_user_id', 'telegram_user_id'] as const) {
    const value = body[key];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
    }
  }
  if (body.order_id === undefined || body.order_id === null) {
    return channelFail(c, 400, 400, `OrderID: ${t(c.locale, 'validation.rule.required')}`, 'validation_error');
  }
  if (typeof body.order_id !== 'number' || !Number.isInteger(body.order_id) || body.order_id <= 0) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  const orderId = body.order_id;
  if (body.channel_id !== undefined && body.channel_id !== null) {
    if (typeof body.channel_id !== 'number' || !Number.isInteger(body.channel_id) || body.channel_id < 0) {
      return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
    }
  }
  const channelId = typeof body.channel_id === 'number' ? body.channel_id : 0;
  if (body.use_balance !== undefined && body.use_balance !== null && typeof body.use_balance !== 'boolean') {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  const useBalance = body.use_balance === true;

  const channelUserID = channelUserIdValue(body.channel_user_id, body.telegram_user_id);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }

  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }

  const order = await findChannelOrderByUser(c.db, orderId, userId);
  if (!order) {
    return channelFail(c, 404, 404, t(c.locale, 'error.order_not_found'), 'order_not_found');
  }

  let result: Awaited<ReturnType<typeof createPayment>>;
  try {
    result = await createPayment(
      c.db,
      c.env,
      {
        orderId,
        channelId,
        useBalance,
        clientIp: clientIp(c),
        isGuest: false,
        userId,
        requestScheme: c.url.protocol.replace(':', ''),
      },
      c,
    );
  } catch (err) {
    return respondPaymentCreateError(c, err);
  }

  const resp: Record<string, unknown> = {
    order_paid: result.orderPaid,
    wallet_paid_amount: moneyStr(result.walletPaidAmount),
    online_pay_amount: moneyStr(result.onlinePayAmount),
  };
  if (result.payment) {
    Object.assign(resp, buildChannelPaymentResponse(null, result.payment));
    const channel = result.payment.channel_id ? await getChannelById(c.db, result.payment.channel_id) : null;
    if (channel) resp.channel_name = channel.name;
  }
  resp.fee_currency = order.currency;
  return channelOk(c, resp);
}

export async function channelGetPaymentDetail(c: Ctx): Promise<Response> {
  const paymentIdRaw = str(c.params.id);
  const paymentId = Number(paymentIdRaw);
  if (!paymentIdRaw || !Number.isFinite(paymentId) || paymentId <= 0 || !Number.isInteger(paymentId)) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }

  const channelUserID = channelUserIdFromQuery(c);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }

  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }

  const payment = await getPaymentById(c.db, paymentId);
  if (!payment) {
    return channelFail(c, 404, 404, t(c.locale, 'error.payment_not_found'), 'payment_not_found');
  }

  const order = await findChannelOrderByUser(c.db, payment.order_id, userId);
  if (!order) {
    return channelFail(c, 404, 404, t(c.locale, 'error.payment_not_found'), 'payment_not_found');
  }

  return channelOk(c, buildChannelPaymentResponse(order, payment));
}
