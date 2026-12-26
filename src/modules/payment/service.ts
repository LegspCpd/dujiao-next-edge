import { rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db, type Tx } from '../../core/db';
import { ApiError, type Ctx } from '../../core/http';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import { getOrderConfig, getPaymentFeeConfig, getSiteConfig, getWalletConfig } from '../../core/settings';
import { handleOrderPaid } from '../affiliate/service';
import { checkAndUpgrade } from '../memberlevel/service';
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
  getOrderById,
  mapOrderRow,
  ORDER_STATUS,
  type OrderEntity,
  type OrderItemRow,
} from '../order/service';
import {
  creditWalletInTx,
  debitWalletInTx,
  ensureWalletAccount,
  findWalletTransactionByReference,
  releaseOrderWalletBalanceInTx,
} from '../wallet/helpers';
import { getChannelById, type PaymentChannel } from './channels';
import { createGatewayPayment } from './gateway';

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

export async function getLatestPaymentByOrder(db: Db, orderId: number): Promise<PaymentRow | null> {
  const row = await db.get<Record<string, unknown>>(
    `SELECT * FROM payments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1`,
    [orderId],
  );
  return row ? mapPayment(row) : null;
}

export function paymentPresenter(p: PaymentRow): Record<string, unknown> {
  return {
    payment_id: p.id,
    order_no: '',
    channel_id: p.channel_id,
    provider_type: p.provider_type,
    channel_type: p.channel_type,
    interaction_mode: p.interaction_mode,
    pay_url: p.pay_url,
    qr_code: p.qr_code,
    expires_at: p.expired_at,
    payable_amount: p.amount,
    currency: p.currency,
    fee_amount: p.fee_amount,
    fee_policy: p.fee_policy,
    status: p.status,
  };
}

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
  return `RCG${ts}${rand}`;
}

function calculatePaymentAmounts(
  baseAmount: bigint,
  feeRate: bigint,
  fixedFee: bigint,
  customerFeeEnabled: boolean,
): { paymentAmount: bigint; feeAmount: bigint; feePolicy: string } {
  let feeAmount = fixedFee;
  if (feeRate > 0n) feeAmount += (baseAmount * feeRate + 5000n) / 10000n;
  if (feeAmount === 0n) return { paymentAmount: baseAmount, feeAmount: 0n, feePolicy: 'none' };
  if (customerFeeEnabled) return { paymentAmount: baseAmount + feeAmount, feeAmount, feePolicy: 'customer_surcharge' };
  return { paymentAmount: baseAmount, feeAmount, feePolicy: 'merchant_absorbed' };
}

function validateChannelEligibility(channel: PaymentChannel, order: OrderEntity, isGuest: boolean, memberLevelId: number): void {
  if (channel.payment_roles.length) {
    const role = isGuest ? 'guest' : 'member';
    if (!channel.payment_roles.includes(role)) throw new ApiError(400, 'error.payment_channel_not_allowed_for_product');
  }
  if (channel.member_levels.length) {
    if (!memberLevelId || !channel.member_levels.includes(memberLevelId)) {
      throw new ApiError(400, 'error.payment_channel_not_allowed_for_product');
    }
  }
  if (channel.payment_types.length && !channel.payment_types.includes('order')) {
    throw new ApiError(400, 'error.payment_channel_not_allowed_for_product');
  }
  void order;
}

function validateAmountForChannel(amount: bigint, channel: PaymentChannel): void {
  const min = parseMoney(channel.min_amount);
  const max = parseMoney(channel.max_amount);
  if (min > 0n && amount < min) throw new ApiError(400, 'error.payment_create_failed');
  if (max > 0n && amount > max) throw new ApiError(400, 'error.payment_create_failed');
}

export interface CreatePaymentInput {
  orderId: number;
  channelId: number;
  useBalance: boolean;
  clientIp: string;
  isGuest: boolean;
  userId: number;
  requestScheme?: string;
}

