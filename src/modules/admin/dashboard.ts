import { cacheGetJson, cacheSetJson } from '../../core/cache';
import { rowBool, rowInt, rowJson, rowString, type Db } from '../../core/db';
import { badRequest, ok, q, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { getSetting, SETTING_KEYS } from '../../core/settings';

const PAID_ORDER_STATUSES = ['paid', 'fulfilling', 'partially_delivered', 'partially_refunded', 'delivered', 'completed'];
const PROCESSING_ORDER_STATUSES = ['paid', 'fulfilling', 'partially_delivered', 'delivered'];
const PROFIT_ORDER_STATUSES = [...PAID_ORDER_STATUSES, 'refunded'];
const CUSTOM_MAX_DAYS = 90;
const DASHBOARD_CACHE_TTL_SECONDS = 45;

interface ReportingWindow {
  range: string;
  timezone: string;
  startAt: Date;
  endAt: Date;
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function isValidTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function tzOffsetMs(date: Date, tz: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const map: Record<string, number> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(map.year, map.month - 1, map.day, map.hour, map.minute, map.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function localDateParts(date: Date, tz: string): { year: number; month: number; day: number } {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const map: Record<string, number> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return { year: map.year, month: map.month, day: map.day };
}

function zonedMidnightUtc(year: number, month: number, day: number, tz: string): Date {
  let guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  for (let i = 0; i < 4; i++) {
    const offset = tzOffsetMs(new Date(guess), tz);
    const next = Date.UTC(year, month - 1, day, 0, 0, 0) - offset;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

function addLocalDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function formatRfc3339InZone(date: Date, tz: string): string {
  const offset = tzOffsetMs(date, tz);
  const local = new Date(date.getTime() + offset);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const y = local.getUTCFullYear();
  const mo = pad(local.getUTCMonth() + 1);
  const d = pad(local.getUTCDate());
  const h = pad(local.getUTCHours());
  const mi = pad(local.getUTCMinutes());
  const s = pad(local.getUTCSeconds());
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  const oh = pad(Math.floor(abs / 3600000));
  const om = pad(Math.floor((abs % 3600000) / 60000));
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${sign}${oh}:${om}`;
}

const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function parseRfc3339(raw: string): Date | null {
  const s = raw.trim();
  if (!s || !RFC3339_RE.test(s)) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseQueryBool(c: Ctx, key: string): boolean {
  const raw = q(c, key).trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (['1', 't', 'true'].includes(lower)) return true;
  if (['0', 'f', 'false'].includes(lower)) return false;
  throw badRequest('error.bad_request');
}

function resolveWindow(c: Ctx): ReportingWindow {
  const rangeRaw = (q(c, 'range', '7d').trim() || '7d').toLowerCase();
  const fromRaw = q(c, 'from').trim();
  const toRaw = q(c, 'to').trim();
  const fromDate = fromRaw ? parseRfc3339(fromRaw) : null;
  if (fromRaw && !fromDate) throw badRequest('error.bad_request');
  const toDate = toRaw ? parseRfc3339(toRaw) : null;
  if (toRaw && !toDate) throw badRequest('error.bad_request');

  const tzRaw = q(c, 'tz').trim();
  let timezone = tzRaw;
  let tz = localTimeZone();
  if (timezone) {
    if (isValidTimeZone(timezone)) tz = timezone;
    else timezone = '';
  }
  if (!timezone) timezone = tz;

  const now = new Date();
  const local = localDateParts(now, tz);
  const todayStart = zonedMidnightUtc(local.year, local.month, local.day, tz);
  const nextDay = addLocalDays(local.year, local.month, local.day, 1);
  const tomorrowStart = zonedMidnightUtc(nextDay.year, nextDay.month, nextDay.day, tz);

  let startAt: Date;
  let endAt: Date;
  if (rangeRaw === 'today') {
    startAt = todayStart;
    endAt = tomorrowStart;
  } else if (rangeRaw === '7d') {
    const s = addLocalDays(local.year, local.month, local.day, -6);
    startAt = zonedMidnightUtc(s.year, s.month, s.day, tz);
    endAt = tomorrowStart;
  } else if (rangeRaw === '30d') {
    const s = addLocalDays(local.year, local.month, local.day, -29);
    startAt = zonedMidnightUtc(s.year, s.month, s.day, tz);
    endAt = tomorrowStart;
  } else if (rangeRaw === 'custom') {
    if (!fromDate || !toDate) throw badRequest('error.bad_request');
    if (toDate.getTime() < fromDate.getTime() || toDate.getTime() - fromDate.getTime() > CUSTOM_MAX_DAYS * 86400000) {
      throw badRequest('error.bad_request');
    }
    startAt = fromDate;
    endAt = new Date(toDate.getTime() + 1000);
  } else {
    throw badRequest('error.bad_request');
  }
  if (endAt.getTime() <= startAt.getTime()) throw badRequest('error.bad_request');
  return { range: rangeRaw, timezone, startAt, endAt };
}

function timeRangeSql(dialect: string, column: string, startAt: Date, endAt: Date): { sql: string; params: unknown[] } {
  if (dialect === 'postgres') {
    return { sql: `${column} >= ? AND ${column} < ?`, params: [startAt.toISOString(), endAt.toISOString()] };
  }
  return {
    sql: `datetime(${column}) >= datetime(?) AND datetime(${column}) < datetime(?)`,
    params: [startAt.toISOString(), endAt.toISOString()],
  };
}

function dayGroupExpr(dialect: string, column: string, tz: string, ref: Date): string {
  if (dialect === 'postgres') {
    const zone = tz === 'Local' ? 'UTC' : tz;
    return `TO_CHAR(${column} AT TIME ZONE '${zone.replace(/'/g, "''")}', 'YYYY-MM-DD')`;
  }
  const offsetMin = Math.round(tzOffsetMs(ref, tz) / 60000);
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  if (minutes !== 0) {
    return `strftime('%Y-%m-%d', ${column}, '${sign}${hours} hours', '${sign}${minutes} minutes')`;
  }
  return `strftime('%Y-%m-%d', ${column}, '${sign}${hours} hours')`;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

function formatPercent(numerator: bigint, denominator: bigint): string {
  if (denominator <= 0n) return '0.00';
  return ((Number(numerator) / Number(denominator)) * 100).toFixed(2);
}

function formatRatioPercent(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '0.00';
}

interface DashboardSettingRow {
  lowStockThreshold: number;
  outOfStockProductsThreshold: number;
  pendingPaymentOrdersThreshold: number;
  paymentsFailedThreshold: number;
  topProductsLimit: number;
  topChannelsLimit: number;
  refundReversesCost: boolean;
}

function clampSettingInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return Math.trunc(n);
}

async function loadDashboardSetting(db: Db): Promise<DashboardSettingRow> {
  const stored = await getSetting(db, SETTING_KEYS.dashboardConfig);
  const alert = stored && typeof stored.alert === 'object' && stored.alert ? (stored.alert as Record<string, unknown>) : {};
  const ranking = stored && typeof stored.ranking === 'object' && stored.ranking ? (stored.ranking as Record<string, unknown>) : {};
  const accounting =
    stored && typeof stored.accounting === 'object' && stored.accounting ? (stored.accounting as Record<string, unknown>) : {};
  return {
    lowStockThreshold: clampSettingInt(alert.low_stock_threshold, 1, 500, 5),
    outOfStockProductsThreshold: clampSettingInt(alert.out_of_stock_products_threshold, 1, 10000, 1),
    pendingPaymentOrdersThreshold: clampSettingInt(alert.pending_payment_orders_threshold, 1, 100000, 20),
    paymentsFailedThreshold: clampSettingInt(alert.payments_failed_threshold, 1, 100000, 10),
    topProductsLimit: clampSettingInt(ranking.top_products_limit, 1, 20, 5),
    topChannelsLimit: clampSettingInt(ranking.top_channels_limit, 1, 20, 5),
    refundReversesCost: rowBool(accounting.refund_reverses_cost),
  };
}

interface ProfitOverview {
  revenue: bigint;
  cost: bigint;
  refundedCost: bigint;
  paymentFee: bigint;
}

async function loadProfitOverview(db: Db, startAt: Date, endAt: Date): Promise<ProfitOverview> {
  const dialect = db.dialect;
  const orderRange = timeRangeSql(dialect, 'o.created_at', startAt, endAt);
  const baseRow = await db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(oi.total_price - oi.coupon_discount), 0) AS total_revenue,
      COALESCE(SUM(oi.cost_price * oi.quantity), 0) AS total_cost
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE oi.deleted_at IS NULL AND o.deleted_at IS NULL AND ${orderRange.sql} AND o.status IN (${placeholders(PROFIT_ORDER_STATUSES.length)})`,
    [...orderRange.params, ...PROFIT_ORDER_STATUSES],
  );
  let revenue = parseMoney(baseRow?.total_revenue);
  let cost = parseMoney(baseRow?.total_cost);
  let refundedCost = 0n;
  let paymentFeeRefunded = 0n;

  const refundRange = timeRangeSql(dialect, 'created_at', startAt, endAt);
  const refundRows = await db.all<Record<string, unknown>>(
    `SELECT order_id, COALESCE(SUM(amount), 0) AS refund_amount,
      COALESCE(SUM(payment_fee_refunded_amount), 0) AS payment_fee_refunded
     FROM order_refund_records
     WHERE deleted_at IS NULL AND ${refundRange.sql}
     GROUP BY order_id`,
    refundRange.params,
  );
  if (refundRows.length) {
    const orderIds = [...new Set(refundRows.map((r) => rowInt(r.order_id)).filter((id) => id > 0))];
    const orderTotals = new Map<number, bigint>();
    const costBasis = new Map<number, bigint>();
    if (orderIds.length) {
      const idList = placeholders(orderIds.length);
      const orderRows = await db.all<Record<string, unknown>>(
        `SELECT id, total_amount FROM orders WHERE deleted_at IS NULL AND id IN (${idList})`,
        orderIds,
      );
      for (const row of orderRows) orderTotals.set(rowInt(row.id), parseMoney(row.total_amount));
      const costRows = await db.all<Record<string, unknown>>(
        `SELECT o.id AS order_id, o.parent_id AS parent_id, COALESCE(SUM(oi.cost_price * oi.quantity), 0) AS total_cost
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
         WHERE oi.deleted_at IS NULL AND o.deleted_at IS NULL AND (o.id IN (${idList}) OR o.parent_id IN (${idList}))
         GROUP BY o.id, o.parent_id`,
        [...orderIds, ...orderIds],
      );
      for (const row of costRows) {
        const oid = rowInt(row.order_id);
        const pid = rowInt(row.parent_id);
        const rowCost = parseMoney(row.total_cost);
        costBasis.set(oid, (costBasis.get(oid) ?? 0n) + rowCost);
        if (pid > 0) costBasis.set(pid, (costBasis.get(pid) ?? 0n) + rowCost);
      }
    }
    for (const row of refundRows) {
      const refundAmount = parseMoney(row.refund_amount);
      revenue -= refundAmount;
      paymentFeeRefunded += parseMoney(row.payment_fee_refunded);
      const oid = rowInt(row.order_id);
      const orderTotal = orderTotals.get(oid) ?? 0n;
      if (orderTotal > 0n && refundAmount > 0n) {
        const basis = costBasis.get(oid) ?? 0n;
        refundedCost += (basis * refundAmount + orderTotal / 2n) / orderTotal;
      }
    }
  }

  const feeRange = timeRangeSql(dialect, 'created_at', startAt, endAt);
  const feeRow = await db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(fee_amount), 0) AS fee FROM payments
     WHERE deleted_at IS NULL AND ${feeRange.sql} AND status = 'success' AND provider_type <> 'wallet' AND fee_policy = 'merchant_absorbed'`,
    feeRange.params,
  );
  let paymentFee = parseMoney(feeRow?.fee);

  const rechargeFeeRange = timeRangeSql(dialect, 'created_at', startAt, endAt);
  const rechargeFeeRow = await db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(payment_fee_refunded_amount), 0) AS fee FROM wallet_transactions
     WHERE deleted_at IS NULL AND recharge_order_id IS NOT NULL AND type = 'admin_refund' AND payment_fee_refunded = TRUE AND ${rechargeFeeRange.sql}`,
    rechargeFeeRange.params,
  );
  paymentFeeRefunded += parseMoney(rechargeFeeRow?.fee);
  paymentFee -= paymentFeeRefunded;

  return { revenue, cost, refundedCost, paymentFee };
}

function effectiveCost(cost: bigint, refundedCost: bigint, refundReversesCost: boolean): bigint {
  if (!refundReversesCost) return cost;
  const result = cost - refundedCost;
  return result === 0n ? 0n : result;
}

async function loadOverviewRow(db: Db, startAt: Date, endAt: Date): Promise<Record<string, unknown>> {
  const dialect = db.dialect;
  const paidIn = placeholders(PAID_ORDER_STATUSES.length);
  const processingIn = placeholders(PROCESSING_ORDER_STATUSES.length);
  const orderRange = timeRangeSql(dialect, 'created_at', startAt, endAt);
  const orderAgg = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS orders_total,
      COALESCE(SUM(CASE WHEN status IN (${paidIn}) THEN 1 ELSE 0 END), 0) AS paid_orders,
      COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_orders,
      COALESCE(SUM(CASE WHEN status = 'pending_payment' THEN 1 ELSE 0 END), 0) AS pending_payment_orders,
      COALESCE(SUM(CASE WHEN status IN (${processingIn}) THEN 1 ELSE 0 END), 0) AS processing_orders,
      COALESCE(SUM(CASE WHEN status IN (${paidIn}) THEN total_amount ELSE 0 END), 0) AS gmv_paid
     FROM orders WHERE deleted_at IS NULL AND parent_id IS NULL AND ${orderRange.sql}`,
    [...PAID_ORDER_STATUSES, ...PROCESSING_ORDER_STATUSES, ...PAID_ORDER_STATUSES, ...orderRange.params],
  );
  const paymentRange = timeRangeSql(dialect, 'created_at', startAt, endAt);
  const paymentAgg = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS payments_total,
      COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS payments_success,
      COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS payments_failed
     FROM payments WHERE deleted_at IS NULL AND ${paymentRange.sql} AND provider_type <> 'wallet'`,
    paymentRange.params,
  );
  const userRange = timeRangeSql(dialect, 'created_at', startAt, endAt);
  const newUsers = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total FROM users WHERE deleted_at IS NULL AND ${userRange.sql}`,
    userRange.params,
  );
  const productStats = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS active FROM products WHERE deleted_at IS NULL AND is_active = TRUE`,
  );
  const currencyRange = timeRangeSql(dialect, 'created_at', startAt, endAt);
  let currencyRow = await db.get<Record<string, unknown>>(
    `SELECT currency FROM orders WHERE deleted_at IS NULL AND parent_id IS NULL AND ${currencyRange.sql} AND currency <> '' ORDER BY id DESC LIMIT 1`,
    currencyRange.params,
  );
  if (!currencyRow) {
    currencyRow = await db.get<Record<string, unknown>>(
      `SELECT currency FROM orders WHERE deleted_at IS NULL AND parent_id IS NULL AND currency <> '' ORDER BY id DESC LIMIT 1`,
    );
  }
  const balanceRow = await db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(balance), 0) AS total FROM wallet_accounts WHERE deleted_at IS NULL`,
  );
  return {
    ordersTotal: rowInt(orderAgg?.orders_total),
    paidOrders: rowInt(orderAgg?.paid_orders),
    completedOrders: rowInt(orderAgg?.completed_orders),
    pendingPaymentOrders: rowInt(orderAgg?.pending_payment_orders),
    processingOrders: rowInt(orderAgg?.processing_orders),
    gmvPaid: parseMoney(orderAgg?.gmv_paid),
    paymentsTotal: rowInt(paymentAgg?.payments_total),
    paymentsSuccess: rowInt(paymentAgg?.payments_success),
    paymentsFailed: rowInt(paymentAgg?.payments_failed),
    newUsers: rowInt(newUsers?.total),
    activeProducts: rowInt(productStats?.active),
    currency: rowString(currencyRow?.currency).trim().toUpperCase(),
    totalUserBalance: parseMoney(balanceRow?.total),
  };
}

