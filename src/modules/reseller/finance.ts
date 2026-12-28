import { randomHex } from '../../core/crypto';
import { nowIso, rowInt, rowString, type Db, type Queryable } from '../../core/db';
import type { Ctx } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';
import {
  BALANCE_STATUS,
  LEDGER_STATUS,
  PROFILE_STATUS,
  ResellerError,
  SETTLEMENT_STATUS,
  WITHDRAW_DISABLED_REASON,
  WITHDRAW_STATUS,
  adminBalanceResp,
  adminLedgerResp,
  adminWithdrawResp,
  balanceResp,
  centsStr,
  ledgerResp,
  toBalanceAccount,
  toLedgerEntry,
  toWithdrawRequest,
  withdrawResp,
  type ResellerBalanceAccountRow,
  type ResellerLedgerEntryRow,
  type ResellerProfileRow,
  type ResellerWithdrawRequestRow,
} from './common';
import { getProfileByID, getProfileByUserID } from './management';

export function requireActiveProfile(profile: ResellerProfileRow | null): void {
  if (!profile) throw new ResellerError('not_opened');
  if (profile.status !== PROFILE_STATUS.active) throw new ResellerError('profile_inactive');
  if (profile.settlement_status && profile.settlement_status !== SETTLEMENT_STATUS.normal) {
    throw new ResellerError('settlement_unavailable');
  }
}

export function withdrawAvailability(profile: ResellerProfileRow | null): { enabled: boolean; reason: string } {
  if (!profile) return { enabled: false, reason: '' };
  if (profile.status !== PROFILE_STATUS.active) {
    return { enabled: false, reason: WITHDRAW_DISABLED_REASON.profileInactive };
  }
  if (profile.settlement_status && profile.settlement_status !== SETTLEMENT_STATUS.normal) {
    return { enabled: false, reason: WITHDRAW_DISABLED_REASON.settlementUnavailable };
  }
  return { enabled: true, reason: '' };
}

async function requireProfileByUser(c: Ctx, userId: number): Promise<ResellerProfileRow> {
  if (!userId) throw new ResellerError('not_opened');
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) throw new ResellerError('not_opened');
  return profile;
}

// ---------- balance refresh (inside tx) ----------

export async function sumLedgerAmountGroupedByStatus(
  tx: Queryable,
  resellerId: number,
  currency: string,
  statuses: string[],
): Promise<Map<string, bigint>> {
  const result = new Map<string, bigint>();
  if (!resellerId || !currency || !statuses.length) return result;
  const placeholders = statuses.map(() => '?').join(', ');
  const rows = await tx.all(
    `SELECT status, COALESCE(SUM(amount), 0) AS total FROM reseller_ledger_entries
      WHERE reseller_id = ? AND currency = ? AND status IN (${placeholders}) AND deleted_at IS NULL
      GROUP BY status`,
    [resellerId, currency, ...statuses],
  );
  for (const row of rows) {
    result.set(rowString(row.status), parseMoney(row.total));
  }
  return result;
}

async function getOrCreateBalanceAccount(
  tx: Queryable,
  resellerId: number,
  currency: string,
  now: string,
  newId: number,
  lockClause = '',
): Promise<ResellerBalanceAccountRow> {
  const row = await tx.get(
    `SELECT * FROM reseller_balance_accounts WHERE reseller_id = ? AND currency = ? AND deleted_at IS NULL LIMIT 1${lockClause}`,
    [resellerId, currency],
  );
  if (row) return toBalanceAccount(row);
  await tx.run(
    `INSERT INTO reseller_balance_accounts
       (id, reseller_id, currency, status, available_amount_cache, locked_amount_cache, negative_amount_cache,
        last_ledger_entry_id, risk_note, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, '0.00', '0.00', '0.00', 0, '', ?, ?, NULL)`,
    [newId, resellerId, currency, BALANCE_STATUS.normal, now, now],
  );
  const created = await tx.get('SELECT * FROM reseller_balance_accounts WHERE id = ? LIMIT 1', [newId]);
  return toBalanceAccount(created!);
}

