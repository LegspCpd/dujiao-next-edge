import { rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db, type Tx } from '../../core/db';
import { ApiError, type Ctx } from '../../core/http';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import { getOrderConfig, getPaymentFeeConfig, getSiteConfig, getWalletConfig } from '../../core/settings';
import { handleOrderPaid } from '../affiliate/service';
import { notifyBotOrderPaid, notifyBotWalletRechargeSucceeded } from '../botnotify/service';
import { enqueueDownstreamCallback } from '../downstreamcallback/service';
import { onOrderPaid, onRechargeCompleted } from '../memberlevel/service';
import { sendOrderStatusEmailForOrder } from '../order/email';
import {
  buildManualFulfillmentNotificationPayload,
  buildOrderNotificationPayload,
  buildWalletRechargeNotificationPayload,
  enqueueNotificationEvent,
  hasManualFulfillmentItems,
} from '../notification/service';
import { createProcurementForOrder } from '../procurement/service';
import { postOrderProfitInTx } from '../reseller/accounting';
import { resellerCfg } from '../reseller/common';
import { isResellerTenant, tenantFromCtx, type TenantContext } from '../reseller/tenant';
import {
  allowedChannelIdsForItems,
  attachOrderRelations,
  buildChildOrderNo,
  calculateParentStatus,
  fillItemsFromChildren,
  getOrderById,
  mapFulfillmentRow,
  mapOrderItemRow,
  mapOrderRow,
  ORDER_STATUS,
  type OrderEntity,
  type OrderItemRow,
} from '../order/service';
import {
  applyOrderWalletBalanceInTx,
  ensureWalletAccount,
  releaseOrderWalletBalanceInTx,
} from '../wallet/helpers';
import { getChannelById, mapChannel, matchesChannelMemberLevel, matchesChannelPaymentType, matchesChannelRole, type PaymentChannel } from './channels';
import {
  createGatewayPayment,
  decCmp,
  decDivRound,
  decIsPositive,
  decRound,
  decToFixed,
  decToString,
  normalizeClientIpStrict,
  parseDec,
  parseWebhook,
  pickFirstNonEmpty,
  queryGatewayPayment,
  queryPayerIP,
  requiresPayerIPCheck,
  validateGatewayConfig,
  verifySyncCallback,
  type GatewayCallbackResult,
  type GatewayCreateInput,
} from './gateway';

const PAYMENT_STATUS = {
  initiated: 'initiated',
  pending: 'pending',
  success: 'success',
  failed: 'failed',
  expired: 'expired',
} as const;

const FEE_POLICY = {
  none: 'none',
  customerSurcharge: 'customer_surcharge',
  merchantAbsorbed: 'merchant_absorbed',
  legacyCustomerSurcharge: 'legacy_customer_surcharge',
} as const;

const EXCEPTION = {
  superseded: 'superseded_payment_succeeded',
  duplicate: 'duplicate_payment_succeeded',
  closedOrder: 'closed_order_payment_succeeded',
  underpaid: 'underpaid_payment_succeeded',
  payerIpMismatch: 'payer_ip_mismatch_payment_succeeded',
} as const;

const AMOUNT_OVERFLOW_CENTS = 100000000000000000000n; // 1e18 currency units in cents

export interface PaymentRow {
  id: number;
  order_id: number;
  channel_id: number;
  provider_type: string;
  channel_type: string;
  interaction_mode: string;
  amount: string;
  fee_rate: string;
  fixed_fee: string;
  fee_amount: string;
  fee_policy: string;
  currency: string;
  status: string;
  exception_code: string;
  provider_ref: string;
  gateway_order_no: string;
  provider_payload: Record<string, unknown>;
  pay_url: string;
  qr_code: string;
  created_at: string | null;
  updated_at: string | null;
  paid_at: string | null;
  expired_at: string | null;
  superseded_at: string | null;
  superseded_by_payment_id: number | null;
  callback_at: string | null;
  channel_name?: string;
}

export function mapPayment(row: Record<string, unknown>): PaymentRow {
  return {
    id: rowInt(row.id),
    order_id: rowInt(row.order_id),
    channel_id: rowInt(row.channel_id),
    provider_type: rowString(row.provider_type),
    channel_type: rowString(row.channel_type),
    interaction_mode: rowString(row.interaction_mode),
    amount: moneyStr(row.amount),
    fee_rate: moneyStr(row.fee_rate),
    fixed_fee: moneyStr(row.fixed_fee),
    fee_amount: moneyStr(row.fee_amount),
    fee_policy: rowString(row.fee_policy) || 'none',
    currency: rowString(row.currency),
    status: rowString(row.status),
    exception_code: rowString(row.exception_code),
    provider_ref: rowString(row.provider_ref),
    gateway_order_no: rowString(row.gateway_order_no),
    provider_payload: rowJson<Record<string, unknown>>(row.provider_payload, {}),
    pay_url: rowString(row.pay_url),
    qr_code: rowString(row.qr_code),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
    paid_at: rowTime(row.paid_at),
    expired_at: rowTime(row.expired_at),
    superseded_at: rowTime(row.superseded_at),
    superseded_by_payment_id: rowIntOrNull(row.superseded_by_payment_id),
    callback_at: rowTime(row.callback_at),
    ...(row.channel_name !== undefined ? { channel_name: rowString(row.channel_name) } : {}),
  };
}

export function extractPayerIPCheck(payload: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload.payer_ip_check;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m.checked !== true) return null;
  return {
    checked: true,
    matched: m.matched === true,
    reason_code: String(m.reason_code ?? '').trim(),
    reason: String(m.reason ?? '').trim(),
    order_ip: String(m.order_ip ?? '').trim(),
    payer_ip: String(m.payer_ip ?? '').trim(),
    checked_at: String(m.checked_at ?? '').trim(),
  };
}

export function redactAdminPayment(p: PaymentRow): Record<string, unknown> {
  const payerIpCheck = extractPayerIPCheck(p.provider_payload);
  const displayChannelType = String(p.provider_payload?.display_channel_type ?? '').trim();
  return {
    id: p.id,
    order_id: p.order_id,
    channel_id: p.channel_id,
    provider_type: p.provider_type,
    channel_type: p.channel_type,
    interaction_mode: p.interaction_mode,
    amount: p.amount,
    fee_rate: p.fee_rate,
    fixed_fee: p.fixed_fee,
    fee_amount: p.fee_amount,
    fee_policy: p.fee_policy,
    currency: p.currency,
    status: p.status,
    ...(p.exception_code ? { exception_code: p.exception_code } : {}),
    provider_ref: p.provider_ref,
    gateway_order_no: p.gateway_order_no,
    pay_url: '',
    qr_code: '',
    created_at: p.created_at,
    updated_at: p.updated_at,
    paid_at: p.paid_at,
    expired_at: p.expired_at,
    ...(p.superseded_at ? { superseded_at: p.superseded_at } : {}),
    ...(p.superseded_by_payment_id !== null ? { superseded_by_payment_id: p.superseded_by_payment_id } : {}),
    callback_at: p.callback_at,
    ...(displayChannelType ? { display_channel_type: displayChannelType } : {}),
    ...(payerIpCheck ? { payer_ip_check: payerIpCheck } : {}),
  };
}

export async function getPaymentById(db: Db, id: number): Promise<PaymentRow | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM payments WHERE id = ? AND deleted_at IS NULL', [id]);
  return row ? mapPayment(row) : null;
}

async function getPaymentByIdTx(tx: Tx, id: number): Promise<PaymentRow | null> {
  const row = await tx.get<Record<string, unknown>>('SELECT * FROM payments WHERE id = ? AND deleted_at IS NULL', [id]);
  return row ? mapPayment(row) : null;
}

export async function getPaymentByGatewayOrderNo(db: Db, gatewayOrderNo: string): Promise<PaymentRow | null> {
  const trimmed = gatewayOrderNo.trim();
  if (!trimmed) return null;
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM payments WHERE gateway_order_no = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
    [trimmed],
  );
  return row ? mapPayment(row) : null;
}

export async function getLatestPaymentByProviderRef(db: Db, providerRef: string): Promise<PaymentRow | null> {
  const trimmed = providerRef.trim();
  if (!trimmed) return null;
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM payments WHERE provider_ref = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
    [trimmed],
  );
  return row ? mapPayment(row) : null;
}

export async function getLatestPaymentByOrder(db: Db, orderId: number): Promise<PaymentRow | null> {
  const row = await db.get<Record<string, unknown>>(
    `SELECT * FROM payments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
    [orderId],
  );
  return row ? mapPayment(row) : null;
}

export async function getLatestPendingByOrder(db: Db, orderId: number, nowIso: string): Promise<PaymentRow | null> {
  const row = await db.get<Record<string, unknown>>(
    `SELECT p.*, ch.name AS channel_name FROM payments p
     LEFT JOIN payment_channels ch ON ch.id = p.channel_id AND ch.deleted_at IS NULL
     WHERE p.deleted_at IS NULL AND p.order_id = ? AND p.status IN ('initiated', 'pending') AND p.superseded_at IS NULL
       AND p.fee_policy IN ('none', 'merchant_absorbed', 'customer_surcharge')
       AND (p.expired_at IS NULL OR p.expired_at > ?)
       AND ((p.pay_url IS NOT NULL AND p.pay_url <> '') OR (p.qr_code IS NOT NULL AND p.qr_code <> ''))
     ORDER BY p.id DESC LIMIT 1`,
    [orderId, nowIso],
  );
  return row ? mapPayment(row) : null;
}

export async function listPaymentsByOrderId(db: Db, orderId: number): Promise<PaymentRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM payments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id DESC',
    [orderId],
  );
  return rows.map(mapPayment);
}

function readPayloadString(payload: Record<string, unknown> | null | undefined, keys: string[]): string {
  if (!payload || typeof payload !== 'object') return '';
  let cur: unknown = payload;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return '';
    cur = (cur as Record<string, unknown>)[key];
  }
  if (typeof cur === 'string') return cur.trim();
  if (typeof cur === 'number' || typeof cur === 'bigint') return String(cur).trim();
  return '';
}

export function extractCryptoWalletInfo(
  providerType: string,
  interactionMode: string,
  payload: Record<string, unknown> | null | undefined,
): { address: string; chainAmount: string; chain: string; tokenId: string } {
  const empty = { address: '', chainAmount: '', chain: '', tokenId: '' };
  if (interactionMode.trim().toLowerCase() !== 'qr') return empty;
  switch (providerType.trim().toLowerCase()) {
    case 'bepusdt':
      return {
        address: readPayloadString(payload, ['data', 'token']),
        chainAmount: readPayloadString(payload, ['data', 'actual_amount']),
        chain: readPayloadString(payload, ['data', 'chain']),
        tokenId: readPayloadString(payload, ['data', 'token_id']),
      };
    case 'epusdt':
      return {
        address: readPayloadString(payload, ['data', 'receive_address']),
        chainAmount: readPayloadString(payload, ['data', 'actual_amount']),
        chain: '',
        tokenId: '',
      };
    case 'dujiaopay':
      return {
        address: pickFirstNonEmpty(readPayloadString(payload, ['pay_address']), readPayloadString(payload, ['data', 'pay_address'])),
        chainAmount: pickFirstNonEmpty(readPayloadString(payload, ['payable_amount']), readPayloadString(payload, ['data', 'payable_amount'])),
        chain: pickFirstNonEmpty(readPayloadString(payload, ['chain']), readPayloadString(payload, ['data', 'chain'])),
        tokenId: pickFirstNonEmpty(readPayloadString(payload, ['token_id']), readPayloadString(payload, ['data', 'token_id'])),
      };
    default:
      return empty;
  }
}

export function paymentPresenter(p: PaymentRow, orderNo = '', channelName = ''): Record<string, unknown> {
  const info = extractCryptoWalletInfo(p.provider_type, p.interaction_mode, p.provider_payload);
  const resp: Record<string, unknown> = {
    payment_id: p.id,
    order_no: orderNo,
    channel_id: p.channel_id,
    ...(channelName ? { channel_name: channelName } : {}),
    provider_type: p.provider_type,
    channel_type: p.channel_type,
    interaction_mode: p.interaction_mode,
    pay_url: p.pay_url,
    qr_code: p.qr_code,
    ...(info.address ? { wallet_address: info.address } : {}),
    ...(info.chainAmount ? { chain_amount: info.chainAmount } : {}),
    ...(info.chain ? { chain: info.chain } : {}),
    ...(info.tokenId ? { token_id: info.tokenId } : {}),
    expires_at: p.expired_at,
    payable_amount: p.amount,
    currency: p.currency,
    fee_amount: p.fee_amount,
    fee_policy: p.fee_policy,
  };
  return resp;
}

// ---------- Helpers ----------

function generateGatewayOrderNo(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const ts = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  let rand = '';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  for (let i = 0; i < 6; i++) rand += String(bytes[i] % 10);
  return `DJP${ts}${rand}`;
}

function generateRechargeNo(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const ts = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  let rand = '';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  for (let i = 0; i < 6; i++) rand += String(bytes[i] % 10);
  return `WR${ts}${rand}`;
}

function normalizeOrderAmount(amount: bigint): bigint {
  return amount < 0n ? 0n : amount;
}

function calculatePaymentAmounts(
  baseAmount: bigint,
  feeRate: bigint,
  fixedFee: bigint,
  customerFeeEnabled: boolean,
): { paymentAmount: bigint; feeAmount: bigint; feePolicy: string } {
  let feeAmount = fixedFee;
  if (feeRate > 0n) feeAmount += (baseAmount * feeRate + 5000n) / 10000n;
  if (feeAmount === 0n) return { paymentAmount: baseAmount, feeAmount: 0n, feePolicy: FEE_POLICY.none };
  if (customerFeeEnabled) return { paymentAmount: baseAmount + feeAmount, feeAmount, feePolicy: FEE_POLICY.customerSurcharge };
  return { paymentAmount: baseAmount, feeAmount, feePolicy: FEE_POLICY.merchantAbsorbed };
}

function shouldUseCNYPaymentCurrency(channel: PaymentChannel | null): boolean {
  if (!channel) return false;
  if (channel.provider_type.trim().toLowerCase() !== 'official') return false;
  const ct = channel.channel_type.trim().toLowerCase();
  return ct === 'wechat' || ct === 'alipay';
}

function validatePaymentCurrencyForChannel(currency: string, channel: PaymentChannel): void {
  const normalized = currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized)) throw new ApiError(400, 'error.payment_currency_mismatch');
  if (shouldUseCNYPaymentCurrency(channel) && normalized !== 'CNY') {
    throw new ApiError(400, 'error.payment_currency_mismatch');
  }
}

function validatePaymentAmountForChannel(amount: bigint, channel: PaymentChannel): void {
  if (amount >= AMOUNT_OVERFLOW_CENTS) throw new ApiError(400, 'error.payment_create_failed');
  const minAmount = parseMoney(channel.min_amount);
  const maxAmount = parseMoney(channel.max_amount);
  if (minAmount > 0n && amount < minAmount) throw new ApiError(400, 'error.payment_create_failed');
  if (maxAmount > 0n && amount > maxAmount) throw new ApiError(400, 'error.payment_create_failed');
}

function validateOrderChannelEligibility(channel: PaymentChannel, order: OrderEntity): void {
  const user = order.user_id > 0 ? { id: order.user_id, memberLevelId: order.member_level_id ?? 0 } : null;
  if (
    !matchesChannelRole(channel, user) ||
    !matchesChannelMemberLevel(channel, user) ||
    !matchesChannelPaymentType(channel, 'order')
  ) {
    throw new ApiError(400, 'error.payment_channel_not_allowed_for_product');
  }
}

function validateWalletChannelEligibility(channel: PaymentChannel, user: { id: number; memberLevelId: number } | null): void {
  if (!user || !user.id) throw new ApiError(400, 'error.payment_invalid');
  if (
    !matchesChannelRole(channel, user) ||
    !matchesChannelMemberLevel(channel, user) ||
    !matchesChannelPaymentType(channel, 'wallet')
  ) {
    throw new ApiError(400, 'error.payment_channel_not_allowed_for_recharge');
  }
}

async function validateProductPaymentChannel(db: Db | Tx, items: OrderItemRow[], channelId: number): Promise<void> {
  if (!items.length) return;
  const productIds = [...new Set(items.map((i) => i.product_id).filter((id) => id > 0))];
  if (!productIds.length) return;
  const rows = await db.all<Record<string, unknown>>(
    `SELECT id, payment_channel_ids FROM products WHERE id IN (${productIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
    productIds,
  );
  let intersection: Set<number> | null = null;
  let hasRestriction = false;
  for (const row of rows) {
    const allowed = decodePaymentChannelIds(rowString(row.payment_channel_ids));
    if (!allowed.length) continue;
    hasRestriction = true;
    const allowedSet = new Set(allowed);
    if (intersection === null) {
      intersection = allowedSet;
    } else {
      for (const id of [...intersection]) {
        if (!allowedSet.has(id)) intersection.delete(id);
      }
    }
  }
  if (!hasRestriction) return;
  if (intersection && intersection.has(channelId)) return;
  throw new ApiError(400, 'error.payment_channel_not_allowed_for_product');
}

function decodePaymentChannelIds(raw: string): number[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
    }
  } catch {
    /* ignore */
  }
  return [];
}

