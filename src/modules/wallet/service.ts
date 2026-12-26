import { rowInt, rowString, rowTime, type Db, type Tx } from '../../core/db';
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
}

export async function creditWalletInTx(
  tx: Tx,
  balanceBefore: bigint,
  input: WalletCreditInput,
  nowIso: string,
): Promise<{ balanceBefore: bigint; balanceAfter: bigint }> {
  const balanceAfter = balanceBefore + input.amount;
  await tx.run(
    `UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL`,
    [formatMoney(balanceAfter), nowIso, input.userId],
  );
  await tx.guard(`(SELECT balance FROM wallet_accounts WHERE user_id = ${input.userId} AND deleted_at IS NULL) = ${formatMoney(balanceAfter)}`);
  const txnId = input.txnId ?? 0;
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txnId,
      input.userId,
      input.operatorAdminId ?? null,
      input.orderId ?? null,
      input.rechargeOrderId ?? null,
      input.type,
      formatMoney(input.amount),
      formatMoney(balanceBefore),
      formatMoney(balanceAfter),
      input.currency || 'CNY',
      input.reference,
      input.remark,
      nowIso,
      nowIso,
    ],
  );
  return { balanceBefore, balanceAfter };
}

export async function debitWalletInTx(
  tx: Tx,
  balanceBefore: bigint,
  input: WalletCreditInput,
  nowIso: string,
): Promise<{ balanceBefore: bigint; balanceAfter: bigint }> {
  if (balanceBefore < input.amount) throw new ApiError(400, 'error.insufficient_balance');
  const balanceAfter = balanceBefore - input.amount;
  await tx.run(
    `UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL AND balance >= ?`,
    [formatMoney(balanceAfter), nowIso, input.userId, formatMoney(input.amount)],
  );
  await tx.guard(`(SELECT balance FROM wallet_accounts WHERE user_id = ${input.userId} AND deleted_at IS NULL) = ${formatMoney(balanceAfter)}`);
  const txnId = input.txnId ?? 0;
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txnId,
      input.userId,
      input.operatorAdminId ?? null,
      input.orderId ?? null,
      input.rechargeOrderId ?? null,
      input.type,
      formatMoney(input.amount),
      formatMoney(balanceBefore),
      formatMoney(balanceAfter),
      input.currency || 'CNY',
      input.reference,
      input.remark,
      nowIso,
      nowIso,
    ],
  );
  return { balanceBefore, balanceAfter };
}

export async function findWalletTransactionByReference(db: Db, reference: string): Promise<Record<string, unknown> | null> {
  return db.get<Record<string, unknown>>('SELECT * FROM wallet_transactions WHERE reference = ? AND deleted_at IS NULL', [reference]);
}

export async function creditWalletDirect(
  db: Db,
  input: WalletCreditInput,
): Promise<{ balanceBefore: bigint; balanceAfter: bigint }> {
  const existing = await findWalletTransactionByReference(db, input.reference);
  if (existing) {
    return {
      balanceBefore: parseMoney(existing.balance_before),
      balanceAfter: parseMoney(existing.balance_after),
    };
  }
  const account = await ensureWalletAccount(db, input.userId);
  const before = parseMoney(account.balance);
  const nowIso = new Date().toISOString();
  const txnId = await db.nextId('wallet_transactions');
  let result = { balanceBefore: before, balanceAfter: before };
  await db.tx(async (tx) => {
    result = await creditWalletInTx(tx, before, { ...input, txnId }, nowIso);
  });
  return result;
}

export async function debitWalletDirect(
  db: Db,
  input: WalletCreditInput,
): Promise<{ balanceBefore: bigint; balanceAfter: bigint }> {
  const existing = await findWalletTransactionByReference(db, input.reference);
  if (existing) {
    return {
      balanceBefore: parseMoney(existing.balance_before),
      balanceAfter: parseMoney(existing.balance_after),
    };
  }
  const account = await ensureWalletAccount(db, input.userId);
  const before = parseMoney(account.balance);
  if (before < input.amount) throw new ApiError(400, 'error.insufficient_balance');
  const nowIso = new Date().toISOString();
  const txnId = await db.nextId('wallet_transactions');
  let result = { balanceBefore: before, balanceAfter: before };
  await db.tx(async (tx) => {
    result = await debitWalletInTx(tx, before, { ...input, txnId }, nowIso);
  });
  return result;
}
