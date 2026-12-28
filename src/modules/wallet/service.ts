import { isTxGuardError, rowInt, rowString, rowTime, type Db, type Tx } from '../../core/db';
import { ApiError } from '../../core/http';
import { formatMoney, parseMoney } from '../../core/money';

export interface WalletAccountRow {
  id: number;
  user_id: number;
  balance: string;
}

export function mapWalletAccount(row: Record<string, unknown>): WalletAccountRow {
  return {
    id: rowInt(row.id),
    user_id: rowInt(row.user_id),
    balance: formatMoney(parseMoney(row.balance)),
  };
}

export async function ensureWalletAccount(db: Db, userId: number): Promise<WalletAccountRow> {
  const existing = await db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
    [userId],
  );
  if (existing) return mapWalletAccount(existing);
  const now = new Date().toISOString();
  const id = await db.nextId('wallet_accounts');
  try {
    await db.run(
      `INSERT INTO wallet_accounts (id, user_id, balance, created_at, updated_at) VALUES (?, ?, '0.00', ?, ?)`,
      [id, userId, now, now],
    );
  } catch {
    // concurrent creation: fall through to re-read
  }
  const created = await db.get<Record<string, unknown>>(
    'SELECT * FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
    [userId],
  );
  if (!created) throw new ApiError(500, 'error.wallet_account_create_failed');
  return mapWalletAccount(created);
}

export async function getWalletBalance(db: Db, userId: number): Promise<string> {
  const account = await ensureWalletAccount(db, userId);
  return account.balance;
}

export async function listWalletTransactions(
  db: Db,
  userId: number,
  page: number,
  pageSize: number,
): Promise<{ items: Array<Record<string, unknown>>; total: number }> {
  const countRow = await db.get<{ total: unknown }>(
    'SELECT COUNT(*) AS total FROM wallet_transactions WHERE user_id = ? AND deleted_at IS NULL',
    [userId],
  );
  const total = rowInt(countRow?.total);
  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM wallet_transactions WHERE user_id = ? AND deleted_at IS NULL ORDER BY id DESC LIMIT ? OFFSET ?`,
    [userId, pageSize, (page - 1) * pageSize],
  );
  const items = rows.map((row) => ({
    id: rowInt(row.id),
    type: rowString(row.type),
    direction: rowString(row.direction),
    amount: formatMoney(parseMoney(row.amount)),
    balance_after: formatMoney(parseMoney(row.balance_after)),
    remark: rowString(row.remark),
    created_at: rowTime(row.created_at),
  }));
  return { items, total };
}

export interface WalletCreditInput {
  userId: number;
  amount: bigint;
  type: string;
  reference: string;
  remark: string;
  currency: string;
  orderId?: number | null;
  rechargeOrderId?: number | null;
  operatorAdminId?: number | null;
  txnId?: number;
  paymentFeeRefunded?: boolean;
  paymentFeeRefundedAmount?: bigint;
}

/**
 * Credit a wallet inside the caller's transaction.
 *
 * The balance is incremented atomically (`balance = balance + ?`) and the transaction row derives
 * `balance_before`/`balance_after` from the updated account row in the same batch, so concurrent
 * credits/debits can never lose an update. The guard only verifies the transaction row was written
 * (i.e. the account exists).
 */
export async function creditWalletInTx(tx: Tx, input: WalletCreditInput, nowIso: string): Promise<void> {
  const txnId = input.txnId ?? 0;
  if (!txnId) throw new Error('wallet_txn_id_required');
  const amount = formatMoney(input.amount);
  await tx.run(
    `UPDATE wallet_accounts SET balance = balance + ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL`,
    [amount, nowIso, input.userId],
  );
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, payment_fee_refunded, payment_fee_refunded_amount, currency, reference, remark, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, 'in', ?, balance - ?, balance, ?, ?, ?, ?, ?, ?, ?
     FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL`,
    [
      txnId,
      input.userId,
      input.operatorAdminId ?? null,
      input.orderId ?? null,
      input.rechargeOrderId ?? null,
      input.type,
      amount,
      amount,
      input.paymentFeeRefunded ?? false,
      formatMoney(input.paymentFeeRefundedAmount ?? 0n),
      input.currency || 'CNY',
      input.reference,
      input.remark,
      nowIso,
      nowIso,
      input.userId,
    ],
  );
  await tx.guard(`(SELECT COUNT(*) FROM wallet_transactions WHERE id = ${txnId}) = 1`);
}

