import { rowBool, rowInt, rowIntOrNull, rowJson, rowString, rowTime } from '../../core/db';
import { formatMoney, parseMoney } from '../../core/money';
import { resellerConfig, type ResellerConfig } from '../../core/runtime';

export const PROFILE_STATUS = {
  pendingReview: 'pending_review',
  active: 'active',
  rejected: 'rejected',
  disabled: 'disabled',
} as const;

export const SETTLEMENT_STATUS = {
  normal: 'normal',
  frozen: 'frozen',
} as const;

export const DOMAIN_TYPE = {
  subdomain: 'subdomain',
  custom: 'custom',
} as const;

export const DOMAIN_VERIFICATION = {
  pending: 'pending',
  verified: 'verified',
  failed: 'failed',
} as const;

export const DOMAIN_STATUS = {
  pendingReview: 'pending_review',
  active: 'active',
  disabled: 'disabled',
} as const;

export const PRICING_MODE = {
  inherit: 'inherit',
  markupPercent: 'markup_percent',
  fixedMarkup: 'fixed_markup',
  fixedPrice: 'fixed_price',
} as const;

export const LEDGER_TYPE = {
  orderProfit: 'order_profit',
  refundDeduct: 'refund_deduct',
  manualAdjust: 'manual_adjust',
  withdrawLock: 'withdraw_lock',
  withdrawPaid: 'withdraw_paid',
} as const;

export const LEDGER_STATUS = {
  pendingConfirm: 'pending_confirm',
  available: 'available',
  locked: 'locked',
  withdrawn: 'withdrawn',
  canceled: 'canceled',
} as const;

export const WITHDRAW_STATUS = {
  pending: 'pending',
  rejected: 'rejected',
  paid: 'paid',
} as const;

export const BALANCE_STATUS = {
  normal: 'normal',
  negativeBalance: 'negative_balance',
  frozenReview: 'frozen_review',
  disabled: 'disabled',
} as const;

export const PROFIT_STATUS = {
  credited: 'credited',
  pending: 'pending',
  unavailable: 'unavailable',
} as const;

export const WITHDRAW_DISABLED_REASON = {
  profileInactive: 'profile_inactive',
  settlementUnavailable: 'settlement_unavailable',
} as const;

export const RULE_SOURCE = {
  sku: 'sku',
  product: 'product',
  profile: 'profile',
  inherit: 'inherit',
} as const;

export type ResellerErrorCode =
  | 'not_opened'
  | 'profile_inactive'
  | 'apply_disabled'
  | 'profile_status_invalid'
  | 'domain_invalid'
  | 'domain_conflict'
  | 'domain_status_invalid'
  | 'subdomain_base_missing'
  | 'domain_main_host_not_allowed'
  | 'site_config_invalid'
  | 'site_config_field_invalid'
  | 'price_below_base'
  | 'default_markup_invalid'
  | 'markup_exceeded'
  | 'pricing_mode_invalid'
  | 'settlement_unavailable'
  | 'withdraw_amount_invalid'
  | 'withdraw_insufficient'
  | 'withdraw_currency_unavailable'
  | 'withdraw_status_invalid'
  | 'withdraw_fee_invalid'
  | 'balance_account_frozen'
  | 'order_not_found'
  | 'accounting_unavailable'
  | 'ledger_invalid_snapshot'
  | 'not_found'
  | 'product_sku_invalid';

export class ResellerError extends Error {
  constructor(
    public readonly code: ResellerErrorCode,
    public readonly field?: string,
  ) {
    super(`reseller error: ${code}`);
    this.name = 'ResellerError';
  }
}

export function isResellerError(err: unknown, code?: ResellerErrorCode): err is ResellerError {
  return err instanceof ResellerError && (code === undefined || err.code === code);
}

// ---------- decimal helpers (BigInt cents, half away from zero) ----------

export function roundDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error('division by zero');
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = n / d;
  const r = n % d;
  const rounded = r * 2n >= d ? q + 1n : q;
  return negative ? -rounded : rounded;
}

export function moneyCents(value: unknown): bigint {
  return parseMoney(value);
}

export function centsStr(cents: bigint): string {
  return formatMoney(cents);
}

/** base * (100 + percent) / 100, rounded to 2 decimals. percent is in hundredths (e.g. 12.50 -> 1250n). */
export function applyMarkupPercent(baseCents: bigint, percentCents: bigint): bigint {
  return roundDiv(baseCents * (10000n + percentCents), 10000n);
}

