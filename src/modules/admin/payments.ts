import { rowBool, rowInt, rowJson, rowString, rowTime } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { getCheckoutConfig, getSetting, setSetting, SETTING_KEYS } from '../../core/settings';
import { mapChannel } from '../payment/channels';
import { testWechatPayPublicKey } from '../payment/gateway';
import { applyPaymentSuccess, getPaymentById, mapPayment } from '../payment/service';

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
    config_json: ch.config_json,
    is_active: ch.is_active,
    sort_order: ch.sort_order,
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export async function adminListPaymentChannels(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    'SELECT * FROM payment_channels WHERE deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
  );
  return ok(c, rows.map(channelResp));
}

export async function adminGetPaymentChannel(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.payment_channel_not_found');
  return ok(c, channelResp(row));
}

export async function adminTestWechatPayPublicKey(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw new ApiError(400, 'error.payment_channel_invalid');
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!row) throw new ApiError(404, 'error.payment_channel_not_found');
  const ch = mapChannel(row);
  if (ch.provider_type.trim().toLowerCase() !== 'official' || ch.channel_type.trim().toLowerCase() !== 'wechat') {
    throw new ApiError(400, 'error.wechatpay_key_test_unsupported');
  }
  const result = await testWechatPayPublicKey(ch.config_json);
  return ok(c, result);
}

function parseChannelBody(body: any, isCreate: boolean): Record<string, unknown> {
  const name = String(body.name ?? '').trim();
  const providerType = String(body.provider_type ?? '').trim();
  const channelType = String(body.channel_type ?? '').trim();
  const interactionMode = String(body.interaction_mode ?? '').trim();
  if (isCreate && (!name || !providerType || !channelType || !interactionMode)) throw badRequest('error.bad_request');
  const roles = Array.isArray(body.payment_roles) ? body.payment_roles.map(String) : [];
  const levels = Array.isArray(body.member_levels) ? body.member_levels.map((x: any) => Number(x) || 0).filter((n: number) => n > 0) : [];
  const types = Array.isArray(body.payment_types) ? body.payment_types.map(String) : [];
  return {
    name,
    icon: body.icon === undefined || body.icon === null ? '' : String(body.icon),
    provider_type: providerType,
    channel_type: channelType,
    interaction_mode: interactionMode,
    fee_rate: body.fee_rate === undefined || body.fee_rate === null ? '0.00' : formatMoney(parseMoney(body.fee_rate)),
    fixed_fee: body.fixed_fee === undefined || body.fixed_fee === null ? '0.00' : formatMoney(parseMoney(body.fixed_fee)),
    min_amount: body.min_amount === undefined || body.min_amount === null ? '0.00' : formatMoney(parseMoney(body.min_amount)),
    max_amount: body.max_amount === undefined || body.max_amount === null ? '0.00' : formatMoney(parseMoney(body.max_amount)),
    hide_amount_out_range: Boolean(body.hide_amount_out_range),
    payment_roles: JSON.stringify(roles),
    member_levels: JSON.stringify(levels),
    payment_types: JSON.stringify(types),
    config_json: JSON.stringify(body.config_json && typeof body.config_json === 'object' ? body.config_json : {}),
    is_active: body.is_active === undefined ? true : Boolean(body.is_active),
    sort_order: Number(body.sort_order ?? 0) || 0,
  };
}

