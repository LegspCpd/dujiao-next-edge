import { rowBool, rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, channelFail, channelOk, clientIp, pageParams, q, qInt, readJson, type Ctx } from '../../core/http';
import { t } from '../../core/i18n';
import { formatMoney, moneyStr, parseMoney } from '../../core/money';
import {
  AffiliateWithdrawError,
  applyWithdraw,
  getAffiliateSetting,
  getUserDashboard,
  listUserCommissions,
  listUserWithdraws,
  openAffiliate,
  trackAffiliateClick,
  type CommissionRow,
  type WithdrawRow,
} from '../affiliate/service';
import { resolveLocalizedJson } from '../catalog/public';
import { createWalletRechargePayment, type PaymentRow } from '../payment/service';
import { creditWalletInTx, ensureWalletAccount } from '../wallet/helpers';
import { listWalletTransactions } from '../wallet/service';
import { channelUserIdFromQuery, channelUserIdValue } from './catalog';
import { channelIdentityErrorResponse, provisionChannelUserID, type ChannelIdentityInput } from './identity';

function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v).trim();
}

function requiredFieldMessage(c: Ctx, field: string): string {
  return `${field}: ${t(c.locale, 'validation.rule.required')}`;
}

function identityFromBody(body: Record<string, unknown>): ChannelIdentityInput {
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

async function resolveQueryUserId(c: Ctx): Promise<{ userId: number } | { response: Response }> {
  const channelUserID = channelUserIdFromQuery(c);
  if (!channelUserID) {
    return { response: channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error') };
  }
  try {
    const userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
    return { userId };
  } catch (err) {
    return { response: channelIdentityErrorResponse(c, err) };
  }
}

// ---------- affiliate ----------

function affiliateProfileResp(profile: { id: number; user_id: number; affiliate_code: string; status: string; created_at: string | null; updated_at: string | null }) {
  return {
    id: profile.id,
    user_id: profile.user_id,
    code: profile.affiliate_code,
    status: profile.status,
    created_at: profile.created_at,
    updated_at: profile.updated_at,
  };
}

function respondAffiliateOpenError(c: Ctx, err: unknown): Response {
  if (err instanceof ApiError) {
    if (err.message === 'error.forbidden') {
      return channelFail(c, 400, 400, t(c.locale, 'error.forbidden'), 'affiliate_disabled');
    }
    if (err.message === 'error.user_not_found') {
      return channelFail(c, 404, 404, t(c.locale, 'error.user_not_found'), 'user_not_found');
    }
    if (err.message === 'error.user_disabled') {
      return channelFail(c, 401, 401, t(c.locale, 'error.user_disabled'), 'user_disabled');
    }
  }
  console.error('[channel] affiliate open failed', err);
  return channelFail(c, 500, 500, t(c.locale, 'error.save_failed'), 'affiliate_open_failed');
}

export async function channelOpenAffiliate(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  const identity = identityFromBody(body);
  if (!identity.channelUserId) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identity);
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  try {
    const profile = await openAffiliate(c.db, userId);
    return channelOk(c, affiliateProfileResp(profile));
  } catch (err) {
    return respondAffiliateOpenError(c, err);
  }
}

export async function channelTrackAffiliateClick(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  const affiliateCode = str(body.affiliate_code);
  if (!affiliateCode) {
    return channelFail(c, 400, 400, requiredFieldMessage(c, 'AffiliateCode'), 'validation_error');
  }
  const channelUserID = channelUserIdValue(body.channel_user_id, body.telegram_user_id);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  const visitorKey = str(body.visitor_key) || channelUserID;
  try {
    await trackAffiliateClick(c.db, {
      affiliateCode,
      visitorKey,
      landingPath: str(body.landing_path),
      referrer: str(body.referrer),
      clientIp: clientIp(c),
      userAgent: c.userAgent,
    });
  } catch (err) {
    console.error('[channel] affiliate track click failed', channelUserID, affiliateCode, err);
    return channelFail(c, 500, 500, t(c.locale, 'error.save_failed'), 'affiliate_track_click_failed');
  }
  return channelOk(c, { ok: true });
}

export async function channelGetAffiliateDashboard(c: Ctx): Promise<Response> {
  const resolved = await resolveQueryUserId(c);
  if ('response' in resolved) return resolved.response;
  try {
    const dashboard = await getUserDashboard(c.db, resolved.userId);
    const setting = await getAffiliateSetting(c.db);
    return channelOk(c, {
      opened: dashboard.opened,
      affiliate_code: dashboard.affiliate_code,
      promotion_path: dashboard.promotion_path,
      click_count: dashboard.click_count,
      valid_order_count: dashboard.valid_order_count,
      conversion_rate: dashboard.conversion_rate,
      pending_commission: dashboard.pending_commission,
      available_commission: dashboard.available_commission,
      withdrawn_commission: dashboard.withdrawn_commission,
      min_withdraw_amount: setting.min_withdraw_amount,
      withdraw_channels: setting.withdraw_channels,
    });
  } catch (err) {
    console.error('[channel] affiliate dashboard failed', resolved.userId, err);
    return channelFail(c, 500, 500, t(c.locale, 'error.user_fetch_failed'), 'affiliate_dashboard_failed');
  }
}

function commissionItemResp(row: CommissionRow, orderNo: string): Record<string, unknown> {
  return {
    id: row.id,
    affiliate_profile_id: row.affiliate_profile_id,
    order_id: row.order_id,
    order_no: orderNo,
    order_item_id: row.order_item_id ?? 0,
    commission_type: row.commission_type,
    base_amount: row.base_amount,
    rate_percent: row.rate_percent,
    commission_amount: row.commission_amount,
    status: row.status,
    confirm_at: row.confirm_at ?? '',
    available_at: row.available_at ?? '',
    withdraw_request_id: row.withdraw_request_id ?? 0,
    invalid_reason: row.invalid_reason,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function withdrawItemResp(row: WithdrawRow): Record<string, unknown> {
  return {
    id: row.id,
    affiliate_profile_id: row.affiliate_profile_id,
    amount: row.amount,
    channel: row.channel,
    account: row.account,
    status: row.status,
    reject_reason: row.reject_reason,
    processed_by: row.processed_by ?? 0,
    processed_at: row.processed_at ?? '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function loadOrderNumbers(db: Db, orderIds: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  const unique = Array.from(new Set(orderIds.filter((id) => id > 0)));
  if (!unique.length) return map;
  const placeholders = unique.map(() => '?').join(',');
  const rows = await db.all<Record<string, unknown>>(`SELECT id, order_no FROM orders WHERE id IN (${placeholders})`, unique);
  for (const row of rows) map.set(rowInt(row.id), rowString(row.order_no));
  return map;
}

export async function channelListAffiliateCommissions(c: Ctx): Promise<Response> {
  const resolved = await resolveQueryUserId(c);
  if ('response' in resolved) return resolved.response;
  const { page, pageSize } = pageParams(c, 20, 200);
  const status = q(c, 'status').trim();
  try {
    const { rows, total } = await listUserCommissions(c.db, resolved.userId, page, pageSize, status);
    const orderNos = await loadOrderNumbers(c.db, rows.map((r) => r.order_id));
    return channelOk(c, {
      items: rows.map((row) => commissionItemResp(row, orderNos.get(row.order_id) ?? '')),
      page,
      page_size: pageSize,
      total,
      total_pages: Math.ceil(total / pageSize),
    });
  } catch (err) {
    console.error('[channel] affiliate commissions failed', resolved.userId, err);
    return channelFail(c, 500, 500, t(c.locale, 'error.user_fetch_failed'), 'affiliate_commissions_failed');
  }
}

export async function channelListAffiliateWithdraws(c: Ctx): Promise<Response> {
  const resolved = await resolveQueryUserId(c);
  if ('response' in resolved) return resolved.response;
  const { page, pageSize } = pageParams(c, 20, 200);
  const status = q(c, 'status').trim();
  try {
    const { rows, total } = await listUserWithdraws(c.db, resolved.userId, page, pageSize, status);
    return channelOk(c, {
      items: rows.map(withdrawItemResp),
      page,
      page_size: pageSize,
      total,
      total_pages: Math.ceil(total / pageSize),
    });
  } catch (err) {
    console.error('[channel] affiliate withdraws failed', resolved.userId, err);
    return channelFail(c, 500, 500, t(c.locale, 'error.user_fetch_failed'), 'affiliate_withdraws_failed');
  }
}

const DECIMAL_PATTERN = /^[+-]?\d+(\.\d+)?$/;

export async function channelApplyAffiliateWithdraw(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  const amountRaw = str(body.amount);
  if (!amountRaw) {
    return channelFail(c, 400, 400, requiredFieldMessage(c, 'Amount'), 'validation_error');
  }
  const channelRaw = str(body.channel);
  if (!channelRaw) {
    return channelFail(c, 400, 400, requiredFieldMessage(c, 'Channel'), 'validation_error');
  }
  const accountRaw = str(body.account);
  if (!accountRaw) {
    return channelFail(c, 400, 400, requiredFieldMessage(c, 'Account'), 'validation_error');
  }

  const channelUserID = channelUserIdValue(body.channel_user_id, body.telegram_user_id);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  if (!DECIMAL_PATTERN.test(amountRaw)) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'affiliate_withdraw_amount_invalid');
  }

  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }

  try {
    const row = await applyWithdraw(c.db, userId, { amount: amountRaw, channel: channelRaw, account: accountRaw });
    return channelOk(c, withdrawItemResp(row));
  } catch (err) {
    if (err instanceof AffiliateWithdrawError) {
      const codeMap: Record<string, string> = {
        not_opened: 'affiliate_not_opened',
        withdraw_amount_invalid: 'affiliate_withdraw_amount_invalid',
        withdraw_channel_invalid: 'affiliate_withdraw_channel_invalid',
        withdraw_insufficient: 'affiliate_withdraw_insufficient',
      };
      return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), codeMap[err.code] ?? 'affiliate_withdraw_apply_failed');
    }
    if (err instanceof ApiError && err.message === 'error.forbidden') {
      return channelFail(c, 400, 400, t(c.locale, 'error.forbidden'), 'affiliate_disabled');
    }
    console.error('[channel] affiliate apply withdraw failed', userId, err);
    return channelFail(c, 500, 500, t(c.locale, 'error.save_failed'), 'affiliate_withdraw_apply_failed');
  }
}

