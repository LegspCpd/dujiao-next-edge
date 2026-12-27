import { rowInt, rowString, rowTime } from '../../core/db';
import type { Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import { formatRfc3339InZone, resolveReportingWindow as resolveCoreReportingWindow, type ReportingWindow } from '../../core/reporting';
import { DOMAIN_STATUS, DOMAIN_TYPE, DOMAIN_VERIFICATION, PROFILE_STATUS, SETTLEMENT_STATUS, WITHDRAW_STATUS, BALANCE_STATUS, LEDGER_TYPE, LEDGER_STATUS, roundDiv } from './common';

const PAID_STATUSES = ['paid', 'fulfilling', 'partially_delivered', 'partially_refunded', 'delivered', 'completed'];

export interface ReportingQuery {
  range: string;
  from: string | null;
  to: string | null;
  timezone: string;
  forceRefresh: boolean;
}

export type { ReportingWindow };

function resolveWindow(input: ReportingQuery, now: Date = new Date()): ReportingWindow {
  return resolveCoreReportingWindow(
    {
      range: input.range,
      from: input.from ? new Date(input.from) : null,
      to: input.to ? new Date(input.to) : null,
      timezone: input.timezone,
    },
    now,
  );
}

function windowFromTo(window: ReportingWindow): { from: string; to: string } {
  return {
    from: formatRfc3339InZone(window.startAt, window.timezone),
    to: formatRfc3339InZone(new Date(window.endAt.getTime() - 1000), window.timezone),
  };
}

// ---------- overview ----------

export async function getOperationsOverview(c: Ctx, input: ReportingQuery): Promise<Record<string, unknown>> {
  const window = resolveWindow(input);
  const { from, to } = windowFromTo(window);
  const startIso = window.startAt.toISOString();
  const endIso = window.endAt.toISOString();

  const profileRow = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(1) AS profiles_total,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS profiles_pending_review,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS profiles_active,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS profiles_rejected,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS profiles_disabled,
            SUM(CASE WHEN settlement_status = ? THEN 1 ELSE 0 END) AS profiles_settlement_frozen
       FROM reseller_profiles WHERE deleted_at IS NULL`,
    [PROFILE_STATUS.pendingReview, PROFILE_STATUS.active, PROFILE_STATUS.rejected, PROFILE_STATUS.disabled, SETTLEMENT_STATUS.frozen],
  );
  const domainRow = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(1) AS domains_total,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS domains_pending_review,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS domains_active,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS domains_disabled,
            SUM(CASE WHEN verification_status = ? THEN 1 ELSE 0 END) AS domains_pending_verification,
            SUM(CASE WHEN verification_status = ? THEN 1 ELSE 0 END) AS domains_verified,
            SUM(CASE WHEN type = ? THEN 1 ELSE 0 END) AS custom_domains,
            SUM(CASE WHEN type = ? THEN 1 ELSE 0 END) AS subdomains
       FROM reseller_domains WHERE deleted_at IS NULL`,
    [
      DOMAIN_STATUS.pendingReview,
      DOMAIN_STATUS.active,
      DOMAIN_STATUS.disabled,
      DOMAIN_VERIFICATION.pending,
      DOMAIN_VERIFICATION.verified,
      DOMAIN_TYPE.custom,
      DOMAIN_TYPE.subdomain,
    ],
  );
  const siteConfigRow = await c.db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM reseller_site_configs WHERE deleted_at IS NULL');
  const withoutSiteRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_profiles
       LEFT JOIN reseller_site_configs ON reseller_site_configs.reseller_id = reseller_profiles.id AND reseller_site_configs.deleted_at IS NULL
      WHERE reseller_profiles.status = ? AND reseller_profiles.deleted_at IS NULL AND reseller_site_configs.id IS NULL`,
    [PROFILE_STATUS.active],
  );

  const paidPlaceholders = PAID_STATUSES.map(() => '?').join(', ');
  const orderRow = await c.db.get<Record<string, unknown>>(
    `SELECT COUNT(1) AS orders_total,
            SUM(CASE WHEN status IN (${paidPlaceholders}) THEN 1 ELSE 0 END) AS paid_orders,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS completed_orders,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS refunded_orders,
            COUNT(DISTINCT CASE WHEN status IN (${paidPlaceholders}) THEN reseller_id ELSE NULL END) AS active_resellers_with_orders
       FROM orders
      WHERE deleted_at IS NULL AND reseller_id IS NOT NULL AND parent_id IS NULL AND created_at >= ? AND created_at < ?`,
    [...PAID_STATUSES, 'completed', 'refunded', ...PAID_STATUSES, startIso, endIso],
  );
  const selfDealingRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_order_snapshots
      WHERE profit_eligible = FALSE AND profit_block_reason IN ('self_dealing_owner', 'self_dealing_related_account')
        AND created_at >= ? AND created_at < ? AND deleted_at IS NULL`,
    [startIso, endIso],
  );

  const topRows = await c.db.all(
    `SELECT reseller_profiles.id AS reseller_id,
            reseller_profiles.user_id AS user_id,
            users.email AS email,
            users.display_name AS display_name,
            COUNT(orders.id) AS orders_total,
            SUM(CASE WHEN orders.status IN (${paidPlaceholders}) THEN 1 ELSE 0 END) AS paid_orders,
            COALESCE(domain_counts.active_domains, 0) AS active_domains,
            COUNT(DISTINCT reseller_site_configs.id) AS site_configured_count,
            MAX(orders.created_at) AS last_order_at
       FROM reseller_profiles
       JOIN orders ON orders.reseller_id = reseller_profiles.id AND orders.parent_id IS NULL
            AND orders.created_at >= ? AND orders.created_at < ? AND orders.deleted_at IS NULL
       LEFT JOIN users ON users.id = reseller_profiles.user_id AND users.deleted_at IS NULL
       LEFT JOIN (SELECT reseller_id, COUNT(1) AS active_domains FROM reseller_domains WHERE status = ? AND deleted_at IS NULL GROUP BY reseller_id) AS domain_counts
            ON domain_counts.reseller_id = reseller_profiles.id
       LEFT JOIN reseller_site_configs ON reseller_site_configs.reseller_id = reseller_profiles.id AND reseller_site_configs.deleted_at IS NULL
      WHERE reseller_profiles.deleted_at IS NULL
      GROUP BY reseller_profiles.id, reseller_profiles.user_id, users.email, users.display_name, domain_counts.active_domains
      ORDER BY paid_orders DESC, orders_total DESC, reseller_profiles.id DESC
      LIMIT 10`,
    [...PAID_STATUSES, startIso, endIso, DOMAIN_STATUS.active],
  );

  const lifecycle = {
    profiles_total: rowInt(profileRow?.profiles_total),
    profiles_pending_review: rowInt(profileRow?.profiles_pending_review),
    profiles_active: rowInt(profileRow?.profiles_active),
    profiles_rejected: rowInt(profileRow?.profiles_rejected),
    profiles_disabled: rowInt(profileRow?.profiles_disabled),
    profiles_settlement_frozen: rowInt(profileRow?.profiles_settlement_frozen),
    domains_total: rowInt(domainRow?.domains_total),
    domains_pending_review: rowInt(domainRow?.domains_pending_review),
    domains_active: rowInt(domainRow?.domains_active),
    domains_disabled: rowInt(domainRow?.domains_disabled),
    domains_pending_verification: rowInt(domainRow?.domains_pending_verification),
    domains_verified: rowInt(domainRow?.domains_verified),
    custom_domains: rowInt(domainRow?.custom_domains),
    subdomains: rowInt(domainRow?.subdomains),
    site_configs_total: rowInt(siteConfigRow?.total),
    active_profiles_without_site_config: rowInt(withoutSiteRow?.total),
  };

  const paidOrders = rowInt(orderRow?.paid_orders);
  const activeResellers = rowInt(orderRow?.active_resellers_with_orders);
  const averageCents = activeResellers > 0 ? roundDiv(BigInt(paidOrders) * 100n, BigInt(activeResellers)) : 0n;
  const orders = {
    orders_total: rowInt(orderRow?.orders_total),
    paid_orders: paidOrders,
    completed_orders: rowInt(orderRow?.completed_orders),
    refunded_orders: rowInt(orderRow?.refunded_orders),
    self_dealing_blocked_orders: rowInt(selfDealingRow?.total),
    active_resellers_with_orders: activeResellers,
    average_paid_orders_per_active_reseller: formatMoney(averageCents),
  };

  const topResellers = topRows.map((row) => {
    const item: Record<string, unknown> = {
      reseller_id: rowInt(row.reseller_id),
      user_id: rowInt(row.user_id),
      orders_total: rowInt(row.orders_total),
      paid_orders: rowInt(row.paid_orders),
      active_domains: rowInt(row.active_domains),
      site_configured: rowInt(row.site_configured_count) > 0,
    };
    const email = rowString(row.email).trim();
    const displayName = rowString(row.display_name).trim();
    if (email) item.email = email;
    if (displayName) item.display_name = displayName;
    const lastOrderAt = rowTime(row.last_order_at);
    if (lastOrderAt) item.last_order_at = lastOrderAt;
    return item;
  });

  const alerts: Array<Record<string, unknown>> = [];
  const addAlert = (type: string, level: string, value: number) => {
    if (value > 0) alerts.push({ type, level, value });
  };
  addAlert('profiles_pending_review', 'warning', lifecycle.profiles_pending_review);
  addAlert('domains_pending_review', 'warning', lifecycle.domains_pending_review);
  addAlert('active_profiles_without_site_config', 'info', lifecycle.active_profiles_without_site_config);
  addAlert('self_dealing_blocked_orders', 'warning', orders.self_dealing_blocked_orders);

  return {
    range: window.range,
    from,
    to,
    timezone: window.timezone,
    lifecycle,
    orders,
    top_resellers: topResellers,
    alerts,
  };
}

