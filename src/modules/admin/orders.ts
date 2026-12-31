import { isTxGuardError, localizedLikeCondition, rowBool, rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db, type Queryable } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { parseRfc3339Strict } from '../../core/reporting';
import { getOrderConfig, getSetting, SETTING_KEYS } from '../../core/settings';
import {
  attachOrderRelations,
  calculateParentStatus,
  cancelOrderWithChildren,
  ensureOrderCanceledIfExpired,
  ensureOrdersCanceledIfExpired,
  ensureOrdersRefundStatusSynced,
  ensureOrderRefundStatusSynced,
  mapOrderRow,
  ORDER_STATUS,
  syncParentStatus,
  type OrderEntity,
} from '../order/service';
import { sendOrderStatusEmailForOrder } from '../order/email';
import {
  checkAndDowngrade,
  MemberLevelUpdateConflictError,
  MemberLevelUserNotFoundError,
  qualifiedRefundLevel,
  type MemberLevelRow,
} from '../memberlevel/service';
import { extractPayerIPCheck, getPaymentById, mapPayment } from '../payment/service';
import { creditWalletInTx, ensureWalletAccount } from '../wallet/helpers';
import { handleOrderRefunded } from '../affiliate/service';
import { handleRefundDeduct } from '../reseller/accounting';

function parseOrderParamId(c: Ctx, errKey: string): number {
  const raw = String(c.params.id ?? '').trim();
  if (!/^\d+$/.test(raw)) throw badRequest(errKey);
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw badRequest(errKey);
  return id;
}

function parseOrderQueryTime(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseRfc3339Strict(trimmed);
  if (!parsed) throw badRequest('error.bad_request');
  return parsed;
}

function parseOptionalOrderQueryUint(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (!/^\d+$/.test(trimmed)) throw badRequest('error.bad_request');
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) throw badRequest('error.bad_request');
  return parsed;
}

