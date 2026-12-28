import { requireAdmin, requireAdminRbac, requireUser } from '../../core/auth';
import { rowInt } from '../../core/db';
import {
  ApiError,
  badRequest,
  buildPagination,
  ok,
  okPage,
  pageParams,
  q,
  readJson,
  type Ctx,
  type Router,
} from '../../core/http';
import { storeUploadedFile } from '../upload/routes';
import { recordAuthzAudit } from '../admin/authz';
import { requireMainTenant } from './tenant';
import {
  adminDomainResp,
  adminProfileResp,
  adminSiteConfigResp,
  balanceResp,
  dashboardResp,
  domainResp,
  ledgerResp,
  managementProfileResp,
  managementSnapshotResp,
  orderDetailResp,
  orderResp,
  orderStatsResp,
  parseDecimalString,
  ResellerError,
  siteConfigResp,
  siteConfigSnapshotResp,
  toBalanceAccount,
  toLedgerEntry,
  toWithdrawRequest,
  withdrawResp,
  type ResellerErrorCode,
  type ResellerProfileRow,
  type ResellerSiteConfigRow,
} from './common';
import {
  approveDomain,
  approveProfile,
  assignSystemSubdomain,
  disableDomain,
  disableProfile,
  getProfileByID,
  getProfileByUserID,
  getSiteConfigByResellerID,
  getUserManagementSnapshot,
  getUserSiteConfig,
  listDomains,
  listDomainsByResellerID,
  listProfiles,
  listSiteConfigs,
  rejectProfile,
  resetAdminSiteConfig,
  restoreProfile,
  setPrimaryDomain,
  submitUserCustomDomain,
  updateAdminSiteConfig,
  updateProfileOperationalConfig,
  updateUserDefaultMarkup,
  updateUserSiteConfig,
  applyUserReseller,
  type ResellerSiteConfigInput,
} from './management';
import {
  getAdminProductSetting,
  getUserProductSetting,
  listAdminProductSettings,
  listUserProductSettings,
  parseProductSettingsBody,
  previewAdminProductSettings,
  previewUserProductSettings,
  resetAdminProductSetting,
  resetUserProductSetting,
  saveAdminProductSettings,
  saveUserProductSettings,
  summarizeAdminSettings,
} from './productsettings';
import {
  applyUserWithdraw,
  getUserFinanceDashboard,
  listAdminBalanceAccounts,
  listAdminLedgerEntries,
  listAdminWithdrawRequests,
  listUserBalanceAccounts,
  listUserLedgerEntries,
  listUserWithdrawRequests,
  reviewWithdraw,
} from './finance';
import { getUserOrderDetail, listAdminOrders, listUserOrders, statsUserOrders, type OrderListInput } from './orders';
import { getOperationsFinance, getOperationsOverview, type ReportingQuery } from './operations';
import { ReportingRangeError } from '../../core/reporting';

// ---------- helpers ----------

function parseId(raw: unknown): number {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n)) return 0;
  const id = Math.trunc(n);
  return id > 0 ? id : 0;
}

function parseOptionalTime(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (!RFC3339_RE.test(v)) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function parseRfc3339Strict(raw: string): string {
  const v = raw.trim();
  if (!RFC3339_RE.test(v)) throw badRequest('error.bad_request');
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest('error.bad_request');
  return d.toISOString();
}

function parseOrderTimeQuery(raw: string, endOfDay: boolean): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (RFC3339_RE.test(value)) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) throw badRequest('error.bad_request');
    return d.toISOString();
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) throw badRequest('error.bad_request');
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (Number.isNaN(d.getTime()) || d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    throw badRequest('error.bad_request');
  }
  if (endOfDay) d.setTime(d.getTime() + 24 * 3600 * 1000 - 1);
  return d.toISOString();
}

function parseGoBool(raw: string): boolean {
  const v = raw.trim();
  if (!v) return false;
  if (v === '1' || v === 't' || v === 'T' || v === 'true' || v === 'TRUE' || v === 'True') return true;
  if (v === '0' || v === 'f' || v === 'F' || v === 'false' || v === 'FALSE' || v === 'False') return false;
  throw badRequest('error.bad_request');
}

function parseReportingQuery(c: Ctx): ReportingQuery {
  const fromRaw = q(c, 'from').trim();
  const toRaw = q(c, 'to').trim();
  const from = fromRaw ? parseRfc3339Strict(fromRaw) : null;
  const to = toRaw ? parseRfc3339Strict(toRaw) : null;
  const forceRefresh = parseGoBool(q(c, 'force_refresh'));
  const rangeRaw = q(c, 'range').trim();
  return {
    range: rangeRaw || '7d',
    from,
    to,
    timezone: q(c, 'tz').trim(),
    forceRefresh,
  };
}

function parseOptionalDecimalBody(raw: unknown): bigint {
  const value = String(raw ?? '').trim();
  if (!value) return 0n;
  const parsed = parseDecimalString(value);
  if (parsed === null) throw badRequest('error.bad_request');
  return parsed;
}

function siteConfigFieldErrorKey(field?: string): string {
  switch (field) {
    case 'support_telegram':
      return 'error.reseller_support_telegram_invalid';
    case 'support_whatsapp':
      return 'error.reseller_support_whatsapp_invalid';
    case 'support_email':
      return 'error.reseller_support_email_invalid';
    case 'support_url':
      return 'error.reseller_support_url_invalid';
    case 'image':
      return 'error.reseller_image_invalid';
    case 'link':
      return 'error.reseller_link_invalid';
    default:
      return 'error.bad_request';
  }
}

