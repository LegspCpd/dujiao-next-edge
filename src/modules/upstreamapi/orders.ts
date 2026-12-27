import { rowBool, rowInt, rowString, type Db } from '../../core/db';
import { ApiError, clientIp, jsonResponse, readJson, type Ctx } from '../../core/http';
import { moneyStr } from '../../core/money';
import { getSiteConfig } from '../../core/settings';
import { cancelOrder, createOrder, getOrderById, type OrderEntity } from '../order/service';
import { createPayment } from '../payment/service';
import { upstreamError, upstreamOk } from './auth';

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

async function siteCurrency(db: Db): Promise<string> {
  try {
    const site = await getSiteConfig(db);
    return site.currency || 'CNY';
  } catch {
    return 'CNY';
  }
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const h = host.toLowerCase();
  if (!h.includes(':')) return false;
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true;
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice('::ffff:'.length);
    if (isPrivateIpv4(mapped)) return true;
  }
  return false;
}

function validateCallbackURL(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return 'invalid url format';
  }
  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return 'callback url must use http or https';
  let host = parsed.hostname.toLowerCase();
  if (!host) return 'callback url must have a host';
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') {
    return 'callback url must not point to localhost';
  }
  if (isPrivateIpv4(host) || isPrivateIpv6(host)) return 'callback url must not point to private network';
  return '';
}

interface CreateOrderBody {
  sku_id?: unknown;
  quantity?: unknown;
  manual_form_data?: unknown;
  downstream_order_no?: unknown;
  trace_id?: unknown;
  callback_url?: unknown;
}

function mapOrderErrorToResponse(c: Ctx, err: unknown): Response {
  if (err instanceof ApiError) {
    switch (err.message) {
      case 'error.order_not_found':
        return upstreamError(c, 404, 'order_not_found', 'order not found');
      case 'error.order_cancel_not_allowed':
        return upstreamError(c, 409, 'cancel_not_allowed', 'order cannot be canceled in current status');
      case 'error.insufficient_balance':
        return upstreamError(c, 402, 'insufficient_balance', 'wallet balance is insufficient');
      case 'error.card_secret_insufficient':
      case 'error.manual_stock_insufficient':
        return upstreamError(c, 409, 'insufficient_stock', 'product stock is insufficient');
      case 'error.product_not_available':
      case 'error.product_not_found':
        return upstreamError(c, 400, 'product_unavailable', 'product is not available');
      case 'error.order_item_invalid':
        return upstreamError(c, 400, 'bad_request', 'invalid order parameters');
      case 'error.manual_form_required_missing':
      case 'error.manual_form_field_invalid':
      case 'error.manual_form_type_invalid':
      case 'error.manual_form_option_invalid':
      case 'error.manual_form_schema_invalid':
        return upstreamError(c, 400, 'bad_request', `manual form data is invalid: ${err.message}`);
      default:
        break;
    }
  }
  console.error('[upstream] create order failed', err);
  return upstreamError(c, 500, 'internal_error', 'failed to create order');
}

async function findDownstreamRef(db: Db, credentialId: number, downstreamOrderNo: string): Promise<Record<string, unknown> | null> {
  return db.get<Record<string, unknown>>(
    'SELECT * FROM downstream_order_refs WHERE api_credential_id = ? AND downstream_order_no = ? LIMIT 1',
    [credentialId, downstreamOrderNo],
  );
}

