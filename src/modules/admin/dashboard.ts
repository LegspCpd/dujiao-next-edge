import { rowInt, rowString } from '../../core/db';
import { ok, q, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';

function parseRange(c: Ctx): { from: string; to: string; range: string } {
  const now = new Date();
  const range = q(c, 'range', '7d').trim() || '7d';
  let days = 7;
  if (range === 'today' || range === '1d') days = 1;
  else if (range === '30d') days = 30;
  else if (range === '90d') days = 90;
  else if (range === '7d') days = 7;
  const to = q(c, 'to').trim() || now.toISOString().slice(0, 10);
  let from = q(c, 'from').trim();
  if (!from) {
    const d = new Date(now.getTime() - (days - 1) * 86400000);
    from = d.toISOString().slice(0, 10);
  }
  return { from, to, range };
}

export async function dashboardOverview(c: Ctx): Promise<Response> {
  const { from, to, range } = parseRange(c);
  const fromIso = `${from}T00:00:00.000Z`;
  const toIso = `${to}T23:59:59.999Z`;

  const orderStats = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total,
      SUM(CASE WHEN paid_at IS NOT NULL THEN 1 ELSE 0 END) AS paid,
      SUM(CASE WHEN status IN ('completed','delivered') THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status = 'pending_payment' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status IN ('paid','fulfilling','partially_delivered') THEN 1 ELSE 0 END) AS processing,
      COALESCE(SUM(CASE WHEN paid_at IS NOT NULL THEN total_amount ELSE 0 END), 0) AS gmv
     FROM orders WHERE deleted_at IS NULL AND parent_id IS NULL AND created_at >= ? AND created_at <= ?`,
    [fromIso, toIso],
  );
  const costRow = await c.db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(oi.cost_price * oi.quantity), 0) AS total_cost
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.deleted_at IS NULL AND o.paid_at IS NOT NULL AND oi.deleted_at IS NULL AND o.created_at >= ? AND o.created_at <= ?`,
    [fromIso, toIso],
  );
  const feeRow = await c.db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(fee_amount), 0) AS fee FROM payments WHERE deleted_at IS NULL AND status = 'success' AND paid_at >= ? AND paid_at <= ?`,
    [fromIso, toIso],
  );
  const payStats = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
     FROM payments WHERE deleted_at IS NULL AND created_at >= ? AND created_at <= ?`,
    [fromIso, toIso],
  );
  const newUsers = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total FROM users WHERE deleted_at IS NULL AND created_at >= ? AND created_at <= ?`,
    [fromIso, toIso],
  );
  const productStats = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS active FROM products WHERE deleted_at IS NULL AND is_active = 1`,
  );
  const balanceRow = await c.db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(balance), 0) AS total FROM wallet_accounts WHERE deleted_at IS NULL`,
  );
  const secretsRow = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total FROM card_secrets WHERE deleted_at IS NULL AND status = 'available'`,
  );
  const manualRow = await c.db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(CASE WHEN manual_stock_total > 0 THEN manual_stock_total ELSE 0 END), 0) AS total FROM product_skus WHERE deleted_at IS NULL`,
  );

  const gmv = parseMoney(orderStats?.gmv);
  const totalCost = parseMoney(costRow?.total_cost);
  const paymentFee = parseMoney(feeRow?.fee);
  const profit = gmv - totalCost - paymentFee;
  const margin = gmv > 0n ? ((profit * 10000n) / gmv).toString() : '0';
  const paymentsTotal = rowInt(payStats?.total);
  const paymentsSuccess = rowInt(payStats?.success);

  return ok(c, {
    range,
    from,
    to,
    timezone: 'UTC',
    kpi: {
      orders_total: rowInt(orderStats?.total),
      paid_orders: rowInt(orderStats?.paid),
      completed_orders: rowInt(orderStats?.completed),
      pending_payment_orders: rowInt(orderStats?.pending),
      processing_orders: rowInt(orderStats?.processing),
      gmv_paid: formatMoney(gmv),
      total_cost: formatMoney(totalCost),
      payment_fee: formatMoney(paymentFee),
      total_profit: formatMoney(profit),
      profit_margin: (Number(margin) / 100).toFixed(2),
      payments_total: paymentsTotal,
      payments_success: paymentsSuccess,
      payments_failed: rowInt(payStats?.failed),
      payment_success_rate: paymentsTotal > 0 ? ((paymentsSuccess * 100) / paymentsTotal).toFixed(2) : '0.00',
      new_users: rowInt(newUsers?.total),
      active_products: rowInt(productStats?.active),
      out_of_stock_products: 0,
      low_stock_products: 0,
      out_of_stock_skus: 0,
      low_stock_skus: 0,
      auto_available_secrets: rowInt(secretsRow?.total),
      manual_available_units: rowInt(manualRow?.total),
      total_user_balance: formatMoney(parseMoney(balanceRow?.total)),
    },
    funnel: {
      orders_created: rowInt(orderStats?.total),
      payments_created: paymentsTotal,
      payments_success: paymentsSuccess,
      orders_paid: rowInt(orderStats?.paid),
    },
    alerts: [],
  });
}

export async function dashboardTrends(c: Ctx): Promise<Response> {
  const { from, to, range } = parseRange(c);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS total,
      SUM(CASE WHEN paid_at IS NOT NULL THEN 1 ELSE 0 END) AS paid,
      COALESCE(SUM(CASE WHEN paid_at IS NOT NULL THEN total_amount ELSE 0 END), 0) AS gmv
     FROM orders WHERE deleted_at IS NULL AND parent_id IS NULL AND created_at >= ? AND created_at <= ?
     GROUP BY substr(created_at, 1, 10) ORDER BY day ASC`,
    [`${from}T00:00:00.000Z`, `${to}T23:59:59.999Z`],
  );
  const payRows = await c.db.all<Record<string, unknown>>(
    `SELECT substr(created_at, 1, 10) AS day,
      SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
      SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
     FROM payments WHERE deleted_at IS NULL AND created_at >= ? AND created_at <= ?
     GROUP BY substr(created_at, 1, 10)`,
    [`${from}T00:00:00.000Z`, `${to}T23:59:59.999Z`],
  );
  const payMap = new Map(payRows.map((r) => [rowString(r.day), r]));
  const points = rows.map((r) => {
    const day = rowString(r.day);
    const pay = payMap.get(day);
    const gmv = parseMoney(r.gmv);
    return {
      date: day,
      orders_total: rowInt(r.total),
      orders_paid: rowInt(r.paid),
      payments_success: rowInt(pay?.success),
      payments_failed: rowInt(pay?.failed),
      gmv_paid: formatMoney(gmv),
      profit: formatMoney(gmv),
    };
  });
  return ok(c, { range, from, to, timezone: 'UTC', points });
}