export async function adminCreatePaymentChannel(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const input = parseChannelBody(body, true);
  const now = new Date().toISOString();
  const id = await c.db.nextId('payment_channels');
  await c.db.run(
    `INSERT INTO payment_channels (id, name, icon, provider_type, channel_type, interaction_mode, fee_rate, fixed_fee, min_amount,
      max_amount, hide_amount_out_range, payment_roles, member_levels, payment_types, config_json, is_active, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name,
      input.icon,
      input.provider_type,
      input.channel_type,
      input.interaction_mode,
      input.fee_rate,
      input.fixed_fee,
      input.min_amount,
      input.max_amount,
      input.hide_amount_out_range,
      input.payment_roles,
      input.member_levels,
      input.payment_types,
      input.config_json,
      input.is_active,
      input.sort_order,
      now,
      now,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ?', [id]);
  return ok(c, channelResp(row!));
}

export async function adminUpdatePaymentChannel(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const existing = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!existing) throw new ApiError(404, 'error.payment_channel_not_found');
  const body = await readJson<any>(c);
  const input = parseChannelBody(body, false);
  await c.db.run(
    `UPDATE payment_channels SET name = ?, icon = ?, provider_type = ?, channel_type = ?, interaction_mode = ?, fee_rate = ?,
      fixed_fee = ?, min_amount = ?, max_amount = ?, hide_amount_out_range = ?, payment_roles = ?, member_levels = ?,
      payment_types = ?, config_json = ?, is_active = ?, sort_order = ?, updated_at = ? WHERE id = ?`,
    [
      input.name || rowString(existing.name),
      body.icon === undefined ? rowString(existing.icon) : input.icon,
      input.provider_type || rowString(existing.provider_type),
      input.channel_type || rowString(existing.channel_type),
      input.interaction_mode || rowString(existing.interaction_mode),
      body.fee_rate === undefined ? formatMoney(parseMoney(existing.fee_rate)) : input.fee_rate,
      body.fixed_fee === undefined ? formatMoney(parseMoney(existing.fixed_fee)) : input.fixed_fee,
      body.min_amount === undefined ? formatMoney(parseMoney(existing.min_amount)) : input.min_amount,
      body.max_amount === undefined ? formatMoney(parseMoney(existing.max_amount)) : input.max_amount,
      body.hide_amount_out_range === undefined ? rowBool(existing.hide_amount_out_range) : input.hide_amount_out_range,
      body.payment_roles === undefined ? rowString(existing.payment_roles) : input.payment_roles,
      body.member_levels === undefined ? rowString(existing.member_levels) : input.member_levels,
      body.payment_types === undefined ? rowString(existing.payment_types) : input.payment_types,
      body.config_json === undefined ? rowString(existing.config_json) : input.config_json,
      body.is_active === undefined ? rowBool(existing.is_active) : input.is_active,
      body.sort_order === undefined ? rowInt(existing.sort_order) : input.sort_order,
      new Date().toISOString(),
      id,
    ],
  );
  const row = await c.db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ?', [id]);
  return ok(c, channelResp(row!));
}

export async function adminDeletePaymentChannel(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  await c.db.run('UPDATE payment_channels SET deleted_at = ?, is_active = FALSE WHERE id = ? AND deleted_at IS NULL', [
    new Date().toISOString(),
    id,
  ]);
  return ok(c, null);
}

export async function adminGetCheckoutDefault(c: Ctx): Promise<Response> {
  const cfg = await getCheckoutConfig(c.db);
  return ok(c, { default_payment_channel_id: cfg.default_payment_channel_id });
}

export async function adminSetCheckoutDefault(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const channelId = Number(body.default_payment_channel_id ?? body.channel_id ?? 0) || 0;
  if (channelId > 0) {
    const ch = await c.db.get('SELECT id FROM payment_channels WHERE id = ? AND deleted_at IS NULL AND is_active = TRUE', [channelId]);
    if (!ch) throw new ApiError(400, 'error.payment_channel_not_found');
  }
  const current = (await getSetting(c.db, SETTING_KEYS.checkoutConfig)) ?? {};
  await setSetting(c.db, SETTING_KEYS.checkoutConfig, { ...current, default_payment_channel_id: channelId });
  return ok(c, { default_payment_channel_id: channelId });
}

export async function adminListPayments(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where = ['p.deleted_at IS NULL'];
  const params: unknown[] = [];
  const status = q(c, 'status').trim();
  if (status) {
    where.push('p.status = ?');
    params.push(status);
  }
  const channelId = q(c, 'channel_id').trim();
  if (channelId && Number(channelId) > 0) {
    where.push('p.channel_id = ?');
    params.push(Number(channelId));
  }
  const providerType = q(c, 'provider_type').trim();
  if (providerType) {
    where.push('p.provider_type = ?');
    params.push(providerType);
  }
  const orderNo = q(c, 'order_no').trim();
  if (orderNo) {
    where.push('o.order_no LIKE ?');
    params.push(`%${orderNo}%`);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM payments p LEFT JOIN orders o ON o.id = p.order_id WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT p.*, o.order_no AS order_no, ch.name AS channel_name FROM payments p
     LEFT JOIN orders o ON o.id = p.order_id
     LEFT JOIN payment_channels ch ON ch.id = p.channel_id
     WHERE ${whereSql} ORDER BY p.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((r) => {
    const p = mapPayment(r);
    return {
      id: p.id,
      order_id: p.order_id,
      order_no: rowString(r.order_no),
      channel_id: p.channel_id,
      channel_name: rowString(r.channel_name),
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
      provider_ref: p.provider_ref,
      gateway_order_no: p.gateway_order_no,
      pay_url: p.pay_url,
      qr_code: p.qr_code,
      created_at: p.created_at,
      updated_at: p.updated_at,
      paid_at: p.paid_at,
      expired_at: p.expired_at,
    };
  });
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminGetPayment(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  const row = await c.db.get<Record<string, unknown>>(
    `SELECT p.*, o.order_no AS order_no, ch.name AS channel_name FROM payments p
     LEFT JOIN orders o ON o.id = p.order_id LEFT JOIN payment_channels ch ON ch.id = p.channel_id
     WHERE p.id = ? AND p.deleted_at IS NULL`,
    [id],
  );
  if (!row) throw new ApiError(404, 'error.payment_not_found');
  const p = mapPayment(row);
  return ok(c, {
    id: p.id,
    order_id: p.order_id,
    order_no: rowString(row.order_no),
    channel_id: p.channel_id,
    channel_name: rowString(row.channel_name),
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
    exception_code: p.exception_code,
    provider_ref: p.provider_ref,
    gateway_order_no: p.gateway_order_no,
    provider_payload: p.provider_payload,
    pay_url: p.pay_url,
    qr_code: p.qr_code,
    created_at: p.created_at,
    updated_at: p.updated_at,
    paid_at: p.paid_at,
    expired_at: p.expired_at,
    callback_at: p.callback_at,
  });
}

export async function adminManualConfirmPayment(c: Ctx): Promise<Response> {
  const orderId = Number(c.params.id ?? 0) || 0;
  const body = await readJson<any>(c);
  const paymentId = Number(body.payment_id ?? 0) || 0;
  if (!paymentId) throw badRequest('error.bad_request');
  const payment = await getPaymentById(c.db, paymentId);
  if (!payment) throw new ApiError(404, 'error.payment_not_found');
  if (payment.order_id !== orderId) throw new ApiError(400, 'error.payment_invalid');
  if (payment.status === 'success') {
    return ok(c, { payment_id: payment.id, status: payment.status });
  }
  const providerRef = String(body.provider_ref ?? '').trim();
  if (providerRef) {
    await c.db.run('UPDATE payments SET provider_ref = ? WHERE id = ?', [providerRef, paymentId]);
  }
  await applyPaymentSuccess(c.db, payment, payment.amount, c);
  const updated = await getPaymentById(c.db, paymentId);
  return ok(c, { payment_id: paymentId, status: updated?.status ?? 'success' });
}

export async function adminExportPayments(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT p.*, o.order_no AS order_no, ch.name AS channel_name FROM payments p
     LEFT JOIN orders o ON o.id = p.order_id LEFT JOIN payment_channels ch ON ch.id = p.channel_id
     WHERE p.deleted_at IS NULL ORDER BY p.id DESC LIMIT 5000`,
  );
  const header = ['id', 'order_no', 'channel_name', 'provider_type', 'channel_type', 'amount', 'fee_amount', 'currency', 'status', 'created_at', 'paid_at'];
  const lines = [header.join(',')];
  for (const r of rows) {
    const p = mapPayment(r);
    lines.push(
      [
        p.id,
        rowString(r.order_no),
        rowString(r.channel_name),
        p.provider_type,
        p.channel_type,
        p.amount,
        p.fee_amount,
        p.currency,
        p.status,
        p.created_at ?? '',
        p.paid_at ?? '',
      ]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(','),
    );
  }
  return new Response('\uFEFF' + lines.join('\n'), {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="payments.csv"',
    },
  });
}

export { rowJson };