async function validateWalletRechargeChannel(db: Db, channelId: number): Promise<void> {
  const walletCfg = await getWalletConfig(db);
  const allowed = walletCfg.wallet_recharge_channel_ids;
  if (!allowed.length) return;
  if (allowed.includes(channelId)) return;
  throw new ApiError(400, 'error.payment_channel_not_allowed_for_recharge');
}

function hasProviderResult(payment: PaymentRow | null): boolean {
  if (!payment) return false;
  return payment.pay_url.trim() !== '' || payment.qr_code.trim() !== '';
}

function matchesBusinessOrderNo(callbackOrderNo: string, businessOrderNo: string, payment: PaymentRow | null): boolean {
  const cb = callbackOrderNo.trim();
  if (cb === '' || cb === businessOrderNo.trim()) return true;
  return payment !== null && cb === payment.gateway_order_no.trim();
}

function paymentExchangeRate(payment: PaymentRow): { int: bigint; scale: number } | null {
  const raw = payment.provider_payload?.exchange_rate;
  if (raw === undefined || raw === null) return null;
  const rate = parseDec(String(raw).trim());
  if (!rate || !decIsPositive(rate)) return null;
  return rate;
}

function paymentOriginalAmount(payment: PaymentRow): { int: bigint; scale: number } | null {
  const raw = payment.provider_payload?.original_amount;
  if (raw === undefined || raw === null) return null;
  const original = parseDec(String(raw).trim());
  if (!original || !decIsPositive(original)) return null;
  return original;
}

function paymentCoveredOrderAmount(payment: PaymentRow, callbackAmountCents: bigint): bigint {
  let covered = parseMoney(payment.amount);
  const rate = paymentExchangeRate(payment);
  if (rate) {
    const sourceCents = callbackAmountCents === 0n ? parseMoney(payment.amount) : callbackAmountCents;
    const original = paymentOriginalAmount(payment);
    if (original && sourceCents === parseMoney(payment.amount)) {
      covered = parseMoney(decToFixed(decRound(original, 2), 2));
    } else {
      const sourceDec = { int: sourceCents, scale: 2 };
      const divided = decDivRound(sourceDec, rate, 8);
      covered = parseMoney(decToFixed(decRound(divided, 2), 2));
    }
  } else if (payment.provider_payload && payment.provider_payload.original_amount !== undefined && payment.provider_payload.original_amount !== null) {
    const raw = String(payment.provider_payload.original_amount).trim();
    if (raw) {
      const original = parseDec(raw);
      if (original) covered = parseMoney(decToString(original));
    }
  }
  const fee = parseMoney(payment.fee_amount);
  switch (payment.fee_policy) {
    case FEE_POLICY.customerSurcharge:
    case FEE_POLICY.legacyCustomerSurcharge:
      covered -= fee;
      break;
    case '':
      if (fee > 0n) covered -= fee;
      break;
    default:
      break;
  }
  return normalizeOrderAmount(covered);
}

function mergeProviderPayload(
  existing: Record<string, unknown> | null | undefined,
  incoming: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!incoming) return existing ?? {};
  return { ...(existing ?? {}), ...incoming };
}

function normalizePaymentStatus(status: string): string {
  return status.trim().toLowerCase();
}

function isPaymentStatusValid(status: string): boolean {
  return (
    status === PAYMENT_STATUS.initiated ||
    status === PAYMENT_STATUS.pending ||
    status === PAYMENT_STATUS.success ||
    status === PAYMENT_STATUS.failed ||
    status === PAYMENT_STATUS.expired
  );
}

function shouldAutoFulfill(order: OrderEntity | null): boolean {
  if (!order || !order.items.length) return false;
  return order.items.every((item) => item.fulfillment_type.trim() === 'auto');
}

function isOrderFullyAutoFulfill(order: OrderEntity | null): boolean {
  if (!order) return false;
  if (order.children.length) return order.children.every((child) => shouldAutoFulfill(child));
  return shouldAutoFulfill(order);
}

function shouldMarkFulfilling(order: OrderEntity | null): boolean {
  if (!order || !order.items.length) return false;
  for (const item of order.items) {
    const ft = item.fulfillment_type.trim();
    if (ft === '' || ft === 'manual' || ft === 'upstream') return true;
  }
  return false;
}

function tenantReturnPath(channel: PaymentChannel | null): string {
  if (channel) {
    const cfg = (channel.config_json ?? {}) as Record<string, unknown>;
    for (const key of ['return_url', 'success_url']) {
      const raw = String(cfg[key] ?? '').trim();
      if (!raw) continue;
      try {
        const u = new URL(raw);
        let path = u.pathname;
        if (!path || path === '/') continue;
        if (u.search) path += u.search;
        return path;
      } catch {
        continue;
      }
    }
  }
  return '/pay';
}

function resolveTenantReturnUrl(tenant: TenantContext | null, requestScheme: string, channel: PaymentChannel | null): string {
  if (!tenant || !isResellerTenant(tenant)) return '';
  const host = (tenant.host || tenant.primaryDomain || '').trim();
  if (!host) return '';
  const scheme = requestScheme.trim().toLowerCase() === 'http' ? 'http' : 'https';
  return `${scheme}://${host}${tenantReturnPath(channel)}`;
}

function buildPaymentReturnQuery(
  input: { returnBizType?: string; returnBusinessNo?: string; returnGuest?: boolean },
  order: { order_no: string; user_id: number } | null,
  marker: string,
): Record<string, string> {
  const params: Record<string, string> = {};
  let bizType = (input.returnBizType || '').trim().toLowerCase();
  let businessNo = (input.returnBusinessNo || '').trim();
  let isGuest = Boolean(input.returnGuest);
  if (!bizType) bizType = 'order';
  if (order) {
    if (!businessNo) businessNo = order.order_no.trim();
    if (!isGuest && order.user_id === 0 && bizType === 'order') isGuest = true;
  }
  params.biz_type = bizType;
  if (bizType === 'recharge') {
    if (businessNo) params.recharge_no = businessNo;
  } else {
    if (businessNo) params.order_no = businessNo;
    if (isGuest) params.guest = '1';
  }
  if (marker.trim()) params[marker.trim()] = '1';
  return params;
}

function resolveTokenPayOrderUserKey(order: { user_id: number; guest_email: string; order_no: string }): string {
  if (order.user_id > 0) return String(order.user_id);
  const guestEmail = order.guest_email.trim();
  if (guestEmail) return guestEmail;
  return order.order_no.trim();
}

async function resolveCustomerEmail(db: Db, order: { user_id: number; guest_email: string }): Promise<string> {
  if (order.user_id > 0) {
    const row = await db.get<Record<string, unknown>>('SELECT email FROM users WHERE id = ? AND deleted_at IS NULL', [order.user_id]);
    const email = rowString(row?.email).trim();
    if (email) return email;
  }
  return order.guest_email.trim();
}

async function resolveSiteUrl(db: Db, env: Record<string, unknown>): Promise<string> {
  const site = await getSiteConfig(db);
  return String((env.SITE_URL as string) || site.brand?.site_url || '').replace(/\/+$/, '');
}

async function resolveExpireMinutes(db: Db): Promise<number> {
  const cfg = await getOrderConfig(db);
  return cfg.payment_expire_minutes > 0 ? cfg.payment_expire_minutes : 15;
}

// ---------- Transaction-bound order helpers ----------

async function loadItemsForTx(tx: Tx, orderId: number): Promise<OrderItemRow[]> {
  const rows = await tx.all<Record<string, unknown>>(
    'SELECT * FROM order_items WHERE order_id = ? AND deleted_at IS NULL ORDER BY id ASC',
    [orderId],
  );
  return rows.map(mapOrderItemRow);
}

async function loadFulfillmentForTx(tx: Tx, orderId: number): Promise<OrderEntity['fulfillment']> {
  const row = await tx.get<Record<string, unknown>>(
    'SELECT * FROM fulfillments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1',
    [orderId],
  );
  return row ? mapFulfillmentRow(row) : null;
}

async function loadOrderForTx(tx: Tx, orderId: number): Promise<OrderEntity | null> {
  const row = await tx.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [orderId]);
  if (!row) return null;
  const order = mapOrderRow(row) as OrderEntity;
  order.items = await loadItemsForTx(tx, order.id);
  order.fulfillment = await loadFulfillmentForTx(tx, order.id);
  const childRows = await tx.all<Record<string, unknown>>(
    'SELECT * FROM orders WHERE parent_id = ? AND deleted_at IS NULL ORDER BY id ASC',
    [order.id],
  );
  order.children = [];
  for (const childRow of childRows) {
    const child = mapOrderRow(childRow) as OrderEntity;
    child.items = await loadItemsForTx(tx, child.id);
    child.fulfillment = await loadFulfillmentForTx(tx, child.id);
    child.children = [];
    order.children.push(child);
  }
  fillItemsFromChildren(order);
  return order;
}

async function updatePaymentRowInTx(tx: Tx, p: PaymentRow): Promise<void> {
  await tx.run(
    `UPDATE payments SET status = ?, exception_code = ?, provider_ref = ?, provider_payload = ?, pay_url = ?, qr_code = ?,
      amount = ?, currency = ?, paid_at = ?, expired_at = ?, superseded_at = ?, superseded_by_payment_id = ?, callback_at = ?, updated_at = ?
     WHERE id = ?`,
    [
      p.status,
      p.exception_code,
      p.provider_ref,
      JSON.stringify(p.provider_payload ?? {}),
      p.pay_url,
      p.qr_code,
      p.amount,
      p.currency,
      p.paid_at,
      p.expired_at,
      p.superseded_at,
      p.superseded_by_payment_id,
      p.callback_at,
      p.updated_at,
      p.id,
    ],
  );
}

async function updatePaymentRow(db: Db, p: PaymentRow): Promise<void> {
  await db.run(
    `UPDATE payments SET status = ?, exception_code = ?, provider_ref = ?, provider_payload = ?, pay_url = ?, qr_code = ?,
      amount = ?, currency = ?, paid_at = ?, expired_at = ?, superseded_at = ?, superseded_by_payment_id = ?, callback_at = ?, updated_at = ?
     WHERE id = ?`,
    [
      p.status,
      p.exception_code,
      p.provider_ref,
      JSON.stringify(p.provider_payload ?? {}),
      p.pay_url,
      p.qr_code,
      p.amount,
      p.currency,
      p.paid_at,
      p.expired_at,
      p.superseded_at,
      p.superseded_by_payment_id,
      p.callback_at,
      p.updated_at,
      p.id,
    ],
  );
}

async function supersedePendingByOrderId(tx: Tx, orderId: number, replacementPaymentId: number, nowIso: string): Promise<void> {
  if (!orderId || !replacementPaymentId) return;
  await tx.run(
    `UPDATE payments SET status = 'expired', expired_at = ?, superseded_at = ?, superseded_by_payment_id = ?, updated_at = ?
     WHERE deleted_at IS NULL AND order_id = ? AND id <> ? AND status IN ('initiated', 'pending')`,
    [nowIso, nowIso, replacementPaymentId, nowIso, orderId, replacementPaymentId],
  );
}

async function expirePendingByOrderIds(tx: Tx, orderIds: number[], nowIso: string): Promise<void> {
  if (!orderIds.length) return;
  await tx.run(
    `UPDATE payments SET status = 'expired', expired_at = ?, updated_at = ?
     WHERE deleted_at IS NULL AND order_id IN (${orderIds.map(() => '?').join(',')}) AND status IN ('initiated', 'pending')`,
    [nowIso, nowIso, ...orderIds],
  );
}

async function newerActivePaymentID(tx: Tx, orderId: number, paymentId: number): Promise<number> {
  const rows = await tx.all<Record<string, unknown>>(
    'SELECT id, status FROM payments WHERE order_id = ? AND deleted_at IS NULL',
    [orderId],
  );
  for (const row of rows) {
    const id = rowInt(row.id);
    const status = rowString(row.status);
    if (id > paymentId && (status === 'initiated' || status === 'pending' || status === 'success')) return id;
  }
  return 0;
}