export async function dashboardRankings(c: Ctx): Promise<Response> {
  const { from, to, range } = parseRange(c);
  const productRows = await c.db.all<Record<string, unknown>>(
    `SELECT oi.product_id, oi.sku_id, oi.title_json, SUM(oi.quantity) AS quantity,
      COUNT(DISTINCT oi.order_id) AS paid_orders, COALESCE(SUM(oi.total_price), 0) AS paid_amount,
      COALESCE(SUM(oi.cost_price * oi.quantity), 0) AS total_cost
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.deleted_at IS NULL AND o.paid_at IS NOT NULL AND oi.deleted_at IS NULL AND o.created_at >= ? AND o.created_at <= ?
     GROUP BY oi.product_id, oi.sku_id ORDER BY paid_amount DESC LIMIT 10`,
    [`${from}T00:00:00.000Z`, `${to}T23:59:59.999Z`],
  );
  const channelRows = await c.db.all<Record<string, unknown>>(
    `SELECT p.channel_id, COALESCE(c.name, '') AS channel_name, p.provider_type, p.channel_type,
      SUM(CASE WHEN p.status = 'success' THEN 1 ELSE 0 END) AS success_count,
      SUM(CASE WHEN p.status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
      COALESCE(SUM(CASE WHEN p.status = 'success' THEN p.amount ELSE 0 END), 0) AS success_amount
     FROM payments p LEFT JOIN payment_channels c ON c.id = p.channel_id
     WHERE p.deleted_at IS NULL AND p.created_at >= ? AND p.created_at <= ?
     GROUP BY p.channel_id, p.provider_type, p.channel_type ORDER BY success_amount DESC LIMIT 10`,
    [`${from}T00:00:00.000Z`, `${to}T23:59:59.999Z`],
  );
  return ok(c, {
    range,
    from,
    to,
    timezone: 'UTC',
    top_products: productRows.map((r) => {
      const title = r.title_json;
      let titleText = '';
      try {
        const parsed = typeof title === 'string' ? JSON.parse(title) : title;
        titleText = parsed?.['zh-CN'] || parsed?.['en-US'] || Object.values(parsed ?? {})[0] || '';
      } catch {
        titleText = '';
      }
      const paid = parseMoney(r.paid_amount);
      const cost = parseMoney(r.total_cost);
      return {
        product_id: rowInt(r.product_id),
        sku_id: rowInt(r.sku_id),
        title: String(titleText),
        paid_orders: rowInt(r.paid_orders),
        quantity: rowInt(r.quantity),
        paid_amount: formatMoney(paid),
        total_cost: formatMoney(cost),
        profit: formatMoney(paid - cost),
      };
    }),
    top_channels: channelRows.map((r) => {
      const success = rowInt(r.success_count);
      const failed = rowInt(r.failed_count);
      const total = success + failed;
      return {
        channel_id: rowInt(r.channel_id),
        channel_name: rowString(r.channel_name),
        provider_type: rowString(r.provider_type),
        channel_type: rowString(r.channel_type),
        success_count: success,
        failed_count: failed,
        success_amount: formatMoney(parseMoney(r.success_amount)),
        success_rate: total > 0 ? ((success * 100) / total).toFixed(2) : '0.00',
      };
    }),
  });
}