// ---------- wallet ----------

export async function channelGetWallet(c: Ctx): Promise<Response> {
  const channelUserID = channelUserIdFromQuery(c);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  try {
    const account = await ensureWalletAccount(c.db, userId);
    return channelOk(c, { balance: account.balance, currency: 'CNY' });
  } catch (err) {
    console.error('[channel] wallet get account failed', userId, err);
    return channelFail(c, 500, 500, t(c.locale, 'error.internal_error'), 'internal_error');
  }
}

function formatMinuteTime(value: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export async function channelGetWalletTransactions(c: Ctx): Promise<Response> {
  const channelUserID = channelUserIdFromQuery(c);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  let page = qInt(c, 'page', 1);
  if (page < 1) page = 1;
  let pageSize = qInt(c, 'page_size', 5);
  if (pageSize < 1 || pageSize > 20) pageSize = 5;

  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }
  try {
    const { items, total } = await listWalletTransactions(c.db, userId, page, pageSize);
    return channelOk(c, {
      items: items.map((item) => ({
        type: item.type,
        direction: item.direction,
        amount: item.amount,
        balance_after: item.balance_after,
        remark: item.remark,
        created_at: formatMinuteTime(typeof item.created_at === 'string' ? item.created_at : null),
      })),
      page,
      page_size: pageSize,
      total,
      total_pages: Math.ceil(total / pageSize),
    });
  } catch (err) {
    console.error('[channel] wallet list transactions failed', userId, err);
    return channelFail(c, 500, 500, t(c.locale, 'error.internal_error'), 'internal_error');
  }
}