export async function dashboardOverview(c: Ctx): Promise<Response> {
  const window = resolveWindow(c);
  const forceRefresh = parseQueryBool(c, 'force_refresh');
  const setting = await loadDashboardSetting(c.db);
  const cacheKey = `dashboard:overview:${window.range}:${Math.floor(window.startAt.getTime() / 1000)}:${Math.floor(
    window.endAt.getTime() / 1000,
  )}:${window.timezone}:${setting.lowStockThreshold}:${setting.outOfStockProductsThreshold}:${
    setting.pendingPaymentOrdersThreshold
  }:${setting.paymentsFailedThreshold}:${setting.refundReversesCost}`;
  if (!forceRefresh) {
    const cached = await cacheGetJson<Record<string, unknown>>(c.cache, cacheKey).catch(() => null);
    if (cached) return ok(c, cached);
  }

  const overview = await loadOverviewRow(c.db, window.startAt, window.endAt);
  const profit = await loadProfitOverview(c.db, window.startAt, window.endAt);
  const stockStats = await getStockStats(c.db, setting.lowStockThreshold);

  const cost = effectiveCost(profit.cost, profit.refundedCost, setting.refundReversesCost) + profit.paymentFee;
  const totalProfit = profit.revenue - cost;
  const profitMargin = profit.revenue > 0n ? (Number(totalProfit) / Number(profit.revenue)) * 100 : 0;
  const paymentsTotal = Number(overview.paymentsTotal);
  const paymentsSuccess = Number(overview.paymentsSuccess);
  const ordersTotal = Number(overview.ordersTotal);
  const paidOrders = Number(overview.paidOrders);
  const completedOrders = Number(overview.completedOrders);
  const paymentSuccessRate = paymentsTotal > 0 ? (paymentsSuccess / paymentsTotal) * 100 : 0;
  const paymentConversionRate = ordersTotal > 0 ? (paidOrders / ordersTotal) * 100 : 0;
  const completionRate = paidOrders > 0 ? (completedOrders / paidOrders) * 100 : 0;

  const data: Record<string, unknown> = {
    range: window.range,
    from: formatRfc3339InZone(window.startAt, window.timezone),
    to: formatRfc3339InZone(new Date(window.endAt.getTime() - 1000), window.timezone),
    timezone: window.timezone,
    currency: String(overview.currency || ''),
    kpi: {
      orders_total: overview.ordersTotal,
      paid_orders: overview.paidOrders,
      completed_orders: overview.completedOrders,
      pending_payment_orders: overview.pendingPaymentOrders,
      processing_orders: overview.processingOrders,
      gmv_paid: formatMoney(overview.gmvPaid as bigint),
      total_cost: formatMoney(cost),
      payment_fee: formatMoney(profit.paymentFee),
      total_profit: formatMoney(totalProfit),
      profit_margin: formatRatioPercent(profitMargin),
      payments_total: overview.paymentsTotal,
      payments_success: overview.paymentsSuccess,
      payments_failed: overview.paymentsFailed,
      payment_success_rate: formatRatioPercent(paymentSuccessRate),
      new_users: overview.newUsers,
      active_products: overview.activeProducts,
      out_of_stock_products: stockStats.outOfStockProducts,
      low_stock_products: stockStats.lowStockProducts,
      out_of_stock_skus: stockStats.outOfStockSkus,
      low_stock_skus: stockStats.lowStockSkus,
      auto_available_secrets: stockStats.autoAvailableSecrets,
      manual_available_units: stockStats.manualAvailableUnits,
      total_user_balance: formatMoney(overview.totalUserBalance as bigint),
    },
    funnel: {
      orders_created: overview.ordersTotal,
      payments_created: overview.paymentsTotal,
      payments_success: overview.paymentsSuccess,
      orders_paid: overview.paidOrders,
      orders_completed: overview.completedOrders,
      payment_conversion_rate: formatRatioPercent(paymentConversionRate),
      completion_rate: formatRatioPercent(completionRate),
    },
    alerts: buildDashboardAlerts(
      { pendingPaymentOrders: Number(overview.pendingPaymentOrders), paymentsFailed: Number(overview.paymentsFailed) },
      stockStats,
      {
        lowStockThreshold: setting.lowStockThreshold,
        outOfStockProductsThreshold: setting.outOfStockProductsThreshold,
        pendingPaymentOrdersThreshold: setting.pendingPaymentOrdersThreshold,
        paymentsFailedThreshold: setting.paymentsFailedThreshold,
      },
    ),
  };
  await cacheSetJson(c.cache, cacheKey, data, DASHBOARD_CACHE_TTL_SECONDS).catch(() => undefined);
  return ok(c, data);
}