async function getLatestPendingByOrderChannel(
  tx: Tx,
  orderId: number,
  channelId: number,
  nowIso: string,
): Promise<PaymentRow | null> {
  const row = await tx.get<Record<string, unknown>>(
    `SELECT * FROM payments WHERE deleted_at IS NULL AND order_id = ? AND channel_id = ? AND status IN ('initiated', 'pending')
       AND superseded_at IS NULL AND (expired_at IS NULL OR expired_at > ?)
       AND ((pay_url IS NOT NULL AND pay_url <> '') OR (qr_code IS NOT NULL AND qr_code <> ''))
     ORDER BY id DESC LIMIT 1`,
    [orderId, channelId, nowIso],
  );
  return row ? mapPayment(row) : null;
}

// ---------- Manual stock / card secrets ----------

async function consumeManualStockInTx(tx: Tx, items: OrderItemRow[], nowIso: string): Promise<void> {
  const bySku = new Map<number, number>();
  const byLegacyProduct = new Map<number, number>();
  for (const item of items) {
    if (item.fulfillment_type.trim() !== 'manual') continue;
    if (!item.product_id || item.quantity <= 0) continue;
    if (item.sku_id > 0) bySku.set(item.sku_id, (bySku.get(item.sku_id) || 0) + item.quantity);
    else byLegacyProduct.set(item.product_id, (byLegacyProduct.get(item.product_id) || 0) + item.quantity);
  }
  for (const [skuId, qty] of bySku) {
    const sku = await tx.get<Record<string, unknown>>(
      'SELECT manual_stock_total, manual_stock_locked, manual_stock_sold FROM product_skus WHERE id = ? AND deleted_at IS NULL',
      [skuId],
    );
    if (!sku) continue;
    const total = rowInt(sku.manual_stock_total);
    if (total < 0) continue;
    const locked = rowInt(sku.manual_stock_locked);
    const sold = rowInt(sku.manual_stock_sold);
    let newTotal = total;
    let newLocked = locked;
    if (locked >= qty) {
      newLocked = locked - qty;
    } else {
      const need = qty - locked;
      if (total < need) throw new ApiError(400, 'error.manual_stock_insufficient');
      newTotal = total - need;
      newLocked = 0;
    }
    const newSold = sold + qty;
    await tx.run(
      'UPDATE product_skus SET manual_stock_total = ?, manual_stock_locked = ?, manual_stock_sold = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
      [newTotal, newLocked, newSold, nowIso, skuId],
    );
    await tx.guard(
      `(SELECT manual_stock_total FROM product_skus WHERE id = ${skuId}) = ${newTotal} AND (SELECT manual_stock_locked FROM product_skus WHERE id = ${skuId}) = ${newLocked} AND (SELECT manual_stock_sold FROM product_skus WHERE id = ${skuId}) = ${newSold}`,
    );
  }
  for (const [productId, qty] of byLegacyProduct) {
    const product = await tx.get<Record<string, unknown>>(
      'SELECT manual_stock_total, manual_stock_locked, manual_stock_sold FROM products WHERE id = ? AND deleted_at IS NULL',
      [productId],
    );
    if (!product) continue;
    const total = rowInt(product.manual_stock_total);
    if (total < 0) continue;
    const locked = rowInt(product.manual_stock_locked);
    const sold = rowInt(product.manual_stock_sold);
    let newTotal = total;
    let newLocked = locked;
    if (locked >= qty) {
      newLocked = locked - qty;
    } else {
      const need = qty - locked;
      if (total < need) throw new ApiError(400, 'error.manual_stock_insufficient');
      newTotal = total - need;
      newLocked = 0;
    }
    const newSold = sold + qty;
    await tx.run(
      'UPDATE products SET manual_stock_total = ?, manual_stock_locked = ?, manual_stock_sold = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
      [newTotal, newLocked, newSold, nowIso, productId],
    );
    await tx.guard(
      `(SELECT manual_stock_total FROM products WHERE id = ${productId}) = ${newTotal} AND (SELECT manual_stock_locked FROM products WHERE id = ${productId}) = ${newLocked} AND (SELECT manual_stock_sold FROM products WHERE id = ${productId}) = ${newSold}`,
    );
  }
}

async function selectAutoSecretsForOrder(
  tx: Tx,
  orderId: number,
  items: OrderItemRow[],
): Promise<Array<Record<string, unknown>>> {
  const reservedRows = await tx.all<Record<string, unknown>>(
    `SELECT id, product_id, sku_id, secret FROM card_secrets WHERE order_id = ? AND status = 'reserved' AND deleted_at IS NULL ORDER BY id ASC`,
    [orderId],
  );
  const byKey = new Map<string, Array<Record<string, unknown>>>();
  for (const row of reservedRows) {
    const key = `${rowInt(row.product_id)}:${rowInt(row.sku_id)}`;
    const list = byKey.get(key) ?? [];
    list.push(row);
    byKey.set(key, list);
  }
  const selected: Array<Record<string, unknown>> = [];
  for (const item of items) {
    if (!item.product_id || item.quantity <= 0) throw new ApiError(400, 'error.card_secret_insufficient');
    const key = `${item.product_id}:${item.sku_id}`;
    const cached = byKey.get(key) ?? [];
    const take = cached.splice(0, item.quantity);
    const itemSelected = [...take];
    if (itemSelected.length < item.quantity) {
      const need = item.quantity - itemSelected.length;
      const rows = await tx.all<Record<string, unknown>>(
        `SELECT id, product_id, sku_id, secret FROM card_secrets WHERE product_id = ? AND status = 'available' AND deleted_at IS NULL${item.sku_id > 0 ? ' AND sku_id = ?' : ''} ORDER BY id ASC LIMIT ?`,
        item.sku_id > 0 ? [item.product_id, item.sku_id, need] : [item.product_id, need],
      );
      itemSelected.push(...rows);
    }
    if (itemSelected.length < item.quantity) throw new ApiError(400, 'error.card_secret_insufficient');
    selected.push(...itemSelected);
  }
  return selected;
}

async function markOrderPaidInTx(
  tx: Tx,
  order: OrderEntity,
  nowIso: string,
  fulfillmentIds: Map<number, number>,
): Promise<void> {
  if (!order) throw new ApiError(404, 'error.order_not_found');
  if (order.status !== ORDER_STATUS.pendingPayment && order.status !== ORDER_STATUS.paid) {
    throw new ApiError(400, 'error.order_status_invalid');
  }
  const onlineAmount = normalizeOrderAmount(parseMoney(order.total_amount) - parseMoney(order.wallet_paid_amount));
  await tx.run(
    `UPDATE orders SET status = ?, paid_at = ?, online_paid_amount = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    [ORDER_STATUS.paid, nowIso, formatMoney(onlineAmount), nowIso, order.id],
  );
  await tx.guard(`(SELECT status FROM orders WHERE id = ${order.id}) = '${ORDER_STATUS.paid}'`);
  order.status = ORDER_STATUS.paid;
  order.paid_at = nowIso;
  order.online_paid_amount = formatMoney(onlineAmount);
  order.updated_at = nowIso;

  if (order.children.length) {
    for (const child of order.children) {
      const allAuto = child.items.length > 0 && child.items.every((it) => it.fulfillment_type.trim() === 'auto');
      if (allAuto) {
        const secrets = await selectAutoSecretsForOrder(tx, child.id, child.items);
        const ids = secrets.map((r) => rowInt(r.id));
        const placeholders = ids.map(() => '?').join(',');
        await tx.run(
          `UPDATE card_secrets SET status = 'used', order_id = ?, used_at = ?, updated_at = ? WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
          [child.id, nowIso, nowIso, ...ids],
        );
        await tx.guard(
          `(SELECT COUNT(*) FROM card_secrets WHERE id IN (${ids.join(',')}) AND status = 'used' AND order_id = ${child.id}) = ${ids.length}`,
        );
        const payload = secrets.map((r) => rowString(r.secret)).join('\n');
        const fulfillmentId = fulfillmentIds.get(child.id) ?? 0;
        if (!fulfillmentId) throw new ApiError(500, 'error.payment_update_failed');
        await tx.run(
          `INSERT INTO fulfillments (id, order_id, type, status, payload, logistics_json, delivered_at, created_at, updated_at)
           VALUES (?, ?, 'auto', 'delivered', ?, '{}', ?, ?, ?)`,
          [fulfillmentId, child.id, payload, nowIso, nowIso, nowIso],
        );
        await tx.run(`UPDATE orders SET status = ?, paid_at = ?, updated_at = ? WHERE id = ?`, [
          ORDER_STATUS.completed,
          nowIso,
          nowIso,
          child.id,
        ]);
        child.status = ORDER_STATUS.completed;
        child.paid_at = nowIso;
        child.updated_at = nowIso;
      } else {
        const childStatus = shouldMarkFulfilling(child) ? ORDER_STATUS.fulfilling : ORDER_STATUS.paid;
        await tx.run(`UPDATE orders SET status = ?, paid_at = ?, updated_at = ? WHERE id = ?`, [
          childStatus,
          nowIso,
          nowIso,
          child.id,
        ]);
        await consumeManualStockInTx(tx, child.items, nowIso);
        child.status = childStatus;
        child.paid_at = nowIso;
        child.updated_at = nowIso;
      }
    }
    const parentStatus = calculateParentStatus(order.children, ORDER_STATUS.paid);
    if (parentStatus && parentStatus !== ORDER_STATUS.paid) {
      await tx.run(`UPDATE orders SET status = ?, online_paid_amount = ?, updated_at = ? WHERE id = ?`, [
        parentStatus,
        formatMoney(onlineAmount),
        nowIso,
        order.id,
      ]);
      order.status = parentStatus;
    }
    return;
  }

  const allAuto = order.items.length > 0 && order.items.every((it) => it.fulfillment_type.trim() === 'auto');
  if (allAuto) {
    const secrets = await selectAutoSecretsForOrder(tx, order.id, order.items);
    const ids = secrets.map((r) => rowInt(r.id));
    const placeholders = ids.map(() => '?').join(',');
    await tx.run(
      `UPDATE card_secrets SET status = 'used', order_id = ?, used_at = ?, updated_at = ? WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      [order.id, nowIso, nowIso, ...ids],
    );
    await tx.guard(
      `(SELECT COUNT(*) FROM card_secrets WHERE id IN (${ids.join(',')}) AND status = 'used' AND order_id = ${order.id}) = ${ids.length}`,
    );
    const payload = secrets.map((r) => rowString(r.secret)).join('\n');
    const fulfillmentId = fulfillmentIds.get(order.id) ?? 0;
    if (!fulfillmentId) throw new ApiError(500, 'error.payment_update_failed');
    await tx.run(
      `INSERT INTO fulfillments (id, order_id, type, status, payload, logistics_json, delivered_at, created_at, updated_at)
       VALUES (?, ?, 'auto', 'delivered', ?, '{}', ?, ?, ?)`,
      [fulfillmentId, order.id, payload, nowIso, nowIso, nowIso],
    );
    await tx.run(`UPDATE orders SET status = ?, updated_at = ? WHERE id = ?`, [ORDER_STATUS.completed, nowIso, order.id]);
    order.status = ORDER_STATUS.completed;
    order.updated_at = nowIso;
    return;
  }
  await consumeManualStockInTx(tx, order.items, nowIso);
}

async function creditUnderpaidToWalletInTx(
  tx: Tx,
  order: OrderEntity,
  payment: PaymentRow,
  coveredAmount: bigint,
  nowIso: string,
  txnId: number,
): Promise<void> {
  if (!order || !payment) return;
  if (order.user_id === 0 || coveredAmount <= 0n) return;
  const reference = `payment:${payment.id}:underpaid_credit`;
  const existing = await tx.get<Record<string, unknown>>(
    'SELECT id FROM wallet_transactions WHERE reference = ? AND deleted_at IS NULL',
    [reference],
  );
  if (existing) return;
  const account = await tx.get<Record<string, unknown>>(
    'SELECT * FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
    [order.user_id],
  );
  if (!account) throw new ApiError(500, 'error.payment_update_failed');
  const before = parseMoney(account.balance);
  const after = before + coveredAmount;
  await tx.run('UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL', [
    formatMoney(after),
    nowIso,
    order.user_id,
  ]);
  await tx.guard(
    `(SELECT balance FROM wallet_accounts WHERE user_id = ${order.user_id} AND deleted_at IS NULL) = ${formatMoney(after)}`,
  );
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     VALUES (?, ?, NULL, ?, NULL, 'order_underpaid_credit', 'in', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txnId,
      order.user_id,
      order.id,
      formatMoney(coveredAmount),
      formatMoney(before),
      formatMoney(after),
      order.currency || 'CNY',
      reference,
      '支付金额不足以完成订单，款项已转入余额',
      nowIso,
      nowIso,
    ],
  );
}

async function reopenCanceledOrderInTx(tx: Tx, order: OrderEntity, nowIso: string, couponUsageId: number): Promise<void> {
  if (order.parent_id !== null || order.paid_at !== null || order.status !== ORDER_STATUS.canceled) {
    throw new ApiError(400, 'error.order_status_invalid');
  }
  await tx.run(
    `UPDATE orders SET status = ?, canceled_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    [ORDER_STATUS.pendingPayment, nowIso, order.id],
  );
  await tx.guard(`(SELECT status FROM orders WHERE id = ${order.id}) = '${ORDER_STATUS.pendingPayment}'`);
  order.status = ORDER_STATUS.pendingPayment;
  order.canceled_at = null;
  order.updated_at = nowIso;

  const targets = order.children.length ? order.children : [order];
  for (const target of targets) {
    if (target !== order) {
      await tx.run(
        `UPDATE orders SET status = ?, canceled_at = NULL, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
        [ORDER_STATUS.pendingPayment, nowIso, target.id],
      );
      target.status = ORDER_STATUS.pendingPayment;
      target.canceled_at = null;
      target.updated_at = nowIso;
    }
    await tx.run(
      `UPDATE card_secrets SET status = 'available', order_id = NULL, reserved_at = NULL, updated_at = ?
       WHERE order_id = ? AND status = 'reserved' AND deleted_at IS NULL`,
      [nowIso, target.id],
    );
    for (const item of target.items) {
      if (item.fulfillment_type.trim() !== 'auto') continue;
      if (!item.product_id || item.quantity <= 0) continue;
      const rows = await tx.all<Record<string, unknown>>(
        `SELECT id FROM card_secrets WHERE product_id = ? AND status = 'available' AND deleted_at IS NULL${item.sku_id > 0 ? ' AND sku_id = ?' : ''} ORDER BY id ASC LIMIT ?`,
        item.sku_id > 0 ? [item.product_id, item.sku_id, item.quantity] : [item.product_id, item.quantity],
      );
      if (rows.length < item.quantity) throw new ApiError(400, 'error.card_secret_insufficient');
      const ids = rows.map((r) => rowInt(r.id));
      const placeholders = ids.map(() => '?').join(',');
      await tx.run(
        `UPDATE card_secrets SET status = 'reserved', order_id = ?, reserved_at = ?, updated_at = ?
         WHERE id IN (${placeholders}) AND status = 'available' AND deleted_at IS NULL`,
        [target.id, nowIso, nowIso, ...ids],
      );
      await tx.guard(
        `(SELECT COUNT(*) FROM card_secrets WHERE order_id = ${target.id} AND status = 'reserved') = ${ids.length}`,
      );
    }
    const bySku = new Map<number, number>();
    const byLegacyProduct = new Map<number, number>();
    for (const item of target.items) {
      if (item.fulfillment_type.trim() !== 'manual') continue;
      if (!item.product_id || item.quantity <= 0) continue;
      if (item.sku_id > 0) bySku.set(item.sku_id, (bySku.get(item.sku_id) || 0) + item.quantity);
      else byLegacyProduct.set(item.product_id, (byLegacyProduct.get(item.product_id) || 0) + item.quantity);
    }
    for (const [skuId, qty] of bySku) {
      const sku = await tx.get<Record<string, unknown>>(
        'SELECT manual_stock_total FROM product_skus WHERE id = ? AND deleted_at IS NULL',
        [skuId],
      );
      if (!sku) throw new ApiError(400, 'error.manual_stock_insufficient');
      const total = rowInt(sku.manual_stock_total);
      if (total < 0) continue;
      if (total < qty) throw new ApiError(400, 'error.manual_stock_insufficient');
      await tx.run(
        `UPDATE product_skus SET manual_stock_total = manual_stock_total - ?, manual_stock_locked = manual_stock_locked + ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL AND manual_stock_total >= 0 AND manual_stock_total >= ?`,
        [qty, qty, nowIso, skuId, qty],
      );
      await tx.guard(`(SELECT manual_stock_total FROM product_skus WHERE id = ${skuId}) = ${total - qty}`);
    }
    for (const [productId, qty] of byLegacyProduct) {
      const product = await tx.get<Record<string, unknown>>(
        'SELECT manual_stock_total FROM products WHERE id = ? AND deleted_at IS NULL',
        [productId],
      );
      if (!product) throw new ApiError(400, 'error.manual_stock_insufficient');
      const total = rowInt(product.manual_stock_total);
      if (total < 0) continue;
      if (total < qty) throw new ApiError(400, 'error.manual_stock_insufficient');
      await tx.run(
        `UPDATE products SET manual_stock_total = manual_stock_total - ?, manual_stock_locked = manual_stock_locked + ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL AND manual_stock_total >= 0 AND manual_stock_total >= ?`,
        [qty, qty, nowIso, productId, qty],
      );
      await tx.guard(`(SELECT manual_stock_total FROM products WHERE id = ${productId}) = ${total - qty}`);
    }
  }

  if (order.coupon_id && order.coupon_id > 0) {
    const usage = await tx.get<Record<string, unknown>>(
      'SELECT id FROM coupon_usages WHERE order_id = ? AND deleted_at IS NULL LIMIT 1',
      [order.id],
    );
    if (!usage) {
      const coupon = await tx.get<Record<string, unknown>>('SELECT id FROM coupons WHERE id = ? AND deleted_at IS NULL', [
        order.coupon_id,
      ]);
      if (coupon) {
        await tx.run(
          `INSERT INTO coupon_usages (id, coupon_id, user_id, order_id, discount_amount, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          [couponUsageId, order.coupon_id, order.user_id, order.id, formatMoney(parseMoney(order.discount_amount)), nowIso],
        );
        await tx.run('UPDATE coupons SET used_count = used_count + 1, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
          nowIso,
          order.coupon_id,
        ]);
      }
    }
  }
}