type ErrorRule = [number, string];

const ADMIN_MANAGEMENT_RULES: Partial<Record<ResellerErrorCode, ErrorRule>> = {
  not_found: [404, 'error.bad_request'],
  profile_status_invalid: [400, 'error.bad_request'],
  domain_status_invalid: [400, 'error.bad_request'],
  domain_invalid: [400, 'error.bad_request'],
  site_config_invalid: [400, 'error.bad_request'],
  domain_main_host_not_allowed: [400, 'error.bad_request'],
  domain_conflict: [400, 'error.bad_request'],
  subdomain_base_missing: [400, 'error.reseller_subdomain_base_missing'],
};

const ADMIN_PRODUCT_SETTING_RULES: Partial<Record<ResellerErrorCode, ErrorRule>> = {
  not_found: [404, 'error.not_found'],
  profile_inactive: [400, 'error.bad_request'],
  product_sku_invalid: [400, 'error.order_item_invalid'],
  price_below_base: [400, 'error.reseller_price_invalid'],
  pricing_mode_invalid: [400, 'error.reseller_price_invalid'],
  markup_exceeded: [400, 'error.reseller_markup_exceeded'],
};

const ADMIN_WITHDRAW_RULES: Partial<Record<ResellerErrorCode, ErrorRule>> = {
  not_found: [404, 'error.bad_request'],
  withdraw_status_invalid: [400, 'error.bad_request'],
  withdraw_fee_invalid: [400, 'error.reseller_withdraw_fee_invalid'],
};

const USER_MANAGEMENT_RULES: Partial<Record<ResellerErrorCode, ErrorRule>> = {
  not_opened: [400, 'error.bad_request'],
  apply_disabled: [403, 'error.forbidden'],
  profile_inactive: [400, 'error.forbidden'],
  default_markup_invalid: [400, 'error.reseller_default_markup_invalid'],
  markup_exceeded: [400, 'error.reseller_markup_exceeded'],
  domain_invalid: [400, 'error.reseller_domain_invalid'],
  domain_main_host_not_allowed: [400, 'error.reseller_domain_main_host_not_allowed'],
  domain_conflict: [400, 'error.reseller_domain_conflict'],
  site_config_invalid: [400, 'error.reseller_site_config_invalid'],
};

const USER_PRODUCT_SETTING_RULES: Partial<Record<ResellerErrorCode, ErrorRule>> = {
  not_opened: [400, 'error.bad_request'],
  profile_inactive: [400, 'error.forbidden'],
  product_sku_invalid: [400, 'error.order_item_invalid'],
  price_below_base: [400, 'error.reseller_price_invalid'],
  markup_exceeded: [400, 'error.reseller_markup_exceeded'],
  pricing_mode_invalid: [400, 'error.reseller_price_invalid'],
  not_found: [404, 'error.not_found'],
};

const USER_FINANCE_RULES: Partial<Record<ResellerErrorCode, ErrorRule>> = {
  not_opened: [400, 'error.bad_request'],
  profile_inactive: [400, 'error.reseller_profile_inactive'],
  settlement_unavailable: [400, 'error.reseller_settlement_unavailable'],
  withdraw_amount_invalid: [400, 'error.reseller_withdraw_amount_invalid'],
  withdraw_currency_unavailable: [400, 'error.reseller_withdraw_currency_unavailable'],
  withdraw_insufficient: [400, 'error.reseller_withdraw_insufficient'],
  balance_account_frozen: [400, 'error.reseller_balance_frozen'],
};

const USER_ORDER_RULES: Partial<Record<ResellerErrorCode, ErrorRule>> = {
  not_opened: [400, 'error.bad_request'],
  profile_inactive: [400, 'error.forbidden'],
  order_not_found: [404, 'error.order_not_found'],
};

function toApiError(err: unknown, rules: Partial<Record<ResellerErrorCode, ErrorRule>>, fallbackKey: string): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof ReportingRangeError) return new ApiError(400, 'error.bad_request');
  if (err instanceof ResellerError) {
    if (err.code === 'site_config_field_invalid') {
      return new ApiError(400, siteConfigFieldErrorKey(err.field));
    }
    const rule = rules[err.code];
    if (rule) return new ApiError(rule[0], rule[1]);
  }
  console.error('[reseller] unexpected error', err);
  return new ApiError(500, fallbackKey);
}

async function runWithErrors<T>(
  fn: () => Promise<T>,
  rules: Partial<Record<ResellerErrorCode, ErrorRule>>,
  fallbackKey: string,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toApiError(err, rules, fallbackKey);
  }
}

function siteConfigInputFromBody(body: Record<string, unknown>): ResellerSiteConfigInput {
  return {
    site_name: body.site_name,
    logo: body.logo,
    favicon: body.favicon,
    announcement: body.announcement,
    support: body.support,
    seo: body.seo,
    footer_links: body.footer_links,
    nav_config: body.nav_config,
  };
}