function adminOrderBase(order: OrderEntity): Record<string, unknown> {
  return {
    id: order.id,
    order_no: order.order_no,
    ...(order.parent_id !== null ? { parent_id: order.parent_id } : {}),
    ...(order.user_id ? { user_id: order.user_id } : {}),
    ...(order.guest_email ? { guest_email: order.guest_email } : {}),
    ...(order.guest_locale ? { guest_locale: order.guest_locale } : {}),
    status: order.status,
    currency: order.currency,
    original_amount: order.original_amount,
    discount_amount: order.discount_amount,
    member_discount_amount: order.member_discount_amount,
    promotion_discount_amount: order.promotion_discount_amount,
    wholesale_discount_amount: order.wholesale_discount_amount,
    total_amount: order.total_amount,
    wallet_paid_amount: order.wallet_paid_amount,
    online_paid_amount: order.online_paid_amount,
    refunded_amount: order.refunded_amount,
    ...(order.member_level_id !== null ? { member_level_id: order.member_level_id } : {}),
    ...(order.coupon_id !== null ? { coupon_id: order.coupon_id } : {}),
    ...(order.promotion_id !== null ? { promotion_id: order.promotion_id } : {}),
    ...(order.affiliate_profile_id !== null ? { affiliate_profile_id: order.affiliate_profile_id } : {}),
    ...(order.affiliate_code ? { affiliate_code: order.affiliate_code } : {}),
    ...(order.reseller_id !== null ? { reseller_id: order.reseller_id } : {}),
    ...(order.reseller_domain ? { reseller_domain: order.reseller_domain } : {}),
    reseller_profit_amount: order.reseller_profit_amount,
    ...(order.client_ip ? { client_ip: order.client_ip } : {}),
    expires_at: order.expires_at,
    paid_at: order.paid_at,
    canceled_at: order.canceled_at,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}

function adminOrderItem(item: OrderEntity['items'][number], promotionNames?: Map<number, string>): Record<string, unknown> {
  const promotionName = item.promotion_id !== null ? promotionNames?.get(item.promotion_id) ?? '' : '';
  return {
    id: item.id,
    order_id: item.order_id,
    product_id: item.product_id,
    sku_id: item.sku_id,
    title: item.title_json,
    sku_snapshot: item.sku_snapshot_json,
    tags: item.tags,
    original_unit_price: item.original_unit_price,
    unit_price: item.unit_price,
    cost_price: item.cost_price,
    quantity: item.quantity,
    original_total_price: item.original_total_price,
    total_price: item.total_price,
    coupon_discount_amount: item.coupon_discount,
    member_discount_amount: item.member_discount,
    promotion_discount_amount: item.promotion_discount,
    wholesale_discount_amount: item.wholesale_discount,
    ...(item.promotion_id !== null ? { promotion_id: item.promotion_id } : {}),
    ...(promotionName ? { promotion_name: promotionName } : {}),
    fulfillment_type: item.fulfillment_type,
    manual_form_schema_snapshot: item.manual_form_schema_snapshot_json,
    manual_form_submission: item.manual_form_submission_json,
    instructions: item.instructions_json,
    created_at: item.created_at,
    updated_at: item.updated_at,
  };
}

function adminFulfillment(f: NonNullable<OrderEntity['fulfillment']>): Record<string, unknown> {
  const lines = f.payload ? f.payload.split('\n') : [];
  const payload = lines.length > 100 ? lines.slice(0, 100).join('\n') : f.payload;
  return {
    id: f.id,
    order_id: f.order_id,
    type: f.type,
    status: f.status,
    payload,
    payload_line_count: lines.length,
    delivery_data: f.logistics_json,
    ...(f.delivered_by !== null ? { delivered_by: f.delivered_by } : {}),
    ...(f.delivered_at !== null ? { delivered_at: f.delivered_at } : {}),
    created_at: f.created_at,
    updated_at: f.updated_at,
  };
}

function adminOrderFull(order: OrderEntity, promotionNames?: Map<number, string>): Record<string, unknown> {
  const out = adminOrderBase(order);
  if (order.items.length) out.items = order.items.map((item) => adminOrderItem(item, promotionNames));
  if (order.fulfillment) out.fulfillment = adminFulfillment(order.fulfillment);
  if (order.children.length) out.children = order.children.map((child) => adminOrderFull(child, promotionNames));
  return out;
}

async function loadPromotionNames(db: Db, order: OrderEntity): Promise<Map<number, string>> {
  const ids = new Set<number>();
  const collect = (o: OrderEntity) => {
    for (const item of o.items) if (item.promotion_id !== null && item.promotion_id > 0) ids.add(item.promotion_id);
    for (const child of o.children) collect(child);
  };
  collect(order);
  const out = new Map<number, string>();
  if (!ids.size) return out;
  const list = [...ids];
  const rows = await db.all<Record<string, unknown>>(
    `SELECT id, name FROM promotions WHERE deleted_at IS NULL AND id IN (${list.map(() => '?').join(',')})`,
    list,
  );
  for (const row of rows) out.set(rowInt(row.id), rowString(row.name));
  return out;
}

async function userInfoMap(db: Db, userIds: number[]): Promise<Map<number, { email: string; display_name: string }>> {
  const out = new Map<number, { email: string; display_name: string }>();
  const ids = [...new Set(userIds.filter((id) => id > 0))];
  if (!ids.length) return out;
  const rows = await db.all<Record<string, unknown>>(
    `SELECT id, email, display_name FROM users WHERE deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`,
    ids,
  );
  for (const r of rows) {
    out.set(rowInt(r.id), { email: rowString(r.email), display_name: rowString(r.display_name) });
  }
  return out;
}

function escapeAdminOrderLike(keyword: string): string {
  return keyword.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
}

export async function adminListOrders(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where = ['o.deleted_at IS NULL', 'o.parent_id IS NULL'];
  const params: unknown[] = [];
  const status = q(c, 'status').trim();
  if (status) {
    where.push('o.status = ?');
    params.push(status);
  }
  const likeOp = c.db.dialect === 'postgres' ? 'ILIKE' : 'LIKE';
  const orderNo = q(c, 'order_no').trim();
  if (orderNo) {
    where.push(`o.order_no ${likeOp} ? ESCAPE '!'`);
    params.push(`%${escapeAdminOrderLike(orderNo)}%`);
  }
  const guestEmail = q(c, 'guest_email').trim();
  if (guestEmail) {
    where.push(`o.guest_email ${likeOp} ? ESCAPE '!'`);
    params.push(`%${escapeAdminOrderLike(guestEmail)}%`);
  }
  const userIdRaw = q(c, 'user_id').trim();
  const userId = /^\d+$/.test(userIdRaw) ? Number(userIdRaw) : 0;
  if (userId > 0 && Number.isSafeInteger(userId)) {
    where.push('o.user_id = ?');
    params.push(userId);
  }
  const userKeyword = q(c, 'user_keyword').trim();
  if (userKeyword) {
    const like = `%${userKeyword}%`;
    where.push(
      `o.user_id IN (SELECT users.id FROM users WHERE users.deleted_at IS NULL AND (users.email LIKE ? OR users.display_name LIKE ? OR EXISTS (SELECT 1 FROM user_oauth_identities WHERE user_oauth_identities.user_id = users.id AND (user_oauth_identities.provider LIKE ? OR user_oauth_identities.provider_user_id LIKE ? OR user_oauth_identities.username LIKE ?))))`,
    );
    params.push(like, like, like, like, like);
  }
  const productKeyword = q(c, 'product_keyword').trim();
  if (productKeyword) {
    const like = `%${productKeyword}%`;
    const cond1 = localizedLikeCondition(c.db.dialect, [], ['oi.title_json'], like);
    const cond2 = localizedLikeCondition(c.db.dialect, [], ['oi2.title_json'], like);
    where.push(
      `(o.id IN (SELECT DISTINCT oi.order_id FROM order_items oi WHERE oi.deleted_at IS NULL AND oi.order_id IN (SELECT o2.id FROM orders o2 WHERE o2.deleted_at IS NULL AND o2.parent_id IS NULL) AND (${cond1.sql}))
        OR o.id IN (SELECT DISTINCT o3.parent_id FROM orders o3 WHERE o3.deleted_at IS NULL AND o3.parent_id IS NOT NULL AND o3.id IN (SELECT DISTINCT oi2.order_id FROM order_items oi2 WHERE oi2.deleted_at IS NULL AND ${cond2.sql})))`,
    );
    params.push(...cond1.params, ...cond2.params);
  }
  const createdFrom = parseOrderQueryTime(q(c, 'created_from'));
  if (createdFrom) {
    where.push('o.created_at >= ?');
    params.push(createdFrom);
  }
  const createdTo = parseOrderQueryTime(q(c, 'created_to'));
  if (createdTo) {
    where.push('o.created_at <= ?');
    params.push(createdTo);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM orders o WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const sortByRaw = q(c, 'sort_by').trim().toLowerCase();
  const sortOrder = q(c, 'sort_order').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const sortCol = ['created_at', 'updated_at', 'total_amount'].includes(sortByRaw) ? sortByRaw : 'id';
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT o.* FROM orders o WHERE ${whereSql} ORDER BY o.${sortCol} ${sortOrder} LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const orders: OrderEntity[] = [];
  for (const row of rows) orders.push(await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity));
  await ensureOrdersCanceledIfExpired(c.db, orders);
  await ensureOrdersRefundStatusSynced(c.db, orders);
  const users = await userInfoMap(c.db, orders.map((o) => o.user_id));
  const items = orders.map((order) => {
    const base = adminOrderFull(order);
    const u = users.get(order.user_id);
    if (u?.email) base.user_email = u.email;
    if (u?.display_name) base.user_display_name = u.display_name;
    return base;
  });
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminGetOrder(c: Ctx): Promise<Response> {
  const id = parseOrderParamId(c, 'error.order_item_invalid');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  await ensureOrderCanceledIfExpired(c.db, order);
  await ensureOrderRefundStatusSynced(c.db, order);
  const promotionNames = await loadPromotionNames(c.db, order);
  const out = adminOrderFull(order, promotionNames);
  if (order.user_id) {
    const u = await c.db.get<Record<string, unknown>>(
      'SELECT email, display_name FROM users WHERE id = ? AND deleted_at IS NULL',
      [order.user_id],
    );
    if (u) {
      if (rowString(u.email)) out.user_email = rowString(u.email);
      if (rowString(u.display_name)) out.user_display_name = rowString(u.display_name);
    }
  }
  if (order.coupon_id) {
    const coupon = await c.db.get<Record<string, unknown>>(
      'SELECT code FROM coupons WHERE id = ? AND deleted_at IS NULL',
      [order.coupon_id],
    );
    if (coupon && rowString(coupon.code)) out.coupon_code = rowString(coupon.code);
  }
  if (order.promotion_id) {
    const promo = await c.db.get<Record<string, unknown>>(
      'SELECT name FROM promotions WHERE id = ? AND deleted_at IS NULL',
      [order.promotion_id],
    );
    if (promo && rowString(promo.name)) out.promotion_name = rowString(promo.name);
  }
  const payRows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM payments WHERE order_id = ? AND deleted_at IS NULL ORDER BY id DESC',
    [order.id],
  );
  const payments: Array<Record<string, unknown>> = [];
  for (const pr of payRows) {
    const p = mapPayment(pr);
    let channelName = '';
    if (p.channel_id) {
      const ch = await c.db.get<Record<string, unknown>>('SELECT name FROM payment_channels WHERE id = ?', [p.channel_id]);
      channelName = ch ? rowString(ch.name) : '';
    }
    const payerIpCheck = extractPayerIPCheck(p.provider_payload);
    const displayChannelType = String(p.provider_payload?.display_channel_type ?? '').trim();
    payments.push({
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
      provider_payload: p.provider_payload,
      pay_url: p.pay_url,
      qr_code: p.qr_code,
      created_at: p.created_at,
      updated_at: p.updated_at,
      paid_at: p.paid_at,
      expired_at: p.expired_at,
      ...(p.superseded_at ? { superseded_at: p.superseded_at } : {}),
      ...(p.superseded_by_payment_id !== null ? { superseded_by_payment_id: p.superseded_by_payment_id } : {}),
      callback_at: p.callback_at,
      channel_name: channelName,
      ...(displayChannelType ? { display_channel_type: displayChannelType } : {}),
      ...(payerIpCheck ? { payer_ip_check: payerIpCheck } : {}),
    });
  }
  if (payments.length) out.payments = payments;
  const dashboardSetting = await getSetting(c.db, SETTING_KEYS.dashboardConfig);
  const accounting =
    dashboardSetting && typeof dashboardSetting.accounting === 'object' && dashboardSetting.accounting
      ? (dashboardSetting.accounting as Record<string, unknown>)
      : {};
  out.refund_reverses_cost = rowBool(accounting.refund_reverses_cost);
  return ok(c, out);
}

const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  pending_payment: ['paid', 'canceled'],
  paid: ['fulfilling', 'partially_delivered', 'delivered', 'partially_refunded', 'refunded'],
  fulfilling: ['partially_delivered', 'delivered', 'partially_refunded', 'refunded'],
  partially_delivered: ['delivered', 'completed', 'partially_refunded', 'refunded'],
  delivered: ['completed', 'partially_refunded', 'refunded'],
  completed: ['partially_refunded', 'refunded'],
  partially_refunded: ['refunded'],
};