// ---------- Order paid post-processing ----------

async function enqueueOrderPaidAsync(db: Db, order: OrderEntity, payment: PaymentRow | null, c?: Ctx): Promise<void> {
  if (!order) return;
  try {
    await handleOrderPaid(db, order.id);
  } catch (err) {
    console.warn('[affiliate] handleOrderPaid failed', err);
  }
  if (c) {
    try {
      if (isOrderFullyAutoFulfill(order)) {
        await sendOrderStatusEmailForOrder(c, order.id, ORDER_STATUS.completed);
      } else {
        await sendOrderStatusEmailForOrder(c, order.id, ORDER_STATUS.paid);
      }
    } catch (err) {
      console.warn('[payment] paid status email failed', err);
    }
    try {
      const paymentLike = payment
        ? {
            id: payment.id,
            provider_type: payment.provider_type,
            channel_type: payment.channel_type,
            provider_payload: payment.provider_payload,
          }
        : null;
      await enqueueNotificationEvent(c, {
        eventType: 'order_paid_success',
        bizType: 'order',
        bizId: order.id,
        data: await buildOrderNotificationPayload(db, order, paymentLike),
      });
    } catch (err) {
      console.warn('[payment] order paid notification failed', err);
    }
    await notifyBotOrderPaid(c, order);
    try {
      if (order.children.length) {
        for (const child of order.children) {
          if (child.status !== ORDER_STATUS.fulfilling) continue;
          if (!hasManualFulfillmentItems({ items: child.items })) continue;
          await enqueueNotificationEvent(c, {
            eventType: 'manual_fulfillment_pending',
            bizType: 'order',
            bizId: child.id,
            data: await buildManualFulfillmentNotificationPayload(db, { ...child, status: child.status }, order),
          });
        }
      } else if (order.status === ORDER_STATUS.fulfilling && hasManualFulfillmentItems({ items: order.items })) {
        await enqueueNotificationEvent(c, {
          eventType: 'manual_fulfillment_pending',
          bizType: 'order',
          bizId: order.id,
          data: await buildManualFulfillmentNotificationPayload(db, order, null),
        });
      }
    } catch (err) {
      console.warn('[payment] manual pending notification failed', err);
    }
  }
  if (order.user_id > 0) {
    try {
      await onOrderPaid(db, order.user_id, order.total_amount);
    } catch (err) {
      console.warn('[memberlevel] onOrderPaid failed', err);
    }
  }
  if (c) {
    try {
      await createProcurementForOrder(c, order.id);
    } catch (err) {
      console.warn('[procurement] createProcurementForOrder failed', err);
    }
  }
  await enqueueDownstreamCallback(db, order.id);
}

// ---------- Provider payment ----------

interface ProviderApplyInput {
  clientIp: string;
  requestScheme?: string;
  returnBizType?: string;
  returnBusinessNo?: string;
  returnGuest?: boolean;
}

async function applyProviderPayment(
  db: Db,
  env: Record<string, unknown>,
  input: ProviderApplyInput,
  order: { id: number; order_no: string; user_id: number; guest_email: string },
  channel: PaymentChannel,
  payment: PaymentRow,
  c?: Ctx,
): Promise<{ takenOver: OrderEntity | null }> {
  const providerType = channel.provider_type.trim().toLowerCase();
  const channelType = channel.channel_type.trim().toLowerCase();
  const gatewayOrderNo = payment.gateway_order_no.trim() || generateGatewayOrderNo();
  const providerOrderNo = gatewayOrderNo || order.order_no.trim();
  const returnMarker = providerType === 'official' ? `${channelType}_return` : `${providerType}_return`;
  const returnUrlQuery = buildPaymentReturnQuery(input, order, returnMarker);
  const siteUrl = await resolveSiteUrl(db, env);
  const tenant = c ? tenantFromCtx(c) : null;
  const returnUrl = resolveTenantReturnUrl(tenant, input.requestScheme || 'https', channel);
  const customerEmail = await resolveCustomerEmail(db, order);
  const gatewayInput: GatewayCreateInput = {
    paymentId: payment.id,
    orderId: order.id,
    orderNo: providerOrderNo,
    businessOrderNo: order.order_no,
    subject: order.order_no.trim(),
    amount: payment.amount,
    currency: payment.currency,
    email: customerEmail,
    clientIp: input.clientIp,
    channelType: channel.channel_type,
    interactionMode: channel.interaction_mode,
    notifyUrl: '',
    returnUrl,
    returnUrlQuery,
    orderUserKey: resolveTokenPayOrderUserKey(order),
    cancelUrl: '',
    fallbackReturnUrl: siteUrl ? `${siteUrl}/pay` : '',
    siteUrl,
  };

  let result;
  try {
    result = await createGatewayPayment(providerType, channelType, channel.config_json, gatewayInput);
  } catch (err) {
    if (order.id === 0) {
      try {
        await db.tx(async (tx) => {
          const current = await getPaymentByIdTx(tx, payment.id);
          if (!current) throw new ApiError(404, 'error.payment_not_found');
          if (current.status !== PAYMENT_STATUS.initiated) return;
          current.status = PAYMENT_STATUS.failed;
          current.updated_at = new Date().toISOString();
          await updatePaymentRowInTx(tx, current);
        });
      } catch (rollbackErr) {
        console.error('[payment] provider failure rollback error', rollbackErr);
      }
      throw err;
    }
    let takenOver: OrderEntity | null = null;
    const releaseTxnId = await db.nextId('wallet_transactions');
    try {
      await db.tx(async (tx) => {
        const lockedOrder = await loadOrderForTx(tx, order.id);
        if (!lockedOrder) throw new ApiError(404, 'error.order_not_found');
        const current = await getPaymentByIdTx(tx, payment.id);
        if (!current) throw new ApiError(404, 'error.payment_not_found');
        if (current.status !== PAYMENT_STATUS.initiated) {
          takenOver = lockedOrder;
          return;
        }
        const nowIso = new Date().toISOString();
        current.status = PAYMENT_STATUS.failed;
        current.updated_at = nowIso;
        await updatePaymentRowInTx(tx, current);
        const newerID = await newerActivePaymentID(tx, lockedOrder.id, payment.id);
        if (newerID !== 0 || lockedOrder.status !== ORDER_STATUS.pendingPayment) return;
        await releaseOrderWalletBalanceInTx(tx, lockedOrder, 'order_refund', '在线支付创建失败，退回余额', nowIso, releaseTxnId);
      });
    } catch (rollbackErr) {
      console.error('[payment] provider failure rollback error', rollbackErr);
    }
    if (takenOver) {
      const t = takenOver as OrderEntity;
      if (t.paid_at) {
        return { takenOver: t };
      }
      throw new ApiError(400, 'error.order_status_invalid');
    }
    throw err;
  }

  const nowIso = new Date().toISOString();
  const updatedPayment: PaymentRow = {
    ...payment,
    gateway_order_no: gatewayOrderNo,
    pay_url: (result.payUrl || '').trim(),
    qr_code: (result.qrCode || '').trim(),
    provider_ref: result.providerRef || payment.provider_ref || providerOrderNo,
    provider_payload: { ...(result.payload ?? {}) },
    status: PAYMENT_STATUS.pending,
    updated_at: nowIso,
  };
  if (result.displayChannelType && result.displayChannelType.trim()) {
    updatedPayment.provider_payload.display_channel_type = result.displayChannelType.trim();
  }
  if (result.currencySent && result.currencySent.trim()) {
    updatedPayment.currency = result.currencySent.trim();
  }
  if (result.amountSent && result.amountSent.trim()) {
    const parsed = parseDec(result.amountSent.trim());
    if (parsed) updatedPayment.amount = decToFixed(decRound(parsed, 2), 2);
  }

  let takenOver: OrderEntity | null = null;
  let staleVirtual = false;
  await db.tx(async (tx) => {
    if (order.id === 0) {
      const current = await getPaymentByIdTx(tx, payment.id);
      if (!current) throw new ApiError(404, 'error.payment_not_found');
      if (current.status !== PAYMENT_STATUS.initiated) {
        staleVirtual = true;
        return;
      }
      await updatePaymentRowInTx(tx, updatedPayment);
      return;
    }
    const lockedOrder = await loadOrderForTx(tx, order.id);
    if (!lockedOrder) throw new ApiError(404, 'error.order_not_found');
    const current = await getPaymentByIdTx(tx, payment.id);
    if (!current) throw new ApiError(404, 'error.payment_not_found');
    if (current.status !== PAYMENT_STATUS.initiated) {
      takenOver = lockedOrder;
      return;
    }
    await updatePaymentRowInTx(tx, updatedPayment);
  });
  if (order.id === 0) {
    if (staleVirtual) throw new ApiError(400, 'error.payment_status_invalid');
    return { takenOver: null };
  }
  if (takenOver) {
    const t = takenOver as OrderEntity;
    if (t.paid_at) return { takenOver: t };
    throw new ApiError(400, 'error.order_status_invalid');
  }

  await db.tx(async (tx) => {
    const lockedOrder = await loadOrderForTx(tx, order.id);
    if (!lockedOrder) throw new ApiError(404, 'error.order_not_found');
    const current = await getPaymentByIdTx(tx, payment.id);
    if (!current) throw new ApiError(404, 'error.payment_not_found');
    const now = new Date().toISOString();
    const newerID = await newerActivePaymentID(tx, lockedOrder.id, payment.id);
    if (lockedOrder.status !== ORDER_STATUS.pendingPayment || newerID !== 0 || current.status !== PAYMENT_STATUS.pending) {
      takenOver = lockedOrder;
      if (current.status !== PAYMENT_STATUS.pending) return;
      current.status = PAYMENT_STATUS.expired;
      current.expired_at = now;
      current.updated_at = now;
      if (newerID !== 0) {
        current.superseded_at = now;
        current.superseded_by_payment_id = newerID;
      }
      await updatePaymentRowInTx(tx, current);
      return;
    }
    await supersedePendingByOrderId(tx, lockedOrder.id, payment.id, now);
  });
  if (takenOver) {
    const t = takenOver as OrderEntity;
    if (t.paid_at) return { takenOver: t };
    throw new ApiError(400, 'error.order_status_invalid');
  }
  return { takenOver: null };
}

// ---------- Create payment ----------

export interface CreatePaymentInput {
  orderId: number;
  channelId: number;
  useBalance: boolean;
  clientIp: string;
  isGuest?: boolean;
  userId?: number;
  requestScheme?: string;
  returnBizType?: string;
  returnBusinessNo?: string;
  returnGuest?: boolean;
}

export interface CreatePaymentResult {
  orderPaid: boolean;
  walletPaidAmount: string;
  onlinePayAmount: string;
  payment: PaymentRow | null;
  channel: PaymentChannel | null;
}