/**
 * Debit a wallet inside the caller's transaction.
 *
 * The transaction row is inserted conditionally only when the account balance covers the amount,
 * then a guard aborts (rolls back) the transaction when the claim failed, and only then the balance
 * is decremented atomically. Callers should translate a guard failure to `error.insufficient_balance`
 * (or their domain-specific error) after re-checking the account.
 */
export async function debitWalletInTx(tx: Tx, input: WalletCreditInput, nowIso: string): Promise<void> {
  const txnId = input.txnId ?? 0;
  if (!txnId) throw new Error('wallet_txn_id_required');
  const amount = formatMoney(input.amount);
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, payment_fee_refunded, payment_fee_refunded_amount, currency, reference, remark, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, 'out', ?, balance, balance - ?, ?, ?, ?, ?, ?, ?, ?
     FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL AND balance >= ?`,
    [
      txnId,
      input.userId,
      input.operatorAdminId ?? null,
      input.orderId ?? null,
      input.rechargeOrderId ?? null,
      input.type,
      amount,
      amount,
      input.paymentFeeRefunded ?? false,
      formatMoney(input.paymentFeeRefundedAmount ?? 0n),
      input.currency || 'CNY',
      input.reference,
      input.remark,
      nowIso,
      nowIso,
      input.userId,
      amount,
    ],
  );
  await tx.guard(`(SELECT COUNT(*) FROM wallet_transactions WHERE id = ${txnId}) = 1`);
  await tx.run(
    `UPDATE wallet_accounts SET balance = balance - ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL AND balance >= ?`,
    [amount, nowIso, input.userId, amount],
  );
  await tx.guard(
    `(SELECT balance FROM wallet_accounts WHERE user_id = ${input.userId} AND deleted_at IS NULL) = (SELECT balance_after FROM wallet_transactions WHERE id = ${txnId})`,
  );
}

export async function findWalletTransactionByReference(db: Db, reference: string): Promise<Record<string, unknown> | null> {
  return db.get<Record<string, unknown>>('SELECT * FROM wallet_transactions WHERE reference = ? AND deleted_at IS NULL', [reference]);
}

export async function creditWalletDirect(db: Db, input: WalletCreditInput): Promise<void> {
  const existing = await findWalletTransactionByReference(db, input.reference);
  if (existing) return;
  await ensureWalletAccount(db, input.userId);
  const nowIso = new Date().toISOString();
  const txnId = await db.nextId('wallet_transactions');
  try {
    await db.tx(async (tx) => {
      await creditWalletInTx(tx, { ...input, txnId }, nowIso);
    });
  } catch (err) {
    const again = await findWalletTransactionByReference(db, input.reference);
    if (again) return;
    throw err;
  }
}

export async function debitWalletDirect(db: Db, input: WalletCreditInput): Promise<void> {
  const existing = await findWalletTransactionByReference(db, input.reference);
  if (existing) return;
  await ensureWalletAccount(db, input.userId);
  const nowIso = new Date().toISOString();
  const txnId = await db.nextId('wallet_transactions');
  for (let attempt = 0; ; attempt++) {
    try {
      await db.tx(async (tx) => {
        await debitWalletInTx(tx, { ...input, txnId }, nowIso);
      });
      return;
    } catch (err) {
      if (isTxGuardError(err)) {
        const account = await ensureWalletAccount(db, input.userId);
        if (parseMoney(account.balance) < input.amount) throw new ApiError(400, 'error.insufficient_balance');
        if (attempt < 2) continue;
      }
      throw err;
    }
  }
}