export async function dashboardInventoryAlerts(c: Ctx): Promise<Response> {
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT p.id AS product_id, p.title_json, p.fulfillment_type, s.id AS sku_id, s.sku_code, s.spec_values_json,
      s.manual_stock_total, s.is_active AS sku_active
     FROM products p LEFT JOIN product_skus s ON s.product_id = p.id AND s.deleted_at IS NULL
     WHERE p.deleted_at IS NULL AND p.is_active = 1 AND p.fulfillment_type = 'manual'
     ORDER BY s.manual_stock_total ASC LIMIT 100`,
  );
  const alerts: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    const stock = rowInt(r.manual_stock_total);
    if (stock < 0) continue;
    if (stock <= 0) {
      alerts.push({
        product_id: rowInt(r.product_id),
        ...(rowInt(r.sku_id) ? { sku_id: rowInt(r.sku_id) } : {}),
        product_title: typeof r.title_json === 'string' ? JSON.parse(r.title_json) : r.title_json ?? {},
        ...(rowString(r.sku_code) ? { sku_code: rowString(r.sku_code) } : {}),
        fulfillment_type: rowString(r.fulfillment_type),
        alert_type: 'out_of_stock',
        available_stock: stock,
      });
    } else if (stock <= 5) {
      alerts.push({
        product_id: rowInt(r.product_id),
        ...(rowInt(r.sku_id) ? { sku_id: rowInt(r.sku_id) } : {}),
        product_title: typeof r.title_json === 'string' ? JSON.parse(r.title_json) : r.title_json ?? {},
        ...(rowString(r.sku_code) ? { sku_code: rowString(r.sku_code) } : {}),
        fulfillment_type: rowString(r.fulfillment_type),
        alert_type: 'low_stock',
        available_stock: stock,
      });
    }
  }
  return ok(c, alerts);
}
