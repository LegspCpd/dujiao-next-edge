import { requireAdmin, requireAdminRbac, requireUser } from '../../core/auth';
import { rowInt } from '../../core/db';
import { badRequest, buildPagination, clientIp, ok, okPage, pageParams, q, readJson, type Ctx, type Router } from '../../core/http';
import { parseMoney } from '../../core/money';
import { requireMainTenant } from '../reseller/tenant';
import {
  affiliateProfilePresenter,
  applyWithdraw,
  batchUpdateProfileStatus,
  commissionPresenter,
  getAffiliateSetting,
  getProductRates,
  getUserDashboard,
  listAdminCommissions,
  listAdminUsers,
  listAdminWithdraws,
  listUserCommissions,
  listUserWithdraws,
  openAffiliate,
  reviewWithdraw,
  trackAffiliateClick,
  updateProfileStatus,
  withdrawPresenter,
} from './service';

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

// ---------- public / user ----------

export async function publicTrackAffiliateClick(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const code = str(body.affiliate_code);
  if (!code) throw badRequest('error.bad_request');
  await trackAffiliateClick(c.db, {
    affiliateCode: code,
    visitorKey: str(body.visitor_key),
    landingPath: str(body.landing_path),
    referrer: str(body.referrer),
    clientIp: clientIp(c),
    userAgent: c.userAgent,
  });
  return ok(c, { ok: true });
}

export async function userOpenAffiliate(c: Ctx): Promise<Response> {
  const profile = await openAffiliate(c.db, c.user!.userId);
  return ok(c, affiliateProfilePresenter(profile));
}

export async function userAffiliateDashboard(c: Ctx): Promise<Response> {
  return ok(c, await getUserDashboard(c.db, c.user!.userId));
}

export async function userAffiliateProductRates(c: Ctx): Promise<Response> {
  const productId = Number(c.params.id ?? 0) || 0;
  if (!productId) throw badRequest('error.bad_request');
  return ok(c, await getProductRates(c.db, c.user!.userId, productId));
}

export async function userListAffiliateCommissions(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 100);
  const { rows, total } = await listUserCommissions(c.db, c.user!.userId, page, pageSize, q(c, 'status').trim());
  return okPage(c, rows.map(commissionPresenter), buildPagination(page, pageSize, total));
}

export async function userListAffiliateWithdraws(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 100);
  const { rows, total } = await listUserWithdraws(c.db, c.user!.userId, page, pageSize, q(c, 'status').trim());
  return okPage(c, rows.map(withdrawPresenter), buildPagination(page, pageSize, total));
}

export async function userApplyAffiliateWithdraw(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const amountRaw = str(body.amount);
  if (!amountRaw) throw badRequest('error.bad_request');
  if (parseMoney(amountRaw) <= 0n) throw badRequest('error.bad_request');
  const row = await applyWithdraw(c.db, c.user!.userId, {
    amount: amountRaw,
    channel: str(body.channel),
    account: str(body.account),
  });
  return ok(c, withdrawPresenter(row));
}

// ---------- admin ----------

export async function adminListAffiliateUsers(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 100);
  const { rows, total } = await listAdminUsers(c.db, {
    page,
    pageSize,
    userId: Number(q(c, 'user_id')) || 0,
    status: q(c, 'status').trim(),
    code: q(c, 'code').trim(),
    keyword: q(c, 'keyword').trim(),
  });
  return okPage(c, rows, buildPagination(page, pageSize, total));
}

export async function adminUpdateAffiliateUserStatus(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  const profile = await updateProfileStatus(c.db, id, str(body.status));
  return ok(c, {
    id: profile.id,
    user_id: profile.user_id,
    code: profile.affiliate_code,
    status: profile.status,
    created_at: profile.created_at,
    updated_at: profile.updated_at,
  });
}

export async function adminBatchUpdateAffiliateUserStatus(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const ids = Array.isArray(body.profile_ids) ? body.profile_ids.map((x: unknown) => Number(x) || 0) : [];
  if (!ids.length) throw badRequest('error.bad_request');
  const updated = await batchUpdateProfileStatus(c.db, ids, str(body.status));
  return ok(c, { updated });
}

export async function adminListAffiliateCommissions(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 100);
  const { rows, total } = await listAdminCommissions(c.db, {
    page,
    pageSize,
    profileId: Number(q(c, 'affiliate_profile_id')) || 0,
    orderNo: q(c, 'order_no').trim(),
    status: q(c, 'status').trim(),
    keyword: q(c, 'keyword').trim(),
  });
  return okPage(c, rows, buildPagination(page, pageSize, total));
}

export async function adminListAffiliateWithdraws(c: Ctx): Promise<Response> {
  const { page, pageSize } = pageParams(c, 20, 100);
  const { rows, total } = await listAdminWithdraws(c.db, {
    page,
    pageSize,
    profileId: Number(q(c, 'affiliate_profile_id')) || 0,
    status: q(c, 'status').trim(),
    keyword: q(c, 'keyword').trim(),
  });
  return okPage(c, rows, buildPagination(page, pageSize, total));
}

export async function adminRejectAffiliateWithdraw(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const body = await readJson<any>(c);
  const row = await reviewWithdraw(c.db, c.admin!.adminId, id, 'reject', str(body.reason));
  return ok(c, withdrawPresenter(row));
}

export async function adminPayAffiliateWithdraw(c: Ctx): Promise<Response> {
  const id = Number(c.params.id ?? 0) || 0;
  if (!id) throw badRequest('error.bad_request');
  const row = await reviewWithdraw(c.db, c.admin!.adminId, id, 'pay', '');
  return ok(c, withdrawPresenter(row));
}

// ---------- registration ----------

export function registerAffiliateRoutes(router: Router): void {
  const user = [requireUser(), requireMainTenant('error.affiliate_not_supported_on_reseller_site')];
  const admin = [requireAdmin(), requireAdminRbac()];

  router.post('/api/v1/public/affiliate/click', publicTrackAffiliateClick);
  router.post('/api/v1/affiliate/open', userOpenAffiliate, user);
  router.get('/api/v1/affiliate/dashboard', userAffiliateDashboard, user);
  router.get('/api/v1/affiliate/products/:id/rates', userAffiliateProductRates, user);
  router.get('/api/v1/affiliate/commissions', userListAffiliateCommissions, user);
  router.get('/api/v1/affiliate/withdraws', userListAffiliateWithdraws, user);
  router.post('/api/v1/affiliate/withdraws', userApplyAffiliateWithdraw, user);

  router.get('/api/v1/admin/affiliates/users', adminListAffiliateUsers, admin);
  router.patch('/api/v1/admin/affiliates/users/batch-status', adminBatchUpdateAffiliateUserStatus, admin);
  router.patch('/api/v1/admin/affiliates/users/:id/status', adminUpdateAffiliateUserStatus, admin);
  router.get('/api/v1/admin/affiliates/commissions', adminListAffiliateCommissions, admin);
  router.get('/api/v1/admin/affiliates/withdraws', adminListAffiliateWithdraws, admin);
  router.post('/api/v1/admin/affiliates/withdraws/:id/reject', adminRejectAffiliateWithdraw, admin);
  router.post('/api/v1/admin/affiliates/withdraws/:id/pay', adminPayAffiliateWithdraw, admin);
}

export { getAffiliateSetting, rowInt };