function extractCryptoWalletFields(payment: PaymentRow): Record<string, string> {
  const out: Record<string, string> = {};
  if (payment.interaction_mode.trim().toLowerCase() !== 'qr') return out;
  const payload = payment.provider_payload ?? {};
  const read = (keys: string[]): string => {
    let cur: unknown = payload;
    for (const key of keys) {
      if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return '';
      cur = (cur as Record<string, unknown>)[key];
    }
    if (typeof cur === 'string') return cur;
    if (typeof cur === 'number' || typeof cur === 'bigint') return String(cur);
    return '';
  };
  const first = (...values: string[]) => values.find((v) => v) ?? '';
  const pt = payment.provider_type.trim().toLowerCase();
  if (pt === 'bepusdt') {
    const address = first(read(['data', 'token']), read(['raw', 'token']));
    const chainAmount = first(read(['data', 'actual_amount']), read(['raw', 'actual_amount']));
    const chain = first(read(['data', 'chain']), read(['raw', 'chain']));
    const tokenId = first(read(['data', 'token_id']), read(['raw', 'token_id']));
    if (address) out.wallet_address = address;
    if (chainAmount) out.chain_amount = chainAmount;
    if (chain) out.chain = chain;
    if (tokenId) out.token_id = tokenId;
  } else if (pt === 'epusdt') {
    const address = first(read(['data', 'receive_address']), read(['raw', 'receive_address']));
    const chainAmount = first(read(['data', 'actual_amount']), read(['raw', 'actual_amount']));
    if (address) out.wallet_address = address;
    if (chainAmount) out.chain_amount = chainAmount;
  } else if (pt === 'dujiaopay') {
    const address = first(read(['pay_address']), read(['data', 'pay_address']), read(['raw', 'pay_address']));
    const chainAmount = first(read(['payable_amount']), read(['data', 'payable_amount']), read(['raw', 'payable_amount']));
    const chain = first(read(['chain']), read(['data', 'chain']), read(['raw', 'chain']));
    const tokenId = first(read(['token_id']), read(['data', 'token_id']), read(['raw', 'token_id']));
    if (address) out.wallet_address = address;
    if (chainAmount) out.chain_amount = chainAmount;
    if (chain) out.chain = chain;
    if (tokenId) out.token_id = tokenId;
  }
  return out;
}