export async function dashboardTrends(c: Ctx): Promise<Response> {
  const window = resolveWindow(c);
  const forceRefresh = parseQueryBool(c, 'force_refresh');
  const setting = await loadDashboardSetting(c.db);
  const cacheKey = `dashboard:trends:${window.range}:${Math.floor(window.startAt.getTime() / 1000)}:${Math.floor(
    window.endAt.getTime() / 1000,
  )}:${window.timezone}:${setting.refundReversesCost}`;
  if (!forceRefresh) {
    const cached = await cacheGetJson<Record<string, unknown>>(c.cache, cacheKey).catch(() => null);
    if (cached) return ok(c, cached);
  }

  const dialect = c.db.dialect;
  const orderDay = dayGroupExpr(dialect, 'created_at', window.timezone, window.startAt);
  const orderRange = timeRangeSql(dialect, 'created_at', window.startAt, window.endAt);
  const orderRows = await c.db.all<Record<string, unknown>>(
    `SELECT ${orderDay} AS day, COUNT(*) AS orders_total,
      COALESCE(SUM(CASE WHEN status IN (${placeholders(PAID_ORDER_STATUSES.length)}) THEN 1 ELSE 0 END), 0) AS orders_paid
     FROM orders WHERE deleted_at IS NULL AND parent_id IS NULL AND ${orderRange.sql}
     GROUP BY ${orderDay} ORDER BY day ASC`,
    [...PAID_ORDER_STATUSES, ...orderRange.params],
  );
  const paymentDay = dayGroupExpr(dialect, 'created_at', window.timezone, window.startAt);
  const paymentRange = timeRangeSql(dialect, 'created_at', window.startAt, window.endAt);
  const paymentRows = await c.db.all<Record<string, unknown>>(
    `SELECT ${paymentDay} AS day,
      COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS payments_success,
      COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS payments_failed,
      COALESCE(SUM(CASE WHEN status = 'success' THEN amount ELSE 0 END), 0) AS gmv_paid
     FROM payments WHERE deleted_at IS NULL AND ${paymentRange.sql} AND provider_type <> 'wallet'
     GROUP BY ${paymentDay} ORDER BY day ASC`,
    paymentRange.params,
  );

  const profitOrderDay = dayGroupExpr(dialect, 'o.created_at', window.timezone, window.startAt);
  const profitOrderRange = timeRangeSql(dialect, 'o.created_at', window.startAt, window.endAt);
  const profitRows = await c.db.all<Record<string, unknown>>(
    `SELECT ${profitOrderDay} AS day,
      COALESCE(SUM(oi.total_price - oi.coupon_discount), 0) AS revenue,
      COALESCE(SUM(oi.cost_price * oi.quantity), 0) AS cost
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE oi.deleted_at IS NULL AND o.deleted_at IS NULL AND ${profitOrderRange.sql} AND o.status IN (${placeholders(PROFIT_ORDER_STATUSES.length)})
     GROUP BY ${profitOrderDay}`,
    [...profitOrderRange.params, ...PROFIT_ORDER_STATUSES],
  );

  const refundDay = dayGroupExpr(dialect, 'created_at', window.timezone, window.startAt);
  const refundRange = timeRangeSql(dialect, 'created_at', window.startAt, window.endAt);
  const refundRows = await c.db.all<Record<string, unknown>>(
    `SELECT ${refundDay} AS day, order_id, COALESCE(SUM(amount), 0) AS refund_amount,
      COALESCE(SUM(payment_fee_refunded_amount), 0) AS payment_fee_refunded
     FROM order_refund_records WHERE deleted_at IS NULL AND ${refundRange.sql}
     GROUP BY ${refundDay}, order_id`,
    refundRange.params,
  );
  const refundOrderIds = [...new Set(refundRows.map((r) => rowInt(r.order_id)).filter((id) => id > 0))];
  const orderTotals = new Map<number, bigint>();
  const costBasis = new Map<number, bigint>();
  if (refundOrderIds.length) {
    const idList = placeholders(refundOrderIds.length);
    const orderRows = await c.db.all<Record<string, unknown>>(
      `SELECT id, total_amount FROM orders WHERE deleted_at IS NULL AND id IN (${idList})`,
      refundOrderIds,
    );
    for (const row of orderRows) orderTotals.set(rowInt(row.id), parseMoney(row.total_amount));
    const costRows = await c.db.all<Record<string, unknown>>(
      `SELECT o.id AS order_id, o.parent_id AS parent_id, COALESCE(SUM(oi.cost_price * oi.quantity), 0) AS total_cost
       FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE oi.deleted_at IS NULL AND o.deleted_at IS NULL AND (o.id IN (${idList}) OR o.parent_id IN (${idList}))
       GROUP BY o.id, o.parent_id`,
      [...refundOrderIds, ...refundOrderIds],
    );
    for (const row of costRows) {
      const oid = rowInt(row.order_id);
      const pid = rowInt(row.parent_id);
      const rowCost = parseMoney(row.total_cost);
      costBasis.set(oid, (costBasis.get(oid) ?? 0n) + rowCost);
      if (pid > 0) costBasis.set(pid, (costBasis.get(pid) ?? 0n) + rowCost);
    }
  }

  const feeDay = dayGroupExpr(dialect, 'created_at', window.timezone, window.startAt);
  const feeRange = timeRangeSql(dialect, 'created_at', window.startAt, window.endAt);
  const feeRows = await c.db.all<Record<string, unknown>>(
    `SELECT ${feeDay} AS day, COALESCE(SUM(fee_amount), 0) AS payment_fee FROM payments
     WHERE deleted_at IS NULL AND ${feeRange.sql} AND status = 'success' AND provider_type <> 'wallet' AND fee_policy = 'merchant_absorbed'
     GROUP BY ${feeDay}`,
    feeRange.params,
  );
  const rechargeFeeDay = dayGroupExpr(dialect, 'created_at', window.timezone, window.startAt);
  const rechargeFeeRange = timeRangeSql(dialect, 'created_at', window.startAt, window.endAt);
  const rechargeFeeRows = await c.db.all<Record<string, unknown>>(
    `SELECT ${rechargeFeeDay} AS day, COALESCE(SUM(payment_fee_refunded_amount), 0) AS payment_fee_refunded
     FROM wallet_transactions
     WHERE deleted_at IS NULL AND recharge_order_id IS NOT NULL AND type = 'admin_refund' AND payment_fee_refunded = TRUE AND ${rechargeFeeRange.sql}
     GROUP BY ${rechargeFeeDay}`,
    rechargeFeeRange.params,
  );

  interface DayProfit {
    revenue: bigint;
    cost: bigint;
    refundedCost: bigint;
    paymentFee: bigint;
  }
  const orderMap = new Map(orderRows.map((r) => [rowString(r.day), r]));
  const paymentMap = new Map(paymentRows.map((r) => [rowString(r.day), r]));
  const profitMap = new Map<string, DayProfit>();
  const ensureProfit = (day: string): DayProfit => {
    let entry = profitMap.get(day);
    if (!entry) {
      entry = { revenue: 0n, cost: 0n, refundedCost: 0n, paymentFee: 0n };
      profitMap.set(day, entry);
    }
    return entry;
  };
  for (const row of profitRows) {
    const entry = ensureProfit(rowString(row.day));
    entry.revenue += parseMoney(row.revenue);
    entry.cost += parseMoney(row.cost);
  }
  for (const row of refundRows) {
    const day = rowString(row.day);
    if (!day) continue;
    const entry = ensureProfit(day);
    const refundAmount = parseMoney(row.refund_amount);
    entry.revenue -= refundAmount;
    entry.paymentFee -= parseMoney(row.payment_fee_refunded);
    const oid = rowInt(row.order_id);
    const orderTotal = orderTotals.get(oid) ?? 0n;
    if (orderTotal > 0n && refundAmount > 0n) {
      const basis = costBasis.get(oid) ?? 0n;
      entry.refundedCost += (basis * refundAmount + orderTotal / 2n) / orderTotal;
    }
  }
  for (const row of rechargeFeeRows) {
    const day = rowString(row.day);
    if (!day) continue;
    ensureProfit(day).paymentFee -= parseMoney(row.payment_fee_refunded);
  }
  for (const row of feeRows) {
    const day = rowString(row.day);
    if (!day) continue;
    ensureProfit(day).paymentFee += parseMoney(row.payment_fee);
  }

  const points: Array<Record<string, unknown>> = [];
  const startLocal = localDateParts(window.startAt, window.timezone);
  let cursor = { ...startLocal };
  for (let guard = 0; guard < 400; guard++) {
    const dayStart = zonedMidnightUtc(cursor.year, cursor.month, cursor.day, window.timezone);
    if (dayStart.getTime() >= window.endAt.getTime()) break;
    const day = `${cursor.year}-${String(cursor.month).padStart(2, '0')}-${String(cursor.day).padStart(2, '0')}`;
    const orderItem = orderMap.get(day);
    const paymentItem = paymentMap.get(day);
    const profitItem = profitMap.get(day) ?? { revenue: 0n, cost: 0n, refundedCost: 0n, paymentFee: 0n };
    const dayCost = effectiveCost(profitItem.cost, profitItem.refundedCost, setting.refundReversesCost) + profitItem.paymentFee;
    points.push({
      date: day,
      orders_total: rowInt(orderItem?.orders_total),
      orders_paid: rowInt(orderItem?.orders_paid),
      payments_success: rowInt(paymentItem?.payments_success),
      payments_failed: rowInt(paymentItem?.payments_failed),
      gmv_paid: formatMoney(parseMoney(paymentItem?.gmv_paid)),
      profit: formatMoney(profitItem.revenue - dayCost),
    });
    cursor = addLocalDays(cursor.year, cursor.month, cursor.day, 1);
  }

  const data: Record<string, unknown> = {
    range: window.range,
    from: formatRfc3339InZone(window.startAt, window.timezone),
    to: formatRfc3339InZone(new Date(window.endAt.getTime() - 1000), window.timezone),
    timezone: window.timezone,
    points,
  };
  await cacheSetJson(c.cache, cacheKey, data, DASHBOARD_CACHE_TTL_SECONDS).catch(() => undefined);
  return ok(c, data);
}