export function mulDivRound(a: bigint, b: bigint, d: bigint): bigint {
  return roundDiv(a * b, d);
}

export function absBig(value: bigint): bigint {
  return value < 0n ? -value : value;
}

export function formatRatio8(numerator: bigint, denominator: bigint): string {
  if (denominator === 0n) return '0.00000000';
  const scaled = roundDiv(numerator * 100000000n, denominator);
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const intPart = abs / 100000000n;
  const frac = (abs % 100000000n).toString().padStart(8, '0');
  return `${negative ? '-' : ''}${intPart}.${frac}`;
}

export function parseDecimalString(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  return parseMoney(s);
}

// ---------- config ----------

export function resellerCfg(env: Record<string, unknown>): ResellerConfig {
  return resellerConfig(env);
}

export function normalizeHost(raw: string): string {
  let host = String(raw ?? '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
    if (m) host = m[1];
  } else if (host.includes(':') && host.split(':').length === 2) {
    host = host.split(':')[0];
  }
  host = host.replace(/\.+$/, '');
  host = host.replace(/^\[+|\]+$/g, '');
  return host;
}

// ---------- row types ----------

export interface ResellerUserRef {
  id: number;
  email: string;
  display_name: string;
}

export interface ResellerProfileRow {
  id: number;
  user_id: number;
  status: string;
  apply_reason: string;
  reject_reason: string;
  default_markup_percent: string;
  max_markup_percent: string;
  settlement_status: string;
  reviewed_by: number | null;
  reviewed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  user?: ResellerUserRef | null;
}