export async function refreshBalanceAccount(
  tx: Queryable,
  resellerId: number,
  currencyRaw: string,
  now: string,
  newBalanceId: number,
  lockClause = '',
): Promise<void> {
  const currency = (currencyRaw || '').trim();
  if (!resellerId || !currency) return;
  const account = await getOrCreateBalanceAccount(tx, resellerId, currency, now, newBalanceId, lockClause);
  const sums = await sumLedgerAmountGroupedByStatus(tx, resellerId, currency, [LEDGER_STATUS.available, LEDGER_STATUS.locked]);
  const available = sums.get(LEDGER_STATUS.available) ?? 0n;
  const locked = sums.get(LEDGER_STATUS.locked) ?? 0n;
  const net = available;
  let negative = 0n;
  let status = account.status;
  if (net < 0n) {
    negative = -net;
    status = BALANCE_STATUS.negativeBalance;
  } else if (status === BALANCE_STATUS.negativeBalance) {
    status = BALANCE_STATUS.normal;
  }
  await tx.run(
    `UPDATE reseller_balance_accounts
        SET status = ?, available_amount_cache = ?, locked_amount_cache = ?, negative_amount_cache = ?, updated_at = ?
      WHERE id = ? AND deleted_at IS NULL`,
    [status, formatMoney(net), formatMoney(locked), formatMoney(negative), now, account.id],
  );
}

// ---------- user finance queries ----------

export async function getUserFinanceDashboard(
  c: Ctx,
  userId: number,
): Promise<{
  opened: boolean;
  profile: ResellerProfileRow | null;
  balances: ResellerBalanceAccountRow[];
  withdrawEnabled: boolean;
  withdrawDisabledReason: string;
}> {
  if (!userId) return { opened: false, profile: null, balances: [], withdrawEnabled: false, withdrawDisabledReason: '' };
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) return { opened: false, profile: null, balances: [], withdrawEnabled: false, withdrawDisabledReason: '' };
  const rows = await c.db.all(
    'SELECT * FROM reseller_balance_accounts WHERE reseller_id = ? AND deleted_at IS NULL ORDER BY currency ASC, id DESC LIMIT 100',
    [profile.id],
  );
  const availability = withdrawAvailability(profile);
  return {
    opened: true,
    profile,
    balances: rows.map(toBalanceAccount),
    withdrawEnabled: availability.enabled,
    withdrawDisabledReason: availability.reason,
  };
}

export async function listUserBalanceAccounts(
  c: Ctx,
  userId: number,
  filter: { page: number; pageSize: number; status?: string },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const profile = await requireProfileByUser(c, userId);
  requireActiveProfile(profile);
  const where = ['deleted_at IS NULL', 'reseller_id = ?'];
  const params: unknown[] = [profile.id];
  const status = (filter.status || '').trim();
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM reseller_balance_accounts WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT * FROM reseller_balance_accounts WHERE ${whereSql} ORDER BY currency ASC, id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { rows: rows.map((row) => balanceResp(toBalanceAccount(row))), total };
}