export interface CreatePaymentResult {
  orderPaid: boolean;
  walletPaidAmount: string;
  onlinePayAmount: string;
  payment: PaymentRow | null;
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

function resolveTenantReturnUrl(tenant: TenantContext, requestScheme: string, channel: PaymentChannel | null): string {
  const host = (tenant.host || tenant.primaryDomain || '').trim();
  if (!host) return '';
  const scheme = requestScheme.trim().toLowerCase() === 'http' ? 'http' : 'https';
  return `${scheme}://${host}${tenantReturnPath(channel)}`;
}

export async function createPayment(db: Db, env: Record<string, unknown>, input: CreatePaymentInput, c?: Ctx): Promise<CreatePaymentResult> {
  if (!input.orderId) throw new ApiError(400, 'error.payment_invalid');
  const order = await getOrderById(db, input.orderId);
  if (!order) throw new ApiError(404, 'error.order_not_found');
  if (order.parent_id !== null) throw new ApiError(400, 'error.payment_invalid');
  if (order.status !== ORDER_STATUS.pendingPayment) throw new ApiError(400, 'error.order_status_invalid');
  if (order.expires_at && new Date(order.expires_at).getTime() <= Date.now()) throw new ApiError(400, 'error.order_status_invalid');

  const walletCfg = await getWalletConfig(db);
  let useBalance = input.useBalance;
  let channelId = input.channelId;
  if (walletCfg.wallet_only_payment) {
    useBalance = true;
    if (channelId !== 0) throw new ApiError(400, 'error.wallet_only_payment_required');
  }

  let channel: PaymentChannel | null = null;
  if (channelId !== 0) {
    channel = await getChannelById(db, channelId);
    if (!channel) throw new ApiError(404, 'error.payment_channel_not_found');
    if (!channel.is_active) throw new ApiError(400, 'error.payment_channel_inactive');
    const userRow = order.user_id > 0
      ? await db.get<Record<string, unknown>>('SELECT member_level_id FROM users WHERE id = ? AND deleted_at IS NULL', [order.user_id])
      : null;
    const memberLevelId = userRow ? rowInt(userRow.member_level_id) : 0;
    validateChannelEligibility(channel, order, order.user_id === 0, memberLevelId);
    const allItems = order.children.length ? order.children.flatMap((c) => c.items) : order.items;
    const allowed = await allowedChannelIdsForItems(db, allItems);
    if (allowed !== null && !allowed.includes(channel.id)) {
      throw new ApiError(400, 'error.payment_channel_not_allowed_for_product');
    }
  }

  const feeCfg = await getPaymentFeeConfig(db);
  const nowIso = new Date().toISOString();
  const totalAmount = parseMoney(order.total_amount);
  let walletPaid = parseMoney(order.wallet_paid_amount);
  let onlineAmount = totalAmount - walletPaid;
  if (onlineAmount < 0n) onlineAmount = 0n;

  let walletAccountBefore: bigint | null = null;
  let walletTxnId = 0;
  if (useBalance && order.user_id > 0 && walletPaid === 0n) {
    const account = await ensureWalletAccount(db, order.user_id);
    walletAccountBefore = parseMoney(account.balance);
    const deduct = walletAccountBefore < totalAmount ? walletAccountBefore : totalAmount;
    if (deduct > 0n) {
      walletPaid = deduct;
      onlineAmount = totalAmount - deduct;
      walletTxnId = await db.nextId('wallet_transactions');
    }
  }

  if (onlineAmount <= 0n) {
    // Fully paid by wallet balance.
    const paymentId = await db.nextId('payments');
    await db.tx(async (tx) => {
      if (walletAccountBefore !== null && walletPaid > 0n) {
        const reference = `order:${order.id}:order_pay`;
        const existing = await findWalletTransactionByReference(db, reference);
        if (!existing) {
          await debitWalletInTx(tx, walletAccountBefore, { userId: order.user_id, amount: walletPaid, type: 'order_pay', reference, remark: '订单余额支付', currency: order.currency, orderId: order.id, txnId: walletTxnId }, nowIso);
        }
      }
      await tx.run(
        `UPDATE orders SET wallet_paid_amount = ?, online_paid_amount = '0.00', updated_at = ? WHERE id = ?`,
        [formatMoney(walletPaid), nowIso, order.id],
      );
      await tx.run(
        `INSERT INTO payments (id, order_id, channel_id, provider_type, channel_type, interaction_mode, amount, fee_rate, fixed_fee,
          fee_amount, fee_policy, currency, status, created_at, updated_at, paid_at)
         VALUES (?, ?, 0, 'wallet', 'balance', 'balance', ?, '0.00', '0.00', '0.00', 'none', ?, 'success', ?, ?, ?)`,
        [paymentId, order.id, formatMoney(walletPaid), order.currency, nowIso, nowIso, nowIso],
      );
      await tx.run(
        `UPDATE payments SET status = 'expired', superseded_at = ?, superseded_by_payment_id = ?, updated_at = ?
         WHERE order_id = ? AND id <> ? AND status IN ('initiated', 'pending') AND deleted_at IS NULL`,
        [nowIso, paymentId, nowIso, order.id, paymentId],
      );
    });
    await markOrderPaid(db, order, paymentId, nowIso, c);
    return { orderPaid: true, walletPaidAmount: formatMoney(walletPaid), onlinePayAmount: '0.00', payment: null };
  }

  if (!channel) throw new ApiError(400, 'error.payment_invalid');
  validateAmountForChannel(onlineAmount, channel);
  const feeRate = parseMoney(channel.fee_rate);
  const fixedFee = parseMoney(channel.fixed_fee);
  const { paymentAmount, feeAmount, feePolicy } = calculatePaymentAmounts(onlineAmount, feeRate, fixedFee, feeCfg.customer_fee_enabled);

  const paymentId = await db.nextId('payments');
  const gatewayOrderNo = generateGatewayOrderNo();
  const paymentCurrency = channel.provider_type === 'official' && (channel.channel_type === 'wechat' || channel.channel_type === 'alipay')
    ? 'CNY'
    : order.currency;

  await db.tx(async (tx) => {
    if (walletAccountBefore !== null && walletPaid > 0n) {
      const reference = `order:${order.id}:order_pay`;
      const existing = await findWalletTransactionByReference(db, reference);
      if (!existing) {
        await debitWalletInTx(tx, walletAccountBefore, { userId: order.user_id, amount: walletPaid, type: 'order_pay', reference, remark: '订单余额支付', currency: order.currency, orderId: order.id, txnId: walletTxnId }, nowIso);
      }
    }
    await tx.run(
      `INSERT INTO payments (id, order_id, channel_id, provider_type, channel_type, interaction_mode, amount, fee_rate, fixed_fee,
        fee_amount, fee_policy, currency, status, gateway_order_no, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initiated', ?, ?, ?)`,
      [
        paymentId,
        order.id,
        channel!.id,
        channel!.provider_type,
        channel!.channel_type,
        channel!.interaction_mode,
        formatMoney(paymentAmount),
        formatMoney(feeRate),
        formatMoney(fixedFee),
        formatMoney(feeAmount),
        feePolicy,
        paymentCurrency,
        gatewayOrderNo,
        nowIso,
        nowIso,
      ],
    );
    await tx.run(
      `UPDATE orders SET wallet_paid_amount = ?, online_paid_amount = ?, updated_at = ? WHERE id = ?`,
      [formatMoney(walletPaid), formatMoney(onlineAmount), nowIso, order.id],
    );
  });

  order.wallet_paid_amount = formatMoney(walletPaid);
  order.online_paid_amount = formatMoney(onlineAmount);
  const site = await getSiteConfig(db);
  const siteUrl = String((env.SITE_URL as string) || site.brand?.site_url || '').replace(/\/+$/, '');
  const notifyUrl = `${siteUrl}/api/v1/payments/callback`;
  const returnUrl = `${siteUrl}/payment/result?order_no=${encodeURIComponent(order.order_no)}${order.user_id === 0 ? '&guest=1' : ''}`;
  const tenant = c ? tenantFromCtx(c) : null;
  const returnUrlOverride = isResellerTenant(tenant)
    ? resolveTenantReturnUrl(tenant!, input.requestScheme || 'https', channel)
    : '';

  let gatewayResult;
  try {
    gatewayResult = await createGatewayPayment(channel.provider_type, channel.channel_type, channel.config_json, {
      paymentId,
      orderId: order.id,
      orderNo: order.order_no,
      gatewayOrderNo,
      subject: order.order_no,
      amount: formatMoney(paymentAmount),
      currency: paymentCurrency,
      email: order.guest_email || '',
      clientIp: input.clientIp,
      channelType: channel.channel_type,
      notifyUrl,
      returnUrl,
      returnUrlOverride,
      siteUrl,
    });
  } catch (err) {
    const failedAt = new Date().toISOString();
    await db.run(`UPDATE payments SET status = 'failed', updated_at = ? WHERE id = ?`, [failedAt, paymentId]);
    if (walletAccountBefore !== null && walletPaid > 0n) {
      await releaseOrderWalletBalanceInTx(db, order, 'order_refund', '在线支付创建失败，退回余额');
    }
    throw err;
  }

  const updatedAt = new Date().toISOString();
  await db.run(
    `UPDATE payments SET status = 'pending', pay_url = ?, qr_code = ?, provider_ref = ?, provider_payload = ?, updated_at = ? WHERE id = ?`,
    [
      gatewayResult.payUrl,
      gatewayResult.qrCode,
      gatewayResult.providerRef || gatewayOrderNo,
      JSON.stringify(gatewayResult.payload ?? {}),
      updatedAt,
      paymentId,
    ],
  );
  await db.run(
    `UPDATE payments SET status = 'expired', superseded_at = ?, superseded_by_payment_id = ?, updated_at = ?
     WHERE order_id = ? AND id <> ? AND status IN ('initiated', 'pending') AND deleted_at IS NULL`,
    [updatedAt, paymentId, updatedAt, order.id, paymentId],
  );

  const payment = await getPaymentById(db, paymentId);
  return {
    orderPaid: false,
    walletPaidAmount: formatMoney(walletPaid),
    onlinePayAmount: formatMoney(onlineAmount),
    payment,
  };
}

// ---------- Mark order paid + fulfillment ----------

function shouldAutoFulfillOrder(order: OrderEntity): boolean {
  if (!order || !order.items.length) return false;
  return order.items.every((item) => String(item.fulfillment_type ?? '').trim() === 'auto');
}

function isOrderFullyAutoFulfill(order: OrderEntity): boolean {
  if (!order) return false;
  if (order.children.length) return order.children.every((child) => shouldAutoFulfillOrder(child));
  return shouldAutoFulfillOrder(order);
}

export async function markOrderPaid(db: Db, order: OrderEntity, paymentId: number, paidAt: string, c?: Ctx): Promise<void> {
  const children = order.children.length ? order.children : [order];
  const updates: Array<{ id: number; status: string }> = [];
  const fulfillments: Array<{ orderId: number; payload: string; type: string; status: string }> = [];
  const secretUpdates: Array<{ ids: number[]; orderId: number }> = [];
  const manualConsumes: Array<{ skuId: number; quantity: number }> = [];
  const fulfillmentIds: number[] = [];

  for (const child of children) {
    const items = child.items;
    const allAuto = items.length > 0 && items.every((it) => it.fulfillment_type === 'auto');
    if (allAuto) {
      const reservedRows = await db.all<Record<string, unknown>>(
        `SELECT id, product_id, sku_id, secret FROM card_secrets WHERE order_id = ? AND status = 'reserved' AND deleted_at IS NULL ORDER BY id ASC`,
        [child.id],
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
        const key = `${item.product_id}:${item.sku_id}`;
        const cached = byKey.get(key) ?? [];
        const take = cached.splice(0, item.quantity);
        selected.push(...take);
        if (take.length < item.quantity) {
          const need = item.quantity - take.length;
          const rows = await db.all<Record<string, unknown>>(
            `SELECT id, product_id, sku_id, secret FROM card_secrets WHERE product_id = ? AND status = 'available' AND deleted_at IS NULL${item.sku_id > 0 ? ' AND sku_id = ?' : ''} ORDER BY id ASC LIMIT ?`,
            item.sku_id > 0 ? [item.product_id, item.sku_id, need] : [item.product_id, need],
          );
          selected.push(...rows);
        }
      }
      const ids = selected.map((r) => rowInt(r.id));
      const payload = selected.map((r) => rowString(r.secret)).join('\n');
      secretUpdates.push({ ids, orderId: child.id });
      fulfillments.push({ orderId: child.id, payload, type: 'auto', status: 'delivered' });
      fulfillmentIds.push(await db.nextId('fulfillments'));
      updates.push({ id: child.id, status: ORDER_STATUS.completed });
    } else {
      for (const item of items) {
        if (item.fulfillment_type === 'manual' && item.sku_id > 0) {
          manualConsumes.push({ skuId: item.sku_id, quantity: item.quantity });
        }
      }
      updates.push({ id: child.id, status: ORDER_STATUS.fulfilling });
    }
  }

  let parentStatus: string = ORDER_STATUS.paid;
  if (order.children.length) {
    const statuses = updates.map((u) => u.status);
    if (statuses.every((s) => s === ORDER_STATUS.completed)) parentStatus = ORDER_STATUS.completed;
    else if (statuses.some((s) => s === ORDER_STATUS.fulfilling)) parentStatus = ORDER_STATUS.fulfilling;
    else parentStatus = ORDER_STATUS.paid;
  } else {
    parentStatus = updates[0]?.status ?? ORDER_STATUS.paid;
  }

  const resellerConfirmDays = resellerCfg(c?.env ?? {}).settlementConfirmDays;
  const profitLedgerId = order.reseller_id ? await db.nextId('reseller_ledger_entries') : 0;
  const profitBalanceId = order.reseller_id ? await db.nextId('reseller_balance_accounts') : 0;
  await db.tx(async (tx) => {
    await tx.run(
      `UPDATE orders SET status = ?, paid_at = ?, updated_at = ? WHERE id = ? AND status = ? AND deleted_at IS NULL`,
      [ORDER_STATUS.paid, paidAt, paidAt, order.id, ORDER_STATUS.pendingPayment],
    );
    await tx.guard(`(SELECT status FROM orders WHERE id = ${order.id}) IN ('paid','fulfilling','completed','delivered')`);
    for (const u of updates) {
      await tx.run(`UPDATE orders SET status = ?, paid_at = ?, updated_at = ? WHERE id = ?`, [u.status, paidAt, paidAt, u.id]);
    }
    if (order.children.length) {
      await tx.run(`UPDATE orders SET status = ?, paid_at = ?, updated_at = ? WHERE id = ?`, [parentStatus, paidAt, paidAt, order.id]);
    }
    for (const su of secretUpdates) {
      if (!su.ids.length) continue;
      const placeholders = su.ids.map(() => '?').join(',');
      await tx.run(
        `UPDATE card_secrets SET status = 'used', order_id = ?, used_at = ?, updated_at = ? WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
        [su.orderId, paidAt, paidAt, ...su.ids],
      );
    }
    for (let i = 0; i < fulfillments.length; i++) {
      const f = fulfillments[i];
      await tx.run(
        `INSERT INTO fulfillments (id, order_id, type, status, payload, logistics_json, delivered_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?)`,
        [fulfillmentIds[i], f.orderId, f.type, f.status, f.payload, paidAt, paidAt, paidAt],
      );
    }
    for (const mc of manualConsumes) {
      await tx.run(
        `UPDATE product_skus SET manual_stock_locked = CASE WHEN manual_stock_locked >= ? THEN manual_stock_locked - ? ELSE 0 END,
          manual_stock_sold = manual_stock_sold + ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
        [mc.quantity, mc.quantity, mc.quantity, paidAt, mc.skuId],
      );
    }
    if (order.user_id > 0) {
      await tx.run(
        `UPDATE users SET total_spent = total_spent + ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
        [order.total_amount, paidAt, order.user_id],
      );
    }
    await tx.run(`UPDATE payments SET status = 'success', paid_at = ?, callback_at = ?, updated_at = ? WHERE id = ?`, [
      paidAt,
      paidAt,
      paidAt,
      paymentId,
    ]);
    if (order.reseller_id) {
      const payRow = await tx.get<Record<string, unknown>>(
        'SELECT id, channel_id, amount, status FROM payments WHERE id = ? LIMIT 1',
        [paymentId],
      );
      await postOrderProfitInTx(
        tx,
        order,
        payRow
          ? {
              id: rowInt(payRow.id),
              channel_id: rowInt(payRow.channel_id),
              amount: rowString(payRow.amount),
              status: rowString(payRow.status),
            }
          : null,
        paidAt,
        profitLedgerId,
        profitBalanceId,
        resellerConfirmDays,
      );
    }
  });
  await handleOrderPaid(db, order.id).catch((err) => console.error('[affiliate] handleOrderPaid failed', err));
  if (order.user_id > 0) {
    await checkAndUpgrade(db, order.user_id).catch((err) => console.error('[memberlevel] checkAndUpgrade failed', err));
  }
  if (c) {
    await createProcurementForOrder(c, order.id).catch((err) => console.error('[procurement] createProcurementForOrder failed', err));
    const paymentRow = await db.get<Record<string, unknown>>(
      'SELECT id, provider_type, channel_type, provider_payload FROM payments WHERE id = ?',
      [paymentId],
    );
    const paymentLike = paymentRow
      ? {
          id: rowInt(paymentRow.id),
          provider_type: rowString(paymentRow.provider_type),
          channel_type: rowString(paymentRow.channel_type),
          provider_payload: rowJson<Record<string, unknown>>(paymentRow.provider_payload, {}),
        }
      : null;
    const paidOrder = { ...order, status: parentStatus };
    await enqueueNotificationEvent(c, {
      eventType: 'order_paid_success',
      bizType: 'order',
      bizId: order.id,
      data: await buildOrderNotificationPayload(db, paidOrder, paymentLike),
    });
    const childStatusById = new Map(updates.map((u) => [u.id, u.status]));
    if (order.children.length) {
      for (const child of order.children) {
        const childStatus = childStatusById.get(child.id) ?? child.status;
        if (childStatus !== ORDER_STATUS.fulfilling) continue;
        if (!hasManualFulfillmentItems({ items: child.items })) continue;
        await enqueueNotificationEvent(c, {
          eventType: 'manual_fulfillment_pending',
          bizType: 'order',
          bizId: child.id,
          data: await buildManualFulfillmentNotificationPayload(db, { ...child, status: childStatus }, paidOrder),
        });
      }
    } else if (parentStatus === ORDER_STATUS.fulfilling && hasManualFulfillmentItems({ items: order.items })) {
      await enqueueNotificationEvent(c, {
        eventType: 'manual_fulfillment_pending',
        bizType: 'order',
        bizId: order.id,
        data: await buildManualFulfillmentNotificationPayload(db, paidOrder, null),
      });
    }
    const fullyAuto = isOrderFullyAutoFulfill(order);
    await sendOrderStatusEmailForOrder(c, order.id, fullyAuto ? ORDER_STATUS.completed : ORDER_STATUS.paid);
  }
}

// ---------- Payment success handling (callbacks) ----------

export async function applyPaymentSuccess(db: Db, payment: PaymentRow, callbackAmount?: string, c?: Ctx): Promise<void> {
  if (payment.status === 'success') return;
  const paidAt = new Date().toISOString();
  if (payment.order_id > 0) {
    const order = await getOrderById(db, payment.order_id);
    if (!order) throw new ApiError(404, 'error.order_not_found');
    if (order.status !== ORDER_STATUS.pendingPayment) {
      await db.run(`UPDATE payments SET status = 'success', paid_at = COALESCE(paid_at, ?), callback_at = ?, updated_at = ? WHERE id = ?`, [
        paidAt,
        paidAt,
        paidAt,
        payment.id,
      ]);
      return;
    }
    await markOrderPaid(db, order, payment.id, paidAt, c);
    return;
  }
  // Wallet recharge payment
  const recharge = await db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_recharge_orders WHERE payment_id = ? AND deleted_at IS NULL',
    [payment.id],
  );
  if (!recharge) throw new ApiError(404, 'error.payment_not_found');
  if (rowString(recharge.status) === 'success') return;
  const rechargeId = rowInt(recharge.id);
  const userId = rowInt(recharge.user_id);
  const amount = parseMoney(recharge.amount);
  const account = await ensureWalletAccount(db, userId);
  const before = parseMoney(account.balance);
  const txnId = await db.nextId('wallet_transactions');
  const reference = `recharge:${rechargeId}:success`;
  await db.tx(async (tx) => {
    const existing = await findWalletTransactionByReference(db, reference);
    if (!existing) {
      await creditWalletInTx(
        tx,
        before,
        {
          userId,
          amount,
          type: 'recharge',
          reference,
          remark: rowString(recharge.remark) || '在线充值到账',
          currency: rowString(recharge.currency) || 'CNY',
          rechargeOrderId: rechargeId,
          txnId,
        },
        paidAt,
      );
    }
    await tx.run(
      `UPDATE users SET total_recharged = total_recharged + ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
      [formatMoney(amount), paidAt, userId],
    );
    await tx.run(
      `UPDATE wallet_recharge_orders SET status = 'success', paid_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
      [paidAt, paidAt, rechargeId],
    );
    await tx.run(`UPDATE payments SET status = 'success', paid_at = ?, callback_at = ?, updated_at = ? WHERE id = ?`, [
      paidAt,
      paidAt,
      paidAt,
      payment.id,
    ]);
  });
  await checkAndUpgrade(db, userId).catch((err) => console.error('[memberlevel] checkAndUpgrade failed', err));
  if (c) {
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
          amount: formatMoney(parseMoney(recharge.amount)),
          currency: rowString(recharge.currency) || 'CNY',
          provider_type: rowString(recharge.provider_type),
          channel_type: rowString(recharge.channel_type),
        },
        { id: payment.id, provider_type: payment.provider_type, channel_type: payment.channel_type },
      ),
    });
  }
  void callbackAmount;
}

// ---------- Wallet recharge payment ----------

export interface CreateRechargeInput {
  userId: number;
  channelId: number;
  amount: string;
  currency?: string;
  remark?: string;
  clientIp: string;
}

export async function createWalletRechargePayment(
  db: Db,
  env: Record<string, unknown>,
  input: CreateRechargeInput,
): Promise<{ recharge: Record<string, unknown>; payment: PaymentRow }> {
  if (!input.userId || !input.channelId) throw new ApiError(400, 'error.payment_invalid');
  const amount = parseMoney(input.amount);
  if (amount <= 0n) throw new ApiError(400, 'error.bad_request');
  const channel = await getChannelById(db, input.channelId);
  if (!channel) throw new ApiError(404, 'error.payment_channel_not_found');
  if (!channel.is_active) throw new ApiError(400, 'error.payment_channel_inactive');
  if (channel.payment_types.length && !channel.payment_types.includes('wallet')) {
    throw new ApiError(400, 'error.payment_channel_not_allowed_for_recharge');
  }
  const userRow = await db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [input.userId]);
  if (!userRow) throw new ApiError(404, 'error.user_not_found');
  const memberLevelId = rowInt(userRow.member_level_id);
  if (channel.payment_roles.length && !channel.payment_roles.includes('member')) {
    throw new ApiError(400, 'error.payment_channel_not_allowed_for_recharge');
  }
  if (channel.member_levels.length && !channel.member_levels.includes(memberLevelId)) {
    throw new ApiError(400, 'error.payment_channel_not_allowed_for_recharge');
  }
  validateAmountForChannel(amount, channel);
  const site = await getSiteConfig(db);
  const currency = site.currency || 'CNY';
  if (input.currency && input.currency.trim().toUpperCase() !== currency) {
    throw new ApiError(400, 'error.payment_currency_mismatch');
  }
  const feeCfg = await getPaymentFeeConfig(db);
  const feeRate = parseMoney(channel.fee_rate);
  const fixedFee = parseMoney(channel.fixed_fee);
  const { paymentAmount, feeAmount, feePolicy } = calculatePaymentAmounts(amount, feeRate, fixedFee, feeCfg.customer_fee_enabled);
  const nowIso = new Date().toISOString();
  const paymentId = await db.nextId('payments');
  const rechargeId = await db.nextId('wallet_recharge_orders');
  const rechargeNo = generateRechargeNo();
  const gatewayOrderNo = generateGatewayOrderNo();
  const paymentCurrency = channel.provider_type === 'official' && (channel.channel_type === 'wechat' || channel.channel_type === 'alipay')
    ? 'CNY'
    : currency;

  await db.tx(async (tx) => {
    await tx.run(
      `INSERT INTO payments (id, order_id, channel_id, provider_type, channel_type, interaction_mode, amount, fee_rate, fixed_fee,
        fee_amount, fee_policy, currency, status, gateway_order_no, created_at, updated_at)
       VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initiated', ?, ?, ?)`,
      [
        paymentId,
        channel.id,
        channel.provider_type,
        channel.channel_type,
        channel.interaction_mode,
        formatMoney(paymentAmount),
        formatMoney(feeRate),
        formatMoney(fixedFee),
        formatMoney(feeAmount),
        feePolicy,
        paymentCurrency,
        gatewayOrderNo,
        nowIso,
        nowIso,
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
        formatMoney(paymentAmount),
        formatMoney(feeRate),
        formatMoney(feeAmount),
        currency,
        (input.remark || '').trim() || '余额充值',
        input.clientIp || '',
        nowIso,
        nowIso,
      ],
    );
  });

  const siteUrl = String((env.SITE_URL as string) || site.brand?.site_url || '').replace(/\/+$/, '');
  const notifyUrl = `${siteUrl}/api/v1/payments/callback`;
  const returnUrl = `${siteUrl}/me/wallet?recharge_no=${encodeURIComponent(rechargeNo)}`;
  let gatewayResult;
  try {
    gatewayResult = await createGatewayPayment(channel.provider_type, channel.channel_type, channel.config_json, {
      paymentId,
      orderId: 0,
      orderNo: rechargeNo,
      gatewayOrderNo,
      subject: rechargeNo,
      amount: formatMoney(paymentAmount),
      currency: paymentCurrency,
      email: rowString(userRow.email),
      clientIp: input.clientIp,
      channelType: channel.channel_type,
      notifyUrl,
      returnUrl,
      siteUrl,
    });
  } catch (err) {
    await db.run(`UPDATE payments SET status = 'failed', updated_at = ? WHERE id = ?`, [new Date().toISOString(), paymentId]);
    throw err;
  }
  const updatedAt = new Date().toISOString();
  await db.run(
    `UPDATE payments SET status = 'pending', pay_url = ?, qr_code = ?, provider_ref = ?, provider_payload = ?, updated_at = ? WHERE id = ?`,
    [
      gatewayResult.payUrl,
      gatewayResult.qrCode,
      gatewayResult.providerRef || gatewayOrderNo,
      JSON.stringify(gatewayResult.payload ?? {}),
      updatedAt,
      paymentId,
    ],
  );
  const payment = await getPaymentById(db, paymentId);
  const rechargeRow = await db.get<Record<string, unknown>>('SELECT * FROM wallet_recharge_orders WHERE id = ?', [rechargeId]);
  return { recharge: rechargeRow ?? {}, payment: payment! };
}

export async function capturePayment(db: Db, paymentId: number): Promise<PaymentRow> {
  const payment = await getPaymentById(db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  return payment;
}

export { buildChildOrderNo, mapOrderRow, attachOrderRelations, getOrderConfig, type OrderItemRow };