function isTransitionAllowed(current: string, target: string): boolean {
  if (current === target) return true;
  return (ALLOWED_TRANSITIONS[current] ?? []).includes(target);
}

async function reloadAdminOrder(c: Ctx, id: number): Promise<Record<string, unknown>> {
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  return adminOrderFull(order);
}

export async function adminUpdateOrderStatus(c: Ctx): Promise<Response> {
  const id = parseOrderParamId(c, 'error.order_item_invalid');
  const body = await readJson<any>(c);
  const target = String(body.status ?? '').trim();
  if (!target) throw new ApiError(400, 'error.order_status_invalid');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  if (order.status === target) return ok(c, adminOrderFull(order));
  if (target === ORDER_STATUS.paid) throw new ApiError(400, 'error.order_status_invalid');
  const isParent = order.parent_id === null && order.children.length > 0;
  const now = new Date().toISOString();
  if (isParent) {
    if (target === ORDER_STATUS.canceled) {
      if (order.status !== ORDER_STATUS.pendingPayment) throw new ApiError(400, 'error.order_status_invalid');
      await cancelOrderWithChildren(c.db, order, true, 'order_canceled_by_admin');
      return ok(c, await reloadAdminOrder(c, id));
    }
    if (target === ORDER_STATUS.completed) {
      if (order.status !== ORDER_STATUS.delivered) throw new ApiError(400, 'error.order_status_invalid');
      for (const child of order.children) {
        if (child.status !== ORDER_STATUS.delivered && child.status !== ORDER_STATUS.completed) {
          throw new ApiError(400, 'error.order_status_invalid');
        }
      }
      await c.db.tx(async (tx) => {
        await tx.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [ORDER_STATUS.completed, now, order.id]);
        for (const child of order.children) {
          if (child.status === ORDER_STATUS.completed) continue;
          await tx.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [ORDER_STATUS.completed, now, child.id]);
        }
        await tx.guard(`(SELECT status FROM orders WHERE id = ${order.id}) = 'completed'`);
      });
      await sendOrderStatusEmailForOrder(c, order.id, ORDER_STATUS.completed);
      return ok(c, await reloadAdminOrder(c, id));
    }
    if (target === ORDER_STATUS.partiallyRefunded || target === ORDER_STATUS.refunded) {
      for (const child of order.children) {
        if (child.status !== target && !isTransitionAllowed(child.status, target)) {
          throw new ApiError(400, 'error.order_status_invalid');
        }
      }
      await c.db.tx(async (tx) => {
        await tx.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [target, now, order.id]);
        for (const child of order.children) {
          if (child.status === target) continue;
          await tx.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [target, now, child.id]);
        }
        await tx.guard(`(SELECT status FROM orders WHERE id = ${order.id}) = '${target}'`);
      });
      await sendOrderStatusEmailForOrder(c, order.id, target);
      return ok(c, await reloadAdminOrder(c, id));
    }
    throw new ApiError(400, 'error.order_status_invalid');
  }
  if (!isTransitionAllowed(order.status, target)) throw new ApiError(400, 'error.order_status_invalid');
  if (target === ORDER_STATUS.canceled && order.parent_id !== null) throw new ApiError(400, 'error.order_status_invalid');
  if (target === ORDER_STATUS.canceled) {
    await cancelOrderWithChildren(c.db, order, false, 'order_canceled_by_admin');
  } else {
    await c.db.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [target, now, id]);
  }
  if (order.parent_id !== null) {
    const parentStatus = await syncParentStatus(c, order.parent_id, now);
    const status = parentStatus || target;
    if (status !== ORDER_STATUS.canceled) await sendOrderStatusEmailForOrder(c, order.parent_id, status);
  } else if (target !== ORDER_STATUS.canceled) {
    await sendOrderStatusEmailForOrder(c, order.id, target);
  }
  return ok(c, await reloadAdminOrder(c, id));
}