function orderListInputFromQuery(c: Ctx, page: number, pageSize: number): OrderListInput {
  return {
    page,
    pageSize,
    status: q(c, 'status').trim(),
    orderNo: q(c, 'order_no').trim(),
    createdFrom: parseOrderTimeQuery(q(c, 'created_from'), false),
    createdTo: parseOrderTimeQuery(q(c, 'created_to'), true),
    paidFrom: parseOrderTimeQuery(q(c, 'paid_from'), false),
    paidTo: parseOrderTimeQuery(q(c, 'paid_to'), true),
  };
}

// ---------- admin management ----------

async function adminListProfiles(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listProfiles(c, {
        page,
        pageSize,
        userId: parseId(q(c, 'user_id')),
        status: q(c, 'status').trim(),
        settlementStatus: q(c, 'settlement_status').trim(),
        keyword: q(c, 'keyword').trim(),
        createdFrom: parseOptionalTime(q(c, 'created_from')),
        createdTo: parseOptionalTime(q(c, 'created_to')),
      });
      return okPage(c, rows.map(adminProfileResp), buildPagination(page, pageSize, total));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.user_fetch_failed',
  );
}

async function adminGetProfileDetail(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  return runWithErrors(
    async () => {
      const profile = await getProfileByID(c.db, id);
      if (!profile) throw new ApiError(404, 'error.bad_request');
      const domains = await listDomainsByResellerID(c.db, id);
      const siteConfig = await getSiteConfigByResellerID(c.db, id);
      const productSummary = await summarizeAdminSettings(c, id);
      const balanceRows = await c.db.all(
        'SELECT * FROM reseller_balance_accounts WHERE reseller_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 20',
        [id],
      );
      const ledgerRows = await c.db.all(
        'SELECT * FROM reseller_ledger_entries WHERE reseller_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 10',
        [id],
      );
      const withdrawRows = await c.db.all(
        'SELECT * FROM reseller_withdraw_requests WHERE reseller_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT 10',
        [id],
      );
      const orders = await listAdminOrders(c, id, { page: 1, pageSize: 10 });
      const out: Record<string, unknown> = {
        profile: adminProfileResp(profile),
        domains: domains.map(domainResp),
        product_summary: productSummary,
        finance_summary: {
          balances: balanceRows.map((row) => balanceResp(toBalanceAccount(row))),
          recent_ledger_count: ledgerRows.length,
          recent_withdraw_count: withdrawRows.length,
        },
        recent_orders: orders.rows.map(orderResp),
        recent_ledger_entries: ledgerRows.map((row) => ledgerResp(toLedgerEntry(row))),
        recent_withdraws: withdrawRows.map((row) => withdrawResp(toWithdrawRequest(row))),
      };
      if (siteConfig) out.site_config = adminSiteConfigResp(siteConfig);
      return ok(c, out);
    },
    ADMIN_MANAGEMENT_RULES,
    'error.user_fetch_failed',
  );
}

