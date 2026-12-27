import { rowInt, rowString } from '../../core/db';
import { ApiError, channelFail, channelOk, clientIp, q, readJson, type Ctx } from '../../core/http';
import { t } from '../../core/i18n';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import {
  cancelOrder,
  createOrder,
  ensureOrderCanceledIfExpired,
  ensureOrderRefundStatusSynced,
  getOrderById,
  getOrderByUserOrderNo,
  listOrdersByUser,
  previewOrder,
  type OrderEntity,
  type OrderItemRow,
} from '../order/service';
import { resolveLocalizedJson } from '../catalog/public';
import { channelLocale, channelUserIdFromQuery, channelUserIdValue } from './catalog';
import {
  channelIdentityErrorResponse,
  provisionChannelUserID,
  type ChannelIdentityInput,
} from './identity';

interface ChannelOrderItemRequest {
  product_id?: unknown;
  sku_id?: unknown;
  quantity?: unknown;
  fulfillment_type?: unknown;
}

interface ChannelOrderBody {
  channel_user_id?: unknown;
  telegram_user_id?: unknown;
  username?: unknown;
  telegram_username?: unknown;
  first_name?: unknown;
  last_name?: unknown;
  avatar_url?: unknown;
  locale?: unknown;
  items?: unknown;
  product_id?: unknown;
  sku_id?: unknown;
  quantity?: unknown;
  coupon_code?: unknown;
  affiliate_code?: unknown;
  affiliate_visitor_key?: unknown;
  manual_form_data?: unknown;
}

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function identityFromBody(body: ChannelOrderBody): ChannelIdentityInput {
  return {
    channelUserId: channelUserIdValue(body.channel_user_id, body.telegram_user_id),
    username: str(body.username) || str(body.telegram_username),
    firstName: str(body.first_name),
    lastName: str(body.last_name),
    avatarUrl: str(body.avatar_url),
  };
}

function identityFromChannelUserID(channelUserId: string): ChannelIdentityInput {
  return { channelUserId, username: '', firstName: '', lastName: '', avatarUrl: '' };
}

function buildOrderItems(body: ChannelOrderBody): Array<{ productId: number; skuId: number; quantity: number }> {
  const rawItems = Array.isArray(body.items) ? (body.items as ChannelOrderItemRequest[]) : [];
  let list = rawItems;
  if (!list.length) {
    const productId = Number(body.product_id ?? 0) || 0;
    const quantity = Number(body.quantity ?? 0) || 0;
    if (!productId || quantity <= 0) throw new ApiError(400, 'error.bad_request');
    list = [{ product_id: productId, sku_id: body.sku_id, quantity }];
  }
  const out: Array<{ productId: number; skuId: number; quantity: number }> = [];
  for (const item of list) {
    const productId = Number(item?.product_id ?? 0) || 0;
    const skuId = Number(item?.sku_id ?? 0) || 0;
    const quantity = Number(item?.quantity ?? 0) || 0;
    if (!productId || quantity <= 0) throw new ApiError(400, 'error.bad_request');
    out.push({ productId: Math.trunc(productId), skuId: Math.trunc(skuId), quantity: Math.trunc(quantity) });
  }
  return out;
}