function localizedTitleText(raw: unknown): string {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['zh-CN', 'zh-TW', 'en-US']) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    for (const value of Object.values(obj)) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

export async function dashboardRankings(c: Ctx): Promise<Response> {
  const window = resolveWindow(c);
  const forceRefresh = parseQueryBool(c, 'force_refresh');
  const setting = await loadDashboardSetting(c.db);
  const cacheKey = `dashboard:rankings:${window.range}:${Math.floor(window.startAt.getTime() / 1000)}:${Math.floor(
    window.endAt.getTime() / 1000,
  )}:${window.timezone}:${setting.topProductsLimit}:${setting.topChannelsLimit}`;
  if (!forceRefresh) {
    const cached = await cacheGetJson<Record<string, unknown>>(c.cache, cacheKey).catch(() => null);
    if (cached) return ok(c, cached);
  }

  const dialect = c.db.dialect;
  const productRange = timeRangeSql(dialect, 'o.created_at', window.startAt, window.endAt);
  const productRows = await c.db.all<Record<string, unknown>>(
    `SELECT oi.product_id, oi.sku_id, COALESCE(ps.sku_code, '') AS sku_code, ps.spec_values_json AS sku_spec_values_json,
      oi.title_json, COUNT(DISTINCT oi.order_id) AS paid_orders, COALESCE(SUM(oi.quantity), 0) AS quantity,
      COALESCE(SUM(oi.total_price - oi.coupon_discount), 0) AS paid_amount,
      COALESCE(SUM(CASE WHEN oi.cost_price > 0 THEN oi.cost_price * oi.quantity ELSE 0 END), 0) AS total_cost
     FROM order_items oi
     JOIN orders o ON o.id = oi.order_id
     LEFT JOIN product_skus ps ON ps.id = oi.sku_id AND ps.deleted_at IS NULL
     WHERE oi.deleted_at IS NULL AND o.deleted_at IS NULL AND ${productRange.sql} AND o.status IN (${placeholders(PAID_ORDER_STATUSES.length)})
     GROUP BY oi.product_id, oi.sku_id, ps.id, oi.title_json
     ORDER BY paid_amount DESC, quantity DESC LIMIT ?`,
    [...productRange.params, ...PAID_ORDER_STATUSES, setting.topProductsLimit],
  );
  const channelRange = timeRangeSql(dialect, 'p.created_at', window.startAt, window.endAt);
  const channelRows = await c.db.all<Record<string, unknown>>(
    `SELECT p.channel_id, COALESCE(c.name, '') AS channel_name, p.provider_type, p.channel_type,
      SUM(CASE WHEN p.status = 'success' THEN 1 ELSE 0 END) AS success_count,
      SUM(CASE WHEN p.status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
      COALESCE(SUM(CASE WHEN p.status = 'success' THEN p.amount ELSE 0 END), 0) AS success_amount
     FROM payments p LEFT JOIN payment_channels c ON c.id = p.channel_id
     WHERE p.deleted_at IS NULL AND ${channelRange.sql} AND p.provider_type <> 'wallet'
     GROUP BY p.channel_id, c.name, p.provider_type, p.channel_type
     ORDER BY success_amount DESC, success_count DESC LIMIT ?`,
    [...channelRange.params, setting.topChannelsLimit],
  );

  const data: Record<string, unknown> = {
    range: window.range,
    from: formatRfc3339InZone(window.startAt, window.timezone),
    to: formatRfc3339InZone(new Date(window.endAt.getTime() - 1000), window.timezone),
    timezone: window.timezone,
    top_products: productRows.map((r) => {
      const paid = parseMoney(r.paid_amount);
      const cost = parseMoney(r.total_cost);
      const title = localizedTitleText(r.title_json) || '-';
      const skuSpecValues = rowJson<Record<string, unknown>>(r.sku_spec_values_json, {});
      const item: Record<string, unknown> = {
        product_id: rowInt(r.product_id),
        sku_id: rowInt(r.sku_id),
        sku_code: rowString(r.sku_code),
        title,
        paid_orders: rowInt(r.paid_orders),
        quantity: rowInt(r.quantity),
        paid_amount: formatMoney(paid),
        total_cost: formatMoney(cost),
        profit: formatMoney(paid - cost),
      };
      if (skuSpecValues && Object.keys(skuSpecValues).length) item.sku_spec_values = skuSpecValues;
      return item;
    }),
    top_channels: channelRows.map((r) => {
      const success = rowInt(r.success_count);
      const failed = rowInt(r.failed_count);
      const total = success + failed;
      return {
        channel_id: rowInt(r.channel_id),
        channel_name: rowString(r.channel_name).trim(),
        provider_type: rowString(r.provider_type).trim(),
        channel_type: rowString(r.channel_type).trim(),
        success_count: success,
        failed_count: failed,
        success_amount: formatMoney(parseMoney(r.success_amount)),
        success_rate: total > 0 ? ((success * 100) / total).toFixed(2) : '0.00',
      };
    }),
  };
  await cacheSetJson(c.cache, cacheKey, data, DASHBOARD_CACHE_TTL_SECONDS).catch(() => undefined);
  return ok(c, data);
}

