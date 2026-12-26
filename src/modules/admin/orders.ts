import { rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import {
  attachOrderRelations,
  cancelOrderWithChildren,
  ensureOrdersCanceledIfExpired,
  mapOrderRow,
  ORDER_STATUS,
  type OrderEntity,
} from '../order/service';
import { getPaymentById, mapPayment } from '../payment/service';
import { creditWalletDirect, ensureWalletAccount } from '../wallet/service';
import { handleOrderRefunded } from '../affiliate/service';
import { handleRefundDeduct } from '../reseller/accounting';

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

function adminOrderItem(item: OrderEntity['items'][number]): Record<string, unknown> {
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
    fulfillment_type: item.fulfillment_type,
    manual_form_schema_snapshot: item.manual_form_schema_snapshot_json,
    manual_form_submission: item.manual_form_submission_json,
    instructions: item.instructions_json,
  };
}

function adminFulfillment(f: NonNullable<OrderEntity['fulfillment']>): Record<string, unknown> {
  return {
    id: f.id,
    order_id: f.order_id,
    type: f.type,
    status: f.status,
    payload: f.payload,
    delivery_data: f.logistics_json,
    delivered_by: f.delivered_by,
    delivered_at: f.delivered_at,
  };
}

function adminOrderFull(order: OrderEntity): Record<string, unknown> {
  const out = adminOrderBase(order);
  if (order.items.length) out.items = order.items.map(adminOrderItem);
  if (order.fulfillment) out.fulfillment = adminFulfillment(order.fulfillment);
  if (order.children.length) out.children = order.children.map(adminOrderFull);
  return out;
}

async function userInfoMap(db: Db, userIds: number[]): Promise<Map<number, { email: string; display_name: string }>> {
  const out = new Map<number, { email: string; display_name: string }>();
  const ids = [...new Set(userIds.filter((id) => id > 0))];
  if (!ids.length) return out;
  const rows = await db.all<Record<string, unknown>>(
    `SELECT id, email, display_name FROM users WHERE id IN (${ids.map(() => '?').join(',')})`,
    ids,
  );
  for (const r of rows) {
    out.set(rowInt(r.id), { email: rowString(r.email), display_name: rowString(r.display_name) });
  }
  return out;
}

export async function adminListOrders(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['o.deleted_at IS NULL', 'o.parent_id IS NULL'];
  const params: unknown[] = [];
  const status = q(c, 'status').trim();
  if (status) {
    where.push('o.status = ?');
    params.push(status);
  }
  const orderNo = q(c, 'order_no').trim();
  if (orderNo) {
    where.push('o.order_no LIKE ?');
    params.push(`%${orderNo}%`);
  }
  const guestEmail = q(c, 'guest_email').trim();
  if (guestEmail) {
    where.push('o.guest_email = ?');
    params.push(guestEmail.toLowerCase());
  }
  const userId = q(c, 'user_id').trim();
  if (userId && Number(userId) > 0) {
    where.push('o.user_id = ?');
    params.push(Number(userId));
  }
  const userKeyword = q(c, 'user_keyword').trim();
  if (userKeyword) {
    where.push('o.user_id IN (SELECT id FROM users WHERE deleted_at IS NULL AND (email LIKE ? OR display_name LIKE ?))');
    params.push(`%${userKeyword}%`, `%${userKeyword}%`);
  }
  const productKeyword = q(c, 'product_keyword').trim();
  if (productKeyword) {
    where.push(
      `(o.id IN (SELECT oi.order_id FROM order_items oi WHERE oi.deleted_at IS NULL AND oi.title_json LIKE ?)
        OR o.id IN (SELECT ch.parent_id FROM orders ch JOIN order_items oi2 ON oi2.order_id = ch.id WHERE ch.parent_id IS NOT NULL AND oi2.deleted_at IS NULL AND oi2.title_json LIKE ?))`,
    );
    params.push(`%${productKeyword}%`, `%${productKeyword}%`);
  }
  const createdFrom = q(c, 'created_from').trim();
  if (createdFrom) {
    where.push('o.created_at >= ?');
    params.push(createdFrom);
  }
  const createdTo = q(c, 'created_to').trim();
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
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  const out = adminOrderFull(order);
  if (order.user_id) {
    const u = await c.db.get<Record<string, unknown>>('SELECT email, display_name FROM users WHERE id = ?', [order.user_id]);
    if (u) {
      if (rowString(u.email)) out.user_email = rowString(u.email);
      if (rowString(u.display_name)) out.user_display_name = rowString(u.display_name);
    }
  }
  if (order.coupon_id) {
    const coupon = await c.db.get<Record<string, unknown>>('SELECT code FROM coupons WHERE id = ?', [order.coupon_id]);
    if (coupon && rowString(coupon.code)) out.coupon_code = rowString(coupon.code);
  }
  if (order.promotion_id) {
    const promo = await c.db.get<Record<string, unknown>>('SELECT name FROM promotions WHERE id = ?', [order.promotion_id]);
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
      ...(p.provider_ref ? { provider_ref: p.provider_ref } : {}),
      ...(p.gateway_order_no ? { gateway_order_no: p.gateway_order_no } : {}),
      ...(p.pay_url ? { pay_url: p.pay_url } : {}),
      ...(p.qr_code ? { qr_code: p.qr_code } : {}),
      created_at: p.created_at,
      updated_at: p.updated_at,
      paid_at: p.paid_at,
      expired_at: p.expired_at,
      channel_name: channelName,
    });
  }
  if (payments.length) out.payments = payments;
  out.refund_reverses_cost = false;
  return ok(c, out);
}