export async function upstreamCreateOrder(c: Ctx): Promise<Response> {
  const userId = c.upstream?.userId ?? 0;
  const credentialId = c.upstream?.credentialId ?? 0;
  if (!userId || !credentialId) return upstreamError(c, 401, 'unauthorized', 'invalid credentials');

  let body: CreateOrderBody;
  try {
    body = await readJson<CreateOrderBody>(c);
  } catch {
    return upstreamError(c, 400, 'bad_request', 'invalid request body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return upstreamError(c, 400, 'bad_request', 'invalid request body');
  }

  const skuIdRaw = body.sku_id;
  if (typeof skuIdRaw !== 'number' || !Number.isInteger(skuIdRaw) || skuIdRaw <= 0) {
    return upstreamError(c, 400, 'bad_request', 'invalid request body: sku_id is required');
  }
  const skuId = skuIdRaw;
  const quantityRaw = body.quantity;
  if (typeof quantityRaw !== 'number' || !Number.isInteger(quantityRaw) || quantityRaw < 1) {
    return upstreamError(c, 400, 'bad_request', 'invalid request body: quantity must be at least 1');
  }
  const quantity = quantityRaw;

  if (body.manual_form_data !== undefined && body.manual_form_data !== null) {
    if (typeof body.manual_form_data !== 'object' || Array.isArray(body.manual_form_data)) {
      return upstreamError(c, 400, 'bad_request', 'invalid request body');
    }
  }
  for (const key of ['downstream_order_no', 'trace_id', 'callback_url'] as const) {
    const value = body[key];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return upstreamError(c, 400, 'bad_request', 'invalid request body');
    }
  }
  const downstreamOrderNo = str(body.downstream_order_no);
  const traceId = str(body.trace_id);
  const callbackUrl = str(body.callback_url);
  if (callbackUrl) {
    const err = validateCallbackURL(callbackUrl);
    if (err) return upstreamError(c, 400, 'invalid_callback_url', err);
  }

  if (downstreamOrderNo) {
    const existingRef = await findDownstreamRef(c.db, credentialId, downstreamOrderNo);
    if (existingRef) {
      const existingOrder = await getOrderById(c.db, rowInt(existingRef.order_id));
      if (existingOrder && existingOrder.user_id === userId && existingOrder.status !== 'canceled') {
        const currency = await siteCurrency(c.db);
        return upstreamOk(c, {
          order_id: existingOrder.id,
          order_no: existingOrder.order_no,
          status: existingOrder.status,
          amount: moneyStr(existingOrder.total_amount),
          currency,
        });
      }
    }
  }

  const sku = await c.db.get<Record<string, unknown>>('SELECT * FROM product_skus WHERE id = ? AND deleted_at IS NULL', [skuId]);
  if (!sku) return upstreamError(c, 400, 'sku_unavailable', 'sku not found');
  if (!rowBool(sku.is_active)) return upstreamError(c, 400, 'sku_unavailable', 'sku is not active');
  const productId = rowInt(sku.product_id);
  const product = await c.db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL', [productId]);
  if (!product || !rowBool(product.is_active)) {
    return upstreamError(c, 400, 'product_unavailable', 'product is not available');
  }

  const manualFormData =
    body.manual_form_data && typeof body.manual_form_data === 'object' && !Array.isArray(body.manual_form_data)
      ? { [String(productId)]: body.manual_form_data as Record<string, unknown> }
      : undefined;

  let order: OrderEntity;
  try {
    order = await createOrder(c.db, c.env, {
      userId,
      isGuest: false,
      items: [{ productId, skuId, quantity }],
      clientIp: clientIp(c),
      skipRiskControl: true,
      manualFormData,
      ctx: c,
    });
  } catch (err) {
    return mapOrderErrorToResponse(c, err);
  }

  const nowIso = new Date().toISOString();
  const refId = await c.db.nextId('downstream_order_refs');
  let refConflict = false;
  try {
    await c.db.run(
      `INSERT INTO downstream_order_refs (id, order_id, api_credential_id, downstream_order_no, callback_url, trace_id,
        callback_status, callback_retry_count, last_callback_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, ?)`,
      [refId, order.id, credentialId, downstreamOrderNo || null, callbackUrl, traceId, nowIso, nowIso],
    );
  } catch (err) {
    refConflict = true;
  }

  if (refConflict) {
    const existingRef = downstreamOrderNo ? await findDownstreamRef(c.db, credentialId, downstreamOrderNo) : null;
    if (existingRef) {
      const existingOrder = await getOrderById(c.db, rowInt(existingRef.order_id));
      if (existingOrder && existingOrder.user_id === userId && existingOrder.status !== 'canceled') {
        await cancelOrder(c.db, order.id, userId).catch((e) => console.warn('[upstream] cancel duplicate order failed', order.id, e));
        const currency = await siteCurrency(c.db);
        return upstreamOk(c, {
          order_id: existingOrder.id,
          order_no: existingOrder.order_no,
          status: existingOrder.status,
          amount: moneyStr(existingOrder.total_amount),
          currency,
        });
      }
      await c.db.run(
        `UPDATE downstream_order_refs SET order_id = ?, callback_url = ?, trace_id = ?, callback_status = 'pending',
          callback_retry_count = 0, last_callback_at = NULL, updated_at = ? WHERE id = ?`,
        [order.id, callbackUrl, traceId, nowIso, rowInt(existingRef.id)],
      );
    } else {
      console.error('[upstream] create downstream ref failed', order.id, credentialId, downstreamOrderNo);
      await cancelOrder(c.db, order.id, userId).catch((e) => console.warn('[upstream] cancel unpaid order failed', order.id, e));
      return upstreamError(c, 500, 'internal_error', 'failed to create order');
    }
  }

  let payResult: Awaited<ReturnType<typeof createPayment>>;
  try {
    payResult = await createPayment(
      c.db,
      c.env,
      { orderId: order.id, channelId: 0, useBalance: true, clientIp: clientIp(c), isGuest: false, userId },
      c,
    );
  } catch (err) {
    console.error('[upstream] auto wallet pay failed', order.id, err);
    await cancelOrder(c.db, order.id, userId).catch((e) => console.warn('[upstream] cancel unpaid order failed', order.id, e));
    return jsonResponse(
      {
        ok: false,
        order_id: order.id,
        order_no: order.order_no,
        status: 'canceled',
        error_code: 'payment_failed',
        error_message: `wallet payment failed: ${err instanceof Error ? err.message : String(err)}`,
      },
      200,
    );
  }

  const finalStatus = payResult.orderPaid ? 'paid' : order.status;
  const currency = await siteCurrency(c.db);
  return upstreamOk(c, {
    order_id: order.id,
    order_no: order.order_no,
    status: finalStatus,
    amount: moneyStr(order.total_amount),
    currency,
  });
}