export async function listUserLedgerEntries(
  c: Ctx,
  userId: number,
  filter: { page: number; pageSize: number; type?: string; status?: string; orderId?: number },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const profile = await requireProfileByUser(c, userId);
  requireActiveProfile(profile);
  const where = ['deleted_at IS NULL', 'reseller_id = ?'];
  const params: unknown[] = [profile.id];
  const type = (filter.type || '').trim();
  if (type) {
    where.push('type = ?');
    params.push(type);
  }
  const status = (filter.status || '').trim();
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  if (filter.orderId && filter.orderId > 0) {
    where.push('order_id = ?');
    params.push(filter.orderId);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM reseller_ledger_entries WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT * FROM reseller_ledger_entries WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { rows: rows.map((row) => ledgerResp(toLedgerEntry(row))), total };
}

export async function listUserWithdrawRequests(
  c: Ctx,
  userId: number,
  filter: { page: number; pageSize: number; status?: string },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const profile = await requireProfileByUser(c, userId);
  requireActiveProfile(profile);
  const where = ['deleted_at IS NULL', 'reseller_id = ?'];
  const params: unknown[] = [profile.id];
  const status = (filter.status || '').trim();
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM reseller_withdraw_requests WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT * FROM reseller_withdraw_requests WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  return { rows: rows.map((row) => withdrawResp(toWithdrawRequest(row))), total };
}

// ---------- withdraw apply / review ----------

export interface WithdrawApplyInput {
  amountCents: bigint;
  currency: string;
  channel: string;
  account: string;
}

async function getWithdrawRequestByID(db: Db, id: number): Promise<ResellerWithdrawRequestRow | null> {
  if (!id) return null;
  const row = await db.get('SELECT * FROM reseller_withdraw_requests WHERE id = ? AND deleted_at IS NULL LIMIT 1', [id]);
  return row ? toWithdrawRequest(row) : null;
}

export async function applyUserWithdraw(c: Ctx, userId: number, input: WithdrawApplyInput): Promise<ResellerWithdrawRequestRow> {
  if (!userId) throw new ResellerError('accounting_unavailable');
  const profile = await getProfileByUserID(c.db, userId);
  if (!profile) throw new ResellerError('not_opened');
  requireActiveProfile(profile);

  const amount = input.amountCents;
  const currency = (input.currency || '').trim();
  const channel = (input.channel || '').trim();
  const account = (input.account || '').trim();
  if (amount <= 0n) throw new ResellerError('withdraw_amount_invalid');
  if (!currency) throw new ResellerError('withdraw_currency_unavailable');
  if (!channel || !account) throw new ResellerError('withdraw_amount_invalid');

  const withdrawId = await c.db.nextId('reseller_withdraw_requests');
  const splitLedgerId = await c.db.nextId('reseller_ledger_entries');
  const balanceId = await c.db.nextId('reseller_balance_accounts');
  const refreshBalanceId = await c.db.nextId('reseller_balance_accounts');
  const now = nowIso();
  const lockClause = c.db.dialect === 'postgres' ? ' FOR UPDATE' : '';

  await c.db.tx(async (tx) => {
    const balance = await getOrCreateBalanceAccount(tx, profile.id, currency, now, balanceId, lockClause);
    if (
      balance.status === BALANCE_STATUS.negativeBalance ||
      balance.status === BALANCE_STATUS.frozenReview ||
      balance.status === BALANCE_STATUS.disabled
    ) {
      throw new ResellerError('balance_account_frozen');
    }
    const sums = await sumLedgerAmountGroupedByStatus(tx, profile.id, currency, [LEDGER_STATUS.available]);
    const available = sums.get(LEDGER_STATUS.available) ?? 0n;
    if (amount > available) throw new ResellerError('withdraw_insufficient');

    const ledgerRows = await tx.all(
      `SELECT * FROM reseller_ledger_entries
        WHERE reseller_id = ? AND currency = ? AND status = ? AND withdraw_request_id IS NULL AND amount > 0 AND deleted_at IS NULL
        ORDER BY available_at ASC, id ASC${lockClause}`,
      [profile.id, currency, LEDGER_STATUS.available],
    );
    let remaining = amount;
    const selectedIds: number[] = [];
    for (const raw of ledgerRows) {
      if (remaining <= 0n) break;
      const row = toLedgerEntry(raw);
      const rowAmount = parseMoney(row.amount);
      if (rowAmount <= 0n) continue;
      if (rowAmount <= remaining) {
        selectedIds.push(row.id);
        remaining -= rowAmount;
        continue;
      }
      const lockAmount = remaining;
      const remainAmount = rowAmount - lockAmount;
      await tx.run('UPDATE reseller_ledger_entries SET amount = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL', [
        formatMoney(lockAmount),
        now,
        row.id,
      ]);
      await tx.run(
        `INSERT INTO reseller_ledger_entries
           (id, reseller_id, order_id, type, amount, currency, idempotency_key, metadata_json, status, available_at,
            withdraw_request_id, remark, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)`,
        [
          splitLedgerId,
          row.reseller_id,
          row.order_id,
          row.type,
          formatMoney(remainAmount),
          row.currency,
          `split:${row.id}:${Date.now()}:${randomHex(8)}`,
          row.metadata_json ? JSON.stringify(row.metadata_json) : null,
          LEDGER_STATUS.available,
          row.available_at,
          row.remark,
          now,
          now,
        ],
      );
      selectedIds.push(row.id);
      remaining = 0n;
      break;
    }
    if (remaining > 0n) throw new ResellerError('withdraw_insufficient');

    await tx.run(
      `INSERT INTO reseller_withdraw_requests
         (id, reseller_id, amount, fee_amount, currency, channel, account, status, reject_reason, processed_by,
          processed_at, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, '0.00', ?, ?, ?, ?, '', NULL, NULL, ?, ?, NULL)`,
      [withdrawId, profile.id, formatMoney(amount), currency, channel, account, WITHDRAW_STATUS.pending, now, now],
    );
    if (selectedIds.length) {
      const placeholders = selectedIds.map(() => '?').join(', ');
      await tx.run(
        `UPDATE reseller_ledger_entries SET status = ?, withdraw_request_id = ?, updated_at = ?
          WHERE id IN (${placeholders}) AND deleted_at IS NULL AND status = ? AND withdraw_request_id IS NULL`,
        [LEDGER_STATUS.locked, withdrawId, now, ...selectedIds, LEDGER_STATUS.available],
      );
      await tx.guard(
        `(SELECT COUNT(*) FROM reseller_ledger_entries WHERE withdraw_request_id = ${withdrawId} AND status = '${LEDGER_STATUS.locked}' AND deleted_at IS NULL) = ${selectedIds.length}`,
      );
    }
    await tx.guard(`(SELECT COUNT(*) FROM reseller_withdraw_requests WHERE id = ${withdrawId}) = 1`);
    await refreshBalanceAccount(tx, profile.id, currency, now, refreshBalanceId, lockClause);
  });

  const created = await getWithdrawRequestByID(c.db, withdrawId);
  if (!created) throw new ResellerError('not_found');
  return created;
}

export async function reviewWithdraw(
  c: Ctx,
  adminId: number,
  withdrawId: number,
  action: string,
  rejectReason: string,
  feeCents: bigint,
): Promise<ResellerWithdrawRequestRow> {
  if (!withdrawId) throw new ResellerError('not_found');
  const act = (action || '').trim().toLowerCase();
  if (act !== 'reject' && act !== 'pay') throw new ResellerError('withdraw_status_invalid');
  const refreshBalanceId = await c.db.nextId('reseller_balance_accounts');
  const now = nowIso();
  const lockClause = c.db.dialect === 'postgres' ? ' FOR UPDATE' : '';

  await c.db.tx(async (tx) => {
    const raw = await tx.get(
      `SELECT * FROM reseller_withdraw_requests WHERE id = ? AND deleted_at IS NULL LIMIT 1${lockClause}`,
      [withdrawId],
    );
    if (!raw) throw new ResellerError('not_found');
    const req = toWithdrawRequest(raw);
    if (req.status !== WITHDRAW_STATUS.pending) throw new ResellerError('withdraw_status_invalid');

    if (act === 'reject') {
      await tx.run(
        `UPDATE reseller_ledger_entries SET status = ?, withdraw_request_id = NULL, updated_at = ?
          WHERE withdraw_request_id = ? AND status = ? AND deleted_at IS NULL`,
        [LEDGER_STATUS.available, now, withdrawId, LEDGER_STATUS.locked],
      );
      await tx.run(
        `UPDATE reseller_withdraw_requests
            SET status = ?, reject_reason = ?, fee_amount = '0.00', processed_by = ?, processed_at = ?, updated_at = ?
          WHERE id = ? AND status = ? AND deleted_at IS NULL`,
        [WITHDRAW_STATUS.rejected, rejectReason.trim(), adminId, now, now, withdrawId, WITHDRAW_STATUS.pending],
      );
      await tx.guard(
        `(SELECT COUNT(*) FROM reseller_withdraw_requests WHERE id = ${withdrawId} AND status = '${WITHDRAW_STATUS.rejected}') = 1`,
      );
    } else {
      const amountCents = parseMoney(req.amount);
      if (feeCents < 0n || feeCents >= amountCents) throw new ResellerError('withdraw_fee_invalid');
      await tx.run(
        `UPDATE reseller_ledger_entries SET status = ?, updated_at = ?
          WHERE withdraw_request_id = ? AND status = ? AND deleted_at IS NULL`,
        [LEDGER_STATUS.withdrawn, now, withdrawId, LEDGER_STATUS.locked],
      );
      await tx.run(
        `UPDATE reseller_withdraw_requests
            SET status = ?, fee_amount = ?, reject_reason = '', processed_by = ?, processed_at = ?, updated_at = ?
          WHERE id = ? AND status = ? AND deleted_at IS NULL`,
        [WITHDRAW_STATUS.paid, formatMoney(feeCents), adminId, now, now, withdrawId, WITHDRAW_STATUS.pending],
      );
      await tx.guard(
        `(SELECT COUNT(*) FROM reseller_withdraw_requests WHERE id = ${withdrawId} AND status = '${WITHDRAW_STATUS.paid}') = 1`,
      );
    }
    await refreshBalanceAccount(tx, req.reseller_id, req.currency, now, refreshBalanceId, lockClause);
  });

  const updated = await getWithdrawRequestByID(c.db, withdrawId);
  if (!updated) throw new ResellerError('not_found');
  return updated;
}

// ---------- admin finance queries ----------

interface AdminProfileFilter {
  resellerId?: number;
  userId?: number;
  keyword?: string;
  accountColumn?: string;
}

function applyAdminProfileFilters(
  where: string[],
  params: unknown[],
  joins: string[],
  table: string,
  filter: AdminProfileFilter,
): void {
  if (filter.resellerId && filter.resellerId > 0) {
    where.push(`${table}.reseller_id = ?`);
    params.push(filter.resellerId);
  }
  const keyword = (filter.keyword || '').trim();
  const userId = filter.userId && filter.userId > 0 ? filter.userId : 0;
  if (!userId && !keyword) return;
  joins.push(`LEFT JOIN reseller_profiles rp_filter ON rp_filter.id = ${table}.reseller_id AND rp_filter.deleted_at IS NULL`);
  joins.push('LEFT JOIN users u_filter ON u_filter.id = rp_filter.user_id AND u_filter.deleted_at IS NULL');
  if (userId) {
    where.push('rp_filter.user_id = ?');
    params.push(userId);
  }
  if (!keyword) return;
  const like = `%${keyword}%`;
  const conditions = ['u_filter.email LIKE ?', 'u_filter.display_name LIKE ?'];
  const args: unknown[] = [like, like];
  if (/^\d+$/.test(keyword) && Number(keyword) > 0) {
    conditions.push('rp_filter.id = ?');
    args.push(Number(keyword));
  }
  if (filter.accountColumn) {
    conditions.push(`${filter.accountColumn} LIKE ?`);
    args.push(like);
  }
  where.push(`(${conditions.join(' OR ')})`);
  params.push(...args);
}

async function loadProcessor(db: Db, adminId: number | null): Promise<{ id: number; username: string } | null> {
  if (!adminId) return null;
  const row = await db.get('SELECT id, username FROM admins WHERE id = ? AND deleted_at IS NULL LIMIT 1', [adminId]);
  if (!row) return null;
  return { id: rowInt(row.id), username: rowString(row.username) };
}

export async function listAdminLedgerEntries(
  c: Ctx,
  filter: {
    page: number;
    pageSize: number;
    resellerId?: number;
    userId?: number;
    keyword?: string;
    currency?: string;
    type?: string;
    status?: string;
    orderId?: number;
    orderNo?: string;
    createdFrom?: string | null;
    createdTo?: string | null;
  },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = ['reseller_ledger_entries.deleted_at IS NULL'];
  const params: unknown[] = [];
  const joins: string[] = [];
  applyAdminProfileFilters(where, params, joins, 'reseller_ledger_entries', {
    resellerId: filter.resellerId,
    userId: filter.userId,
    keyword: filter.keyword,
  });
  const currency = (filter.currency || '').trim();
  if (currency) {
    where.push('reseller_ledger_entries.currency = ?');
    params.push(currency);
  }
  const type = (filter.type || '').trim();
  if (type) {
    where.push('reseller_ledger_entries.type = ?');
    params.push(type);
  }
  const status = (filter.status || '').trim();
  if (status) {
    where.push('reseller_ledger_entries.status = ?');
    params.push(status);
  }
  if (filter.orderId && filter.orderId > 0) {
    where.push('reseller_ledger_entries.order_id = ?');
    params.push(filter.orderId);
  }
  const orderNo = (filter.orderNo || '').trim();
  if (orderNo) {
    joins.push('LEFT JOIN orders o_filter ON o_filter.id = reseller_ledger_entries.order_id AND o_filter.deleted_at IS NULL');
    where.push('o_filter.order_no = ?');
    params.push(orderNo);
  }
  if (filter.createdFrom) {
    where.push('reseller_ledger_entries.created_at >= ?');
    params.push(filter.createdFrom);
  }
  if (filter.createdTo) {
    where.push('reseller_ledger_entries.created_at <= ?');
    params.push(filter.createdTo);
  }
  const whereSql = where.join(' AND ');
  const joinSql = joins.join(' ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_ledger_entries ${joinSql} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT reseller_ledger_entries.* FROM reseller_ledger_entries ${joinSql}
      WHERE ${whereSql}
      ORDER BY reseller_ledger_entries.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const out: Array<Record<string, unknown>> = [];
  const profileCache = new Map<number, ResellerProfileRow | null>();
  for (const row of rows) {
    const entry = toLedgerEntry(row);
    let profile = profileCache.get(entry.reseller_id);
    if (profile === undefined) {
      profile = await getProfileByID(c.db, entry.reseller_id);
      profileCache.set(entry.reseller_id, profile);
    }
    let order: Record<string, unknown> | null = null;
    if (entry.order_id) {
      const orderRow = await c.db.get('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL LIMIT 1', [entry.order_id]);
      if (orderRow) {
        order = {
          id: rowInt(orderRow.id),
          order_no: rowString(orderRow.order_no),
          status: rowString(orderRow.status),
          currency: rowString(orderRow.currency),
          total_amount: formatMoney(parseMoney(orderRow.total_amount)),
          created_at: orderRow.created_at ?? null,
        };
      }
    }
    out.push(adminLedgerResp(entry, profile, order));
  }
  return { rows: out, total };
}

export async function listAdminBalanceAccounts(
  c: Ctx,
  filter: { page: number; pageSize: number; resellerId?: number; userId?: number; keyword?: string; currency?: string; status?: string },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = ['reseller_balance_accounts.deleted_at IS NULL'];
  const params: unknown[] = [];
  const joins: string[] = [];
  applyAdminProfileFilters(where, params, joins, 'reseller_balance_accounts', {
    resellerId: filter.resellerId,
    userId: filter.userId,
    keyword: filter.keyword,
  });
  const currency = (filter.currency || '').trim();
  if (currency) {
    where.push('reseller_balance_accounts.currency = ?');
    params.push(currency);
  }
  const status = (filter.status || '').trim();
  if (status) {
    where.push('reseller_balance_accounts.status = ?');
    params.push(status);
  }
  const whereSql = where.join(' AND ');
  const joinSql = joins.join(' ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_balance_accounts ${joinSql} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT reseller_balance_accounts.* FROM reseller_balance_accounts ${joinSql}
      WHERE ${whereSql}
      ORDER BY reseller_balance_accounts.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const out: Array<Record<string, unknown>> = [];
  const profileCache = new Map<number, ResellerProfileRow | null>();
  for (const row of rows) {
    const account = toBalanceAccount(row);
    let profile = profileCache.get(account.reseller_id);
    if (profile === undefined) {
      profile = await getProfileByID(c.db, account.reseller_id);
      profileCache.set(account.reseller_id, profile);
    }
    out.push(adminBalanceResp(account, profile));
  }
  return { rows: out, total };
}

export async function listAdminWithdrawRequests(
  c: Ctx,
  filter: {
    page: number;
    pageSize: number;
    resellerId?: number;
    userId?: number;
    keyword?: string;
    currency?: string;
    status?: string;
    createdFrom?: string | null;
    createdTo?: string | null;
  },
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where = ['reseller_withdraw_requests.deleted_at IS NULL'];
  const params: unknown[] = [];
  const joins: string[] = [];
  applyAdminProfileFilters(where, params, joins, 'reseller_withdraw_requests', {
    resellerId: filter.resellerId,
    userId: filter.userId,
    keyword: filter.keyword,
    accountColumn: 'reseller_withdraw_requests.account',
  });
  const currency = (filter.currency || '').trim();
  if (currency) {
    where.push('reseller_withdraw_requests.currency = ?');
    params.push(currency);
  }
  const status = (filter.status || '').trim();
  if (status) {
    where.push('reseller_withdraw_requests.status = ?');
    params.push(status);
  }
  if (filter.createdFrom) {
    where.push('reseller_withdraw_requests.created_at >= ?');
    params.push(filter.createdFrom);
  }
  if (filter.createdTo) {
    where.push('reseller_withdraw_requests.created_at <= ?');
    params.push(filter.createdTo);
  }
  const whereSql = where.join(' AND ');
  const joinSql = joins.join(' ');
  const countRow = await c.db.get<{ total: unknown }>(
    `SELECT COUNT(*) AS total FROM reseller_withdraw_requests ${joinSql} WHERE ${whereSql}`,
    params,
  );
  const total = rowInt(countRow?.total);
  const page = filter.page < 1 ? 1 : filter.page;
  const pageSize = filter.pageSize < 1 ? 20 : filter.pageSize;
  const rows = await c.db.all(
    `SELECT reseller_withdraw_requests.* FROM reseller_withdraw_requests ${joinSql}
      WHERE ${whereSql}
      ORDER BY reseller_withdraw_requests.id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const out: Array<Record<string, unknown>> = [];
  const profileCache = new Map<number, ResellerProfileRow | null>();
  for (const row of rows) {
    const req = toWithdrawRequest(row);
    let profile = profileCache.get(req.reseller_id);
    if (profile === undefined) {
      profile = await getProfileByID(c.db, req.reseller_id);
      profileCache.set(req.reseller_id, profile);
    }
    const processor = await loadProcessor(c.db, req.processed_by);
    out.push(adminWithdrawResp(req, profile, processor));
  }
  return { rows: out, total };
}

export { centsStr };
