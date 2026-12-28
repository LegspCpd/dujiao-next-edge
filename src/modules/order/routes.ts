import { optionalUser, requireUser } from '../../core/auth';
import { guestReadRateLimit, guestWriteRateLimit } from '../../core/ratelimit';
import { verifyCaptcha } from '../../core/captcha';
import { base64UrlDecode, fromUtf8 } from '../../core/crypto';
import { rowInt, rowTime, type Db } from '../../core/db';
import {
  ApiError,
  badRequest,
  buildPagination,
  clientIp,
  jsonResponse,
  ok,
  okPage,
  pageParams,
  q,
  readJson,
  type Ctx,
  type Router,
} from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { getAvailableChannels } from '../payment/channels';
import { createPayment, extractCryptoWalletInfo } from '../payment/service';
import { tenantFromCtx } from '../reseller/tenant';
import {
  allowedChannelIdsForItems,
  cancelOrder,
  collectFulfillmentPayload,
  createOrder,
  getAnyOrderByUserOrderNo,
  getGuestOrderByOrderNo,
  getOrderByUserOrderNo,
  listOrdersByGuest,
  listOrdersByUser,
  orderDetail,
  orderSummary,
  previewOrder,
  statsOrdersByUser,
  type OrderCreateItem,
  type OrderEntity,
} from './service';

function parseItems(raw: unknown): OrderCreateItem[] {
  if (!Array.isArray(raw) || !raw.length) throw badRequest('error.order_item_invalid');
  return raw.map((it: any) => ({
    productId: Number(it?.product_id ?? 0) || 0,
    skuId: Number(it?.sku_id ?? 0) || 0,
    quantity: Number(it?.quantity ?? 0) || 0,
  }));
}

function parseManualFormData(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('error.bad_request');
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) {
      out[key] = {};
      continue;
    }
    if (typeof value !== 'object' || Array.isArray(value)) throw badRequest('error.bad_request');
    out[key] = value;
  }
  return out;
}

async function enrichDetail(db: Db, order: OrderEntity): Promise<Record<string, unknown>> {
  const detail = orderDetail(order, true);
  const allItems = order.children.length ? order.children.flatMap((c) => c.items) : order.items;
  const allowed = await allowedChannelIdsForItems(db, allItems);
  if (allowed && allowed.length) detail.allowed_payment_channel_ids = allowed;
  const status = String(detail.status ?? '').trim().toLowerCase();
  if (status === 'refunded' || status === 'partially_refunded') {
    const ids = [order.id, ...order.children.map((c) => c.id)].filter((id) => id > 0);
    if (ids.length) {
      const records = await db.all<Record<string, unknown>>(
        `SELECT * FROM order_refund_records WHERE deleted_at IS NULL AND order_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC, id DESC`,
        ids,
      );
      if (records.length) {
        detail.refund_records = records.map((r) => ({
          type: String(r.type ?? '').trim(),
          amount: formatMoney(parseMoney(r.amount)),
          currency: String(r.currency ?? '').trim(),
          remark: String(r.remark ?? '').trim(),
          created_at: rowTime(r.created_at),
        }));
      }
    }
  }
  return detail;
}

function guestCredentials(c: Ctx): { email: string; password: string } {
  const header = (c.request.headers.get('Authorization') || '').trim();
  if (!header || header.length > 4096) throw badRequest('error.guest_email_required');
  if (!header.toLowerCase().startsWith('guest ')) throw badRequest('error.guest_email_required');
  const encoded = header.slice(6).trim();
  let raw = '';
  try {
    raw = fromUtf8(base64UrlDecode(encoded));
  } catch {
    throw badRequest('error.guest_email_required');
  }
  const idx = raw.indexOf('\n');
  if (idx < 0) throw badRequest('error.guest_email_required');
  const email = raw.slice(0, idx).trim();
  const password = raw.slice(idx + 1).trim();
  if (!email || !password || email.length > 320 || password.length > 256) {
    throw badRequest('error.guest_email_required');
  }
  return { email, password };
}

// ---------- User handlers ----------

export async function listUserOrders(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  const { orders, total } = await listOrdersByUser(c.db, {
    userId: c.user!.userId,
    status: q(c, 'status').trim(),
    orderNo: q(c, 'order_no').trim(),
    page,
    pageSize,
    tenant: tenantFromCtx(c),
  });
  return okPage(c, orders.map(orderSummary), buildPagination(page, pageSize, total));
}