export interface ResellerDomainRow {
  id: number;
  reseller_id: number;
  domain: string;
  type: string;
  verification_token: string;
  verification_status: string;
  status: string;
  is_primary: boolean;
  verified_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface ResellerSiteConfigRow {
  id: number;
  reseller_id: number;
  site_name: string;
  logo: string;
  favicon: string;
  announcement_json: Record<string, unknown> | null;
  support_json: Record<string, unknown> | null;
  seo_json: Record<string, unknown> | null;
  footer_links_json: Record<string, unknown> | null;
  nav_config_json: Record<string, unknown> | null;
  theme_json: Record<string, unknown> | null;
  created_at: string | null;
  updated_at: string | null;
  profile?: ResellerProfileRow | null;
}

export interface ResellerProductSettingRow {
  id: number;
  reseller_id: number;
  product_id: number;
  sku_id: number;
  is_listed: boolean;
  pricing_mode: string;
  markup_percent: string;
  fixed_markup_amount: string;
  fixed_price_amount: string;
  sort_order: number;
  created_at: string | null;
  updated_at: string | null;
}

export interface ResellerLedgerEntryRow {
  id: number;
  reseller_id: number;
  order_id: number | null;
  type: string;
  amount: string;
  currency: string;
  idempotency_key: string;
  metadata_json: Record<string, unknown> | null;
  status: string;
  available_at: string | null;
  withdraw_request_id: number | null;
  remark: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface ResellerWithdrawRequestRow {
  id: number;
  reseller_id: number;
  amount: string;
  fee_amount: string;
  currency: string;
  channel: string;
  account: string;
  status: string;
  reject_reason: string;
  processed_by: number | null;
  processed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface ResellerBalanceAccountRow {
  id: number;
  reseller_id: number;
  currency: string;
  status: string;
  available_amount_cache: string;
  locked_amount_cache: string;
  negative_amount_cache: string;
  last_ledger_entry_id: number;
  risk_note: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface ResellerOrderSnapshotRow {
  id: number;
  order_id: number;
  reseller_id: number;
  domain: string;
  currency: string;
  reseller_user_id: number;
  buyer_user_id: number;
  base_amount: string;
  reseller_amount: string;
  profit_amount: string;
  profit_eligible: boolean;
  profit_block_reason: string;
  pricing_snapshot_json: Record<string, unknown> | null;
  risk_snapshot_json: Record<string, unknown> | null;
  created_at: string | null;
  updated_at: string | null;
}

// ---------- row mappers ----------

export function toProfile(row: Record<string, unknown>): ResellerProfileRow {
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    status: rowString(row.status) || PROFILE_STATUS.pendingReview,
    apply_reason: rowString(row.apply_reason),
    reject_reason: rowString(row.reject_reason),
    default_markup_percent: formatMoney(parseMoney(row.default_markup_percent)),
    max_markup_percent: formatMoney(parseMoney(row.max_markup_percent)),
    settlement_status: rowString(row.settlement_status) || SETTLEMENT_STATUS.normal,
    reviewed_by: rowIntOrNull(row.reviewed_by),
    reviewed_at: rowTime(row.reviewed_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function toDomain(row: Record<string, unknown>): ResellerDomainRow {
  return {
    id: rowInt(row.id),
    reseller_id: rowInt(row.reseller_id),
    domain: rowString(row.domain),
    type: rowString(row.type),
    verification_token: rowString(row.verification_token),
    verification_status: rowString(row.verification_status) || DOMAIN_VERIFICATION.pending,
    status: rowString(row.status) || DOMAIN_STATUS.pendingReview,
    is_primary: rowBool(row.is_primary),
    verified_at: rowTime(row.verified_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function toSiteConfig(row: Record<string, unknown>): ResellerSiteConfigRow {
  return {
    id: rowInt(row.id),
    reseller_id: rowInt(row.reseller_id),
    site_name: rowString(row.site_name),
    logo: rowString(row.logo),
    favicon: rowString(row.favicon),
    announcement_json: rowJson<Record<string, unknown> | null>(row.announcement_json, null),
    support_json: rowJson<Record<string, unknown> | null>(row.support_json, null),
    seo_json: rowJson<Record<string, unknown> | null>(row.seo_json, null),
    footer_links_json: rowJson<Record<string, unknown> | null>(row.footer_links_json, null),
    nav_config_json: rowJson<Record<string, unknown> | null>(row.nav_config_json, null),
    theme_json: rowJson<Record<string, unknown> | null>(row.theme_json, null),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function toProductSetting(row: Record<string, unknown>): ResellerProductSettingRow {
  return {
    id: rowInt(row.id),
    reseller_id: rowInt(row.reseller_id),
    product_id: rowInt(row.product_id),
    sku_id: rowInt(row.sku_id),
    is_listed: rowBool(row.is_listed),
    pricing_mode: rowString(row.pricing_mode) || PRICING_MODE.inherit,
    markup_percent: formatMoney(parseMoney(row.markup_percent)),
    fixed_markup_amount: formatMoney(parseMoney(row.fixed_markup_amount)),
    fixed_price_amount: formatMoney(parseMoney(row.fixed_price_amount)),
    sort_order: rowInt(row.sort_order),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function toLedgerEntry(row: Record<string, unknown>): ResellerLedgerEntryRow {
  return {
    id: rowInt(row.id),
    reseller_id: rowInt(row.reseller_id),
    order_id: rowIntOrNull(row.order_id),
    type: rowString(row.type),
    amount: formatMoney(parseMoney(row.amount)),
    currency: rowString(row.currency),
    idempotency_key: rowString(row.idempotency_key),
    metadata_json: rowJson<Record<string, unknown> | null>(row.metadata_json, null),
    status: rowString(row.status),
    available_at: rowTime(row.available_at),
    withdraw_request_id: rowIntOrNull(row.withdraw_request_id),
    remark: rowString(row.remark),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function toWithdrawRequest(row: Record<string, unknown>): ResellerWithdrawRequestRow {
  return {
    id: rowInt(row.id),
    reseller_id: rowInt(row.reseller_id),
    amount: formatMoney(parseMoney(row.amount)),
    fee_amount: formatMoney(parseMoney(row.fee_amount)),
    currency: rowString(row.currency),
    channel: rowString(row.channel),
    account: rowString(row.account),
    status: rowString(row.status),
    reject_reason: rowString(row.reject_reason),
    processed_by: rowIntOrNull(row.processed_by),
    processed_at: rowTime(row.processed_at),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function toBalanceAccount(row: Record<string, unknown>): ResellerBalanceAccountRow {
  return {
    id: rowInt(row.id),
    reseller_id: rowInt(row.reseller_id),
    currency: rowString(row.currency),
    status: rowString(row.status) || BALANCE_STATUS.normal,
    available_amount_cache: formatMoney(parseMoney(row.available_amount_cache)),
    locked_amount_cache: formatMoney(parseMoney(row.locked_amount_cache)),
    negative_amount_cache: formatMoney(parseMoney(row.negative_amount_cache)),
    last_ledger_entry_id: rowInt(row.last_ledger_entry_id),
    risk_note: rowString(row.risk_note),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

export function toOrderSnapshot(row: Record<string, unknown>): ResellerOrderSnapshotRow {
  return {
    id: rowInt(row.id),
    order_id: rowInt(row.order_id),
    reseller_id: rowInt(row.reseller_id),
    domain: rowString(row.domain),
    currency: rowString(row.currency),
    reseller_user_id: rowInt(row.reseller_user_id),
    buyer_user_id: rowInt(row.buyer_user_id),
    base_amount: formatMoney(parseMoney(row.base_amount)),
    reseller_amount: formatMoney(parseMoney(row.reseller_amount)),
    profit_amount: formatMoney(parseMoney(row.profit_amount)),
    profit_eligible: rowBool(row.profit_eligible),
    profit_block_reason: rowString(row.profit_block_reason),
    pricing_snapshot_json: rowJson<Record<string, unknown> | null>(row.pricing_snapshot_json, null),
    risk_snapshot_json: rowJson<Record<string, unknown> | null>(row.risk_snapshot_json, null),
    created_at: rowTime(row.created_at),
    updated_at: rowTime(row.updated_at),
  };
}

// ---------- presenters ----------

export function profileSummaryResp(p: ResellerProfileRow): Record<string, unknown> {
  return { id: p.id, status: p.status, settlement_status: p.settlement_status, created_at: p.created_at };
}

export function managementProfileResp(p: ResellerProfileRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: p.id,
    status: p.status,
    default_markup_percent: p.default_markup_percent,
    max_markup_percent: p.max_markup_percent,
    settlement_status: p.settlement_status,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
  if (p.apply_reason) out.apply_reason = p.apply_reason;
  if (p.reject_reason) out.reject_reason = p.reject_reason;
  if (p.reviewed_at) out.reviewed_at = p.reviewed_at;
  return out;
}

export function domainResp(d: ResellerDomainRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: d.id,
    domain: d.domain,
    type: d.type,
    verification_status: d.verification_status,
    status: d.status,
    is_primary: d.is_primary,
    created_at: d.created_at,
    updated_at: d.updated_at,
  };
  if (d.verification_token) out.verification_token = d.verification_token;
  if (d.verified_at) out.verified_at = d.verified_at;
  return out;
}

export function managementSnapshotResp(
  profile: ResellerProfileRow | null,
  domains: ResellerDomainRow[],
  canApply: boolean,
): Record<string, unknown> {
  if (!profile) return { opened: false, can_apply: canApply, domains: [] };
  return {
    opened: true,
    can_apply: canApply,
    profile: managementProfileResp(profile),
    domains: domains.map(domainResp),
  };
}

function footerLinksFromEnvelope(raw: Record<string, unknown> | null): unknown[] {
  if (!raw) return [];
  const items = raw.items;
  return Array.isArray(items) ? items : [];
}

export function siteConfigResp(row: ResellerSiteConfigRow): Record<string, unknown> {
  return {
    id: row.id,
    site_name: row.site_name,
    logo: row.logo,
    favicon: row.favicon,
    announcement: row.announcement_json,
    support: row.support_json,
    seo: row.seo_json,
    footer_links: footerLinksFromEnvelope(row.footer_links_json),
    nav_config: row.nav_config_json,
    updated_at: row.updated_at,
  };
}

export function siteConfigSnapshotResp(
  profile: ResellerProfileRow | null,
  row: ResellerSiteConfigRow | null,
  canEdit: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = { opened: !!profile, can_edit: canEdit };
  if (row) out.config = siteConfigResp(row);
  return out;
}

export function adminSiteConfigResp(row: ResellerSiteConfigRow | null): Record<string, unknown> {
  if (!row) {
    return {
      id: 0,
      reseller_id: 0,
      site_name: '',
      logo: '',
      favicon: '',
      announcement: null,
      support: null,
      seo: null,
      footer_links: [],
      nav_config: null,
      created_at: null,
      updated_at: null,
    };
  }
  const out: Record<string, unknown> = {
    id: row.id,
    reseller_id: row.reseller_id,
    site_name: row.site_name,
    logo: row.logo,
    favicon: row.favicon,
    announcement: row.announcement_json,
    support: row.support_json,
    seo: row.seo_json,
    footer_links: footerLinksFromEnvelope(row.footer_links_json),
    nav_config: row.nav_config_json,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (row.profile) {
    const profile: Record<string, unknown> = {
      id: row.profile.id,
      user_id: row.profile.user_id,
      status: row.profile.status,
      settlement_status: row.profile.settlement_status,
    };
    if (row.profile.user) {
      profile.user = {
        id: row.profile.user.id,
        email: row.profile.user.email,
        display_name: row.profile.user.display_name,
      };
    }
    out.profile = profile;
  }
  return out;
}

export function balanceResp(b: ResellerBalanceAccountRow): Record<string, unknown> {
  return {
    id: b.id,
    currency: b.currency,
    status: b.status,
    available_amount: b.available_amount_cache,
    locked_amount: b.locked_amount_cache,
    negative_amount: b.negative_amount_cache,
    updated_at: b.updated_at,
  };
}

export function ledgerResp(l: ResellerLedgerEntryRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: l.id,
    type: l.type,
    amount: l.amount,
    currency: l.currency,
    status: l.status,
    created_at: l.created_at,
  };
  if (l.order_id !== null) out.order_id = l.order_id;
  if (l.available_at) out.available_at = l.available_at;
  if (l.withdraw_request_id !== null) out.withdraw_request_id = l.withdraw_request_id;
  return out;
}

export function withdrawResp(w: ResellerWithdrawRequestRow): Record<string, unknown> {
  const actual = parseMoney(w.amount) - parseMoney(w.fee_amount);
  const out: Record<string, unknown> = {
    id: w.id,
    amount: w.amount,
    fee_amount: w.fee_amount,
    actual_amount: formatMoney(actual),
    currency: w.currency,
    channel: w.channel,
    account: w.account,
    status: w.status,
    created_at: w.created_at,
  };
  if (w.reject_reason) out.reject_reason = w.reject_reason;
  if (w.processed_at) out.processed_at = w.processed_at;
  return out;
}

export function dashboardResp(
  opened: boolean,
  profile: ResellerProfileRow | null,
  balances: ResellerBalanceAccountRow[],
  withdrawEnabled: boolean,
  withdrawDisabledReason: string,
): Record<string, unknown> {
  if (!opened) return { opened: false };
  const out: Record<string, unknown> = {
    opened: true,
    withdraw_enabled: withdrawEnabled,
  };
  if (profile) out.profile = profileSummaryResp(profile);
  if (balances.length) out.balances = balances.map(balanceResp);
  if (withdrawDisabledReason) out.withdraw_disabled_reason = withdrawDisabledReason;
  return out;
}

export function adminProfileResp(p: ResellerProfileRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: p.id,
    user_id: p.user_id,
    status: p.status,
    default_markup_percent: p.default_markup_percent,
    max_markup_percent: p.max_markup_percent,
    settlement_status: p.settlement_status,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
  if (p.apply_reason) out.apply_reason = p.apply_reason;
  if (p.reject_reason) out.reject_reason = p.reject_reason;
  if (p.reviewed_by !== null) out.reviewed_by = p.reviewed_by;
  if (p.reviewed_at) out.reviewed_at = p.reviewed_at;
  if (p.user) out.user = { id: p.user.id, email: p.user.email, display_name: p.user.display_name };
  return out;
}

export function productSettingResp(
  setting: ResellerProductSettingRow,
  effectivePrice?: string,
  ruleSource?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: setting.id,
    product_id: setting.product_id,
    sku_id: setting.sku_id,
    is_listed: setting.is_listed,
    pricing_mode: setting.pricing_mode,
    markup_percent: setting.markup_percent,
    fixed_markup_amount: setting.fixed_markup_amount,
    fixed_price_amount: setting.fixed_price_amount,
    sort_order: setting.sort_order,
  };
  if (effectivePrice) out.effective_price_amount = effectivePrice;
  if (ruleSource) out.rule_source = ruleSource;
  if (setting.updated_at) out.updated_at = setting.updated_at;
  return out;
}

export function adminProductSettingResp(row: ResellerProductSettingRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: row.id,
    reseller_id: row.reseller_id,
    product_id: row.product_id,
    sku_id: row.sku_id,
    is_listed: row.is_listed,
    pricing_mode: row.pricing_mode,
    markup_percent: row.markup_percent,
    fixed_markup_amount: row.fixed_markup_amount,
    fixed_price_amount: row.fixed_price_amount,
    sort_order: row.sort_order,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  return out;
}

export function orderResp(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    order_no: item.order_no,
    status: item.status,
    currency: item.currency,
    total_amount: item.total_amount,
    base_amount: item.base_amount,
    profit_amount: item.profit_amount,
    profit_status: item.profit_status,
    domain: item.domain,
    buyer_label: item.buyer_label,
    items_count: item.items_count,
    created_at: item.created_at,
  };
  if (item.paid_at) out.paid_at = item.paid_at;
  return out;
}

export function orderDetailResp(detail: Record<string, unknown>): Record<string, unknown> {
  const out = orderResp(detail);
  const items = Array.isArray(detail.items) ? detail.items : [];
  out.items = items.map((raw) => {
    const item = raw as Record<string, unknown>;
    const entry: Record<string, unknown> = {
      title: item.title,
      sku_snapshot: item.sku_snapshot,
      quantity: item.quantity,
      unit_price: item.unit_price,
      total_price: item.total_price,
    };
    if (item.base_unit_amount) entry.base_unit_amount = item.base_unit_amount;
    if (item.reseller_unit_amount) entry.reseller_unit_amount = item.reseller_unit_amount;
    if (item.base_total_amount) entry.base_total_amount = item.base_total_amount;
    if (item.reseller_total_amount) entry.reseller_total_amount = item.reseller_total_amount;
    if (item.profit_amount) entry.profit_amount = item.profit_amount;
    return entry;
  });
  return out;
}

export function orderStatsResp(stats: { total: number; byStatus: Record<string, number>; byCurrency: Record<string, number> }): Record<string, unknown> {
  return { total: stats.total, by_status: stats.byStatus, by_currency: stats.byCurrency };
}

// ---------- admin domain-shaped presenters (with preloads) ----------

export function profileRefResp(profile: ResellerProfileRow | null): Record<string, unknown> | null {
  if (!profile) return null;
  const out: Record<string, unknown> = {
    id: profile.id,
    user_id: profile.user_id,
    status: profile.status,
    settlement_status: profile.settlement_status,
  };
  if (profile.user) out.user = { id: profile.user.id, email: profile.user.email, display_name: profile.user.display_name };
  return out;
}

export function adminDomainResp(d: ResellerDomainRow, profile: ResellerProfileRow | null): Record<string, unknown> {
  const out = domainResp(d);
  out.reseller_id = d.reseller_id;
  const ref = profileRefResp(profile);
  if (ref) out.profile = ref;
  return out;
}

export function adminLedgerResp(
  l: ResellerLedgerEntryRow,
  profile: ResellerProfileRow | null,
  order: Record<string, unknown> | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: l.id,
    reseller_id: l.reseller_id,
    type: l.type,
    amount: l.amount,
    currency: l.currency,
    idempotency_key: l.idempotency_key,
    metadata_json: l.metadata_json,
    status: l.status,
    created_at: l.created_at,
    updated_at: l.updated_at,
  };
  if (l.order_id !== null) out.order_id = l.order_id;
  if (l.available_at) out.available_at = l.available_at;
  if (l.withdraw_request_id !== null) out.withdraw_request_id = l.withdraw_request_id;
  if (l.remark) out.remark = l.remark;
  const ref = profileRefResp(profile);
  if (ref) out.profile = ref;
  if (order) out.order = order;
  return out;
}

export function adminBalanceResp(b: ResellerBalanceAccountRow, profile: ResellerProfileRow | null): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: b.id,
    reseller_id: b.reseller_id,
    currency: b.currency,
    status: b.status,
    available_amount_cache: b.available_amount_cache,
    locked_amount_cache: b.locked_amount_cache,
    negative_amount_cache: b.negative_amount_cache,
    last_ledger_entry_id: b.last_ledger_entry_id,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
  if (b.risk_note) out.risk_note = b.risk_note;
  const ref = profileRefResp(profile);
  if (ref) out.profile = ref;
  return out;
}

export function adminWithdrawResp(
  w: ResellerWithdrawRequestRow,
  profile: ResellerProfileRow | null,
  processor: { id: number; username: string } | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: w.id,
    reseller_id: w.reseller_id,
    amount: w.amount,
    fee_amount: w.fee_amount,
    currency: w.currency,
    channel: w.channel,
    account: w.account,
    status: w.status,
    created_at: w.created_at,
    updated_at: w.updated_at,
  };
  if (w.reject_reason) out.reject_reason = w.reject_reason;
  if (w.processed_by !== null) out.processed_by = w.processed_by;
  if (w.processed_at) out.processed_at = w.processed_at;
  const ref = profileRefResp(profile);
  if (ref) out.profile = ref;
  if (processor) out.processor = { id: processor.id, username: processor.username };
  return out;
}