async function buildLocalRefundRecords(db: Db, order: OrderEntity): Promise<Array<Record<string, unknown>>> {
  const idSet = new Set<number>([order.id]);
  if (order.parent_id) idSet.add(order.parent_id);
  for (const child of order.children) idSet.add(child.id);
  const ids = Array.from(idSet);
  const placeholders = ids.map(() => '?').join(',');
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM order_refund_records WHERE deleted_at IS NULL AND order_id IN (${placeholders}) ORDER BY created_at ASC, id ASC`,
    ids,
  );
  return rows.map((row, idx) => ({
    id: idx + 1,
    user_id: rowInt(row.user_id),
    guest_email: rowString(row.guest_email),
    order_id: rowInt(row.order_id),
    type: rowString(row.type),
    amount: moneyStr(row.amount),
    currency: rowString(row.currency),
    remark: rowString(row.remark),
    created_at: rowString(row.created_at),
    updated_at: rowString(row.updated_at),
  }));
}

export async function upstreamGetOrder(c: Ctx): Promise<Response> {
  const userId = c.upstream?.userId ?? 0;
  if (!userId) return upstreamError(c, 401, 'unauthorized', 'invalid credentials');

  const idRaw = str(c.params.id);
  const orderId = /^\d+$/.test(idRaw) ? Number(idRaw) : 0;
  if (!orderId || orderId <= 0) return upstreamError(c, 400, 'bad_request', 'invalid order id');

  let order: OrderEntity | null;
  try {
    order = await getOrderById(c.db, orderId);
  } catch (err) {
    console.error('[upstream] get order failed', orderId, err);
    return upstreamError(c, 500, 'internal_error', 'failed to get order');
  }
  if (!order || order.user_id !== userId || order.parent_id !== null) {
    return upstreamError(c, 404, 'order_not_found', 'order not found');
  }

  let status = order.status.trim().toLowerCase();
  try {
    const procOrder = await c.db.get<Record<string, unknown>>(
      'SELECT status FROM procurement_orders WHERE local_order_no = ? AND deleted_at IS NULL LIMIT 1',
      [order.order_no],
    );
    if (procOrder) {
      const procStatus = rowString(procOrder.status).trim().toLowerCase();
      if (procStatus === 'partially_refunded' || procStatus === 'refunded') status = procStatus;
    }
  } catch (err) {
    console.warn('[upstream] get order procurement status failed', order.id, err);
  }

  let refundRecords: Array<Record<string, unknown>> = [];
  try {
    refundRecords = await buildLocalRefundRecords(c.db, order);
  } catch (err) {
    console.warn('[upstream] get order refund records failed', order.id, err);
  }

  const resp: Record<string, unknown> = {
    order_id: order.id,
    order_no: order.order_no,
    status,
    amount: moneyStr(order.total_amount),
    refunded_amount: moneyStr(order.refunded_amount),
    currency: order.currency,
    refund_records: refundRecords,
  };

  let sourceFulfillment = order.fulfillment;
  if (!sourceFulfillment && order.children.length) {
    for (const child of order.children) {
      if (child.fulfillment) {
        sourceFulfillment = child.fulfillment;
        break;
      }
    }
  }
  if (sourceFulfillment && sourceFulfillment.status === 'delivered') {
    resp.fulfillment = {
      type: sourceFulfillment.type,
      status: sourceFulfillment.status,
      payload: sourceFulfillment.payload,
      delivery_data: sourceFulfillment.logistics_json,
      delivered_at: sourceFulfillment.delivered_at,
    };
  }

  if (order.items.length) {
    resp.items = order.items.map((item) => ({
      product_id: item.product_id,
      sku_id: item.sku_id,
      title: item.title_json,
      quantity: item.quantity,
      original_unit_price: moneyStr(item.original_unit_price),
      unit_price: moneyStr(item.unit_price),
      original_total_price: moneyStr(item.original_total_price),
      total_price: moneyStr(item.total_price),
      fulfillment_type: item.fulfillment_type,
    }));
  }

  return upstreamOk(c, resp);
}

export async function upstreamCancelOrder(c: Ctx): Promise<Response> {
  const userId = c.upstream?.userId ?? 0;
  if (!userId) return upstreamError(c, 401, 'unauthorized', 'invalid credentials');

  const idRaw = str(c.params.id);
  const orderId = /^\d+$/.test(idRaw) ? Number(idRaw) : 0;
  if (!orderId || orderId <= 0) return upstreamError(c, 400, 'bad_request', 'invalid order id');

  try {
    const order = await cancelOrder(c.db, orderId, userId);
    return upstreamOk(c, { order_id: order.id, order_no: order.order_no, status: order.status });
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.message === 'error.order_not_found') return upstreamError(c, 404, 'order_not_found', 'order not found');
      if (err.message === 'error.order_cancel_not_allowed') {
        return upstreamError(c, 409, 'cancel_not_allowed', 'order cannot be canceled in current status');
      }
    }
    console.error('[upstream] cancel order failed', orderId, err);
    return upstreamError(c, 500, 'internal_error', 'failed to cancel order');
  }
}