export async function createPayment(
  db: Db,
  env: Record<string, unknown>,
  input: CreatePaymentInput,
  c?: Ctx,
): Promise<CreatePaymentResult> {
  if (!input.orderId) throw new ApiError(400, 'error.payment_invalid');
  const feeCfg = await getPaymentFeeConfig(db);
  const walletCfg = await getWalletConfig(db);
  const walletOnly = walletCfg.wallet_only_payment;
  let useBalance = input.useBalance;
  let channelId = input.channelId;
  if (walletOnly) {
    useBalance = true;
    if (channelId !== 0) throw new ApiError(400, 'error.wallet_only_payment_required');
  }

  const preOrder = await getOrderById(db, input.orderId);
  if (!preOrder) throw new ApiError(404, 'error.order_not_found');
  if (preOrder.parent_id !== null) throw new ApiError(400, 'error.payment_invalid');
  if (preOrder.status !== ORDER_STATUS.pendingPayment) throw new ApiError(400, 'error.order_status_invalid');
  if (preOrder.expires_at && new Date(preOrder.expires_at).getTime() <= Date.now()) {
    throw new ApiError(400, 'error.order_status_invalid');
  }
  if (preOrder.user_id > 0 && (useBalance || parseMoney(preOrder.wallet_paid_amount) > 0n)) {
    await ensureWalletAccount(db, preOrder.user_id);
  }

  const nowIso = new Date().toISOString();
  const paymentId = await db.nextId('payments');
  const walletTxnId = await db.nextId('wallet_transactions');
  const resellerConfirmDays = resellerCfg(c?.env ?? env).settlementConfirmDays;
  const profitLedgerId = preOrder.reseller_id ? await db.nextId('reseller_ledger_entries') : 0;
  const profitBalanceId = preOrder.reseller_id ? await db.nextId('reseller_balance_accounts') : 0;
  const fulfillmentIds = new Map<number, number>();
  const walletPaidTargets = preOrder.children.length ? preOrder.children : [preOrder];
  for (const target of walletPaidTargets) {
    const allAuto = target.items.length > 0 && target.items.every((it) => it.fulfillment_type.trim() === 'auto');
    if (allAuto) fulfillmentIds.set(target.id, await db.nextId('fulfillments'));
  }

  let payment: PaymentRow | null = null;
  let order: OrderEntity | null = null;
  let channel: PaymentChannel | null = null;
  let feeRate = 0n;
  let reusedPending = false;
  let orderPaidByWallet = false;

  await db.tx(async (tx) => {
    const lockedOrder = await loadOrderForTx(tx, input.orderId);
    if (!lockedOrder) throw new ApiError(404, 'error.order_not_found');
    if (lockedOrder.parent_id !== null) throw new ApiError(400, 'error.payment_invalid');
    if (lockedOrder.status !== ORDER_STATUS.pendingPayment) throw new ApiError(400, 'error.order_status_invalid');
    if (lockedOrder.expires_at && new Date(lockedOrder.expires_at).getTime() <= Date.now()) {
      throw new ApiError(400, 'error.order_status_invalid');
    }

    if (channelId !== 0) {
      if (!channel) {
        const chRow = await tx.get<Record<string, unknown>>(
          'SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL',
          [channelId],
        );
        if (!chRow) throw new ApiError(404, 'error.payment_channel_not_found');
        const resolved = mapChannel(chRow);
        if (!resolved.is_active) throw new ApiError(400, 'error.payment_channel_inactive');
        const resolvedFeeRate = parseMoney(resolved.fee_rate);
        if (resolvedFeeRate < 0n || resolvedFeeRate > 10000n) {
          throw new ApiError(400, 'error.payment_channel_config_invalid');
        }
        channel = resolved;
        feeRate = resolvedFeeRate;
      }
      validateOrderChannelEligibility(channel, lockedOrder);
      const allItems = [...lockedOrder.items];
      for (const child of lockedOrder.children) allItems.push(...child.items);
      await validateProductPaymentChannel(tx, allItems, channel.id);

      const existing = await getLatestPendingByOrderChannel(tx, lockedOrder.id, channel.id, nowIso);
      if (existing && hasProviderResult(existing)) {
        const legacyFeePayment =
          parseMoney(existing.fee_amount) > 0n &&
          (existing.fee_policy === '' || existing.fee_policy === FEE_POLICY.legacyCustomerSurcharge);
        if (!legacyFeePayment || feeCfg.reuse_legacy_order_fee_payment) {
          await supersedePendingByOrderId(tx, lockedOrder.id, existing.id, nowIso);
          reusedPending = true;
          payment = existing;
          order = lockedOrder;
          return;
        }
      }
    }

    if (useBalance) {
      try {
        await applyOrderWalletBalanceInTx(tx, lockedOrder, true, nowIso, walletTxnId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg === 'insufficient_balance' || msg === 'wallet_not_supported_for_guest') {
          throw new ApiError(400, 'error.payment_invalid');
        }
        throw err;
      }
    } else if (parseMoney(lockedOrder.wallet_paid_amount) > 0n) {
      await releaseOrderWalletBalanceInTx(tx, lockedOrder, 'order_refund', '用户改为在线支付，退回余额', nowIso, walletTxnId);
    }

    const onlineAmount = normalizeOrderAmount(parseMoney(lockedOrder.total_amount) - parseMoney(lockedOrder.wallet_paid_amount));
    if (onlineAmount <= 0n) {
      const walletPaidAmount = normalizeOrderAmount(parseMoney(lockedOrder.wallet_paid_amount));
      const walletPayment: PaymentRow = {
        id: paymentId,
        order_id: lockedOrder.id,
        channel_id: 0,
        provider_type: 'wallet',
        channel_type: 'balance',
        interaction_mode: 'balance',
        amount: formatMoney(walletPaidAmount),
        fee_rate: '0.00',
        fixed_fee: '0.00',
        fee_amount: '0.00',
        fee_policy: FEE_POLICY.none,
        currency: lockedOrder.currency,
        status: PAYMENT_STATUS.success,
        exception_code: '',
        provider_ref: '',
        gateway_order_no: '',
        provider_payload: {},
        pay_url: '',
        qr_code: '',
        created_at: nowIso,
        updated_at: nowIso,
        paid_at: nowIso,
        expired_at: null,
        superseded_at: null,
        superseded_by_payment_id: null,
        callback_at: null,
      };
      await tx.run(
        `INSERT INTO payments (id, order_id, channel_id, provider_type, channel_type, interaction_mode, amount, fee_rate, fixed_fee,
          fee_amount, fee_policy, currency, status, exception_code, provider_ref, gateway_order_no, provider_payload, pay_url, qr_code,
          created_at, updated_at, paid_at)
         VALUES (?, ?, 0, 'wallet', 'balance', 'balance', ?, '0.00', '0.00', '0.00', 'none', ?, 'success', '', '', '', '{}', '', '', ?, ?, ?)`,
        [paymentId, lockedOrder.id, formatMoney(walletPaidAmount), lockedOrder.currency, nowIso, nowIso, nowIso],
      );
      await supersedePendingByOrderId(tx, lockedOrder.id, paymentId, nowIso);
      await markOrderPaidInTx(tx, lockedOrder, nowIso, fulfillmentIds);
      if (lockedOrder.reseller_id) {
        await postOrderProfitInTx(tx, lockedOrder, walletPayment, nowIso, profitLedgerId, profitBalanceId, resellerConfirmDays);
      }
      orderPaidByWallet = true;
      payment = walletPayment;
      order = lockedOrder;
      return;
    }

    if (!channel) {
      if (walletOnly) throw new ApiError(400, 'error.wallet_only_payment_required');
      throw new ApiError(400, 'error.payment_invalid');
    }
    validatePaymentCurrencyForChannel(lockedOrder.currency, channel);
    validatePaymentAmountForChannel(onlineAmount, channel);

    const fixedFee = parseMoney(channel.fixed_fee) > 0n ? parseMoney(channel.fixed_fee) : 0n;
    const amounts = calculatePaymentAmounts(onlineAmount, feeRate, fixedFee, feeCfg.customer_fee_enabled);
    let paymentCurrency = lockedOrder.currency;
    if (shouldUseCNYPaymentCurrency(channel)) paymentCurrency = 'CNY';
    const gatewayOrderNo = generateGatewayOrderNo();
    const newPayment: PaymentRow = {
      id: paymentId,
      order_id: lockedOrder.id,
      channel_id: channel.id,
      provider_type: channel.provider_type,
      channel_type: channel.channel_type,
      interaction_mode: channel.interaction_mode,
      amount: formatMoney(amounts.paymentAmount),
      fee_rate: formatMoney(feeRate),
      fixed_fee: formatMoney(fixedFee),
      fee_amount: formatMoney(amounts.feeAmount),
      fee_policy: amounts.feePolicy,
      currency: paymentCurrency,
      status: PAYMENT_STATUS.initiated,
      exception_code: '',
      provider_ref: '',
      gateway_order_no: gatewayOrderNo,
      provider_payload: {},
      pay_url: '',
      qr_code: '',
      created_at: nowIso,
      updated_at: nowIso,
      paid_at: null,
      expired_at: null,
      superseded_at: null,
      superseded_by_payment_id: null,
      callback_at: null,
    };
    await tx.run(
      `INSERT INTO payments (id, order_id, channel_id, provider_type, channel_type, interaction_mode, amount, fee_rate, fixed_fee,
        fee_amount, fee_policy, currency, status, exception_code, provider_ref, gateway_order_no, provider_payload, pay_url, qr_code,
        created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initiated', '', '', ?, '{}', '', '', ?, ?)`,
      [
        newPayment.id,
        newPayment.order_id,
        newPayment.channel_id,
        newPayment.provider_type,
        newPayment.channel_type,
        newPayment.interaction_mode,
        newPayment.amount,
        newPayment.fee_rate,
        newPayment.fixed_fee,
        newPayment.fee_amount,
        newPayment.fee_policy,
        newPayment.currency,
        newPayment.gateway_order_no,
        nowIso,
        nowIso,
      ],
    );
    await tx.run('UPDATE orders SET online_paid_amount = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
      formatMoney(onlineAmount),
      nowIso,
      lockedOrder.id,
    ]);
    lockedOrder.online_paid_amount = formatMoney(onlineAmount);
    lockedOrder.updated_at = nowIso;
    payment = newPayment;
    order = lockedOrder;
  });

  if (!order) throw new ApiError(500, 'error.order_create_failed');
  const processedOrder = order as OrderEntity;

  if (reusedPending) {
    return {
      payment,
      channel,
      orderPaid: false,
      walletPaidAmount: processedOrder.wallet_paid_amount,
      onlinePayAmount: processedOrder.online_paid_amount,
    };
  }
  if (orderPaidByWallet) {
    await enqueueOrderPaidAsync(db, processedOrder, payment, c);
    return {
      payment: null,
      channel: null,
      orderPaid: true,
      walletPaidAmount: processedOrder.wallet_paid_amount,
      onlinePayAmount: '0.00',
    };
  }
  if (!payment || !channel) throw new ApiError(500, 'error.payment_create_failed');
  const currentPayment = payment as PaymentRow;
  const currentChannel = channel as PaymentChannel;

  const applyResult = await applyProviderPayment(db, env, input, processedOrder, currentChannel, currentPayment, c);
  if (applyResult.takenOver) {
    return {
      payment: null,
      channel: null,
      orderPaid: true,
      walletPaidAmount: applyResult.takenOver.wallet_paid_amount,
      onlinePayAmount: applyResult.takenOver.online_paid_amount,
    };
  }
  const finalPayment = await getPaymentById(db, currentPayment.id);
  return {
    payment: finalPayment ?? currentPayment,
    channel: currentChannel,
    orderPaid: false,
    walletPaidAmount: processedOrder.wallet_paid_amount,
    onlinePayAmount: processedOrder.online_paid_amount,
  };
}

export function createPaymentResponse(result: CreatePaymentResult, channelName = ''): Record<string, unknown> {
  const resp: Record<string, unknown> = {
    order_paid: result.orderPaid,
    wallet_paid_amount: result.walletPaidAmount,
    online_pay_amount: result.onlinePayAmount,
    payable_amount: result.payment?.amount ?? '0.00',
    currency: result.payment?.currency ?? '',
    fee_amount: result.payment?.fee_amount ?? '0.00',
    fee_policy: result.payment?.fee_policy ?? 'none',
  };
  if (result.payment) {
    const p = result.payment;
    const info = extractCryptoWalletInfo(p.provider_type, p.interaction_mode, p.provider_payload);
    resp.payment_id = p.id;
    resp.channel_id = p.channel_id;
    resp.provider_type = p.provider_type;
    resp.channel_type = p.channel_type;
    resp.interaction_mode = p.interaction_mode;
    if (p.pay_url) resp.pay_url = p.pay_url;
    if (p.qr_code) resp.qr_code = p.qr_code;
    if (info.address) resp.wallet_address = info.address;
    if (info.chainAmount) resp.chain_amount = info.chainAmount;
    if (info.chain) resp.chain = info.chain;
    if (info.tokenId) resp.token_id = info.tokenId;
    if (p.expired_at) resp.expires_at = p.expired_at;
    if (channelName) resp.channel_name = channelName;
  }
  return resp;
}

// ---------- Callback facts ----------

export interface PaymentCallbackInput {
  paymentId: number;
  orderNo?: string;
  channelId?: number;
  status: string;
  providerRef?: string;
  amount?: string;
  currency?: string;
  paidAt?: string | null;
  payload?: Record<string, unknown> | null;
  verifiedLegacyDujiaoPayCurrency?: string;
  manualConfirm?: boolean;
  payerIPMismatch?: boolean;
}

function canAdoptVerifiedLegacyDujiaoPayCurrency(payment: PaymentRow, status: string, input: PaymentCallbackInput): boolean {
  if (!payment || payment.provider_type !== 'dujiaopay' || payment.status === PAYMENT_STATUS.success || status !== PAYMENT_STATUS.success) {
    return false;
  }
  const verifiedCurrency = (input.verifiedLegacyDujiaoPayCurrency || '').trim().toUpperCase();
  const callbackCurrency = (input.currency || '').trim().toUpperCase();
  if (!verifiedCurrency || verifiedCurrency !== callbackCurrency) return false;
  const amount = parseMoney(input.amount);
  if (amount <= 0n || amount !== parseMoney(payment.amount)) return false;
  if (payment.provider_payload && Object.prototype.hasOwnProperty.call(payment.provider_payload, 'fiat_currency_sent')) {
    return false;
  }
  return true;
}

function adoptVerifiedLegacyDujiaoPayCurrency(payment: PaymentRow, status: string, input: PaymentCallbackInput): boolean {
  if (!canAdoptVerifiedLegacyDujiaoPayCurrency(payment, status, input)) return false;
  const currency = (input.verifiedLegacyDujiaoPayCurrency || '').trim().toUpperCase();
  payment.currency = currency;
  payment.provider_payload = { ...(payment.provider_payload ?? {}), fiat_currency_sent: currency };
  return true;
}

