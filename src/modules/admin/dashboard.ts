import { rowBool, rowInt, rowJson, rowString, type Db } from '../../core/db';
import { ok, q, type Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { getSetting, SETTING_KEYS } from '../../core/settings';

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
     FROM payments WHERE deleted_at IS NULL AND provider_type <> 'wallet' AND created_at >= ? AND created_at <= ?`,
    [fromIso, toIso],
  );
  const newUsers = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total FROM users WHERE deleted_at IS NULL AND created_at >= ? AND created_at <= ?`,
    [fromIso, toIso],
  );
  const productStats = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS active FROM products WHERE deleted_at IS NULL AND is_active = TRUE`,
  );
  const balanceRow = await c.db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(balance), 0) AS total FROM wallet_accounts WHERE deleted_at IS NULL`,
  );
  const alertSetting = await loadDashboardAlertSetting(c.db);
  const stockStats = await getStockStats(c.db, alertSetting.lowStockThreshold);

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
      out_of_stock_products: stockStats.outOfStockProducts,
      low_stock_products: stockStats.lowStockProducts,
      out_of_stock_skus: stockStats.outOfStockSkus,
      low_stock_skus: stockStats.lowStockSkus,
      auto_available_secrets: stockStats.autoAvailableSecrets,
      manual_available_units: stockStats.manualAvailableUnits,
      total_user_balance: formatMoney(parseMoney(balanceRow?.total)),
    },
    funnel: {
      orders_created: rowInt(orderStats?.total),
      payments_created: paymentsTotal,
      payments_success: paymentsSuccess,
      orders_paid: rowInt(orderStats?.paid),
    },
    alerts: buildDashboardAlerts(
      { pendingPaymentOrders: rowInt(orderStats?.pending), paymentsFailed: rowInt(payStats?.failed) },
      stockStats,
      alertSetting,
    ),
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
  const startIso = startAt.toISOString();
  const endIso = endAt.toISOString();
  const pendingRow = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS cnt FROM orders WHERE deleted_at IS NULL AND parent_id IS NULL AND status = 'pending_payment' AND created_at >= ? AND created_at < ?`,
    [startIso, endIso],
  );
  const failedRow = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS cnt FROM payments WHERE deleted_at IS NULL AND provider_type <> 'wallet' AND status = 'failed' AND created_at >= ? AND created_at < ?`,
    [startIso, endIso],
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