async function adminUpdateProfile(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const defaultMarkup = parseOptionalDecimalBody(body.default_markup_percent);
  const maxMarkup = parseOptionalDecimalBody(body.max_markup_percent);
  const settlementStatus = typeof body.settlement_status === 'string' ? body.settlement_status : '';
  const reason = typeof body.reason === 'string' ? body.reason : '';
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const row = await updateProfileOperationalConfig(c, adminId, id, {
        defaultMarkupPercent: defaultMarkup,
        maxMarkupPercent: maxMarkup,
        settlementStatus,
        reason,
      });
      await recordAuthzAudit(c, {
        action: 'reseller_profile_update',
        object: '/admin/resellers/profiles/:id',
        method: 'PUT',
        detail: {
          profile_id: id,
          reseller_id: id,
          default_markup_percent: row.default_markup_percent,
          max_markup_percent: row.max_markup_percent,
          settlement_status: row.settlement_status,
          reason: reason.trim(),
        },
      });
      return ok(c, adminProfileResp(row));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminAssignSystemDomain(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  let rawSubdomain = typeof body.subdomain === 'string' ? body.subdomain.trim() : '';
  if (!rawSubdomain) rawSubdomain = typeof body.domain === 'string' ? body.domain.trim() : '';
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const row = await assignSystemSubdomain(c, adminId, id, rawSubdomain);
      await recordAuthzAudit(c, {
        action: 'reseller_profile_system_domain_update',
        object: '/admin/resellers/profiles/:id/system-domain',
        method: 'POST',
        detail: { profile_id: id, reseller_id: id, domain_id: row.id, domain: row.domain },
      });
      return ok(c, domainResp(row));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminApproveProfile(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const defaultMarkup = parseOptionalDecimalBody(body.default_markup_percent);
  const maxMarkup = parseOptionalDecimalBody(body.max_markup_percent);
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const profile = await approveProfile(c, adminId, id, {
        defaultMarkupPercent: defaultMarkup,
        maxMarkupPercent: maxMarkup,
      });
      await recordAuthzAudit(c, {
        action: 'reseller_profile_approve',
        object: '/admin/resellers/profiles/:id/approve',
        method: 'POST',
        detail: { profile_id: id, reseller_id: id, next_status: profile.status },
      });
      return ok(c, { profile: adminProfileResp(profile), system_domain: null });
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminRejectProfile(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const reason = typeof body.reason === 'string' ? body.reason : '';
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const row = await rejectProfile(c, adminId, id, reason);
      await recordAuthzAudit(c, {
        action: 'reseller_profile_reject',
        object: '/admin/resellers/profiles/:id/reject',
        method: 'POST',
        detail: { profile_id: id, reseller_id: id, next_status: row.status },
      });
      return ok(c, adminProfileResp(row));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminDisableProfile(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const reason = typeof body.reason === 'string' ? body.reason : '';
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const row = await disableProfile(c, adminId, id, reason);
      await recordAuthzAudit(c, {
        action: 'reseller_profile_disable',
        object: '/admin/resellers/profiles/:id/disable',
        method: 'POST',
        detail: { profile_id: id, reseller_id: id, next_status: row.status },
      });
      return ok(c, adminProfileResp(row));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminRestoreProfile(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const row = await restoreProfile(c, adminId, id);
      await recordAuthzAudit(c, {
        action: 'reseller_profile_restore',
        object: '/admin/resellers/profiles/:id/restore',
        method: 'POST',
        detail: { profile_id: id, reseller_id: id, next_status: row.status },
      });
      return ok(c, adminProfileResp(row));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminListDomains(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listDomains(c, {
        page,
        pageSize,
        resellerId: parseId(q(c, 'reseller_id')),
        userId: parseId(q(c, 'user_id')),
        domain: q(c, 'domain').trim(),
        type: q(c, 'type').trim(),
        status: q(c, 'status').trim(),
        verificationStatus: q(c, 'verification_status').trim(),
        keyword: q(c, 'keyword').trim(),
        createdFrom: parseOptionalTime(q(c, 'created_from')),
        createdTo: parseOptionalTime(q(c, 'created_to')),
      });
      const profileCache = new Map<number, ResellerProfileRow | null>();
      const out: Array<Record<string, unknown>> = [];
      for (const row of rows) {
        let profile = profileCache.get(row.reseller_id);
        if (profile === undefined) {
          profile = await getProfileByID(c.db, row.reseller_id);
          profileCache.set(row.reseller_id, profile);
        }
        out.push(adminDomainResp(row, profile));
      }
      return okPage(c, out, buildPagination(page, pageSize, total));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.user_fetch_failed',
  );
}

async function adminApproveDomain(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const row = await approveDomain(c, adminId, id);
      await recordAuthzAudit(c, {
        action: 'reseller_domain_approve',
        object: '/admin/resellers/domains/:id/approve',
        method: 'POST',
        detail: { domain_id: id, reseller_id: row.reseller_id, domain: row.domain, next_status: row.status },
      });
      return ok(c, domainResp(row));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminDisableDomain(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const row = await disableDomain(c, adminId, id);
      await recordAuthzAudit(c, {
        action: 'reseller_domain_disable',
        object: '/admin/resellers/domains/:id/disable',
        method: 'POST',
        detail: { domain_id: id, reseller_id: row.reseller_id, domain: row.domain, next_status: row.status },
      });
      return ok(c, domainResp(row));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminSetPrimaryDomain(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => {
      const row = await setPrimaryDomain(c, adminId, id);
      await recordAuthzAudit(c, {
        action: 'reseller_domain_set_primary',
        object: '/admin/resellers/domains/:id/set-primary',
        method: 'POST',
        detail: { domain_id: id, reseller_id: row.reseller_id, domain: row.domain, next_status: row.status },
      });
      return ok(c, domainResp(row));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

// ---------- admin site config ----------

async function adminListSiteConfigs(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listSiteConfigs(c, {
        page,
        pageSize,
        resellerId: parseId(q(c, 'reseller_id')),
        keyword: q(c, 'keyword').trim(),
        createdFrom: parseOptionalTime(q(c, 'created_from')),
        createdTo: parseOptionalTime(q(c, 'created_to')),
      });
      return okPage(c, rows.map(adminSiteConfigResp), buildPagination(page, pageSize, total));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.user_fetch_failed',
  );
}

async function adminGetSiteConfig(c: Ctx): Promise<Response> {
  const resellerId = parseId(c.params.reseller_id);
  if (!resellerId) throw badRequest('error.bad_request');
  return runWithErrors(
    async () => {
      const row = await getSiteConfigByResellerID(c.db, resellerId);
      if (row) return ok(c, adminSiteConfigResp(row));
      const profile = await getProfileByID(c.db, resellerId);
      if (!profile) throw new ApiError(404, 'error.bad_request');
      const empty: ResellerSiteConfigRow = {
        id: 0,
        reseller_id: resellerId,
        site_name: '',
        logo: '',
        favicon: '',
        announcement_json: null,
        support_json: null,
        seo_json: null,
        footer_links_json: null,
        nav_config_json: null,
        theme_json: null,
        created_at: null,
        updated_at: null,
        profile,
      };
      return ok(c, adminSiteConfigResp(empty));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.user_fetch_failed',
  );
}

async function adminUpdateSiteConfig(c: Ctx): Promise<Response> {
  const resellerId = parseId(c.params.reseller_id);
  if (!resellerId) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  return runWithErrors(
    async () => {
      const row = await updateAdminSiteConfig(c, resellerId, siteConfigInputFromBody(body));
      const reloaded = await getSiteConfigByResellerID(c.db, resellerId);
      const saved = reloaded || row;
      await recordAuthzAudit(c, {
        action: 'reseller_site_config_update',
        object: '/admin/resellers/site-configs/:reseller_id',
        method: 'PUT',
        detail: {
          reseller_id: resellerId,
          config_id: saved.id,
          site_name: saved.site_name,
          changed_fields: ['site_name', 'logo', 'favicon', 'announcement', 'support', 'seo', 'footer_links', 'nav_config'],
          source: 'admin',
        },
      });
      return ok(c, adminSiteConfigResp(saved));
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function adminResetSiteConfig(c: Ctx): Promise<Response> {
  const resellerId = parseId(c.params.reseller_id);
  if (!resellerId) throw badRequest('error.bad_request');
  return runWithErrors(
    async () => {
      await resetAdminSiteConfig(c, resellerId);
      await recordAuthzAudit(c, {
        action: 'reseller_site_config_reset',
        object: '/admin/resellers/site-configs/:reseller_id/reset',
        method: 'POST',
        detail: { reseller_id: resellerId, source: 'admin' },
      });
      return ok(c, { ok: true });
    },
    ADMIN_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

// ---------- admin product settings ----------

async function adminListProductSettings(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listAdminProductSettings(c, {
        page,
        pageSize,
        resellerId: parseId(q(c, 'reseller_id')),
        userId: parseId(q(c, 'user_id')),
        productId: parseId(q(c, 'product_id')),
        keyword: q(c, 'keyword').trim(),
        pricingMode: q(c, 'pricing_mode').trim(),
        configured: q(c, 'configured').trim(),
        listed: q(c, 'listed').trim(),
      });
      return okPage(c, rows, buildPagination(page, pageSize, total));
    },
    ADMIN_PRODUCT_SETTING_RULES,
    'error.user_fetch_failed',
  );
}

async function adminGetProductSetting(c: Ctx): Promise<Response> {
  const resellerId = parseId(c.params.reseller_id);
  const productId = parseId(c.params.product_id);
  if (!resellerId || !productId) throw badRequest('error.bad_request');
  return runWithErrors(
    async () => ok(c, await getAdminProductSetting(c, resellerId, productId)),
    ADMIN_PRODUCT_SETTING_RULES,
    'error.save_failed',
  );
}

async function adminPreviewProductSettings(c: Ctx): Promise<Response> {
  const resellerId = parseId(c.params.reseller_id);
  const productId = parseId(c.params.product_id);
  if (!resellerId || !productId) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const input = parseProductSettingsBody(body);
  return runWithErrors(
    async () => ok(c, await previewAdminProductSettings(c, resellerId, productId, input)),
    ADMIN_PRODUCT_SETTING_RULES,
    'error.save_failed',
  );
}

async function adminUpdateProductSettings(c: Ctx): Promise<Response> {
  const resellerId = parseId(c.params.reseller_id);
  const productId = parseId(c.params.product_id);
  if (!resellerId || !productId) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const input = parseProductSettingsBody(body);
  return runWithErrors(
    async () => {
      const result = await saveAdminProductSettings(c, resellerId, productId, input);
      await recordAuthzAudit(c, {
        action: 'reseller_product_setting_save',
        object: '/admin/resellers/product-settings/:reseller_id/:product_id',
        method: 'PUT',
        detail: {
          reseller_id: resellerId,
          product_id: productId,
          sku_ids: input.map((item) => item.skuId),
          settings_count: input.length,
        },
      });
      return ok(c, result);
    },
    ADMIN_PRODUCT_SETTING_RULES,
    'error.save_failed',
  );
}

async function adminResetProductSetting(c: Ctx): Promise<Response> {
  const resellerId = parseId(c.params.reseller_id);
  const productId = parseId(c.params.product_id);
  if (!resellerId || !productId) throw badRequest('error.bad_request');
  const skuId = parseId(q(c, 'sku_id'));
  return runWithErrors(
    async () => {
      await resetAdminProductSetting(c, resellerId, productId, skuId);
      await recordAuthzAudit(c, {
        action: 'reseller_product_setting_reset',
        object: '/admin/resellers/product-settings/:reseller_id/:product_id',
        method: 'DELETE',
        detail: { reseller_id: resellerId, product_id: productId, sku_ids: [skuId] },
      });
      return ok(c, { deleted: true });
    },
    ADMIN_PRODUCT_SETTING_RULES,
    'error.save_failed',
  );
}

// ---------- admin operations ----------

async function adminOperationsOverview(c: Ctx): Promise<Response> {
  const input = parseReportingQuery(c);
  return runWithErrors(
    async () => ok(c, await getOperationsOverview(c, input)),
    {},
    'error.dashboard_fetch_failed',
  );
}

async function adminOperationsFinance(c: Ctx): Promise<Response> {
  const input = parseReportingQuery(c);
  return runWithErrors(
    async () => ok(c, await getOperationsFinance(c, input)),
    {},
    'error.dashboard_fetch_failed',
  );
}

// ---------- admin finance ----------

async function adminListLedgerEntries(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listAdminLedgerEntries(c, {
        page,
        pageSize,
        resellerId: parseId(q(c, 'reseller_id')),
        userId: parseId(q(c, 'user_id')),
        keyword: q(c, 'keyword').trim(),
        currency: q(c, 'currency').trim(),
        type: q(c, 'type').trim(),
        status: q(c, 'status').trim(),
        orderId: parseId(q(c, 'order_id')),
        orderNo: q(c, 'order_no').trim(),
        createdFrom: parseOptionalTime(q(c, 'created_from')),
        createdTo: parseOptionalTime(q(c, 'created_to')),
      });
      return okPage(c, rows, buildPagination(page, pageSize, total));
    },
    {},
    'error.user_fetch_failed',
  );
}

async function adminListBalanceAccounts(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listAdminBalanceAccounts(c, {
        page,
        pageSize,
        resellerId: parseId(q(c, 'reseller_id')),
        userId: parseId(q(c, 'user_id')),
        keyword: q(c, 'keyword').trim(),
        currency: q(c, 'currency').trim(),
        status: q(c, 'status').trim(),
      });
      return okPage(c, rows, buildPagination(page, pageSize, total));
    },
    {},
    'error.user_fetch_failed',
  );
}

async function adminListWithdraws(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listAdminWithdrawRequests(c, {
        page,
        pageSize,
        resellerId: parseId(q(c, 'reseller_id')),
        userId: parseId(q(c, 'user_id')),
        keyword: q(c, 'keyword').trim(),
        currency: q(c, 'currency').trim(),
        status: q(c, 'status').trim(),
        createdFrom: parseOptionalTime(q(c, 'created_from')),
        createdTo: parseOptionalTime(q(c, 'created_to')),
      });
      return okPage(c, rows, buildPagination(page, pageSize, total));
    },
    {},
    'error.user_fetch_failed',
  );
}

async function adminRejectWithdraw(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const reason = typeof body.reason === 'string' ? body.reason : '';
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => ok(c, await reviewWithdraw(c, adminId, id, 'reject', reason, 0n)),
    ADMIN_WITHDRAW_RULES,
    'error.save_failed',
  );
}

async function adminPayWithdraw(c: Ctx): Promise<Response> {
  const id = parseId(c.params.id);
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  let feeCents = 0n;
  const rawFee = body.fee_amount === undefined || body.fee_amount === null ? '' : String(body.fee_amount).trim();
  if (rawFee) {
    const parsed = parseDecimalString(rawFee);
    if (parsed === null) throw badRequest('error.bad_request');
    feeCents = parsed;
  }
  const adminId = c.admin?.adminId ?? 0;
  return runWithErrors(
    async () => ok(c, await reviewWithdraw(c, adminId, id, 'pay', '', feeCents)),
    ADMIN_WITHDRAW_RULES,
    'error.save_failed',
  );
}

// ---------- user console ----------

async function userGetManagementSnapshot(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  return runWithErrors(
    async () => {
      const { profile, domains, canApply } = await getUserManagementSnapshot(c, userId);
      return ok(c, managementSnapshotResp(profile, domains, canApply));
    },
    USER_MANAGEMENT_RULES,
    'error.user_fetch_failed',
  );
}

async function userUpdateDefaultMarkup(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const body = await readJson<Record<string, unknown>>(c);
  const raw = body.default_markup_percent;
  return runWithErrors(
    async () => ok(c, managementProfileResp(await updateUserDefaultMarkup(c, userId, raw))),
    USER_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function userApply(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const body = await readJson<Record<string, unknown>>(c);
  const reason = typeof body.reason === 'string' ? body.reason : '';
  return runWithErrors(
    async () => ok(c, managementProfileResp(await applyUserReseller(c, userId, reason))),
    USER_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function userListDomains(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  return runWithErrors(
    async () => {
      const { profile, domains } = await getUserManagementSnapshot(c, userId);
      if (!profile) throw new ResellerError('not_opened');
      return ok(c, domains.map(domainResp));
    },
    USER_MANAGEMENT_RULES,
    'error.user_fetch_failed',
  );
}

async function userSubmitDomain(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const body = await readJson<Record<string, unknown>>(c);
  const rawDomain = typeof body.domain === 'string' ? body.domain : '';
  if (!rawDomain.trim()) throw badRequest('error.bad_request');
  return runWithErrors(
    async () => ok(c, domainResp(await submitUserCustomDomain(c, userId, rawDomain))),
    USER_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function userGetSiteConfig(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  return runWithErrors(
    async () => {
      const { profile, row, canEdit } = await getUserSiteConfig(c, userId);
      return ok(c, siteConfigSnapshotResp(profile, row, canEdit));
    },
    USER_MANAGEMENT_RULES,
    'error.user_fetch_failed',
  );
}

async function userUpdateSiteConfig(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const body = await readJson<Record<string, unknown>>(c);
  return runWithErrors(
    async () => ok(c, siteConfigResp(await updateUserSiteConfig(c, userId, siteConfigInputFromBody(body)))),
    USER_MANAGEMENT_RULES,
    'error.save_failed',
  );
}

async function userUploadImage(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  return runWithErrors(
    async () => {
      const { canEdit } = await getUserSiteConfig(c, userId);
      if (!canEdit) throw new ApiError(403, 'error.forbidden');
      const contentType = c.request.headers.get('Content-Type') || '';
      if (!contentType.toLowerCase().includes('multipart/form-data')) {
        throw badRequest('error.file_missing');
      }
      let form: FormData;
      try {
        form = await c.request.formData();
      } catch {
        throw badRequest('error.file_missing');
      }
      const file = form.get('file');
      if (!file || typeof file === 'string') throw badRequest('error.file_missing');
      try {
        const stored = await storeUploadedFile(c, file as File, 'reseller');
        return ok(c, { url: stored.url, filename: stored.filename, size: stored.size });
      } catch (err) {
        if (err instanceof ApiError) throw err;
        console.error('[reseller] upload failed', err);
        throw new ApiError(500, 'error.upload_failed');
      }
    },
    USER_MANAGEMENT_RULES,
    'error.forbidden',
  );
}

// ---------- user product settings ----------

async function userListProductSettings(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listUserProductSettings(c, userId, {
        page,
        pageSize,
        keyword: q(c, 'keyword').trim(),
        categoryId: parseId(q(c, 'category_id')),
        configured: q(c, 'configured').trim(),
        listed: q(c, 'listed').trim(),
      });
      return okPage(c, rows, buildPagination(page, pageSize, total));
    },
    USER_PRODUCT_SETTING_RULES,
    'error.user_fetch_failed',
  );
}

async function userGetProductSetting(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const productId = parseId(c.params.product_id);
  if (!productId) throw badRequest('error.bad_request');
  return runWithErrors(
    async () => ok(c, await getUserProductSetting(c, userId, productId)),
    USER_PRODUCT_SETTING_RULES,
    'error.user_fetch_failed',
  );
}

async function userPreviewProductSettings(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const productId = parseId(c.params.product_id);
  if (!productId) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const input = parseProductSettingsBody(body);
  return runWithErrors(
    async () => ok(c, await previewUserProductSettings(c, userId, productId, input)),
    USER_PRODUCT_SETTING_RULES,
    'error.user_fetch_failed',
  );
}

async function userUpdateProductSettings(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const productId = parseId(c.params.product_id);
  if (!productId) throw badRequest('error.bad_request');
  const body = await readJson<Record<string, unknown>>(c);
  const input = parseProductSettingsBody(body);
  return runWithErrors(
    async () => ok(c, await saveUserProductSettings(c, userId, productId, input)),
    USER_PRODUCT_SETTING_RULES,
    'error.save_failed',
  );
}

async function userResetProductSetting(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const productId = parseId(c.params.product_id);
  if (!productId) throw badRequest('error.bad_request');
  const skuId = parseId(q(c, 'sku_id'));
  return runWithErrors(
    async () => {
      await resetUserProductSetting(c, userId, productId, skuId);
      return ok(c, { deleted: true });
    },
    USER_PRODUCT_SETTING_RULES,
    'error.save_failed',
  );
}

// ---------- user finance ----------

async function userGetDashboard(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  return runWithErrors(
    async () => {
      const data = await getUserFinanceDashboard(c, userId);
      return ok(
        c,
        dashboardResp(data.opened, data.profile, data.balances, data.withdrawEnabled, data.withdrawDisabledReason),
      );
    },
    USER_FINANCE_RULES,
    'error.user_fetch_failed',
  );
}

async function userListBalanceAccounts(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listUserBalanceAccounts(c, userId, {
        page,
        pageSize,
        status: q(c, 'status').trim(),
      });
      return okPage(c, rows, buildPagination(page, pageSize, total));
    },
    USER_FINANCE_RULES,
    'error.user_fetch_failed',
  );
}

async function userListLedgerEntries(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const { page, pageSize } = pageParams(c, 20, 200);
  const orderIdRaw = q(c, 'order_id').trim();
  let orderId = 0;
  if (orderIdRaw) {
    if (!/^\d+$/.test(orderIdRaw)) throw badRequest('error.bad_request');
    orderId = Number(orderIdRaw);
  }
  return runWithErrors(
    async () => {
      const { rows, total } = await listUserLedgerEntries(c, userId, {
        page,
        pageSize,
        type: q(c, 'type').trim(),
        status: q(c, 'status').trim(),
        orderId,
      });
      return okPage(c, rows, buildPagination(page, pageSize, total));
    },
    USER_FINANCE_RULES,
    'error.user_fetch_failed',
  );
}

async function userListWithdraws(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const { page, pageSize } = pageParams(c, 20, 200);
  return runWithErrors(
    async () => {
      const { rows, total } = await listUserWithdrawRequests(c, userId, {
        page,
        pageSize,
        status: q(c, 'status').trim(),
      });
      return okPage(c, rows, buildPagination(page, pageSize, total));
    },
    USER_FINANCE_RULES,
    'error.user_fetch_failed',
  );
}

async function userApplyWithdraw(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const body = await readJson<Record<string, unknown>>(c);
  const amountRaw = typeof body.amount === 'string' ? body.amount.trim() : String(body.amount ?? '').trim();
  const currency = typeof body.currency === 'string' ? body.currency.trim() : '';
  const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
  const account = typeof body.account === 'string' ? body.account.trim() : '';
  if (!amountRaw || !currency || !channel || !account) throw badRequest('error.bad_request');
  const amountCents = parseDecimalString(amountRaw);
  if (amountCents === null) throw badRequest('error.bad_request');
  return runWithErrors(
    async () =>
      ok(c, withdrawResp(await applyUserWithdraw(c, userId, { amountCents, currency, channel, account }))),
    USER_FINANCE_RULES,
    'error.save_failed',
  );
}

// ---------- user orders ----------

async function userListOrders(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const { page, pageSize } = pageParams(c, 20, 200);
  const input = orderListInputFromQuery(c, page, pageSize);
  return runWithErrors(
    async () => {
      const { rows, total } = await listUserOrders(c, userId, input);
      return okPage(c, rows.map(orderResp), buildPagination(page, pageSize, total));
    },
    USER_ORDER_RULES,
    'error.order_fetch_failed',
  );
}

async function userOrderStats(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const input = orderListInputFromQuery(c, 1, 0);
  return runWithErrors(
    async () => ok(c, orderStatsResp(await statsUserOrders(c, userId, input))),
    USER_ORDER_RULES,
    'error.order_fetch_failed',
  );
}

async function userGetOrderDetail(c: Ctx): Promise<Response> {
  const userId = c.user?.userId ?? 0;
  const orderNo = (c.params.order_no || '').trim();
  if (!orderNo) throw badRequest('error.bad_request');
  return runWithErrors(
    async () => ok(c, orderDetailResp(await getUserOrderDetail(c, userId, orderNo))),
    USER_ORDER_RULES,
    'error.order_fetch_failed',
  );
}

// ---------- registration ----------

export function registerResellerRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  const A = '/api/v1/admin';

  router.get(`${A}/resellers/profiles`, adminListProfiles, admin);
  router.get(`${A}/resellers/profiles/:id`, adminGetProfileDetail, admin);
  router.put(`${A}/resellers/profiles/:id`, adminUpdateProfile, admin);
  router.put(`${A}/resellers/profiles/:id/system-domain`, adminAssignSystemDomain, admin);
  router.post(`${A}/resellers/profiles/:id/approve`, adminApproveProfile, admin);
  router.post(`${A}/resellers/profiles/:id/reject`, adminRejectProfile, admin);
  router.post(`${A}/resellers/profiles/:id/disable`, adminDisableProfile, admin);
  router.post(`${A}/resellers/profiles/:id/restore`, adminRestoreProfile, admin);

  router.get(`${A}/resellers/domains`, adminListDomains, admin);
  router.post(`${A}/resellers/domains/:id/approve`, adminApproveDomain, admin);
  router.post(`${A}/resellers/domains/:id/disable`, adminDisableDomain, admin);
  router.post(`${A}/resellers/domains/:id/set-primary`, adminSetPrimaryDomain, admin);

  router.get(`${A}/resellers/site-configs`, adminListSiteConfigs, admin);
  router.get(`${A}/resellers/site-configs/:reseller_id`, adminGetSiteConfig, admin);
  router.put(`${A}/resellers/site-configs/:reseller_id`, adminUpdateSiteConfig, admin);
  router.post(`${A}/resellers/site-configs/:reseller_id/reset`, adminResetSiteConfig, admin);

  router.get(`${A}/resellers/product-settings`, adminListProductSettings, admin);
  router.get(`${A}/resellers/product-settings/:reseller_id/:product_id`, adminGetProductSetting, admin);
  router.post(`${A}/resellers/product-settings/:reseller_id/:product_id/preview`, adminPreviewProductSettings, admin);
  router.put(`${A}/resellers/product-settings/:reseller_id/:product_id`, adminUpdateProductSettings, admin);
  router.delete(`${A}/resellers/product-settings/:reseller_id/:product_id`, adminResetProductSetting, admin);

  router.get(`${A}/resellers/operations/overview`, adminOperationsOverview, admin);
  router.get(`${A}/resellers/operations/finance`, adminOperationsFinance, admin);

  router.get(`${A}/resellers/ledger-entries`, adminListLedgerEntries, admin);
  router.get(`${A}/resellers/balance-accounts`, adminListBalanceAccounts, admin);
  router.get(`${A}/resellers/withdraws`, adminListWithdraws, admin);
  router.post(`${A}/resellers/withdraws/:id/reject`, adminRejectWithdraw, admin);
  router.post(`${A}/resellers/withdraws/:id/pay`, adminPayWithdraw, admin);

  const user = [requireUser(), requireMainTenant('error.forbidden')];
  const U = '/api/v1/reseller';

  router.get(`${U}/profile`, userGetManagementSnapshot, user);
  router.put(`${U}/profile/default-markup`, userUpdateDefaultMarkup, user);
  router.post(`${U}/apply`, userApply, user);
  router.get(`${U}/domains`, userListDomains, user);
  router.post(`${U}/domains`, userSubmitDomain, user);
  router.get(`${U}/site-config`, userGetSiteConfig, user);
  router.put(`${U}/site-config`, userUpdateSiteConfig, user);
  router.post(`${U}/upload`, userUploadImage, user);

  router.get(`${U}/product-settings`, userListProductSettings, user);
  router.get(`${U}/product-settings/:product_id`, userGetProductSetting, user);
  router.post(`${U}/product-settings/:product_id/preview`, userPreviewProductSettings, user);
  router.put(`${U}/product-settings/:product_id`, userUpdateProductSettings, user);
  router.delete(`${U}/product-settings/:product_id`, userResetProductSetting, user);

  router.get(`${U}/dashboard`, userGetDashboard, user);
  router.get(`${U}/orders`, userListOrders, user);
  router.get(`${U}/orders/stats`, userOrderStats, user);
  router.get(`${U}/orders/:order_no`, userGetOrderDetail, user);

  router.get(`${U}/balance-accounts`, userListBalanceAccounts, user);
  router.get(`${U}/ledger-entries`, userListLedgerEntries, user);
  router.get(`${U}/withdraws`, userListWithdraws, user);
  router.post(`${U}/withdraws`, userApplyWithdraw, user);
}

export { getProfileByUserID, rowInt };