// ---------- Stock stats / inventory alerts ----------

const MANUAL_STOCK_UNLIMITED = -1;
const DEFAULT_SKU_CODE = 'DEFAULT';

export interface DashboardAlertSetting {
  lowStockThreshold: number;
  outOfStockProductsThreshold: number;
  pendingPaymentOrdersThreshold: number;
  paymentsFailedThreshold: number;
}

export interface StockStatsRow {
  outOfStockProducts: number;
  lowStockProducts: number;
  outOfStockSkus: number;
  lowStockSkus: number;
  autoAvailableSecrets: number;
  manualAvailableUnits: number;
}

export interface InventoryAlertRow {
  productId: number;
  skuId: number;
  productTitleJson: Record<string, unknown>;
  skuCode: string;
  skuSpecValuesJson: Record<string, unknown>;
  fulfillmentType: string;
  alertType: string;
  availableStock: number;
}

export interface PaymentOrderAlertCountsRow {
  pendingPaymentOrders: number;
  paymentsFailed: number;
}

interface DashboardSku {
  id: number;
  skuCode: string;
  specValuesJson: Record<string, unknown>;
  manualStockTotal: number;
}

interface DashboardProduct {
  id: number;
  titleJson: Record<string, unknown>;
  fulfillmentType: string;
  manualStockTotal: number;
  skus: DashboardSku[];
}

function clampAlertInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return Math.trunc(n);
}

export async function loadDashboardAlertSetting(db: Db): Promise<DashboardAlertSetting> {
  const stored = await getSetting(db, SETTING_KEYS.dashboardConfig);
  const alert = stored && typeof stored.alert === 'object' && stored.alert ? (stored.alert as Record<string, unknown>) : {};
  return {
    lowStockThreshold: clampAlertInt(alert.low_stock_threshold, 1, 500, 5),
    outOfStockProductsThreshold: clampAlertInt(alert.out_of_stock_products_threshold, 1, 10000, 1),
    pendingPaymentOrdersThreshold: clampAlertInt(alert.pending_payment_orders_threshold, 1, 100000, 20),
    paymentsFailedThreshold: clampAlertInt(alert.payments_failed_threshold, 1, 100000, 10),
  };
}

function classifyInventoryAlertType(available: number, lowStockThreshold: number): string {
  if (available <= 0) return 'out_of_stock_products';
  if (available <= lowStockThreshold) return 'low_stock_products';
  return '';
}

async function loadActiveProductsWithSkus(db: Db): Promise<DashboardProduct[]> {
  const productRows = await db.all<Record<string, unknown>>(
    `SELECT id, title_json, fulfillment_type, manual_stock_total FROM products
     WHERE deleted_at IS NULL AND is_active = TRUE ORDER BY sort_order DESC, created_at DESC`,
  );
  if (!productRows.length) return [];
  const skuRows = await db.all<Record<string, unknown>>(
    `SELECT id, product_id, sku_code, spec_values_json, manual_stock_total FROM product_skus
     WHERE deleted_at IS NULL AND is_active = TRUE ORDER BY sort_order DESC, created_at ASC`,
  );
  const skusByProduct = new Map<number, DashboardSku[]>();
  for (const row of skuRows) {
    const productId = rowInt(row.product_id);
    const list = skusByProduct.get(productId) ?? [];
    list.push({
      id: rowInt(row.id),
      skuCode: rowString(row.sku_code),
      specValuesJson: rowJson<Record<string, unknown>>(row.spec_values_json, {}),
      manualStockTotal: rowInt(row.manual_stock_total),
    });
    skusByProduct.set(productId, list);
  }
  return productRows.map((row) => {
    const id = rowInt(row.id);
    return {
      id,
      titleJson: rowJson<Record<string, unknown>>(row.title_json, {}),
      fulfillmentType: rowString(row.fulfillment_type).trim(),
      manualStockTotal: rowInt(row.manual_stock_total),
      skus: skusByProduct.get(id) ?? [],
    };
  });
}

function resolveManualAvailableStock(product: DashboardProduct): { available: number; unlimited: boolean } {
  if (!product.skus.length) {
    if (product.manualStockTotal === MANUAL_STOCK_UNLIMITED) return { available: 0, unlimited: true };
    return { available: Math.max(0, product.manualStockTotal), unlimited: false };
  }
  let total = 0;
  for (const sku of product.skus) {
    if (sku.manualStockTotal === MANUAL_STOCK_UNLIMITED) return { available: 0, unlimited: true };
    total += Math.max(0, sku.manualStockTotal);
  }
  return { available: total, unlimited: false };
}

async function loadAutoAvailableMap(db: Db, productIds: number[], activeSkuIds: number[]): Promise<Map<number, Map<number, number>>> {
  const result = new Map<number, Map<number, number>>();
  if (!productIds.length) return result;
  const productPlaceholders = productIds.map(() => '?').join(',');
  let sql = `SELECT product_id, sku_id, COUNT(*) AS total FROM card_secrets
    WHERE product_id IN (${productPlaceholders}) AND status = 'available' AND deleted_at IS NULL`;
  const params: unknown[] = [...productIds];
  if (activeSkuIds.length) {
    sql += ` AND (sku_id = 0 OR sku_id IN (${activeSkuIds.map(() => '?').join(',')}))`;
    params.push(...activeSkuIds);
  } else {
    sql += ' AND sku_id = 0';
  }
  sql += ' GROUP BY product_id, sku_id';
  const rows = await db.all<Record<string, unknown>>(sql, params);
  for (const row of rows) {
    const productId = rowInt(row.product_id);
    const skuId = rowInt(row.sku_id);
    const map = result.get(productId) ?? new Map<number, number>();
    map.set(skuId, rowInt(row.total));
    result.set(productId, map);
  }
  return result;
}