function validateCallbackPaymentFacts(payment: PaymentRow, businessOrderNo: string, status: string, input: PaymentCallbackInput): void {
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  if (input.channelId && input.channelId !== payment.channel_id) throw new ApiError(400, 'error.payment_invalid');
  if (!matchesBusinessOrderNo(input.orderNo || '', businessOrderNo, payment)) throw new ApiError(400, 'error.payment_invalid');
  const currency = (input.currency || '').trim();
  if (status === PAYMENT_STATUS.success) {
    if (!currency) throw new ApiError(400, 'error.payment_currency_mismatch');
    if (parseMoney(input.amount) <= 0n) throw new ApiError(400, 'error.payment_amount_mismatch');
  }
  if (
    currency !== '' &&
    currency.toLowerCase() !== payment.currency.trim().toLowerCase() &&
    !canAdoptVerifiedLegacyDujiaoPayCurrency(payment, status, input)
  ) {
    throw new ApiError(400, 'error.payment_currency_mismatch');
  }
  const amount = parseMoney(input.amount);
  if (amount !== 0n && amount !== parseMoney(payment.amount)) {
    throw new ApiError(400, 'error.payment_amount_mismatch');
  }
}

async function updateCallbackMetaInTx(
  tx: Tx,
  payment: PaymentRow,
  status: string,
  input: PaymentCallbackInput,
  nowIso: string,
): Promise<PaymentRow> {
  let updated = adoptVerifiedLegacyDujiaoPayCurrency(payment, status, input);
  if (input.providerRef && !payment.provider_ref) {
    payment.provider_ref = input.providerRef;
    updated = true;
  }
  if (input.payload) {
    payment.provider_payload = mergeProviderPayload(payment.provider_payload, input.payload);
    updated = true;
  }
  if (status && payment.status !== status) {
    payment.status = status;
    updated = true;
  }
  if (payment.status === PAYMENT_STATUS.success && payment.paid_at === null && input.paidAt) {
    payment.paid_at = input.paidAt;
    updated = true;
  }
  if (updated) {
    payment.callback_at = nowIso;
    payment.updated_at = nowIso;
    await updatePaymentRowInTx(tx, payment);
  }
  return payment;
}

async function updateCallbackMeta(db: Db, payment: PaymentRow, status: string, input: PaymentCallbackInput): Promise<PaymentRow> {
  let updated = adoptVerifiedLegacyDujiaoPayCurrency(payment, status, input);
  if (input.providerRef && !payment.provider_ref) {
    payment.provider_ref = input.providerRef;
    updated = true;
  }
  if (input.payload) {
    payment.provider_payload = mergeProviderPayload(payment.provider_payload, input.payload);
    updated = true;
  }
  if (status && payment.status !== status) {
    payment.status = status;
    updated = true;
  }
  if (payment.status === PAYMENT_STATUS.success && payment.paid_at === null && input.paidAt) {
    payment.paid_at = input.paidAt;
    updated = true;
  }
  if (updated) {
    const nowIso = new Date().toISOString();
    payment.callback_at = nowIso;
    payment.updated_at = nowIso;
    await updatePaymentRow(db, payment);
  }
  return payment;
}

// ---------- Handle callback ----------