export async function channelCreateWalletRecharge(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  const amountRaw = str(body.amount);
  if (!amountRaw) {
    return channelFail(c, 400, 400, requiredFieldMessage(c, 'Amount'), 'validation_error');
  }
  const channelIdRaw = body.channel_id;
  if (channelIdRaw === undefined || channelIdRaw === null || str(channelIdRaw) === '' || Number(channelIdRaw) === 0) {
    return channelFail(c, 400, 400, requiredFieldMessage(c, 'ChannelID'), 'validation_error');
  }
  const channelId = Number(channelIdRaw);
  if (!Number.isFinite(channelId) || channelId <= 0 || !Number.isInteger(channelId)) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }
  const channelUserID = channelUserIdValue(body.channel_user_id, body.telegram_user_id);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }

  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }

  if (!DECIMAL_PATTERN.test(amountRaw)) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }

  let result: Awaited<ReturnType<typeof createWalletRechargePayment>>;
  try {
    result = await createWalletRechargePayment(
      c.db,
      c.env,
      {
        userId,
        channelId,
        amount: amountRaw,
        clientIp: clientIp(c),
        requestScheme: c.url.protocol.replace(':', ''),
      },
      c,
    );
  } catch (err) {
    console.error('[channel] wallet recharge create failed', userId, err);
    return channelFail(c, 400, 400, t(c.locale, 'error.payment_create_failed'), 'payment_create_failed');
  }

  const payment = result.payment;
  const paymentBlock: Record<string, unknown> = {
    id: payment.id,
    amount: moneyStr(payment.amount),
    fee_amount: moneyStr(payment.fee_amount),
    fee_policy: payment.fee_policy,
    fee_currency: rowString(result.recharge.currency),
    currency: payment.currency,
    status: payment.status,
    interaction_mode: payment.interaction_mode,
    pay_url: payment.pay_url,
    qr_code: payment.qr_code,
    expires_at: payment.expired_at,
    ...extractCryptoWalletFields(payment),
  };
  return channelOk(c, {
    recharge_no: rowString(result.recharge.recharge_no),
    payment: paymentBlock,
  });
}