export async function getStockStats(db: Db, lowStockThreshold: number): Promise<StockStatsRow> {
  const result: StockStatsRow = {
    outOfStockProducts: 0,
    lowStockProducts: 0,
    outOfStockSkus: 0,
    lowStockSkus: 0,
    autoAvailableSecrets: 0,
    manualAvailableUnits: 0,
  };
  const products = await loadActiveProductsWithSkus(db);
  const autoProductIds: number[] = [];
  const allActiveSkuIds: number[] = [];
  const autoProductActiveSkus = new Map<number, number[]>();

  for (const product of products) {
    if (product.fulfillmentType === 'auto') {
      autoProductIds.push(product.id);
      const skuIds = product.skus.map((sku) => sku.id);
      allActiveSkuIds.push(...skuIds);
      autoProductActiveSkus.set(product.id, skuIds);
      continue;
    }
    if (product.fulfillmentType !== 'manual') continue;
    const manual = resolveManualAvailableStock(product);
    if (manual.unlimited) continue;
    result.manualAvailableUnits += manual.available;
    const productAlert = classifyInventoryAlertType(manual.available, lowStockThreshold);
    if (productAlert === 'out_of_stock_products') result.outOfStockProducts += 1;
    else if (productAlert === 'low_stock_products') result.lowStockProducts += 1;
    for (const sku of product.skus) {
      if (sku.manualStockTotal === MANUAL_STOCK_UNLIMITED) continue;
      const skuAlert = classifyInventoryAlertType(Math.max(0, sku.manualStockTotal), lowStockThreshold);
      if (skuAlert === 'out_of_stock_products') result.outOfStockSkus += 1;
      else if (skuAlert === 'low_stock_products') result.lowStockSkus += 1;
    }
  }

  if (!autoProductIds.length) return result;
  const autoAvailableMap = await loadAutoAvailableMap(db, autoProductIds, allActiveSkuIds);
  const productAvailable = new Map<number, number>();
  for (const [productId, skuMap] of autoAvailableMap) {
    let total = 0;
    for (const count of skuMap.values()) {
      total += count;
      result.autoAvailableSecrets += count;
    }
    productAvailable.set(productId, total);
  }
  for (const productId of autoProductIds) {
    const alertType = classifyInventoryAlertType(productAvailable.get(productId) ?? 0, lowStockThreshold);
    if (alertType === 'out_of_stock_products') result.outOfStockProducts += 1;
    else if (alertType === 'low_stock_products') result.lowStockProducts += 1;
  }
  for (const [productId, skuIds] of autoProductActiveSkus) {
    const skuMap = autoAvailableMap.get(productId);
    const legacyTargetSkuId = skuIds.length ? skuIds[0] : 0;
    for (const skuId of skuIds) {
      let available = skuMap?.get(skuId) ?? 0;
      if (skuId === legacyTargetSkuId && skuMap) available += skuMap.get(0) ?? 0;
      const alertType = classifyInventoryAlertType(available, lowStockThreshold);
      if (alertType === 'out_of_stock_products') result.outOfStockSkus += 1;
      else if (alertType === 'low_stock_products') result.lowStockSkus += 1;
    }
  }
  return result;
}

function collectManualInventoryAlertRows(product: DashboardProduct, lowStockThreshold: number): InventoryAlertRow[] {
  const result: InventoryAlertRow[] = [];
  if (!product.skus.length) {
    if (product.manualStockTotal === MANUAL_STOCK_UNLIMITED) return result;
    const available = Math.max(0, product.manualStockTotal);
    const alertType = classifyInventoryAlertType(available, lowStockThreshold);
    if (alertType) {
      result.push({
        productId: product.id,
        skuId: 0,
        productTitleJson: product.titleJson,
        skuCode: '',
        skuSpecValuesJson: {},
        fulfillmentType: 'manual',
        alertType,
        availableStock: available,
      });
    }
    return result;
  }
  for (const sku of product.skus) {
    if (sku.manualStockTotal === MANUAL_STOCK_UNLIMITED) continue;
    const available = Math.max(0, sku.manualStockTotal);
    const alertType = classifyInventoryAlertType(available, lowStockThreshold);
    if (!alertType) continue;
    result.push({
      productId: product.id,
      skuId: sku.id,
      productTitleJson: product.titleJson,
      skuCode: sku.skuCode.trim(),
      skuSpecValuesJson: sku.specValuesJson,
      fulfillmentType: 'manual',
      alertType,
      availableStock: available,
    });
  }
  return result;
}

function collectUpstreamInventoryAlertRows(
  product: DashboardProduct,
  mappings: Map<number, { upstreamStock: number; upstreamIsActive: boolean }>,
  lowStockThreshold: number,
): InventoryAlertRow[] {
  const result: InventoryAlertRow[] = [];
  if (!product.skus.length) {
    let totalStock = 0;
    for (const mapping of mappings.values()) {
      if (!mapping.upstreamIsActive) continue;
      totalStock += Math.max(0, mapping.upstreamStock);
    }
    const alertType = classifyInventoryAlertType(totalStock, lowStockThreshold);
    if (alertType) {
      result.push({
        productId: product.id,
        skuId: 0,
        productTitleJson: product.titleJson,
        skuCode: '',
        skuSpecValuesJson: {},
        fulfillmentType: 'upstream',
        alertType,
        availableStock: totalStock,
      });
    }
    return result;
  }
  for (const sku of product.skus) {
    const mapping = mappings.get(sku.id);
    if (!mapping || !mapping.upstreamIsActive) continue;
    const available = Math.max(0, mapping.upstreamStock);
    const alertType = classifyInventoryAlertType(available, lowStockThreshold);
    if (!alertType) continue;
    result.push({
      productId: product.id,
      skuId: sku.id,
      productTitleJson: product.titleJson,
      skuCode: sku.skuCode.trim(),
      skuSpecValuesJson: sku.specValuesJson,
      fulfillmentType: 'upstream',
      alertType,
      availableStock: available,
    });
  }
  return result;
}

function resolveLegacyStockTargetSkuIndex(skus: DashboardSku[]): number {
  if (!skus.length) return -1;
  const defaultCode = DEFAULT_SKU_CODE.toUpperCase();
  let firstActiveIdx = -1;
  for (let idx = 0; idx < skus.length; idx++) {
    if (firstActiveIdx < 0) firstActiveIdx = idx;
    if (skus[idx].skuCode.trim().toUpperCase() === defaultCode) return idx;
  }
  return firstActiveIdx;
}