// ---------- finance ----------

export async function getOperationsFinance(c: Ctx, input: ReportingQuery): Promise<Record<string, unknown>> {
  const window = resolveWindow(input);
  const { from, to } = windowFromTo(window);
  const startIso = window.startAt.toISOString();
  const endIso = window.endAt.toISOString();

  const periodRows = new Map<string, Record<string, unknown>>();
  const periodTarget = (currencyRaw: string): Record<string, unknown> => {
    let currency = (currencyRaw || '').trim().toUpperCase();
    if (!currency) currency = 'UNKNOWN';
    let row = periodRows.get(currency);
    if (!row) {
      row = {
        currency,
        orders_total: 0,
        paid_orders: 0,
        gmv_paid: '0.00',
        profit_earned: '0.00',
        refund_deducted: '0.00',
        withdraw_paid: '0.00',
      };
      periodRows.set(currency, row);
    }
    return row;
  };

  const paidPlaceholders = PAID_STATUSES.map(() => '?').join(', ');
  const orderRows = await c.db.all(
    `SELECT currency,
            COUNT(1) AS orders_total,
            SUM(CASE WHEN status IN (${paidPlaceholders}) THEN 1 ELSE 0 END) AS paid_orders,
            COALESCE(SUM(CASE WHEN status IN (${paidPlaceholders}) THEN total_amount ELSE 0 END), 0) AS gmv_paid
       FROM orders
      WHERE deleted_at IS NULL AND reseller_id IS NOT NULL AND parent_id IS NULL AND created_at >= ? AND created_at < ?
      GROUP BY currency`,
    [...PAID_STATUSES, ...PAID_STATUSES, startIso, endIso],
  );
  for (const row of orderRows) {
    const target = periodTarget(rowString(row.currency));
    target.orders_total = rowInt(row.orders_total);
    target.paid_orders = rowInt(row.paid_orders);
    target.gmv_paid = formatMoney(parseMoney(row.gmv_paid));
  }

  const ledgerRows = await c.db.all(
    `SELECT currency,
            COALESCE(SUM(CASE WHEN type = ? THEN amount ELSE 0 END), 0) AS profit_earned,
            COALESCE(SUM(CASE WHEN type = ? THEN amount ELSE 0 END), 0) AS refund_deducted
       FROM reseller_ledger_entries
      WHERE created_at >= ? AND created_at < ? AND status <> ? AND deleted_at IS NULL
      GROUP BY currency`,
    [LEDGER_TYPE.orderProfit, LEDGER_TYPE.refundDeduct, startIso, endIso, LEDGER_STATUS.canceled],
  );
  for (const row of ledgerRows) {
    const target = periodTarget(rowString(row.currency));
    target.profit_earned = formatMoney(parseMoney(row.profit_earned));
    const refund = parseMoney(row.refund_deducted);
    target.refund_deducted = formatMoney(refund < 0n ? -refund : refund);
  }

  const withdrawRows = await c.db.all(
    `SELECT currency, COALESCE(SUM(amount), 0) AS withdraw_paid
       FROM reseller_withdraw_requests
      WHERE status = ? AND processed_at IS NOT NULL AND processed_at >= ? AND processed_at < ? AND deleted_at IS NULL
      GROUP BY currency`,
    [WITHDRAW_STATUS.paid, startIso, endIso],
  );
  for (const row of withdrawRows) {
    const target = periodTarget(rowString(row.currency));
    target.withdraw_paid = formatMoney(parseMoney(row.withdraw_paid));
  }

  const currentRows = new Map<string, Record<string, unknown>>();
  const currentTarget = (currencyRaw: string): Record<string, unknown> => {
    let currency = (currencyRaw || '').trim().toUpperCase();
    if (!currency) currency = 'UNKNOWN';
    let row = currentRows.get(currency);
    if (!row) {
      row = {
        currency,
        available_balance: '0.00',
        locked_balance: '0.00',
        negative_balance: '0.00',
        pending_withdraw_count: 0,
        pending_withdraw_amount: '0.00',
        negative_balance_accounts: 0,
        frozen_balance_accounts: 0,
      };
      currentRows.set(currency, row);
    }
    return row;
  };

  const balanceRows = await c.db.all(
    `SELECT currency,
            COALESCE(SUM(available_amount_cache), 0) AS available_balance,
            COALESCE(SUM(locked_amount_cache), 0) AS locked_balance,
            COALESCE(SUM(negative_amount_cache), 0) AS negative_balance,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS negative_balance_accounts,
            SUM(CASE WHEN status = ? THEN 1 ELSE 0 END) AS frozen_balance_accounts
       FROM reseller_balance_accounts WHERE deleted_at IS NULL GROUP BY currency`,
    [BALANCE_STATUS.negativeBalance, BALANCE_STATUS.frozenReview],
  );
  for (const row of balanceRows) {
    const target = currentTarget(rowString(row.currency));
    target.available_balance = formatMoney(parseMoney(row.available_balance));
    target.locked_balance = formatMoney(parseMoney(row.locked_balance));
    target.negative_balance = formatMoney(parseMoney(row.negative_balance));
    target.negative_balance_accounts = rowInt(row.negative_balance_accounts);
    target.frozen_balance_accounts = rowInt(row.frozen_balance_accounts);
  }

  const pendingRows = await c.db.all(
    `SELECT currency, COUNT(1) AS pending_withdraw_count, COALESCE(SUM(amount), 0) AS pending_withdraw_amount
       FROM reseller_withdraw_requests WHERE status = ? AND deleted_at IS NULL GROUP BY currency`,
    [WITHDRAW_STATUS.pending],
  );
  for (const row of pendingRows) {
    const target = currentTarget(rowString(row.currency));
    target.pending_withdraw_count = rowInt(row.pending_withdraw_count);
    target.pending_withdraw_amount = formatMoney(parseMoney(row.pending_withdraw_amount));
  }

  const sortByCurrency = (rows: Map<string, Record<string, unknown>>) =>
    Array.from(rows.keys())
      .sort()
      .map((key) => rows.get(key)!);

  return {
    range: window.range,
    from,
    to,
    timezone: window.timezone,
    period_currency_rows: sortByCurrency(periodRows),
    current_currency_rows: sortByCurrency(currentRows),
  };
}