// ---------- member levels ----------

export async function channelListMemberLevels(c: Ctx): Promise<Response> {
  const locale = q(c, 'locale', 'zh-CN') || 'zh-CN';
  try {
    const rows = await c.db.all<Record<string, unknown>>(
      'SELECT * FROM member_levels WHERE is_active = TRUE AND deleted_at IS NULL ORDER BY sort_order DESC, id ASC',
    );
    const items = rows.map((row) => ({
      id: rowInt(row.id),
      name: resolveLocalizedJson(rowJson(row.name_json, {}), locale, 'zh-CN'),
      slug: rowString(row.slug),
      icon: rowString(row.icon),
      discount_rate: Number(moneyStr(row.discount_rate)),
      recharge_threshold: Number(moneyStr(row.recharge_threshold)),
      spend_threshold: Number(moneyStr(row.spend_threshold)),
      is_default: rowBool(row.is_default),
      sort_order: rowInt(row.sort_order),
    }));
    return channelOk(c, { items });
  } catch (err) {
    console.error('[channel] member levels list failed', err);
    return channelFail(c, 500, 500, t(c.locale, 'error.internal_error'), 'internal_error');
  }
}

// ---------- gift card ----------

class GiftCardRedeemError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'GiftCardRedeemError';
  }
}

function giftCardErrorResponse(c: Ctx, code: string): Response {
  switch (code) {
    case 'gift_card_invalid':
      return channelFail(c, 400, 400, t(c.locale, 'error.gift_card_invalid'), 'gift_card_invalid');
    case 'gift_card_not_found':
      return channelFail(c, 404, 404, t(c.locale, 'error.gift_card_not_found'), 'gift_card_not_found');
    case 'gift_card_expired':
      return channelFail(c, 400, 400, t(c.locale, 'error.gift_card_expired'), 'gift_card_expired');
    case 'gift_card_disabled':
      return channelFail(c, 400, 400, t(c.locale, 'error.gift_card_disabled'), 'gift_card_disabled');
    case 'gift_card_redeemed':
      return channelFail(c, 400, 400, t(c.locale, 'error.gift_card_redeemed'), 'gift_card_redeemed');
    default:
      return channelFail(c, 500, 500, t(c.locale, 'error.gift_card_redeem_failed'), 'gift_card_redeem_failed');
  }
}

function validateGiftCardForRedeem(card: Record<string, unknown> | null, nowMs: number): string {
  if (!card) return 'gift_card_not_found';
  const status = rowString(card.status);
  if (status === 'redeemed') return 'gift_card_redeemed';
  if (status === 'disabled') return 'gift_card_disabled';
  if (status !== 'active') return 'gift_card_invalid';
  const expiresAt = rowTime(card.expires_at);
  if (expiresAt && new Date(expiresAt).getTime() < nowMs) return 'gift_card_expired';
  if (parseMoney(card.amount) <= 0n) return 'gift_card_invalid';
  return '';
}