const ORDER_CREATE_ERROR_RULES: Record<string, [number, number, string, string]> = {
  'error.risk_ip_blacklisted': [403, 403, 'risk_blocked', 'error.risk_ip_blacklisted'],
  'error.risk_client_ip_unavailable': [403, 403, 'risk_blocked', 'error.risk_client_ip_unavailable'],
  'error.risk_too_many_pending_orders': [429, 429, 'risk_blocked', 'error.risk_too_many_pending_orders'],
  'error.risk_product_quantity_limit': [400, 400, 'quantity_limit_exceeded', 'error.risk_product_quantity_limit'],
  'error.risk_pending_product_quantity_limit': [429, 429, 'risk_blocked', 'error.risk_pending_product_quantity_limit'],
  'error.risk_order_rate_limited': [429, 429, 'risk_blocked', 'error.risk_order_rate_limited'],
  'error.order_item_invalid': [400, 400, 'validation_error', 'error.order_item_invalid'],
  'error.order_amount_invalid': [400, 400, 'validation_error', 'error.order_amount_invalid'],
  'error.product_purchase_not_allowed': [400, 400, 'product_unavailable', 'error.product_purchase_not_allowed'],
  'error.product_max_purchase_exceeded': [400, 400, 'quantity_limit_exceeded', 'error.product_max_purchase_exceeded'],
  'error.product_min_purchase_not_met': [400, 400, 'quantity_below_minimum', 'error.product_min_purchase_not_met'],
  'error.product_not_available': [400, 400, 'product_unavailable', 'error.product_not_available'],
  'error.manual_stock_insufficient': [400, 400, 'sku_out_of_stock', 'error.manual_stock_insufficient'],
  'error.card_secret_insufficient': [400, 400, 'sku_out_of_stock', 'error.card_secret_insufficient'],
  'error.order_currency_mismatch': [400, 400, 'validation_error', 'error.order_currency_mismatch'],
  'error.product_price_invalid': [400, 400, 'validation_error', 'error.product_price_invalid'],
  'error.coupon_invalid': [400, 400, 'coupon_invalid', 'error.coupon_invalid'],
  'error.coupon_not_found': [400, 400, 'coupon_invalid', 'error.coupon_not_found'],
  'error.coupon_inactive': [400, 400, 'coupon_invalid', 'error.coupon_inactive'],
  'error.coupon_not_started': [400, 400, 'coupon_invalid', 'error.coupon_not_started'],
  'error.coupon_expired': [400, 400, 'coupon_invalid', 'error.coupon_expired'],
  'error.coupon_usage_limit': [400, 400, 'coupon_invalid', 'error.coupon_usage_limit'],
  'error.coupon_per_user_limit': [400, 400, 'coupon_invalid', 'error.coupon_per_user_limit'],
  'error.coupon_min_amount': [400, 400, 'coupon_invalid', 'error.coupon_min_amount'],
  'error.coupon_wholesale_disabled': [400, 400, 'coupon_invalid', 'error.coupon_wholesale_disabled'],
  'error.coupon_scope_invalid': [400, 400, 'coupon_invalid', 'error.coupon_scope_invalid'],
  'error.coupon_member_level_not_allowed': [400, 400, 'coupon_invalid', 'error.coupon_member_level_not_allowed'],
  'error.coupon_payment_role_guest_only': [400, 400, 'coupon_invalid', 'error.coupon_payment_role_guest_only'],
  'error.coupon_payment_role_member_only': [400, 400, 'coupon_invalid', 'error.coupon_payment_role_member_only'],
  'error.coupon_payment_role_not_allowed': [400, 400, 'coupon_invalid', 'error.coupon_payment_role_not_allowed'],
  'error.promotion_invalid': [400, 400, 'coupon_invalid', 'error.promotion_invalid'],
  'error.manual_form_schema_invalid': [400, 400, 'validation_error', 'error.manual_form_schema_invalid'],
  'error.manual_form_required_missing': [400, 400, 'validation_error', 'error.manual_form_required_missing'],
  'error.manual_form_field_invalid': [400, 400, 'validation_error', 'error.manual_form_field_invalid'],
  'error.manual_form_type_invalid': [400, 400, 'validation_error', 'error.manual_form_type_invalid'],
  'error.manual_form_option_invalid': [400, 400, 'validation_error', 'error.manual_form_option_invalid'],
};

function respondOrderCreateError(c: Ctx, err: unknown, fallbackErrorCode: string): Response {
  if (err instanceof ApiError) {
    const rule = ORDER_CREATE_ERROR_RULES[err.message];
    if (rule) {
      const headers: Record<string, string> = err.retryAfter > 0 ? { 'Retry-After': String(err.retryAfter) } : {};
      let errorCode = rule[2];
      if (err.message === 'error.order_item_invalid' && err.data && typeof err.data === 'object') {
        const skuError = (err.data as Record<string, unknown>).sku_error;
        if (skuError === 'invalid') errorCode = 'sku_not_found';
        else if (skuError === 'required') errorCode = 'validation_error';
      }
      return channelFail(c, rule[0], rule[1], t(c.locale, rule[3]), errorCode, headers);
    }
  }
  console.error('[channel] order create error', err);
  return channelFail(c, 400, 400, t(c.locale, 'error.order_create_failed'), fallbackErrorCode);
}

function localizedValue(value: unknown, locale: string, defaultLocale = 'zh-CN'): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object' && !Array.isArray(value)) {
    return resolveLocalizedJson(value as Record<string, unknown>, locale, defaultLocale);
  }
  const text = String(value).trim();
  return text === '<nil>' ? '' : text;
}