export async function userOrderStats(c: Ctx): Promise<Response> {
  const stats = await statsOrdersByUser(c.db, c.user!.userId, q(c, 'order_no').trim(), tenantFromCtx(c));
  let total = 0;
  for (const v of Object.values(stats)) total += v;
  return ok(c, { total, by_status: stats });
}

export async function getUserOrder(c: Ctx): Promise<Response> {
  const orderNo = (c.params.order_no || '').trim();
  if (!orderNo) throw badRequest('error.order_item_invalid');
  const order = await getOrderByUserOrderNo(c.db, orderNo, c.user!.userId, tenantFromCtx(c));
  return ok(c, await enrichDetail(c.db, order));
}

export async function downloadUserFulfillment(c: Ctx): Promise<Response> {
  const orderNo = (c.params.order_no || '').trim();
  if (!orderNo) throw badRequest('error.order_item_invalid');
  const order = await getAnyOrderByUserOrderNo(c.db, orderNo, c.user!.userId, tenantFromCtx(c));
  return fulfillmentDownloadResponse(order);
}

function fulfillmentDownloadResponse(order: OrderEntity): Response {
  const payload = collectFulfillmentPayload(order);
  if (!payload) throw new ApiError(404, 'error.fulfillment_not_found');
  return new Response(payload, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="fulfillment-${order.order_no}.txt"`,
    },
  });
}

export async function previewUserOrder(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const preview = await previewOrder(c.db, {
    userId: c.user!.userId,
    isGuest: false,
    items: parseItems(body.items),
    couponCode: String(body.coupon_code ?? ''),
    clientIp: clientIp(c),
    cache: c.cache,
    ctx: c,
    manualFormData: parseManualFormData(body.manual_form_data),
    affiliateCode: String(body.affiliate_code ?? ''),
    affiliateVisitorKey: String(body.affiliate_visitor_key ?? ''),
    tenant: tenantFromCtx(c),
  });
  return ok(c, preview);
}

export async function createUserOrder(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const order = await createOrder(c.db, c.env, {
    userId: c.user!.userId,
    isGuest: false,
    items: parseItems(body.items),
    couponCode: String(body.coupon_code ?? ''),
    clientIp: clientIp(c),
    cache: c.cache,
    ctx: c,
    manualFormData: parseManualFormData(body.manual_form_data),
    affiliateCode: String(body.affiliate_code ?? ''),
    affiliateVisitorKey: String(body.affiliate_visitor_key ?? ''),
    tenant: tenantFromCtx(c),
  });
  return ok(c, await enrichDetail(c.db, order));
}

export async function createUserOrderAndPay(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const order = await createOrder(c.db, c.env, {
    userId: c.user!.userId,
    isGuest: false,
    items: parseItems(body.items),
    couponCode: String(body.coupon_code ?? ''),
    clientIp: clientIp(c),
    cache: c.cache,
    ctx: c,
    manualFormData: parseManualFormData(body.manual_form_data),
    affiliateCode: String(body.affiliate_code ?? ''),
    affiliateVisitorKey: String(body.affiliate_visitor_key ?? ''),
    tenant: tenantFromCtx(c),
  });
  const detail = await enrichDetail(c.db, order);
  const channelId = Number(body.channel_id ?? 0) || 0;
  const useBalance = Boolean(body.use_balance);
  if (channelId === 0 && !useBalance) {
    return ok(c, { order: detail, order_no: order.order_no });
  }
  return respondCreateAndPay(c, order, detail, channelId, useBalance);
}

async function respondCreateAndPay(
  c: Ctx,
  order: OrderEntity,
  detail: Record<string, unknown>,
  channelId: number,
  useBalance: boolean,
): Promise<Response> {
  try {
    const result = await createPayment(
      c.db,
      c.env,
      {
        orderId: order.id,
        channelId,
        useBalance,
        clientIp: clientIp(c),
        isGuest: order.user_id === 0,
        userId: order.user_id,
        requestScheme: c.url.protocol.replace(':', ''),
      },
      c,
    );
    const resp: Record<string, unknown> = {
      order: detail,
      order_no: order.order_no,
      order_paid: result.orderPaid,
      wallet_paid_amount: result.walletPaidAmount,
      online_pay_amount: result.onlinePayAmount,
    };
    if (result.payment) {
      const p = result.payment;
      const info = extractCryptoWalletInfo(p.provider_type, p.interaction_mode, p.provider_payload);
      resp.payment_id = p.id;
      resp.provider_type = p.provider_type;
      resp.channel_type = p.channel_type;
      resp.interaction_mode = p.interaction_mode;
      resp.pay_url = p.pay_url;
      resp.qr_code = p.qr_code;
      if (info.address) resp.wallet_address = info.address;
      if (info.chainAmount) resp.chain_amount = info.chainAmount;
      if (info.chain) resp.chain = info.chain;
      if (info.tokenId) resp.token_id = info.tokenId;
      resp.expires_at = p.expired_at;
    }
    return ok(c, resp);
  } catch (err) {
    const message = err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'payment error';
    return ok(c, { order: detail, order_no: order.order_no, payment_error: message });
  }
}

export async function cancelUserOrder(c: Ctx): Promise<Response> {
  const orderNo = (c.params.order_no || '').trim();
  if (!orderNo) throw badRequest('error.order_item_invalid');
  const found = await getOrderByUserOrderNo(c.db, orderNo, c.user!.userId, tenantFromCtx(c));
  const order = await cancelOrder(c.db, found.id, c.user!.userId);
  return ok(c, orderDetail(order));
}

export async function getOrderPaymentChannels(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const amountRaw = String(body.amount ?? '').trim();
  if (!amountRaw) throw badRequest('error.bad_request');
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(amountRaw)) throw badRequest('error.bad_request');
  const amount = parseMoney(amountRaw);
  if (amount <= 0n) return ok(c, []);
  const userRow = await c.db.get<Record<string, unknown>>('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL', [c.user!.userId]);
  const memberLevelId = userRow ? rowInt(userRow.member_level_id) : 0;
  let channels = await getAvailableChannels(c.db, {
    targetAmount: amountRaw,
    user: { id: c.user!.userId, memberLevelId },
    paymentType: 'order',
  });
  const orderNo = String(body.order_no ?? '').trim();
  let allowedIds: number[] | null = null;
  if (orderNo) {
    const order = await getOrderByUserOrderNo(c.db, orderNo, c.user!.userId, tenantFromCtx(c));
    const allItems = order.children.length ? order.children.flatMap((ch) => ch.items) : order.items;
    allowedIds = await allowedChannelIdsForItems(c.db, allItems);
  } else if (Array.isArray(body.items) && body.items.length) {
    const productIds = body.items.map((it: any) => Number(it?.product_id ?? 0) || 0).filter((id: number) => id > 0);
    if (productIds.length) {
      const rows = await c.db.all<Record<string, unknown>>(
        `SELECT id, payment_channel_ids FROM products WHERE id IN (${productIds.map(() => '?').join(',')}) AND deleted_at IS NULL`,
        productIds,
      );
      const items = rows.map((r) => ({ product_id: rowInt(r.id) }) as any);
      allowedIds = await allowedChannelIdsForItems(c.db, items);
    }
  }
  if (allowedIds !== null) {
    const set = new Set(allowedIds);
    channels = channels.filter((ch) => set.has(Number(ch.id)));
  }
  return ok(c, channels);
}

// ---------- Guest handlers ----------

export async function listGuestOrders(c: Ctx): Promise<Response> {
  const { email, password } = guestCredentials(c);
  const orderNo = q(c, 'order_no').trim();
  if (orderNo) {
    try {
      const order = await getGuestOrderByOrderNo(c.db, c.env, orderNo, email, password, false, tenantFromCtx(c));
      return okPage(c, [orderSummary(order)], { page: 1, page_size: 1, total: 1, total_page: 1 });
    } catch (err) {
      if (err instanceof ApiError && err.statusCode === 404) {
        return okPage(c, [], { page: 1, page_size: 1, total: 0, total_page: 1 });
      }
      throw err;
    }
  }
  const { page, pageSize } = pageParams(c, 20, 200);
  const { orders, total } = await listOrdersByGuest(c.db, c.env, email, password, page, pageSize, tenantFromCtx(c));
  return okPage(c, orders.map(orderSummary), buildPagination(page, pageSize, total));
}

export async function getGuestOrder(c: Ctx): Promise<Response> {
  const { email, password } = guestCredentials(c);
  const orderNo = (c.params.order_no || '').trim();
  if (!orderNo) throw badRequest('error.order_item_invalid');
  const order = await getGuestOrderByOrderNo(c.db, c.env, orderNo, email, password, false, tenantFromCtx(c));
  return ok(c, await enrichDetail(c.db, order));
}

export async function downloadGuestFulfillment(c: Ctx): Promise<Response> {
  const { email, password } = guestCredentials(c);
  const orderNo = (c.params.order_no || '').trim();
  if (!orderNo) throw badRequest('error.order_item_invalid');
  const order = await getGuestOrderByOrderNo(c.db, c.env, orderNo, email, password, true, tenantFromCtx(c));
  return fulfillmentDownloadResponse(order);
}

export async function previewGuestOrder(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const preview = await previewOrder(c.db, {
    userId: 0,
    isGuest: true,
    guestEmail: String(body.email ?? ''),
    guestPassword: String(body.order_password ?? ''),
    guestLocale: c.locale,
    items: parseItems(body.items),
    couponCode: String(body.coupon_code ?? ''),
    clientIp: clientIp(c),
    cache: c.cache,
    ctx: c,
    manualFormData: parseManualFormData(body.manual_form_data),
    affiliateCode: String(body.affiliate_code ?? ''),
    affiliateVisitorKey: String(body.affiliate_visitor_key ?? ''),
    tenant: tenantFromCtx(c),
  });
  return ok(c, preview);
}

export async function createGuestOrder(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  await verifyCaptcha(c, 'guest_create_order', body.captcha_payload);
  const order = await createOrder(c.db, c.env, {
    userId: 0,
    isGuest: true,
    guestEmail: String(body.email ?? ''),
    guestPassword: String(body.order_password ?? ''),
    guestLocale: c.locale,
    items: parseItems(body.items),
    couponCode: String(body.coupon_code ?? ''),
    clientIp: clientIp(c),
    cache: c.cache,
    ctx: c,
    manualFormData: parseManualFormData(body.manual_form_data),
    affiliateCode: String(body.affiliate_code ?? ''),
    affiliateVisitorKey: String(body.affiliate_visitor_key ?? ''),
    tenant: tenantFromCtx(c),
  });
  return ok(c, await enrichDetail(c.db, order));
}

export async function createGuestOrderAndPay(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  await verifyCaptcha(c, 'guest_create_order', body.captcha_payload);
  const order = await createOrder(c.db, c.env, {
    userId: 0,
    isGuest: true,
    guestEmail: String(body.email ?? ''),
    guestPassword: String(body.order_password ?? ''),
    guestLocale: c.locale,
    items: parseItems(body.items),
    couponCode: String(body.coupon_code ?? ''),
    clientIp: clientIp(c),
    cache: c.cache,
    ctx: c,
    manualFormData: parseManualFormData(body.manual_form_data),
    affiliateCode: String(body.affiliate_code ?? ''),
    affiliateVisitorKey: String(body.affiliate_visitor_key ?? ''),
    tenant: tenantFromCtx(c),
  });
  const detail = await enrichDetail(c.db, order);
  const channelId = Number(body.channel_id ?? 0) || 0;
  if (channelId === 0) return ok(c, { order: detail, order_no: order.order_no });
  return respondCreateAndPay(c, order, detail, channelId, false);
}

export function registerOrderRoutes(router: Router): void {
  router.get('/api/v1/orders', listUserOrders, [requireUser()]);
  router.get('/api/v1/orders/stats', userOrderStats, [requireUser()]);
  router.post('/api/v1/orders/preview', previewUserOrder, [requireUser()]);
  router.post('/api/v1/orders', createUserOrder, [requireUser()]);
  router.post('/api/v1/orders/create-and-pay', createUserOrderAndPay, [requireUser()]);
  router.post('/api/v1/order/payment-channels', getOrderPaymentChannels, [requireUser()]);
  router.get('/api/v1/orders/:order_no', getUserOrder, [requireUser()]);
  router.get('/api/v1/orders/:order_no/fulfillment/download', downloadUserFulfillment, [requireUser()]);
  router.post('/api/v1/orders/:order_no/cancel', cancelUserOrder, [requireUser()]);

  const guestRead = [guestReadRateLimit()];
  const guestWrite = [guestWriteRateLimit()];
  router.get('/api/v1/guest/orders', listGuestOrders, guestRead);
  router.post('/api/v1/guest/orders/preview', previewGuestOrder, guestRead);
  router.post('/api/v1/guest/orders', createGuestOrder, guestWrite);
  router.post('/api/v1/guest/orders/create-and-pay', createGuestOrderAndPay, guestWrite);
  router.get('/api/v1/guest/orders/:order_no', getGuestOrder, guestRead);
  router.get('/api/v1/guest/orders/:order_no/fulfillment/download', downloadGuestFulfillment, guestRead);
}

export { optionalUser, jsonResponse };