export async function channelRedeemGiftCard(c: Ctx): Promise<Response> {
  const body = await readJson<Record<string, unknown>>(c);
  const codeRaw = str(body.code);
  if (!codeRaw) {
    return channelFail(c, 400, 400, requiredFieldMessage(c, 'Code'), 'validation_error');
  }
  const channelUserID = channelUserIdValue(body.channel_user_id, body.telegram_user_id);
  if (!channelUserID) {
    return channelFail(c, 400, 400, t(c.locale, 'error.bad_request'), 'validation_error');
  }

  let userId: number;
  try {
    userId = await provisionChannelUserID(c, identityFromChannelUserID(channelUserID));
  } catch (err) {
    return channelIdentityErrorResponse(c, err);
  }

  const code = codeRaw.toUpperCase();
  const nowMs = Date.now();
  const card = await c.db.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE code = ? AND deleted_at IS NULL', [code]);
  const invalid = validateGiftCardForRedeem(card, nowMs);
  if (invalid) return giftCardErrorResponse(c, invalid);

  const cardId = rowInt(card!.id);
  const amount = parseMoney(card!.amount);
  const currency = rowString(card!.currency) || 'CNY';
  const remark = `礼品卡兑换：${rowString(card!.code)}`;
  const reference = `gift_card:${cardId}`;

  try {
    await ensureWalletAccount(c.db, userId);
    const txnId = await c.db.nextId('wallet_transactions');
    const nowIso = new Date(nowMs).toISOString();
    await c.db.tx(async (tx) => {
      const locked = await tx.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE id = ? AND deleted_at IS NULL', [cardId]);
      const lockedInvalid = validateGiftCardForRedeem(locked, nowMs);
      if (lockedInvalid) throw new GiftCardRedeemError(lockedInvalid);
      const accountRow = await tx.get<Record<string, unknown>>(
        'SELECT balance FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
        [userId],
      );
      if (!accountRow) throw new GiftCardRedeemError('gift_card_redeem_failed');
      await tx.run(
        `UPDATE gift_cards SET status = 'redeemed', redeemed_user_id = ?, redeemed_at = ?, wallet_txn_id = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND deleted_at IS NULL`,
        [userId, nowIso, txnId, nowIso, cardId],
      );
      await tx.guard(`(SELECT status FROM gift_cards WHERE id = ${cardId}) = 'redeemed'`);
      await creditWalletInTx(
        tx,
        {
          userId,
          amount,
          type: 'gift_card_redeem',
          reference,
          remark,
          currency,
          txnId,
        },
        nowIso,
      );
    });
    const txnRow = await c.db.get<Record<string, unknown>>('SELECT balance_after FROM wallet_transactions WHERE id = ?', [txnId]);
    const balanceAfter = parseMoney(txnRow?.balance_after ?? 0);
    return channelOk(c, {
      gift_card: {
        id: cardId,
        name: rowString(card!.name),
        code: rowString(card!.code),
        amount: formatMoney(amount),
        currency,
        status: 'redeemed',
        redeemed_at: nowIso,
      },
      wallet: { balance: formatMoney(balanceAfter) },
      transaction: {
        id: txnId,
        type: 'gift_card_redeem',
        direction: 'in',
        amount: formatMoney(amount),
        balance_after: formatMoney(balanceAfter),
        remark,
        created_at: nowIso,
      },
      wallet_delta: formatMoney(amount),
    });
  } catch (err) {
    if (err instanceof GiftCardRedeemError) {
      if (err.code !== 'conflict') return giftCardErrorResponse(c, err.code);
      const latest = await c.db.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE id = ? AND deleted_at IS NULL', [cardId]);
      const reason = validateGiftCardForRedeem(latest, Date.now());
      return giftCardErrorResponse(c, reason || 'gift_card_redeemed');
    }
    const latest = await c.db.get<Record<string, unknown>>('SELECT * FROM gift_cards WHERE id = ? AND deleted_at IS NULL', [cardId]);
    if (latest && rowString(latest.status) === 'redeemed') {
      return giftCardErrorResponse(c, 'gift_card_redeemed');
    }
    console.error('[channel] gift card redeem failed', userId, code, err);
    return giftCardErrorResponse(c, 'gift_card_redeem_failed');
  }
}