function collectAutoInventoryAlertRows(
  product: DashboardProduct,
  availableMap: Map<number, number> | undefined,
  lowStockThreshold: number,
): InventoryAlertRow[] {
  const result: InventoryAlertRow[] = [];
  const activeSkus = product.skus;
  const activeSkuSet = new Set(activeSkus.map((sku) => sku.id));
  let totalAvailable = 0;
  let legacyInactiveAvailable = 0;
  if (availableMap) {
    for (const [skuId, total] of availableMap) {
      totalAvailable += total;
      if (skuId === 0) continue;
      if (activeSkuSet.has(skuId)) continue;
      legacyInactiveAvailable += total;
    }
  }
  if (!activeSkus.length) {
    const alertType = classifyInventoryAlertType(totalAvailable, lowStockThreshold);
    if (alertType) {
      result.push({
        productId: product.id,
        skuId: 0,
        productTitleJson: product.titleJson,
        skuCode: '',
        skuSpecValuesJson: {},
        fulfillmentType: 'auto',
        alertType,
        availableStock: totalAvailable,
      });
    }
    return result;
  }
  const legacyTargetIdx = resolveLegacyStockTargetSkuIndex(activeSkus);
  let hasPositiveActive = false;
  for (let idx = 0; idx < activeSkus.length; idx++) {
    const sku = activeSkus[idx];
    let available = availableMap?.get(sku.id) ?? 0;
    if (idx === legacyTargetIdx) available += availableMap?.get(0) ?? 0;
    if (activeSkus.length === 1) available += legacyInactiveAvailable;
    if (available > 0) hasPositiveActive = true;
    const alertType = classifyInventoryAlertType(available, lowStockThreshold);
    if (!alertType) continue;
    result.push({
      productId: product.id,
      skuId: sku.id,
      productTitleJson: product.titleJson,
      skuCode: sku.skuCode.trim(),
      skuSpecValuesJson: sku.specValuesJson,
      fulfillmentType: 'auto',
      alertType,
      availableStock: available,
    });
  }
  if (hasPositiveActive || legacyInactiveAvailable <= 0) return result;
  const fallbackType = classifyInventoryAlertType(totalAvailable, lowStockThreshold);
  if (fallbackType) {
    return [
      {
        productId: product.id,
        skuId: 0,
        productTitleJson: product.titleJson,
        skuCode: '',
        skuSpecValuesJson: {},
        fulfillmentType: 'auto',
        alertType: fallbackType,
        availableStock: totalAvailable,
      },
    ];
  }
  return result;
}

export async function getInventoryAlertItems(db: Db, lowStockThreshold: number): Promise<InventoryAlertRow[]> {
  const products = await loadActiveProductsWithSkus(db);
  const autoProductIds: number[] = [];
  const upstreamProductIds: number[] = [];
  for (const product of products) {
    if (product.fulfillmentType === 'auto') autoProductIds.push(product.id);
    else if (product.fulfillmentType === 'upstream') upstreamProductIds.push(product.id);
  }
  const autoAvailableMap = await loadAutoAvailableMap(db, autoProductIds, []);

  const upstreamMappingsByProduct = new Map<number, Map<number, { upstreamStock: number; upstreamIsActive: boolean }>>();
  if (upstreamProductIds.length) {
    const placeholders = upstreamProductIds.map(() => '?').join(',');
    const mappingRows = await db.all<Record<string, unknown>>(
      `SELECT product_mappings.local_product_id AS local_product_id, sku_mappings.local_sku_id AS local_sku_id,
        sku_mappings.upstream_stock AS upstream_stock, sku_mappings.upstream_is_active AS upstream_is_active
       FROM sku_mappings
       JOIN product_mappings ON product_mappings.id = sku_mappings.product_mapping_id
       WHERE product_mappings.local_product_id IN (${placeholders})
         AND product_mappings.deleted_at IS NULL AND sku_mappings.deleted_at IS NULL`,
      upstreamProductIds,
    );
    for (const row of mappingRows) {
      const productId = rowInt(row.local_product_id);
      const localSkuId = rowInt(row.local_sku_id);
      if (!productId || !localSkuId) continue;
      const map = upstreamMappingsByProduct.get(productId) ?? new Map<number, { upstreamStock: number; upstreamIsActive: boolean }>();
      map.set(localSkuId, {
        upstreamStock: rowInt(row.upstream_stock),
        upstreamIsActive: rowBool(row.upstream_is_active),
      });
      upstreamMappingsByProduct.set(productId, map);
    }
  }

  const result: InventoryAlertRow[] = [];
  for (const product of products) {
    if (product.fulfillmentType === 'auto') {
      result.push(...collectAutoInventoryAlertRows(product, autoAvailableMap.get(product.id), lowStockThreshold));
    } else if (product.fulfillmentType === 'manual') {
      result.push(...collectManualInventoryAlertRows(product, lowStockThreshold));
    } else if (product.fulfillmentType === 'upstream') {
      result.push(...collectUpstreamInventoryAlertRows(product, upstreamMappingsByProduct.get(product.id) ?? new Map(), lowStockThreshold));
    }
  }
  return result;
}

export async function getPaymentOrderAlertCounts(db: Db, startAt: Date, endAt: Date): Promise<PaymentOrderAlertCountsRow> {
  const orderRange = timeRangeSql(db.dialect, 'created_at', startAt, endAt);
  const pendingRow = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS cnt FROM orders WHERE deleted_at IS NULL AND parent_id IS NULL AND status = 'pending_payment' AND ${orderRange.sql}`,
    orderRange.params,
  );
  const paymentRange = timeRangeSql(db.dialect, 'created_at', startAt, endAt);
  const failedRow = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS cnt FROM payments WHERE deleted_at IS NULL AND provider_type <> 'wallet' AND status = 'failed' AND ${paymentRange.sql}`,
    paymentRange.params,
  );
  return {
    pendingPaymentOrders: rowInt(pendingRow?.cnt),
    paymentsFailed: rowInt(failedRow?.cnt),
  };
}

function buildDashboardAlerts(
  overview: { pendingPaymentOrders: number; paymentsFailed: number },
  stockStats: StockStatsRow,
  alertSetting: DashboardAlertSetting,
): Array<{ type: string; level: string; value: number }> {
  const alerts: Array<{ type: string; level: string; value: number }> = [];
  if (stockStats.outOfStockProducts >= alertSetting.outOfStockProductsThreshold) {
    alerts.push({ type: 'out_of_stock_products', level: 'error', value: stockStats.outOfStockProducts });
  }
  if (stockStats.lowStockProducts > 0) {
    alerts.push({ type: 'low_stock_products', level: 'warning', value: stockStats.lowStockProducts });
  }
  if (overview.pendingPaymentOrders >= alertSetting.pendingPaymentOrdersThreshold) {
    alerts.push({ type: 'pending_payment_orders', level: 'warning', value: overview.pendingPaymentOrders });
  }
  if (overview.paymentsFailed >= alertSetting.paymentsFailedThreshold) {
    alerts.push({ type: 'payments_failed', level: 'warning', value: overview.paymentsFailed });
  }
  return alerts;
}

export async function dashboardInventoryAlerts(c: Ctx): Promise<Response> {
  const alertSetting = await loadDashboardAlertSetting(c.db);
  const items = await getInventoryAlertItems(c.db, alertSetting.lowStockThreshold);
  return ok(
    c,
    items.map((item) => ({
      product_id: item.productId,
      ...(item.skuId ? { sku_id: item.skuId } : {}),
      product_title: item.productTitleJson,
      ...(item.skuCode ? { sku_code: item.skuCode } : {}),
      ...(Object.keys(item.skuSpecValuesJson).length ? { sku_spec_values: item.skuSpecValuesJson } : {}),
      fulfillment_type: item.fulfillmentType,
      alert_type: item.alertType,
      available_stock: item.availableStock,
    })),
  );
}