export async function adminUpdateOrderStatus(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const target = String(body.status ?? '').trim();
  if (!target) throw new ApiError(400, 'error.order_status_invalid');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  if (order.status === target) return ok(c, adminOrderFull(order));
  if (target === ORDER_STATUS.paid) throw new ApiError(400, 'error.order_status_invalid');
  if (target === ORDER_STATUS.canceled) {
    if (order.status !== ORDER_STATUS.pendingPayment) throw new ApiError(400, 'error.order_status_invalid');
    await cancelOrderWithChildren(c.db, order, true);
    const refreshed = await attachOrderRelations(c.db, mapOrderRow((await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ?', [id]))!) as OrderEntity);
    return ok(c, adminOrderFull(refreshed));
  }
  const allowed: Record<string, string[]> = {
    pending_payment: ['paid', 'canceled'],
    paid: ['fulfilling', 'partially_delivered', 'delivered', 'partially_refunded', 'refunded', 'completed'],
    fulfilling: ['partially_delivered', 'delivered', 'partially_refunded', 'refunded', 'completed'],
    partially_delivered: ['delivered', 'completed', 'partially_refunded', 'refunded'],
    delivered: ['completed', 'partially_refunded', 'refunded'],
    completed: ['partially_refunded', 'refunded'],
    partially_refunded: ['refunded'],
  };
  const next = allowed[order.status] ?? [];
  if (!next.includes(target)) throw new ApiError(400, 'error.order_status_invalid');
  const now = new Date().toISOString();
  await c.db.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [target, now, id]);
  if (order.children.length) {
    for (const child of order.children) {
      await c.db.run('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?', [target, now, child.id]);
    }
  }
  const refreshed = await attachOrderRelations(c.db, mapOrderRow((await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ?', [id]))!) as OrderEntity);
  return ok(c, adminOrderFull(refreshed));
}

// ---------- Refunds ----------

function mapRefundRecord(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    guest_email: rowString(row.guest_email),
    order_id: rowInt(row.order_id),
    type: rowString(row.type),
    amount: formatMoney(parseMoney(row.amount)),
    payment_fee_refunded: Boolean(rowInt(row.payment_fee_refunded)),
    payment_fee_refunded_amount: formatMoney(parseMoney(row.payment_fee_refunded_amount)),
    currency: rowString(row.currency),
    remark: rowString(row.remark),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export async function adminListOrderRefunds(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['deleted_at IS NULL'];
  const params: unknown[] = [];
  const orderId = q(c, 'order_id').trim();
  if (orderId && Number(orderId) > 0) {
    where.push('order_id = ?');
    params.push(Number(orderId));
  }
  const userId = q(c, 'user_id').trim();
  if (userId && Number(userId) > 0) {
    where.push('user_id = ?');
    params.push(Number(userId));
  }
  const type = q(c, 'type').trim();
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM order_refund_records WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM order_refund_records WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  return okPage(c, rows.map(mapRefundRecord), buildPagination(page, pageSize, total));
}

export async function adminGetOrderRefund(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM order_refund_records WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.not_found');
  return ok(c, mapRefundRecord(row));
}

async function applyRefund(
  c: Ctx,
  order: OrderEntity,
  amountRaw: string,
  remark: string,
  type: 'wallet' | 'manual',
  paymentFeeRefunded = false,
): Promise<Record<string, unknown>> {
  const amount = parseMoney(amountRaw);
  if (amount <= 0n) throw badRequest('error.bad_request');
  if (!order.paid_at) throw new ApiError(400, 'error.order_status_invalid');
  const total = parseMoney(order.total_amount);
  const refunded = parseMoney(order.refunded_amount);
  if (refunded + amount > total) throw new ApiError(400, 'error.refund_exceeded');
  const now = new Date().toISOString();
  const recordId = await c.db.nextId('order_refund_records');
  if (type === 'wallet' && order.user_id > 0) {
    await creditWalletDirect(c.db, {
      userId: order.user_id,
      amount,
      type: 'order_refund',
      reference: `order_refund:${recordId}`,
      remark: remark || '订单退款退回余额',
      currency: order.currency,
      orderId: order.id,
    });
  }
  const newRefunded = refunded + amount;
  const newStatus = newRefunded >= total ? ORDER_STATUS.refunded : ORDER_STATUS.partiallyRefunded;
  await c.db.run(
    `INSERT INTO order_refund_records (id, user_id, guest_email, order_id, type, amount, payment_fee_refunded, payment_fee_refunded_amount, currency, remark, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '0.00', ?, ?, ?, ?)`,
    [
      recordId,
      order.user_id,
      order.guest_email || '',
      order.id,
      type,
      formatMoney(amount),
      paymentFeeRefunded ? 1 : 0,
      order.currency,
      remark,
      now,
      now,
    ],
  );
  await c.db.run('UPDATE orders SET refunded_amount = ?, status = ?, updated_at = ? WHERE id = ?', [
    formatMoney(newRefunded),
    newStatus,
    now,
    order.id,
  ]);
  for (const child of order.children) {
    await c.db.run('UPDATE orders SET refunded_amount = ?, status = ?, updated_at = ? WHERE id = ?', [
      formatMoney(newRefunded),
      newStatus,
      now,
      child.id,
    ]);
  }
  await handleOrderRefunded(c.db, order, formatMoney(amount), formatMoney(refunded), 'order_refunded').catch((err) =>
    console.error('[affiliate] handleOrderRefunded failed', err),
  );
  if (order.reseller_id) {
    await handleRefundDeduct(
      c.db,
      c.env,
      { id: order.id, order_no: order.order_no, reseller_id: order.reseller_id, total_amount: order.total_amount, currency: order.currency },
      { id: recordId, type, amount: formatMoney(amount), currency: order.currency },
      refunded,
    ).catch((err) => console.error('[reseller] handleRefundDeduct failed', err));
  }
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM order_refund_records WHERE id = ?', [recordId]);
  return mapRefundRecord(row!);
}

export async function adminRefundOrderToWallet(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const amount = String(body.amount ?? '').trim();
  if (!amount) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  const record = await applyRefund(c, order, amount, String(body.remark ?? '').trim(), 'wallet');
  return ok(c, record);
}

export async function adminManualRefundOrder(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const amount = String(body.amount ?? '').trim();
  if (!amount) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.order_not_found');
  const order = await attachOrderRelations(c.db, mapOrderRow(row) as OrderEntity);
  const record = await applyRefund(c, order, amount, String(body.remark ?? '').trim(), 'manual', Boolean(body.payment_fee_refunded));
  return ok(c, record);
}

export async function adminUpdateOrderRefundPaymentFee(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  if (body.payment_fee_refunded === undefined) throw badRequest('error.bad_request');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM order_refund_records WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.not_found');
  await c.db.run('UPDATE order_refund_records SET payment_fee_refunded = ?, updated_at = ? WHERE id = ?', [
    Boolean(body.payment_fee_refunded) ? 1 : 0,
    new Date().toISOString(),
    id,
  ]);
  const updated = await c.db.get<Record<string, unknown>>('SELECT * FROM order_refund_records WHERE id = ?', [id]);
  return ok(c, mapRefundRecord(updated!));
}

export { getPaymentById, ensureWalletAccount, rowIntOrNull, rowJson };