function paidAmount(order: OrderEntity): string {
  return formatMoney(parseMoney(order.wallet_paid_amount) + parseMoney(order.online_paid_amount));
}

function orderFulfillmentType(order: OrderEntity): string {
  if (order.fulfillment && order.fulfillment.type.trim()) return order.fulfillment.type.trim();
  for (const item of order.items) {
    if (item.fulfillment_type.trim()) return item.fulfillment_type.trim();
  }
  for (const child of order.children) {
    if (child.fulfillment && child.fulfillment.type.trim()) return child.fulfillment.type.trim();
    for (const item of child.items) {
      if (item.fulfillment_type.trim()) return item.fulfillment_type.trim();
    }
  }
  return '';
}

function maskUpstreamType(value: string): string {
  return value === 'upstream' ? 'manual' : value;
}

function joinLocalizedInstructions(items: OrderItemRow[], locale: string): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const item of items) {
    const text = resolveLocalizedJson(item.instructions_json, locale, 'zh-CN').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    parts.push(text);
  }
  return parts.join('\n\n');
}

function buildOrderDetailResponse(order: OrderEntity, locale: string): Record<string, unknown> {
  const orderPaid = !!order.paid_at;
  const resp: Record<string, unknown> = {
    order_id: order.id,
    order_no: order.order_no,
    status: order.status,
    fulfillment_type: maskUpstreamType(orderFulfillmentType(order)),
    currency: order.currency,
    item_count: order.items.length,
    original_amount: moneyStr(order.original_amount),
    coupon_discount: moneyStr(order.discount_amount),
    promotion_discount: moneyStr(order.promotion_discount_amount),
    wholesale_discount: moneyStr(order.wholesale_discount_amount),
    total_amount: moneyStr(order.total_amount),
    wallet_paid_amount: moneyStr(order.wallet_paid_amount),
    online_paid_amount: moneyStr(order.online_paid_amount),
    paid_amount: paidAmount(order),
    refunded_amount: moneyStr(order.refunded_amount),
    expires_at: order.expires_at,
    created_at: order.created_at,
    updated_at: order.updated_at,
    paid_at: order.paid_at,
    cancelled_at: order.canceled_at,
  };

  resp.items = order.items.map((item) => ({
    product_id: item.product_id,
    product_title: resolveLocalizedJson(item.title_json, locale, 'zh-CN'),
    sku_id: item.sku_id,
    sku_name: localizedValue(item.sku_snapshot_json?.spec_values, locale, 'zh-CN'),
    quantity: item.quantity,
    original_unit_price: moneyStr(item.original_unit_price),
    unit_price: moneyStr(item.unit_price),
    original_total_price: moneyStr(item.original_total_price),
    subtotal: moneyStr(item.total_price),
    coupon_discount: moneyStr(item.coupon_discount),
    promotion_discount: moneyStr(item.promotion_discount),
    wholesale_discount: moneyStr(item.wholesale_discount),
    fulfillment_type: maskUpstreamType(item.fulfillment_type),
    instructions: orderPaid ? resolveLocalizedJson(item.instructions_json, locale, 'zh-CN') : '',
  }));

  resp.children = order.children.map((child) => {
    const childResp: Record<string, unknown> = {
      order_id: child.id,
      order_no: child.order_no,
      status: child.status,
    };
    if (child.fulfillment) {
      childResp.fulfillment = {
        status: child.fulfillment.status,
        type: maskUpstreamType(child.fulfillment.type),
        payload: child.fulfillment.payload,
        delivered_at: child.fulfillment.delivered_at,
        instructions: orderPaid ? joinLocalizedInstructions(child.items, locale) : '',
      };
    } else {
      childResp.fulfillment = null;
    }
    return childResp;
  });

  const parentInstructions = orderPaid ? joinLocalizedInstructions(order.items, locale) : '';
  if (order.fulfillment) {
    resp.fulfillment_status = order.fulfillment.status;
    resp.fulfillment_result = order.fulfillment.payload;
    resp.fulfillment_delivered_at = order.fulfillment.delivered_at;
    resp.fulfillment_instructions = parentInstructions;
  } else {
    resp.fulfillment_status = '';
    resp.fulfillment_result = null;
    resp.fulfillment_delivered_at = null;
    resp.fulfillment_instructions = '';
  }
  return resp;
}