// ---------- Refunds ----------

function mapRefundRecord(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    ...(rowString(row.guest_email) ? { guest_email: rowString(row.guest_email) } : {}),
    order_id: rowInt(row.order_id),
    type: rowString(row.type),
    amount: formatMoney(parseMoney(row.amount)),
    payment_fee_refunded: rowBool(row.payment_fee_refunded),
    payment_fee_refunded_amount: formatMoney(parseMoney(row.payment_fee_refunded_amount)),
    currency: rowString(row.currency),
    ...(rowString(row.remark) ? { remark: rowString(row.remark) } : {}),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

function walletTxnResp(row: Record<string, unknown>): Record<string, unknown> {
  const operatorAdminId = rowIntOrNull(row.operator_admin_id);
  const orderId = rowIntOrNull(row.order_id);
  const rechargeOrderId = rowIntOrNull(row.recharge_order_id);
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    ...(operatorAdminId !== null ? { operator_admin_id: operatorAdminId } : {}),
    ...(orderId !== null ? { order_id: orderId } : {}),
    ...(rechargeOrderId !== null ? { recharge_order_id: rechargeOrderId } : {}),
    type: rowString(row.type),
    direction: rowString(row.direction),
    amount: formatMoney(parseMoney(row.amount)),
    balance_before: formatMoney(parseMoney(row.balance_before)),
    balance_after: formatMoney(parseMoney(row.balance_after)),
    payment_fee_refunded: rowBool(row.payment_fee_refunded),
    payment_fee_refunded_amount: formatMoney(parseMoney(row.payment_fee_refunded_amount)),
    currency: rowString(row.currency),
    reference: rowString(row.reference),
    remark: rowString(row.remark),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

async function buildAdminRefundItem(c: Ctx, recordRow: Record<string, unknown>): Promise<Record<string, unknown>> {
  const record = mapRefundRecord(recordRow);
  const orderRow = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [
    rowInt(recordRow.order_id),
  ]);
  let order: OrderEntity | null = null;
  if (orderRow) order = await attachOrderRelations(c.db, mapOrderRow(orderRow) as OrderEntity);
  const guestEmail = rowString(recordRow.guest_email).trim() || (order ? rowString(order.guest_email).trim() : '');
  const userId = guestEmail ? 0 : rowInt(recordRow.user_id) || (order ? order.user_id : 0);
  let userEmail = '';
  let userDisplayName = '';
  if (!guestEmail && userId > 0) {
    const userRow = await c.db.get<Record<string, unknown>>(
      'SELECT email, display_name FROM users WHERE id = ? AND deleted_at IS NULL',
      [userId],
    );
    if (userRow) {
      userEmail = rowString(userRow.email).trim();
      userDisplayName = rowString(userRow.display_name).trim();
    }
  }
  const items: Array<Record<string, unknown>> = [];
  if (order) {
    if (order.children.length) {
      for (const child of order.children) {
        for (const item of child.items) items.push(adminOrderItem(item));
      }
    } else {
      for (const item of order.items) items.push(adminOrderItem(item));
    }
  }
  return {
    ...record,
    ...(guestEmail ? { guest_email: guestEmail } : {}),
    ...(order ? { order_no: order.order_no.trim() } : {}),
    ...(order && order.guest_locale.trim() ? { guest_locale: order.guest_locale.trim() } : {}),
    ...(items.length ? { items } : {}),
    ...(userEmail ? { user_email: userEmail } : {}),
    ...(userDisplayName ? { user_display_name: userDisplayName } : {}),
    refund_type_label: rowString(recordRow.type),
  };
}

export async function adminListOrderRefunds(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
  const where = ['r.deleted_at IS NULL'];
  const params: unknown[] = [];
  const userId = parseOptionalOrderQueryUint(q(c, 'user_id'));
  if (userId > 0) {
    where.push('o.user_id = ?');
    params.push(userId);
  }
  const userKeyword = q(c, 'user_keyword').trim();
  if (userKeyword) {
    const like = `%${userKeyword}%`;
    where.push(
      `o.user_id IN (SELECT users.id FROM users WHERE users.deleted_at IS NULL AND (users.email LIKE ? OR users.display_name LIKE ? OR EXISTS (SELECT 1 FROM user_oauth_identities WHERE user_oauth_identities.user_id = users.id AND (user_oauth_identities.provider LIKE ? OR user_oauth_identities.provider_user_id LIKE ? OR user_oauth_identities.username LIKE ?))))`,
    );
    params.push(like, like, like, like, like);
  }
  const orderNo = q(c, 'order_no').trim();
  if (orderNo) {
    where.push('o.order_no = ?');
    params.push(orderNo);
  }
  const guestEmail = q(c, 'guest_email').trim();
  if (guestEmail) {
    where.push('(r.guest_email = ? OR o.guest_email = ?)');
    params.push(guestEmail, guestEmail);
  }
  const productKeyword = q(c, 'product_keyword').trim() || q(c, 'product_name').trim();
  if (productKeyword) {
    const like = `%${productKeyword}%`;
    const cond = localizedLikeCondition(c.db.dialect, [], ['oi.title_json'], like);
    where.push(
      `EXISTS (SELECT 1 FROM order_items oi WHERE oi.deleted_at IS NULL AND oi.order_id = r.order_id AND (${cond.sql}))`,
    );
    params.push(...cond.params);
  }
  const createdFrom = parseOrderQueryTime(q(c, 'created_from'));
  if (createdFrom) {
    where.push('r.created_at >= ?');
    params.push(createdFrom);
  }
  const createdTo = parseOrderQueryTime(q(c, 'created_to'));
  if (createdTo) {
    where.push('r.created_at <= ?');
    params.push(createdTo);
  }
  const whereSql = where.join(' AND ');
  const fromSql = 'FROM order_refund_records r LEFT JOIN orders o ON o.id = r.order_id AND o.deleted_at IS NULL';
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total ${fromSql} WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT r.* ${fromSql} WHERE ${whereSql} ORDER BY r.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items: Array<Record<string, unknown>> = [];
  for (const row of rows) items.push(await buildAdminRefundItem(c, row));
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminGetOrderRefund(c: Ctx): Promise<Response> {
  const id = parseOrderParamId(c, 'error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM order_refund_records WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  return ok(c, await buildAdminRefundItem(c, row));
}

function normalizeMaxRefundDays(raw: number): number {
  if (!Number.isFinite(raw) || raw < 0) return 30;
  if (raw > 3650) return 3650;
  return Math.trunc(raw);
}

function isOrderRefundWindowExpired(createdAt: string | null, paidAt: string | null, maxRefundDays: number, now: Date): boolean {
  const days = normalizeMaxRefundDays(maxRefundDays);
  if (days === 0) return false;
  const baseRaw = paidAt && paidAt.trim() ? paidAt : createdAt;
  if (!baseRaw) return false;
  const base = new Date(baseRaw);
  if (Number.isNaN(base.getTime())) return false;
  const expiry = new Date(base.getTime());
  expiry.setUTCDate(expiry.getUTCDate() + days);
  return now.getTime() > expiry.getTime();
}

function roundDivHalfUp(num: bigint, den: bigint): bigint {
  if (den <= 0n) return 0n;
  if (num <= 0n) return 0n;
  return (2n * num + den) / (2n * den);
}

function calculatePaymentFeeRefundAmount(
  paymentAmount: bigint,
  paymentFee: bigint,
  refundedPrincipalBefore: bigint,
  refundedFeeBefore: bigint,
  refundAmount: bigint,
): bigint {
  if (paymentAmount <= 0n || paymentFee <= 0n || refundAmount <= 0n) return 0n;
  let principalBefore = refundedPrincipalBefore < 0n ? 0n : refundedPrincipalBefore;
  let feeBefore = refundedFeeBefore < 0n ? 0n : refundedFeeBefore;
  if (principalBefore > paymentAmount) principalBefore = paymentAmount;
  if (feeBefore > paymentFee) feeBefore = paymentFee;
  let cumulativePrincipal = principalBefore + refundAmount;
  if (cumulativePrincipal > paymentAmount) cumulativePrincipal = paymentAmount;
  let targetRefundedFee = roundDivHalfUp(paymentFee * cumulativePrincipal, paymentAmount);
  if (cumulativePrincipal >= paymentAmount) targetRefundedFee = paymentFee;
  let current = targetRefundedFee - feeBefore;
  if (current < 0n) return 0n;
  const remaining = paymentFee - feeBefore;
  if (current > remaining) current = remaining;
  return current;
}

interface FeeSnapshot {
  rootOrderId: number;
  paymentAmount: bigint;
  paymentFee: bigint;
}

function paymentFeeRefundRootOrderId(order: Pick<OrderEntity, 'id' | 'parent_id'>): number {
  if (order.parent_id !== null && order.parent_id > 0) return order.parent_id;
  return order.id;
}

async function loadPaymentFeeRefundSnapshot(db: Queryable, order: Pick<OrderEntity, 'id' | 'parent_id' | 'currency'>): Promise<FeeSnapshot> {
  const rootOrderId = paymentFeeRefundRootOrderId(order);
  if (!rootOrderId) return { rootOrderId: 0, paymentAmount: 0n, paymentFee: 0n };
  const payments = await db.all<Record<string, unknown>>(
    'SELECT * FROM payments WHERE order_id = ? AND deleted_at IS NULL',
    [rootOrderId],
  );
  let paymentAmount = 0n;
  let paymentFee = 0n;
  for (const p of payments) {
    if (rowString(p.status) !== 'success') continue;
    if (rowString(p.provider_type) === 'wallet') continue;
    if (rowString(p.fee_policy) !== 'merchant_absorbed') continue;
    if (rowString(p.exception_code).trim() !== '') continue;
    const pCurrency = rowString(p.currency);
    if (order.currency && pCurrency && order.currency.toLowerCase() !== pCurrency.toLowerCase()) continue;
    const amount = parseMoney(p.amount);
    const fee = parseMoney(p.fee_amount);
    if (amount <= 0n || fee <= 0n) continue;
    paymentAmount += amount;
    paymentFee += fee;
  }
  return { rootOrderId, paymentAmount, paymentFee };
}

async function resolvePaymentFeeRefundAmount(
  db: Queryable,
  snapshot: FeeSnapshot,
  refundAmount: bigint,
  excludeRefundRecordId: number,
): Promise<bigint> {
  if (!snapshot.rootOrderId) return 0n;
  if (snapshot.paymentAmount <= 0n || snapshot.paymentFee <= 0n) return 0n;
  const orderIds = [snapshot.rootOrderId];
  const children = await db.all<{ id: unknown }>(
    'SELECT id FROM orders WHERE parent_id = ? AND deleted_at IS NULL',
    [snapshot.rootOrderId],
  );
  for (const child of children) orderIds.push(rowInt(child.id));
  const placeholders = orderIds.map(() => '?').join(',');
  const records = await db.all<Record<string, unknown>>(
    `SELECT * FROM order_refund_records WHERE deleted_at IS NULL AND order_id IN (${placeholders}) ORDER BY created_at DESC, id DESC`,
    orderIds,
  );
  let refundedPrincipalBefore = 0n;
  let refundedFeeBefore = 0n;
  for (const record of records) {
    if (rowInt(record.id) === excludeRefundRecordId) continue;
    if (!rowBool(record.payment_fee_refunded)) continue;
    refundedPrincipalBefore += parseMoney(record.amount);
    refundedFeeBefore += parseMoney(record.payment_fee_refunded_amount);
  }
  return calculatePaymentFeeRefundAmount(
    snapshot.paymentAmount,
    snapshot.paymentFee,
    refundedPrincipalBefore,
    refundedFeeBefore,
    refundAmount,
  );
}

async function applyRefund(
  c: Ctx,
  orderInput: OrderEntity,
  amountRaw: string,
  remark: string,
  type: 'wallet' | 'manual',
  paymentFeeRefunded = false,
): Promise<{ order: Record<string, unknown>; refundRecord: Record<string, unknown>; transaction?: Record<string, unknown> }> {
  const amount = parseMoney(amountRaw);
  if (amount <= 0n) throw badRequest('error.bad_request');
  if (type === 'wallet' && orderInput.user_id === 0) throw badRequest('error.bad_request');
  const orderCfg = await getOrderConfig(c.db);
  const recordId = await c.db.nextId('order_refund_records');
  const walletTxnId = type === 'wallet' ? await c.db.nextId('wallet_transactions') : 0;
  const ledgerId = orderInput.reseller_id ? await c.db.nextId('reseller_ledger_entries') : 0;
  const balanceId = orderInput.reseller_id ? await c.db.nextId('reseller_balance_accounts') : 0;
  if (type === 'wallet') await ensureWalletAccount(c.db, orderInput.user_id);

  let order: OrderEntity | null = null;
  let refundedBefore = 0n;
  let newStatus: string = ORDER_STATUS.partiallyRefunded;
  for (let attempt = 0; ; attempt++) {
    const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [orderInput.id]);
    if (!row) throw new ApiError(404, 'error.order_not_found');
    const current = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
    if (!current.paid_at) throw new ApiError(400, 'error.order_status_invalid');
    const nowDate = new Date();
    if (isOrderRefundWindowExpired(current.created_at, current.paid_at, orderCfg.max_refund_days, nowDate)) {
      throw new ApiError(400, 'error.order_refund_expired');
    }
    const total = parseMoney(current.total_amount);
    if (total <= 0n) throw new ApiError(400, 'error.order_status_invalid');
    const before = parseMoney(current.refunded_amount);
    if (amount > total - before) throw badRequest('error.bad_request');
    const now = nowDate.toISOString();

    let parentRow: Record<string, unknown> | null = null;
    let parentRefundedBefore = 0n;
    if (current.parent_id !== null && current.parent_id > 0) {
      parentRow = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [current.parent_id]);
      if (!parentRow) throw new ApiError(404, 'error.order_not_found');
      const parentTotal = parseMoney(parentRow.total_amount);
      parentRefundedBefore = parseMoney(parentRow.refunded_amount);
      if (amount > parentTotal - parentRefundedBefore) throw badRequest('error.bad_request');
    }

    let feeRefundedAmount = 0n;
    if (type === 'manual' && paymentFeeRefunded) {
      const snapshot = await loadPaymentFeeRefundSnapshot(c.db, current);
      feeRefundedAmount = await resolvePaymentFeeRefundAmount(c.db, snapshot, amount, 0);
    }

    const newRefunded = before + amount;
    const markRefunded = newRefunded >= total;
    const status = markRefunded ? ORDER_STATUS.refunded : ORDER_STATUS.partiallyRefunded;
    const currency = (current.currency || 'CNY').toUpperCase();

    let nextParentStatus: string | null = null;
    if (current.parent_id !== null && current.parent_id > 0) {
      const parent = await c.db.get<Record<string, unknown>>('SELECT status FROM orders WHERE id = ? AND deleted_at IS NULL', [current.parent_id]);
      if (parent) {
        const children = await c.db.all<{ id: unknown; status: unknown }>(
          'SELECT id, status FROM orders WHERE parent_id = ? AND deleted_at IS NULL',
          [current.parent_id],
        );
        const parentStatus = rowString(parent.status);
        if (parentStatus !== ORDER_STATUS.canceled) {
          const next = calculateParentStatus(
            children.map((ch) => ({ status: rowInt(ch.id) === current.id ? status : rowString(ch.status) })),
            parentStatus,
          );
          if (next && next !== parentStatus) nextParentStatus = next;
        }
      }
    }

    const claimFrom = parentRow ? 'orders o, orders p' : 'orders o';
    const claimWhere = parentRow
      ? 'o.id = ? AND o.deleted_at IS NULL AND o.refunded_amount = ? AND p.id = ? AND p.deleted_at IS NULL AND p.refunded_amount = ?'
      : 'o.id = ? AND o.deleted_at IS NULL AND o.refunded_amount = ?';
    const claimParams = parentRow
      ? [current.id, formatMoney(before), current.parent_id, formatMoney(parentRefundedBefore)]
      : [current.id, formatMoney(before)];

    try {
      await c.db.tx(async (tx) => {
        await tx.run(
          `INSERT INTO order_refund_records (id, user_id, guest_email, order_id, type, amount, payment_fee_refunded, payment_fee_refunded_amount, currency, remark, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           FROM ${claimFrom}
           WHERE ${claimWhere}`,
          [
            recordId,
            current.user_id,
            current.guest_email || '',
            current.id,
            type,
            formatMoney(amount),
            paymentFeeRefunded,
            formatMoney(feeRefundedAmount),
            currency,
            remark,
            now,
            now,
            ...claimParams,
          ],
        );
        await tx.guard(`(SELECT COUNT(*) FROM order_refund_records WHERE id = ${recordId}) = 1`);
        if (parentRow) {
          await tx.run('UPDATE orders SET refunded_amount = ?, updated_at = ? WHERE id = ?', [
            formatMoney(parentRefundedBefore + amount),
            now,
            current.parent_id,
          ]);
        }
        await tx.run('UPDATE orders SET refunded_amount = ?, status = ?, updated_at = ? WHERE id = ?', [
          formatMoney(newRefunded),
          status,
          now,
          current.id,
        ]);
        if (current.parent_id === null) {
          await tx.run('UPDATE orders SET status = ?, updated_at = ? WHERE parent_id = ? AND deleted_at IS NULL AND status <> ?', [
            status,
            now,
            current.id,
            status,
          ]);
        } else if (nextParentStatus) {
          await tx.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [nextParentStatus, now, current.parent_id]);
        }
        if (type === 'wallet') {
          await creditWalletInTx(
            tx,
            {
              userId: current.user_id,
              amount,
              type: 'admin_refund',
              reference: `order:${current.id}:admin_refund:${recordId}`,
              remark: remark || '管理员退款到余额',
              currency: current.currency,
              orderId: current.id,
              operatorAdminId: c.admin?.adminId ?? null,
              txnId: walletTxnId,
            },
            now,
          );
        }
        let refundLevel: MemberLevelRow | null = null;
        if (current.user_id > 0) {
          refundLevel = await qualifiedRefundLevel(tx, current.user_id);
        }
        if (current.user_id > 0) {
          await tx.run(
            `UPDATE users SET total_spent = CASE WHEN total_spent >= ? THEN total_spent - ? ELSE 0 END, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
            [formatMoney(amount), formatMoney(amount), now, current.user_id],
          );
          await handleOrderRefunded(
            tx,
            current,
            formatMoney(amount),
            formatMoney(before),
            type === 'wallet' ? 'order_refunded_to_wallet' : 'order_refunded_manual',
          );
        }
        if (current.reseller_id) {
          await handleRefundDeduct(
            tx,
            c.env,
            { id: current.id, order_no: current.order_no, reseller_id: current.reseller_id, total_amount: current.total_amount, currency: current.currency },
            { id: recordId, type, amount: formatMoney(amount), currency: current.currency },
            before,
            { ledgerId, balanceId },
          );
        }
        if (current.user_id > 0 && refundLevel) {
          await checkAndDowngrade(tx, current.user_id, refundLevel);
        }
      });
      order = current;
      refundedBefore = before;
      newStatus = status;
      break;
    } catch (err) {
      if (isTxGuardError(err) && attempt < 2) continue;
      if (err instanceof MemberLevelUserNotFoundError || err instanceof MemberLevelUpdateConflictError) {
        throw new ApiError(500, 'error.order_update_failed');
      }
      throw err;
    }
  }

  const finalOrder = order as OrderEntity;
  const targetOrderId = finalOrder.parent_id !== null && finalOrder.parent_id > 0 ? finalOrder.parent_id : finalOrder.id;
  const targetRow = await c.db.get<Record<string, unknown>>('SELECT status FROM orders WHERE id = ? AND deleted_at IS NULL', [targetOrderId]);
  const targetStatus = targetRow ? rowString(targetRow.status) : newStatus;
  if (targetStatus) await sendOrderStatusEmailForOrder(c, targetOrderId, targetStatus, recordId);

  const recordRow = await c.db.get<Record<string, unknown>>('SELECT * FROM order_refund_records WHERE id = ?', [recordId]);
  const refundRecord = await buildAdminRefundItem(c, recordRow!);
  const orderResp = await reloadAdminOrder(c, finalOrder.id);
  if (type === 'wallet') {
    const txnRow = await c.db.get<Record<string, unknown>>('SELECT * FROM wallet_transactions WHERE id = ?', [walletTxnId]);
    return { order: orderResp, refundRecord, transaction: txnRow ? walletTxnResp(txnRow) : undefined };
  }
  return { order: orderResp, refundRecord };
}

export async function adminRefundOrderToWallet(c: Ctx): Promise<Response> {
  const id = parseOrderParamId(c, 'error.order_item_invalid');
  const body = await readJson<any>(c);
  const amount = String(body.amount ?? '').trim();
  if (!amount) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  const result = await applyRefund(c, order, amount, String(body.remark ?? '').trim(), 'wallet');
  return ok(c, { order: result.order, transaction: result.transaction ?? null });
}

export async function adminManualRefundOrder(c: Ctx): Promise<Response> {
  const id = parseOrderParamId(c, 'error.order_item_invalid');
  const body = await readJson<any>(c);
  const amount = String(body.amount ?? '').trim();
  if (!amount) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  const result = await applyRefund(c, order, amount, String(body.remark ?? '').trim(), 'manual', Boolean(body.payment_fee_refunded));
  return ok(c, { order: result.order, refund_record: result.refundRecord });
}

export async function adminUpdateOrderRefundPaymentFee(c: Ctx): Promise<Response> {
  const id = parseOrderParamId(c, 'error.bad_request');
  const body = await readJson<any>(c);
  if (body.payment_fee_refunded === undefined) throw badRequest('error.bad_request');
  if (typeof body.payment_fee_refunded !== 'boolean') throw badRequest('error.bad_request');
  const initial = await c.db.get<Record<string, unknown>>('SELECT * FROM order_refund_records WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!initial) throw new ApiError(404, 'error.order_not_found');
  if (rowString(initial.type) !== 'manual') throw new ApiError(400, 'error.order_status_invalid');
  const initialOrderRow = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [
    rowInt(initial.order_id),
  ]);
  if (!initialOrderRow) throw new ApiError(404, 'error.order_not_found');
  const initialOrder = mapOrderRow(initialOrderRow) as OrderEntity;
  const paymentFeeRefunded = body.payment_fee_refunded as boolean;
  let feeSnapshot: FeeSnapshot = { rootOrderId: 0, paymentAmount: 0n, paymentFee: 0n };
  if (paymentFeeRefunded) {
    feeSnapshot = await loadPaymentFeeRefundSnapshot(c.db, initialOrder);
  }
  const lockClause = c.db.dialect === 'postgres' ? ' FOR UPDATE' : '';
  try {
    await c.db.tx(async (tx) => {
      const orderRow = await tx.get<Record<string, unknown>>(
        `SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL${lockClause}`,
        [rowInt(initial.order_id)],
      );
      if (!orderRow) throw new ApiError(404, 'error.order_not_found');
      const order = mapOrderRow(orderRow) as OrderEntity;
      const record = await tx.get<Record<string, unknown>>(
        `SELECT * FROM order_refund_records WHERE id = ? AND deleted_at IS NULL${lockClause}`,
        [id],
      );
      if (!record || rowInt(record.order_id) !== order.id) throw new ApiError(404, 'error.order_not_found');
      if (rowString(record.type) !== 'manual') throw new ApiError(400, 'error.order_status_invalid');
      let feeAmount = 0n;
      if (paymentFeeRefunded) {
        if (paymentFeeRefundRootOrderId(order) !== feeSnapshot.rootOrderId) {
          throw new ApiError(500, 'error.order_update_failed');
        }
        feeAmount = await resolvePaymentFeeRefundAmount(tx, feeSnapshot, parseMoney(record.amount), id);
      }
      const now = new Date().toISOString();
      await tx.run(
        `UPDATE order_refund_records SET payment_fee_refunded = ?, payment_fee_refunded_amount = ?, updated_at = ?
         WHERE id = ? AND order_id = ? AND type = 'manual' AND deleted_at IS NULL`,
        [paymentFeeRefunded, formatMoney(feeAmount), now, id, order.id],
      );
      await tx.guard(
        `(SELECT COUNT(*) FROM order_refund_records WHERE id = ${id} AND order_id = ${order.id} AND type = 'manual' AND payment_fee_refunded = ${paymentFeeRefunded ? 'TRUE' : 'FALSE'} AND updated_at = '${now}') = 1`,
      );
    });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(500, 'error.order_update_failed');
  }
  const updated = await c.db.get<Record<string, unknown>>('SELECT * FROM order_refund_records WHERE id = ?', [id]);
  return ok(c, await buildAdminRefundItem(c, updated!));
}

export { getPaymentById, ensureWalletAccount, rowIntOrNull, rowJson };