export async function handleCallback(db: Db, input: PaymentCallbackInput, c?: Ctx): Promise<PaymentRow> {
  if (!input.paymentId) throw new ApiError(400, 'error.payment_invalid');
  const status = normalizePaymentStatus(input.status);
  if (!isPaymentStatusValid(status)) throw new ApiError(400, 'error.payment_status_invalid');

  const payment = await getPaymentById(db, input.paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  if (payment.order_id === 0) {
    return handleWalletRechargeCallback(db, payment, status, input, c);
  }

  const order = await getOrderById(db, payment.order_id);
  if (!order) throw new ApiError(404, 'error.order_not_found');
  if (input.channelId && input.channelId !== payment.channel_id) throw new ApiError(400, 'error.payment_invalid');
  if (!matchesBusinessOrderNo(input.orderNo || '', order.order_no, payment)) throw new ApiError(400, 'error.payment_invalid');
  validateCallbackPaymentFacts(payment, order.order_no, status, input);

  if (payment.status === PAYMENT_STATUS.success && !input.manualConfirm) {
    return updateCallbackMeta(db, payment, PAYMENT_STATUS.success, input);
  }
  if (payment.status === status && !input.manualConfirm) {
    return updateCallbackMeta(db, payment, status, input);
  }

  const nowIso = new Date().toISOString();
  const releaseTxnId = await db.nextId('wallet_transactions');
  const underpaidTxnId = await db.nextId('wallet_transactions');
  const reopenCouponUsageId = await db.nextId('coupon_usages');
  const resellerConfirmDays = resellerCfg(c?.env ?? {}).settlementConfirmDays;
  const profitLedgerId = order.reseller_id ? await db.nextId('reseller_ledger_entries') : 0;
  const profitBalanceId = order.reseller_id ? await db.nextId('reseller_balance_accounts') : 0;
  const fulfillmentIds = new Map<number, number>();
  const targets = order.children.length ? order.children : [order];
  for (const target of targets) {
    const allAuto = target.items.length > 0 && target.items.every((it) => it.fulfillment_type.trim() === 'auto');
    if (allAuto && !target.fulfillment) fulfillmentIds.set(target.id, await db.nextId('fulfillments'));
  }
  if (order.user_id > 0) await ensureWalletAccount(db, order.user_id);

  let updated: PaymentRow = payment;
  let processedOrder: OrderEntity = order;
  let orderPaid = false;

  await db.tx(async (tx) => {
    const lockedOrder = await loadOrderForTx(tx, order.id);
    if (!lockedOrder) throw new ApiError(404, 'error.order_not_found');
    const lockedPayment = await getPaymentByIdTx(tx, payment.id);
    if (!lockedPayment) throw new ApiError(404, 'error.payment_not_found');
    validateCallbackPaymentFacts(lockedPayment, lockedOrder.order_no, status, input);
    adoptVerifiedLegacyDujiaoPayCurrency(lockedPayment, status, input);
    updated = lockedPayment;
    processedOrder = lockedOrder;

    let manualRecover = false;
    let reopened = false;
    if (input.manualConfirm) {
      if (
        status !== PAYMENT_STATUS.success ||
        lockedOrder.paid_at !== null ||
        (lockedOrder.status !== ORDER_STATUS.pendingPayment && lockedOrder.status !== ORDER_STATUS.canceled)
      ) {
        throw new ApiError(400, 'error.order_status_invalid');
      }
      if (lockedPayment.exception_code === EXCEPTION.underpaid) {
        throw new ApiError(400, 'error.payment_underpaid_credited');
      }
      manualRecover = true;
      if (lockedOrder.status === ORDER_STATUS.canceled) {
        await reopenCanceledOrderInTx(tx, lockedOrder, nowIso, reopenCouponUsageId);
        reopened = true;
      }
    }

    if (lockedPayment.status === PAYMENT_STATUS.success && !manualRecover) {
      await updateCallbackMetaInTx(tx, lockedPayment, PAYMENT_STATUS.success, input, nowIso);
      return;
    }
    if (lockedPayment.status === status && !manualRecover) {
      await updateCallbackMetaInTx(tx, lockedPayment, status, input, nowIso);
      return;
    }

    const orderOpen = lockedOrder.status === ORDER_STATUS.pendingPayment && lockedOrder.paid_at === null;
    const requiredOnlineAmount = normalizeOrderAmount(
      parseMoney(lockedOrder.total_amount) - parseMoney(lockedOrder.wallet_paid_amount),
    );
    const coveredOnlineAmount = paymentCoveredOrderAmount(lockedPayment, parseMoney(input.amount));
    const underpaid = status === PAYMENT_STATUS.success && orderOpen && coveredOnlineAmount < requiredOnlineAmount;

    if (manualRecover && underpaid) {
      if (reopened) throw new ApiError(400, 'error.payment_canceled_order_underpaid');
      throw new ApiError(400, 'error.payment_amount_mismatch');
    }

    const ipMismatch = status === PAYMENT_STATUS.success && Boolean(input.payerIPMismatch) && !manualRecover;
    const canFulfillOrder = status === PAYMENT_STATUS.success && orderOpen && !underpaid && !ipMismatch;
    if (manualRecover && !canFulfillOrder) throw new ApiError(400, 'error.order_status_invalid');

    if (status === PAYMENT_STATUS.success) {
      const paidAt = input.paidAt || nowIso;
      if (!(manualRecover && lockedPayment.paid_at !== null)) {
        lockedPayment.paid_at = paidAt;
      }
      if (ipMismatch) {
        lockedPayment.exception_code = EXCEPTION.payerIpMismatch;
      } else if (underpaid) {
        lockedPayment.exception_code = EXCEPTION.underpaid;
      } else if (lockedPayment.superseded_at !== null) {
        lockedPayment.exception_code = EXCEPTION.superseded;
      } else if (!canFulfillOrder) {
        lockedPayment.exception_code = lockedOrder.paid_at !== null ? EXCEPTION.duplicate : EXCEPTION.closedOrder;
      }
    } else if (status === PAYMENT_STATUS.expired) {
      lockedPayment.expired_at = nowIso;
    }

    if (manualRecover && canFulfillOrder) {
      lockedPayment.exception_code = '';
    }

    lockedPayment.status = status;
    lockedPayment.callback_at = nowIso;
    lockedPayment.updated_at = nowIso;
    if (input.providerRef) lockedPayment.provider_ref = input.providerRef;
    if (input.payload) {
      lockedPayment.provider_payload = mergeProviderPayload(lockedPayment.provider_payload, input.payload);
    }
    await updatePaymentRowInTx(tx, lockedPayment);

    if (status === PAYMENT_STATUS.success) {
      await expirePendingByOrderIds(tx, [lockedOrder.id], nowIso);
    }
    if (canFulfillOrder) {
      await markOrderPaidInTx(tx, lockedOrder, nowIso, fulfillmentIds);
      if (lockedOrder.reseller_id) {
        await postOrderProfitInTx(tx, lockedOrder, lockedPayment, nowIso, profitLedgerId, profitBalanceId, resellerConfirmDays);
      }
      orderPaid = true;
    }
    if (underpaid && !ipMismatch) {
      await creditUnderpaidToWalletInTx(tx, lockedOrder, lockedPayment, coveredOnlineAmount, nowIso, underpaidTxnId);
    }
    if (
      (status === PAYMENT_STATUS.failed || status === PAYMENT_STATUS.expired) &&
      lockedOrder.status === ORDER_STATUS.pendingPayment &&
      lockedPayment.superseded_at === null
    ) {
      const newerID = await newerActivePaymentID(tx, lockedOrder.id, lockedPayment.id);
      if (newerID === 0) {
        await releaseOrderWalletBalanceInTx(tx, lockedOrder, 'order_refund', '在线支付失败，退回余额', nowIso, releaseTxnId);
      }
    }
  });

  if (orderPaid) {
    await enqueueOrderPaidAsync(db, processedOrder, updated, c);
  }
  return updated;
}

// ---------- Wallet recharge callback ----------

function canApplyWalletRechargeCallback(paymentStatus: string, rechargeStatus: string, targetStatus: string): boolean {
  if (rechargeStatus === 'partially_refunded' || rechargeStatus === 'refunded') return false;
  if (targetStatus === PAYMENT_STATUS.success) return true;
  if (paymentStatus === PAYMENT_STATUS.success || rechargeStatus === 'success') return false;
  if (paymentStatus === PAYMENT_STATUS.failed || rechargeStatus === 'failed') return false;
  if (paymentStatus === PAYMENT_STATUS.expired || rechargeStatus === 'expired') return false;
  return true;
}

function paymentDeadlinePassed(payment: PaymentRow, nowIso: string): boolean {
  if (!payment.expired_at) return false;
  const deadline = new Date(payment.expired_at).getTime();
  if (Number.isNaN(deadline)) return false;
  const now = new Date(nowIso).getTime();
  if (Number.isNaN(now)) return false;
  return deadline <= now;
}

async function handleWalletRechargeCallback(
  db: Db,
  payment: PaymentRow,
  status: string,
  input: PaymentCallbackInput,
  c?: Ctx,
): Promise<PaymentRow> {
  const rechargeRow = await db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_recharge_orders WHERE payment_id = ? AND deleted_at IS NULL',
    [payment.id],
  );
  if (!rechargeRow) throw new ApiError(404, 'error.payment_not_found');
  validateCallbackPaymentFacts(payment, rowString(rechargeRow.recharge_no), status, input);

  const site = await getSiteConfig(db);
  const siteCurrency = (site.currency || 'CNY').toUpperCase();
  const rechargeId = rowInt(rechargeRow.id);
  const userId = rowInt(rechargeRow.user_id);
  const nowIso = new Date().toISOString();
  const creditTxnId = await db.nextId('wallet_transactions');
  if (userId > 0) await ensureWalletAccount(db, userId);

  let updated: PaymentRow = payment;
  let newlySucceeded = false;

  await db.tx(async (tx) => {
    const lockedPayment = await getPaymentByIdTx(tx, payment.id);
    if (!lockedPayment) throw new ApiError(500, 'error.payment_update_failed');
    const lockedRecharge = await tx.get<Record<string, unknown>>(
      'SELECT * FROM wallet_recharge_orders WHERE payment_id = ? AND deleted_at IS NULL',
      [payment.id],
    );
    if (!lockedRecharge) throw new ApiError(404, 'error.payment_not_found');
    validateCallbackPaymentFacts(lockedPayment, rowString(lockedRecharge.recharge_no), status, input);
    const rechargeStatus = rowString(lockedRecharge.status);
    if (
      input.manualConfirm &&
      rechargeStatus !== 'pending' &&
      rechargeStatus !== 'expired' &&
      rechargeStatus !== 'failed' &&
      rechargeStatus !== 'success'
    ) {
      throw new ApiError(400, 'error.recharge_status_invalid');
    }
    adoptVerifiedLegacyDujiaoPayCurrency(lockedPayment, status, input);
    updated = lockedPayment;

    if (lockedPayment.status === PAYMENT_STATUS.success && (!input.manualConfirm || rechargeStatus === 'success')) {
      await updateCallbackMetaInTx(tx, lockedPayment, PAYMENT_STATUS.success, input, nowIso);
      return;
    }
    if (lockedPayment.status === status && !input.manualConfirm) {
      await updateCallbackMetaInTx(tx, lockedPayment, status, input, nowIso);
      return;
    }
    if (!canApplyWalletRechargeCallback(lockedPayment.status, rechargeStatus, status)) {
      await updateCallbackMetaInTx(tx, lockedPayment, lockedPayment.status, input, nowIso);
      return;
    }

    if (status === PAYMENT_STATUS.success) {
      const paidAt = input.paidAt || nowIso;
      if (!input.manualConfirm || lockedPayment.paid_at === null) lockedPayment.paid_at = paidAt;
    } else if (status === PAYMENT_STATUS.expired) {
      lockedPayment.expired_at = nowIso;
    }
    const ipMismatch = status === PAYMENT_STATUS.success && Boolean(input.payerIPMismatch) && !input.manualConfirm;
    let canCredit =
      status === PAYMENT_STATUS.success &&
      !ipMismatch &&
      (Boolean(input.manualConfirm) ||
        (rechargeStatus === 'pending' &&
          !paymentDeadlinePassed(lockedPayment, nowIso) &&
          (lockedPayment.status === PAYMENT_STATUS.pending || lockedPayment.status === PAYMENT_STATUS.initiated)));
    let nextRechargeStatus = rechargeStatus;
    if (canCredit && rowString(lockedRecharge.currency).trim().toLowerCase() !== siteCurrency.toLowerCase()) {
      if (input.manualConfirm) throw new ApiError(400, 'error.payment_currency_mismatch');
      canCredit = false;
      nextRechargeStatus = 'failed';
      await tx.run('UPDATE wallet_recharge_orders SET status = ?, updated_at = ? WHERE id = ?', ['failed', nowIso, rechargeId]);
    }
    if (status === PAYMENT_STATUS.success) {
      if (canCredit) lockedPayment.exception_code = '';
      else if (ipMismatch) lockedPayment.exception_code = EXCEPTION.payerIpMismatch;
      else lockedPayment.exception_code = EXCEPTION.closedOrder;
    }
    lockedPayment.status = status;
    lockedPayment.callback_at = nowIso;
    lockedPayment.updated_at = nowIso;
    if (input.providerRef) lockedPayment.provider_ref = input.providerRef;
    if (input.payload) {
      lockedPayment.provider_payload = mergeProviderPayload(lockedPayment.provider_payload, input.payload);
    }
    await updatePaymentRowInTx(tx, lockedPayment);

    if (rechargeStatus === 'success') return;

    if (status === PAYMENT_STATUS.success) {
      if (!canCredit) return;
      const amount = parseMoney(lockedRecharge.amount);
      if (amount <= 0n) throw new ApiError(400, 'error.bad_request');
      const reference = `recharge:${rechargeId}:success`;
      const existing = await tx.get<Record<string, unknown>>(
        'SELECT id FROM wallet_transactions WHERE reference = ? AND deleted_at IS NULL',
        [reference],
      );
      if (!existing) {
        const account = await tx.get<Record<string, unknown>>(
          'SELECT * FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
          [userId],
        );
        if (!account) throw new ApiError(500, 'error.payment_update_failed');
        const before = parseMoney(account.balance);
        const after = before + amount;
        await tx.run('UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL', [
          formatMoney(after),
          nowIso,
          userId,
        ]);
        await tx.guard(
          `(SELECT balance FROM wallet_accounts WHERE user_id = ${userId} AND deleted_at IS NULL) = ${formatMoney(after)}`,
        );
        await tx.run(
          `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
            balance_before, balance_after, currency, reference, remark, created_at, updated_at)
           VALUES (?, ?, NULL, NULL, ?, 'recharge', 'in', ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            creditTxnId,
            userId,
            rechargeId,
            formatMoney(amount),
            formatMoney(before),
            formatMoney(after),
            rowString(lockedRecharge.currency) || 'CNY',
            reference,
            rowString(lockedRecharge.remark).trim() || '在线充值到账',
            nowIso,
            nowIso,
          ],
        );
      }
      newlySucceeded = true;
      const paidAt = lockedPayment.paid_at || nowIso;
      await tx.run(`UPDATE wallet_recharge_orders SET status = 'success', paid_at = ?, updated_at = ? WHERE id = ?`, [
        paidAt,
        nowIso,
        rechargeId,
      ]);
      return;
    }
    if (status === PAYMENT_STATUS.failed) nextRechargeStatus = 'failed';
    else if (status === PAYMENT_STATUS.expired) nextRechargeStatus = 'expired';
    else nextRechargeStatus = 'pending';
    await tx.run('UPDATE wallet_recharge_orders SET status = ?, updated_at = ? WHERE id = ?', [
      nextRechargeStatus,
      nowIso,
      rechargeId,
    ]);
  });

  if (newlySucceeded) {
    const reloaded = await db.get<Record<string, unknown>>(
      'SELECT * FROM wallet_recharge_orders WHERE payment_id = ? AND deleted_at IS NULL',
      [payment.id],
    );
    const recharge = reloaded ?? rechargeRow;
    const amountStr = formatMoney(parseMoney(recharge.amount));
    const currency = rowString(recharge.currency) || 'CNY';
    if (userId > 0) {
      try {
        await onRechargeCompleted(db, userId, amountStr);
      } catch (err) {
        console.warn('[memberlevel] onRechargeCompleted failed', err);
      }
    }
    if (c) {
      try {
        await enqueueNotificationEvent(c, {
          eventType: 'wallet_recharge_success',
          bizType: 'wallet_recharge',
          bizId: rechargeId,
          data: await buildWalletRechargeNotificationPayload(
            db,
            {
              id: rechargeId,
              recharge_no: rowString(recharge.recharge_no),
              user_id: userId,
              amount: amountStr,
              currency,
              provider_type: rowString(recharge.provider_type),
              channel_type: rowString(recharge.channel_type),
            },
            { id: updated.id, provider_type: updated.provider_type, channel_type: updated.channel_type },
          ),
        });
      } catch (err) {
        console.warn('[payment] recharge notification failed', err);
      }
    }
    await notifyBotWalletRechargeSucceeded(c, {
      recharge_no: rowString(recharge.recharge_no),
      user_id: userId,
      amount: amountStr,
      currency,
    });
  }
  return updated;
}

// ---------- Wallet recharge payment ----------

export interface CreateRechargeInput {
  userId: number;
  channelId: number;
  amount: string;
  currency?: string;
  remark?: string;
  clientIp: string;
  requestScheme?: string;
}

export async function createWalletRechargePayment(
  db: Db,
  env: Record<string, unknown>,
  input: CreateRechargeInput,
  c?: Ctx,
): Promise<{ recharge: Record<string, unknown>; payment: PaymentRow }> {
  if (!input.userId || !input.channelId) throw new ApiError(400, 'error.payment_invalid');
  const amount = parseMoney(input.amount);
  if (amount <= 0n) throw new ApiError(400, 'error.bad_request');
  const channel = await getChannelById(db, input.channelId);
  if (!channel) throw new ApiError(404, 'error.payment_channel_not_found');
  if (!channel.is_active) throw new ApiError(400, 'error.payment_channel_inactive');
  const userRow = await db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [input.userId]);
  if (!userRow) throw new ApiError(400, 'error.payment_invalid');
  const user = { id: rowInt(userRow.id), memberLevelId: rowInt(userRow.member_level_id) };
  validateWalletChannelEligibility(channel, user);
  await validateWalletRechargeChannel(db, channel.id);

  const feeRate = parseMoney(channel.fee_rate);
  if (feeRate < 0n || feeRate > 10000n) throw new ApiError(400, 'error.payment_channel_config_invalid');
  const fixedFee = parseMoney(channel.fixed_fee);
  if (fixedFee < 0n || fixedFee >= 1000000n) throw new ApiError(400, 'error.payment_channel_config_invalid');
  validatePaymentAmountForChannel(amount, channel);

  const feeCfg = await getPaymentFeeConfig(db);
  const amounts = calculatePaymentAmounts(amount, feeRate, fixedFee, feeCfg.customer_fee_enabled);
  const site = await getSiteConfig(db);
  let currency = (site.currency || 'CNY').toUpperCase();
  const requestedCurrency = (input.currency || '').trim().toUpperCase();
  if (requestedCurrency && requestedCurrency !== currency) {
    throw new ApiError(400, 'error.payment_currency_mismatch');
  }
  validatePaymentCurrencyForChannel(currency, channel);
  if (shouldUseCNYPaymentCurrency(channel)) currency = 'CNY';

  const now = new Date();
  const nowIso = now.toISOString();
  const expireMinutes = await resolveExpireMinutes(db);
  const expiresAt = new Date(now.getTime() + expireMinutes * 60000).toISOString();
  const paymentId = await db.nextId('payments');
  const rechargeId = await db.nextId('wallet_recharge_orders');
  const rechargeNo = generateRechargeNo();
  const gatewayOrderNo = generateGatewayOrderNo();
  const remark = (input.remark || '').trim() || '余额充值';

  await db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO payments (id, order_id, channel_id, provider_type, channel_type, interaction_mode, amount, fee_rate, fixed_fee,
        fee_amount, fee_policy, currency, status, exception_code, provider_ref, gateway_order_no, provider_payload, pay_url, qr_code,
        created_at, updated_at, expired_at)
       VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initiated', '', '', ?, '{}', '', '', ?, ?, ?)`,
      [
        paymentId,
        channel.id,
        channel.provider_type,
        channel.channel_type,
        channel.interaction_mode,
        formatMoney(amounts.paymentAmount),
        formatMoney(feeRate),
        formatMoney(fixedFee),
        formatMoney(amounts.feeAmount),
        amounts.feePolicy,
        currency,
        gatewayOrderNo,
        nowIso,
        nowIso,
        expiresAt,
      ],
    );
    await tx.run(
      `INSERT INTO wallet_recharge_orders (id, recharge_no, user_id, payment_id, channel_id, provider_type, channel_type,
        interaction_mode, amount, payable_amount, fee_rate, fee_amount, refunded_amount, currency, status, remark, client_ip,
        created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '0.00', ?, 'pending', ?, ?, ?, ?)`,
      [
        rechargeId,
        rechargeNo,
        input.userId,
        paymentId,
        channel.id,
        channel.provider_type,
        channel.channel_type,
        channel.interaction_mode,
        formatMoney(amount),
        formatMoney(amounts.paymentAmount),
        formatMoney(feeRate),
        formatMoney(amounts.feeAmount),
        currency,
        remark,
        (input.clientIp || '').trim(),
        nowIso,
        nowIso,
      ],
    );
  });

  const payment = await getPaymentById(db, paymentId);
  if (!payment) throw new ApiError(500, 'error.payment_create_failed');
  const virtualOrder = { id: 0, order_no: rechargeNo, user_id: input.userId, guest_email: '' };
  try {
    await applyProviderPayment(
      db,
      env,
      {
        clientIp: input.clientIp,
        requestScheme: input.requestScheme,
        returnBizType: 'recharge',
        returnBusinessNo: rechargeNo,
      },
      virtualOrder,
      channel,
      payment,
      c,
    );
  } catch (err) {
    await failRechargeAttempt(db, paymentId);
    throw err;
  }

  const reloadedPayment = await getPaymentById(db, paymentId);
  const reloadedRecharge = await db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_recharge_orders WHERE payment_id = ? AND deleted_at IS NULL',
    [paymentId],
  );
  return {
    recharge: reloadedRecharge ?? {},
    payment: reloadedPayment ?? payment,
  };
}

async function failRechargeAttempt(db: Db, paymentId: number): Promise<void> {
  try {
    await db.tx(async (tx) => {
      const current = await getPaymentByIdTx(tx, paymentId);
      if (!current) return;
      if (current.status !== PAYMENT_STATUS.initiated && current.status !== PAYMENT_STATUS.pending) return;
      const recharge = await tx.get<Record<string, unknown>>(
        'SELECT * FROM wallet_recharge_orders WHERE payment_id = ? AND deleted_at IS NULL',
        [paymentId],
      );
      const rechargeStatus = recharge ? rowString(recharge.status) : '';
      if (rechargeStatus === 'success' || rechargeStatus === 'partially_refunded' || rechargeStatus === 'refunded') return;
      const failedAt = new Date().toISOString();
      current.status = PAYMENT_STATUS.failed;
      current.updated_at = failedAt;
      await updatePaymentRowInTx(tx, current);
      if (!recharge) return;
      await tx.run('UPDATE wallet_recharge_orders SET status = ?, updated_at = ? WHERE id = ?', [
        'failed',
        failedAt,
        rowInt(recharge.id),
      ]);
    });
  } catch (err) {
    console.warn('[payment] failRechargeAttempt failed', paymentId, err);
  }
}

export async function expireWalletRechargePayment(db: Db, paymentId: number): Promise<PaymentRow | null> {
  if (!paymentId) throw new ApiError(400, 'error.payment_invalid');
  let output: PaymentRow | null = null;
  await db.tx(async (tx) => {
    const payment = await getPaymentByIdTx(tx, paymentId);
    if (!payment) throw new ApiError(404, 'error.payment_not_found');
    if (payment.order_id !== 0) {
      output = payment;
      return;
    }
    const recharge = await tx.get<Record<string, unknown>>(
      'SELECT * FROM wallet_recharge_orders WHERE payment_id = ? AND deleted_at IS NULL',
      [payment.id],
    );
    if (!recharge) throw new ApiError(404, 'error.payment_not_found');
    const rechargeStatus = rowString(recharge.status);
    const canExpire =
      rechargeStatus === 'pending' &&
      payment.status !== PAYMENT_STATUS.success &&
      payment.status !== PAYMENT_STATUS.failed &&
      payment.status !== PAYMENT_STATUS.expired &&
      (payment.status === PAYMENT_STATUS.initiated || payment.status === PAYMENT_STATUS.pending);
    if (!canExpire) {
      output = payment;
      return;
    }
    const nowIso = new Date().toISOString();
    payment.status = PAYMENT_STATUS.expired;
    payment.expired_at = nowIso;
    payment.updated_at = nowIso;
    await updatePaymentRowInTx(tx, payment);
    await tx.run('UPDATE wallet_recharge_orders SET status = ?, updated_at = ? WHERE id = ?', [
      'expired',
      nowIso,
      rowInt(recharge.id),
    ]);
    output = payment;
  });
  return output;
}

// ---------- Capture / manual confirm ----------

export async function capturePayment(db: Db, paymentId: number, c?: Ctx): Promise<PaymentRow> {
  if (!paymentId) throw new ApiError(400, 'error.payment_invalid');
  const payment = await getPaymentById(db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  if (payment.status === PAYMENT_STATUS.success) return payment;
  const channel = await getChannelById(db, payment.channel_id);
  if (!channel) throw new ApiError(404, 'error.payment_channel_not_found');
  if (channel.provider_type.trim().toLowerCase() !== 'official') {
    throw new ApiError(400, 'error.payment_provider_not_supported');
  }
  if (!payment.provider_ref.trim()) throw new ApiError(400, 'error.payment_invalid');
  await validateGatewayConfig(channel.provider_type, channel.channel_type, channel.config_json, channel.interaction_mode);
  const queryResult = await queryGatewayPayment(
    channel.provider_type,
    channel.channel_type,
    channel.config_json,
    payment.provider_ref,
  );
  const status = (queryResult.status || '').trim() || PAYMENT_STATUS.pending;
  return handleCallback(
    db,
    {
      paymentId: payment.id,
      channelId: channel.id,
      status,
      providerRef: pickFirstNonEmpty(queryResult.providerRef, payment.provider_ref),
      amount: queryResult.amount,
      currency: (queryResult.currency || '').trim().toUpperCase(),
      paidAt: queryResult.paidAt,
      payload: queryResult.payload ?? {},
    },
    c,
  );
}

export interface ManualConfirmPaymentInput {
  orderId: number;
  paymentId: number;
  adminId: number;
  providerRef?: string;
  remark?: string;
}

export async function manualConfirmPayment(db: Db, input: ManualConfirmPaymentInput, c?: Ctx): Promise<PaymentRow> {
  if (!input.orderId || !input.adminId || !input.paymentId) throw new ApiError(400, 'error.payment_invalid');
  const order = await getOrderById(db, input.orderId);
  if (!order) throw new ApiError(404, 'error.order_not_found');
  if (
    order.parent_id !== null ||
    order.paid_at !== null ||
    (order.status !== ORDER_STATUS.pendingPayment && order.status !== ORDER_STATUS.canceled)
  ) {
    throw new ApiError(400, 'error.order_status_invalid');
  }
  const payment = await getPaymentById(db, input.paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  if (payment.order_id !== order.id) throw new ApiError(400, 'error.payment_invalid');
  if (payment.exception_code === EXCEPTION.underpaid) throw new ApiError(400, 'error.payment_underpaid_credited');

  const ref = (input.providerRef || '').trim();
  const callbackRef = payment.provider_ref.trim() === '' ? ref : '';
  const nowIso = new Date().toISOString();
  return handleCallback(
    db,
    {
      paymentId: payment.id,
      orderNo: order.order_no,
      channelId: payment.channel_id,
      status: PAYMENT_STATUS.success,
      providerRef: callbackRef,
      amount: payment.amount,
      currency: payment.currency,
      payload: {
        manual_confirm: {
          admin_id: input.adminId,
          remark: (input.remark || '').trim(),
          provider_ref: ref,
          previous_order_status: order.status,
          previous_payment_status: payment.status,
          confirmed_at: nowIso,
        },
      },
      manualConfirm: true,
    },
    c,
  );
}

export interface ManualConfirmRechargeInput {
  rechargeId: number;
  paymentId: number;
  adminId: number;
  providerRef?: string;
  remark?: string;
}

export async function manualConfirmWalletRecharge(
  db: Db,
  input: ManualConfirmRechargeInput,
  c?: Ctx,
): Promise<PaymentRow> {
  if (!input.rechargeId || !input.adminId || !input.paymentId) throw new ApiError(400, 'error.payment_invalid');
  const recharge = await db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL',
    [input.rechargeId],
  );
  if (!recharge) throw new ApiError(404, 'error.payment_not_found');
  const payment = await getPaymentById(db, rowInt(recharge.payment_id));
  if (!payment || payment.order_id !== 0 || payment.id !== input.paymentId) {
    throw new ApiError(400, 'error.payment_invalid');
  }
  const ref = (input.providerRef || '').trim();
  const callbackRef = payment.provider_ref.trim() === '' ? ref : '';
  return handleCallback(
    db,
    {
      paymentId: payment.id,
      channelId: payment.channel_id,
      orderNo: rowString(recharge.recharge_no),
      providerRef: callbackRef,
      status: PAYMENT_STATUS.success,
      amount: payment.amount,
      currency: payment.currency,
      payload: {
        manual_confirm: {
          admin_id: input.adminId,
          remark: (input.remark || '').trim(),
          provider_ref: ref,
          confirmed_at: new Date().toISOString(),
        },
      },
      manualConfirm: true,
    },
    c,
  );
}

// ---------- Sync callback / webhook ----------

async function findWebhookPayment(db: Db, channelId: number, result: GatewayCallbackResult): Promise<PaymentRow> {
  if (!result) throw new ApiError(404, 'error.payment_not_found');
  const orderNo = (result.orderNo || '').trim();
  if (orderNo) {
    const payment = await getPaymentByGatewayOrderNo(db, orderNo);
    if (payment && payment.channel_id === channelId) return payment;
  }
  const providerRef = (result.providerRef || '').trim();
  if (providerRef) {
    const payment = await getLatestPaymentByProviderRef(db, providerRef);
    if (payment && payment.channel_id === channelId) return payment;
  }
  throw new ApiError(404, 'error.payment_not_found');
}

async function loadExpectedOrderClientIP(db: Db, payment: PaymentRow): Promise<string> {
  if (payment.order_id > 0) {
    const order = await db.get<Record<string, unknown>>('SELECT client_ip FROM orders WHERE id = ? AND deleted_at IS NULL', [
      payment.order_id,
    ]);
    if (!order) throw new ApiError(404, 'error.order_not_found');
    return rowString(order.client_ip).trim();
  }
  const recharge = await db.get<Record<string, unknown>>(
    'SELECT client_ip FROM wallet_recharge_orders WHERE payment_id = ? AND deleted_at IS NULL',
    [payment.id],
  );
  if (!recharge) throw new ApiError(404, 'error.payment_not_found');
  return rowString(recharge.client_ip).trim();
}

function evaluatePayerIPMatch(rawOrderIP: string, rawPayerIP: string): {
  matched: boolean;
  reasonCode: string;
  reason: string;
  orderIP: string;
  payerIP: string;
} {
  const orderNorm = normalizeClientIpStrict(rawOrderIP);
  const payerNorm = normalizeClientIpStrict(rawPayerIP);
  const displayOrderIP = orderNorm.ip || rawOrderIP.trim();
  const displayPayerIP = payerNorm.ip || rawPayerIP.trim();
  if (!orderNorm.valid) {
    return {
      matched: false,
      reasonCode: 'order_ip_missing',
      reason: '下单 IP 缺失或无效，无法确认与支付 IP 一致',
      orderIP: displayOrderIP,
      payerIP: displayPayerIP,
    };
  }
  if (!payerNorm.valid) {
    return {
      matched: false,
      reasonCode: 'payer_ip_missing',
      reason: '易支付未返回有效支付 IP（clientip），无法确认与下单 IP 一致',
      orderIP: orderNorm.ip,
      payerIP: displayPayerIP,
    };
  }
  if (orderNorm.ip !== payerNorm.ip) {
    return {
      matched: false,
      reasonCode: 'ip_mismatch',
      reason: '支付 IP 与下单 IP 不一致，已拒绝完成订单',
      orderIP: orderNorm.ip,
      payerIP: payerNorm.ip,
    };
  }
  return { matched: true, reasonCode: '', reason: '', orderIP: orderNorm.ip, payerIP: payerNorm.ip };
}

async function verifySyncCallbackPayerIP(
  db: Db,
  channel: PaymentChannel,
  payment: PaymentRow,
  result: GatewayCallbackResult,
  payload: Record<string, unknown>,
): Promise<{ ipMismatch: boolean; queriedRef: string }> {
  if (normalizePaymentStatus(result.status) !== PAYMENT_STATUS.success) return { ipMismatch: false, queriedRef: '' };
  if (payment.status === PAYMENT_STATUS.success) return { ipMismatch: false, queriedRef: '' };
  if (!requiresPayerIPCheck(channel.provider_type, channel.config_json)) return { ipMismatch: false, queriedRef: '' };
  const resultAmount = parseDec(result.amount);
  if (!resultAmount || !decIsPositive(resultAmount) || decCmp(resultAmount, parseDec(payment.amount) ?? { int: 0n, scale: 2 }) !== 0) {
    return { ipMismatch: false, queriedRef: '' };
  }
  const resultCurrency = (result.currency || '').trim();
  if (resultCurrency && resultCurrency.toLowerCase() !== payment.currency.trim().toLowerCase()) {
    return { ipMismatch: false, queriedRef: '' };
  }
  const orderIP = await loadExpectedOrderClientIP(db, payment);
  let queryRes;
  try {
    queryRes = await queryPayerIP(channel.provider_type, channel.config_json, {
      orderNo: pickFirstNonEmpty((result.orderNo || '').trim(), payment.gateway_order_no.trim()),
      providerRef: pickFirstNonEmpty((result.providerRef || '').trim(), payment.provider_ref.trim()),
    });
  } catch (err) {
    console.warn('[payment] payer ip query failed', err);
    queryRes = null;
  }
  if (!queryRes || !queryRes.paid) {
    const orderNorm = normalizeClientIpStrict(orderIP);
    payload.payer_ip_check = {
      checked: true,
      matched: false,
      reason_code: 'query_failed',
      reason: '主动查询易支付订单失败或未返回已支付状态，无法确认支付 IP 与下单 IP 一致',
      order_ip: orderNorm.valid ? orderNorm.ip : orderIP.trim(),
      payer_ip: '',
      checked_at: new Date().toISOString(),
    };
    return { ipMismatch: true, queriedRef: '' };
  }
  const queryAmount = parseDec(queryRes.amount);
  if (queryAmount && decIsPositive(queryAmount) && decCmp(queryAmount, parseDec(payment.amount) ?? { int: 0n, scale: 2 }) !== 0) {
    throw new ApiError(400, 'error.payment_amount_mismatch');
  }
  const outcome = evaluatePayerIPMatch(orderIP, queryRes.payerIp);
  payload.payer_ip_check = {
    checked: true,
    matched: outcome.matched,
    reason_code: outcome.reasonCode,
    reason: outcome.reason,
    order_ip: outcome.orderIP,
    payer_ip: outcome.payerIP,
    checked_at: new Date().toISOString(),
  };
  return { ipMismatch: !outcome.matched, queriedRef: (queryRes.providerRef || '').trim() };
}

export async function handleSyncCallback(
  db: Db,
  channel: PaymentChannel,
  form: Record<string, string[]>,
  body: string,
  c?: Ctx,
): Promise<PaymentRow> {
  if (!channel) throw new ApiError(404, 'error.payment_channel_not_found');
  const result = await verifySyncCallback(channel.provider_type, channel.channel_type, channel.config_json, form, body);
  const payment = await findWebhookPayment(db, channel.id, result);
  const payload: Record<string, unknown> = { ...(result.payload ?? {}) };
  const { ipMismatch, queriedRef } = await verifySyncCallbackPayerIP(db, channel, payment, result, payload);
  return handleCallback(
    db,
    {
      paymentId: payment.id,
      orderNo: result.orderNo,
      channelId: channel.id,
      status: result.status,
      providerRef: pickFirstNonEmpty(result.providerRef, queriedRef, payment.provider_ref),
      amount: result.amount,
      currency: (result.currency || '').trim().toUpperCase(),
      paidAt: result.paidAt,
      payload,
      payerIPMismatch: ipMismatch,
    },
    c,
  );
}

export interface WebhookInput {
  channelId: number;
  headers: Record<string, string>;
  body: string;
}

function supportsBlindWebhookCandidateMatching(channelType: string): boolean {
  const ct = channelType.trim().toLowerCase();
  return ct === 'wechat' || ct === 'stripe';
}

async function listActiveChannelsForWebhook(
  db: Db,
  providerType: string,
  channelType: string,
): Promise<PaymentChannel[]> {
  const where = ['deleted_at IS NULL', 'is_active = TRUE', 'LOWER(provider_type) = ?'];
  const params: unknown[] = [providerType.toLowerCase()];
  if (channelType) {
    where.push('LOWER(channel_type) = ?');
    params.push(channelType.toLowerCase());
  }
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM payment_channels WHERE ${where.join(' AND ')} ORDER BY id ASC`,
    params,
  );
  return rows.map(mapChannel);
}

async function commitVerifiedWebhook(
  db: Db,
  channel: PaymentChannel,
  result: GatewayCallbackResult,
  c?: Ctx,
): Promise<{ payment: PaymentRow | null; eventType: string }> {
  if (!result.status) return { payment: null, eventType: '' };
  let payment: PaymentRow;
  try {
    payment = await findWebhookPayment(db, channel.id, result);
  } catch (err) {
    if (err instanceof ApiError && err.message === 'error.payment_not_found') {
      return { payment: null, eventType: result.status };
    }
    throw err;
  }
  const payload: Record<string, unknown> = { ...(result.payload ?? {}) };
  let verifiedLegacyCurrency = '';
  if (
    channel.provider_type.trim().toLowerCase() === 'dujiaopay' &&
    result.status === PAYMENT_STATUS.success &&
    payment.status !== PAYMENT_STATUS.success &&
    payment.currency.trim().toLowerCase() !== (result.currency || '').trim().toLowerCase()
  ) {
    if (!(payment.provider_payload && Object.prototype.hasOwnProperty.call(payment.provider_payload, 'fiat_currency_sent'))) {
      verifiedLegacyCurrency = (result.currency || '').trim().toUpperCase();
    }
  }
  const updated = await handleCallback(
    db,
    {
      paymentId: payment.id,
      orderNo: result.orderNo,
      channelId: channel.id,
      status: result.status,
      providerRef: pickFirstNonEmpty(result.providerRef, payment.provider_ref),
      amount: result.amount,
      currency: (result.currency || '').trim().toUpperCase(),
      paidAt: result.paidAt,
      payload,
      verifiedLegacyDujiaoPayCurrency: verifiedLegacyCurrency,
    },
    c,
  );
  return { payment: updated, eventType: result.status };
}

export async function handleWebhook(
  db: Db,
  expectedProviderType: string,
  expectedChannelType: string,
  input: WebhookInput,
  c?: Ctx,
): Promise<{ payment: PaymentRow | null; eventType: string }> {
  const providerType = expectedProviderType.trim().toLowerCase();
  const channelType = expectedChannelType.trim().toLowerCase();
  if (!input.channelId) {
    if (!supportsBlindWebhookCandidateMatching(channelType) && providerType !== 'dujiaopay') {
      throw new ApiError(400, 'error.payment_invalid');
    }
    const candidates = await listActiveChannelsForWebhook(db, providerType, channelType);
    if (!candidates.length) throw new ApiError(404, 'error.payment_channel_not_found');
    let lastErr: unknown = null;
    for (const candidate of candidates) {
      try {
        const result = await parseWebhook(
          candidate.provider_type,
          candidate.channel_type,
          candidate.config_json,
          input.headers,
          input.body,
        );
        return await commitVerifiedWebhook(db, candidate, result, c);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr ?? new ApiError(400, 'error.payment_provider_not_supported');
  }
  const channel = await getChannelById(db, input.channelId);
  if (!channel) throw new ApiError(404, 'error.payment_channel_not_found');
  if (
    channel.provider_type.trim().toLowerCase() !== providerType ||
    (channelType !== '' && channel.channel_type.trim().toLowerCase() !== channelType)
  ) {
    throw new ApiError(400, 'error.payment_provider_not_supported');
  }
  const result = await parseWebhook(
    channel.provider_type,
    channel.channel_type,
    channel.config_json,
    input.headers,
    input.body,
  );
  return commitVerifiedWebhook(db, channel, result, c);
}

export { buildChildOrderNo, mapOrderRow, attachOrderRelations, getOrderConfig, type OrderItemRow };