export async function channelPreviewOrder(c: Ctx): Promise<Response> {
  const body = await readJson<ChannelOrderBody>(c);
  let items: Array<{ productId: number; skuId: number; quantity: number }>;
  try {
    items = buildOrderItems(body);
  } catch {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromBody(body));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  const manualFormData =
    body.manual_form_data && typeof body.manual_form_data === 'object' && !Array.isArray(body.manual_form_data)
      ? (body.manual_form_data as Record<string, unknown>)
      : undefined;
  let preview: Record<string, unknown>;
  try {
    preview = await previewOrder(c.db, {
      userId,
      isGuest: false,
      items,
      couponCode: str(body.coupon_code),
      clientIp: clientIp(c),
      cache: c.cache,
      ctx: c,
      manualFormData,
      affiliateCode: str(body.affiliate_code),
      affiliateVisitorKey: str(body.affiliate_visitor_key),
    });
  } catch (err) {
    return respondOrderCreateError(c, err, 'order_preview_failed');
  }
  const locale = channelLocale(c, str(body.locale));
  const rawItems = Array.isArray(preview.items) ? (preview.items as Array<Record<string, unknown>>) : [];
  const outItems = rawItems.map((item) => {
    const skuSnapshot = (item.sku_snapshot && typeof item.sku_snapshot === 'object' ? item.sku_snapshot : {}) as Record<string, unknown>;
    return {
      product_id: rowInt(item.product_id),
      product_title: resolveLocalizedJson((item.title as Record<string, unknown>) || {}, locale, 'zh-CN'),
      sku_id: rowInt(item.sku_id),
      sku_name: localizedValue(skuSnapshot.spec_values, locale, 'zh-CN'),
      quantity: rowInt(item.quantity),
      original_unit_price: moneyStr(item.original_unit_price),
      unit_price: moneyStr(item.unit_price),
      original_total_price: moneyStr(item.original_total_price),
      subtotal: moneyStr(item.total_price),
      coupon_discount: moneyStr(item.coupon_discount_amount),
      promotion_discount: moneyStr(item.promotion_discount_amount),
      wholesale_discount: moneyStr(item.wholesale_discount_amount),
      fulfillment_type: maskUpstreamType(rowString(item.fulfillment_type)),
    };
  });
  return channelOk(c, {
    item_count: outItems.length,
    original_amount: moneyStr(preview.original_amount),
    items: outItems,
    coupon_discount: moneyStr(preview.discount_amount),
    promotion_discount: moneyStr(preview.promotion_discount_amount),
    wholesale_discount: moneyStr(preview.wholesale_discount_amount),
    total_amount: moneyStr(preview.total_amount),
    currency: rowString(preview.currency),
    valid: true,
    validation_errors: [],
  });
}

export async function channelCreateOrder(c: Ctx): Promise<Response> {
  const body = await readJson<ChannelOrderBody>(c);
  let items: Array<{ productId: number; skuId: number; quantity: number }>;
  try {
    items = buildOrderItems(body);
  } catch {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromBody(body));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  const manualFormData =
    body.manual_form_data && typeof body.manual_form_data === 'object' && !Array.isArray(body.manual_form_data)
      ? (body.manual_form_data as Record<string, unknown>)
      : undefined;
  let order: OrderEntity;
  try {
    order = await createOrder(c.db, c.env, {
      userId,
      isGuest: false,
      items,
      couponCode: str(body.coupon_code),
      clientIp: clientIp(c),
      cache: c.cache,
      ctx: c,
      skipIpRiskControl: true,
      manualFormData,
      affiliateCode: str(body.affiliate_code),
      affiliateVisitorKey: str(body.affiliate_visitor_key),
    });
  } catch (err) {
    return respondOrderCreateError(c, err, 'order_create_failed');
  }
  return channelOk(c, {
    order_id: order.id,
    order_no: order.order_no,
    status: order.status,
    fulfillment_type: maskUpstreamType(orderFulfillmentType(order)),
    currency: order.currency,
    item_count: order.items.length,
    original_amount: moneyStr(order.original_amount),
    coupon_discount: moneyStr(order.discount_amount),
    promotion_discount: moneyStr(order.promotion_discount_amount),
    wholesale_discount: moneyStr(order.wholesale_discount_amount),
    total_amount: moneyStr(order.total_amount),
    wallet_paid_amount: moneyStr(order.wallet_paid_amount),
    online_paid_amount: moneyStr(order.online_paid_amount),
    paid_amount: paidAmount(order),
    refunded_amount: moneyStr(order.refunded_amount),
    expires_at: order.expires_at,
    created_at: order.created_at,
  });
}

export async function channelListOrders(c: Ctx): Promise<Response> {
  const channelUserId = channelUserIdFromQuery(c);
  if (!channelUserId) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserId));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  let page = Number(q(c, 'page') || 1);
  if (!Number.isFinite(page) || page < 1) page = 1;
  page = Math.trunc(page);
  let pageSize = Number(q(c, 'page_size') || 5);
  if (!Number.isFinite(pageSize) || pageSize < 1 || pageSize > 20) pageSize = 5;
  pageSize = Math.trunc(pageSize);
  const status = q(c, 'status').trim();
  const locale = channelLocale(c, q(c, 'locale'));
  const { orders, total } = await listOrdersByUser(c.db, { userId, status, page, pageSize });
  const items = orders.map((order) => {
    const productTitle = order.items.length ? resolveLocalizedJson(order.items[0].title_json, locale, 'zh-CN') : '';
    return {
      order_id: order.id,
      order_no: order.order_no,
      status: order.status,
      currency: order.currency,
      total_amount: moneyStr(order.total_amount),
      paid_amount: paidAmount(order),
      wallet_paid_amount: moneyStr(order.wallet_paid_amount),
      online_paid_amount: moneyStr(order.online_paid_amount),
      product_title: productTitle,
      item_count: order.items.length,
      ...(order.expires_at ? { expires_at: order.expires_at } : {}),
      created_at: order.created_at,
    };
  });
  return channelOk(c, {
    items,
    page,
    page_size: pageSize,
    total,
    total_pages: Math.ceil(total / pageSize),
  });
}

async function loadChannelOrderForUser(c: Ctx, orderId: number, userId: number): Promise<OrderEntity | null> {
  const order = await getOrderById(c.db, orderId);
  if (!order || order.user_id !== userId || order.parent_id !== null) return null;
  await ensureOrderCanceledIfExpired(c.db, order);
  await ensureOrderRefundStatusSynced(c.db, order);
  return order;
}

export async function channelGetOrderStatus(c: Ctx): Promise<Response> {
  const orderId = Number(c.params.id || 0);
  if (!Number.isFinite(orderId) || orderId <= 0 || !Number.isInteger(orderId)) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  const channelUserId = channelUserIdFromQuery(c);
  if (!channelUserId) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserId));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  const order = await loadChannelOrderForUser(c, orderId, userId);
  if (!order) {
    return channelFail(c, 404, 404, t(c.locale, 'error.order_not_found'), 'order_not_found');
  }
  return channelOk(c, buildOrderDetailResponse(order, channelLocale(c, q(c, 'locale'))));
}

export async function channelGetOrderByOrderNo(c: Ctx): Promise<Response> {
  const orderNo = (c.params.order_no || '').trim();
  if (!orderNo) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  const channelUserId = channelUserIdFromQuery(c);
  if (!channelUserId) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserId));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  let order: OrderEntity;
  try {
    order = await getOrderByUserOrderNo(c.db, orderNo, userId);
  } catch (err) {
    if (err instanceof ApiError && err.statusCode === 404) {
      return channelFail(c, 404, 404, t(c.locale, 'error.order_not_found'), 'order_not_found');
    }
    console.error('[channel] get order by order no failed', err);
    return channelFail(c, 500, 500, t(c.locale, 'error.order_fetch_failed'), 'internal_error');
  }
  return channelOk(c, buildOrderDetailResponse(order, channelLocale(c, q(c, 'locale'))));
}

export async function channelCancelOrder(c: Ctx): Promise<Response> {
  const orderId = Number(c.params.id || 0);
  if (!Number.isFinite(orderId) || orderId <= 0 || !Number.isInteger(orderId)) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  const body = await readJson<ChannelOrderBody>(c);
  const channelUserId = channelUserIdValue(body.channel_user_id, body.telegram_user_id);
  if (!channelUserId) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserId));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  try {
    const order = await cancelOrder(c.db, orderId, userId);
    return channelOk(c, {
      order_id: order.id,
      order_no: order.order_no,
      status: order.status,
      cancelled_at: order.canceled_at,
    });
  } catch (err) {
    if (err instanceof ApiError && err.statusCode === 404) {
      return channelFail(c, 404, 404, t(c.locale, 'error.order_not_found'), 'order_not_found');
    }
    return channelFail(c, 400, 400, t(c.locale, 'error.order_status_invalid'), 'order_status_invalid');
  }
}
