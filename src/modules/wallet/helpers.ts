import { rowInt, rowString, type Db, type Tx } from '../../core/db';
import { formatMoney, parseMoney } from '../../core/money';
import type { OrderEntity } from '../order/service';
import { ensureWalletAccount, findWalletTransactionByReference } from './service';

export { ensureWalletAccount, findWalletTransactionByReference };

export interface WalletTxnInput {
  userId: number;
  amount: bigint;
  type: string;
  reference: string;
  remark: string;
  currency: string;
  orderId?: number | null;
  rechargeOrderId?: number | null;
  operatorAdminId?: number | null;
  txnId: number;
}

export async function creditWalletInTx(
  tx: Tx,
  balanceBefore: bigint,
  input: WalletTxnInput,
  nowIso: string,
): Promise<{ balanceBefore: bigint; balanceAfter: bigint }> {
  const balanceAfter = balanceBefore + input.amount;
  await tx.run(`UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL`, [
    formatMoney(balanceAfter),
    nowIso,
    input.userId,
  ]);
  await tx.guard(
    `(SELECT balance FROM wallet_accounts WHERE user_id = ${input.userId} AND deleted_at IS NULL) = ${formatMoney(balanceAfter)}`,
  );
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.txnId,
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
  input: WalletTxnInput,
  nowIso: string,
): Promise<{ balanceBefore: bigint; balanceAfter: bigint }> {
  if (balanceBefore < input.amount) throw new Error('insufficient_balance');
  const balanceAfter = balanceBefore - input.amount;
  await tx.run(
    `UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL AND balance >= ?`,
    [formatMoney(balanceAfter), nowIso, input.userId, formatMoney(input.amount)],
  );
  await tx.guard(
    `(SELECT balance FROM wallet_accounts WHERE user_id = ${input.userId} AND deleted_at IS NULL) = ${formatMoney(balanceAfter)}`,
  );
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.txnId,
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

export async function orderAllocationReference(tx: Tx, orderId: number, action: string): Promise<string> {
  const normalized = (action || '').trim() || 'wallet';
  const base = `order:${orderId}:${normalized}`;
  if (!orderId) return base;
  const row = await tx.get<{ cnt: unknown }>(
    'SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE order_id = ? AND type = ? AND deleted_at IS NULL',
    [orderId, normalized],
  );
  const count = rowInt(row?.cnt);
  if (count <= 0) return base;
  return `${base}:${count + 1}`;
}

/**
 * Apply wallet balance to an order inside the caller's transaction (Go ApplyWalletBalance).
 * The wallet account must already exist (ensureWalletAccount called before the transaction).
 */
export async function applyOrderWalletBalanceInTx(
  tx: Tx,
  order: OrderEntity,
  useBalance: boolean,
  nowIso: string,
  txnId: number,
): Promise<bigint> {
  if (!useBalance) return parseMoney(order.wallet_paid_amount);
  if (order.user_id === 0) throw new Error('wallet_not_supported_for_guest');
  const existingPaid = parseMoney(order.wallet_paid_amount);
  if (existingPaid > 0n) return existingPaid;
  const total = parseMoney(order.total_amount);
  if (total <= 0n) return 0n;
  const account = await tx.get<Record<string, unknown>>(
    'SELECT * FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
    [order.user_id],
  );
  const available = account ? parseMoney(account.balance) : 0n;
  if (available <= 0n) return 0n;
  const deduct = available > total ? total : available;
  const reference = await orderAllocationReference(tx, order.id, 'order_pay');
  const existing = await tx.get<Record<string, unknown>>(
    'SELECT * FROM wallet_transactions WHERE reference = ? AND deleted_at IS NULL',
    [reference],
  );
  if (existing) return parseMoney(existing.amount);
  const before = available;
  const after = before - deduct;
  if (after < 0n) throw new Error('insufficient_balance');
  await tx.run('UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL', [
    formatMoney(after),
    nowIso,
    order.user_id,
  ]);
  await tx.guard(
    `(SELECT balance FROM wallet_accounts WHERE user_id = ${order.user_id} AND deleted_at IS NULL) = ${formatMoney(after)}`,
  );
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     VALUES (?, ?, NULL, ?, NULL, 'order_pay', 'out', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txnId,
      order.user_id,
      order.id,
      formatMoney(deduct),
      formatMoney(before),
      formatMoney(after),
      order.currency || 'CNY',
      reference,
      '订单余额支付',
      nowIso,
      nowIso,
    ],
  );
  const onlineAmount = total - deduct < 0n ? 0n : total - deduct;
  await tx.run(
    'UPDATE orders SET wallet_paid_amount = ?, online_paid_amount = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL',
    [formatMoney(deduct), formatMoney(onlineAmount), nowIso, order.id],
  );
  order.wallet_paid_amount = formatMoney(deduct);
  order.online_paid_amount = formatMoney(onlineAmount);
  order.updated_at = nowIso;
  return deduct;
}

/**
 * Release a previously allocated order wallet balance inside the caller's transaction
 * (Go ReleaseWalletBalance). The wallet account must already exist.
 */
export async function releaseOrderWalletBalanceInTx(
  tx: Tx,
  order: OrderEntity,
  transactionType: string,
  remark: string,
  nowIso: string,
  txnId: number,
): Promise<bigint> {
  if (!order || order.user_id === 0) return 0n;
  const amount = parseMoney(order.wallet_paid_amount);
  if (amount <= 0n) return 0n;
  const reference = await orderAllocationReference(tx, order.id, transactionType);
  const existing = await tx.get<Record<string, unknown>>(
    'SELECT * FROM wallet_transactions WHERE reference = ? AND deleted_at IS NULL',
    [reference],
  );
  if (existing) return parseMoney(existing.amount);
  const total = parseMoney(order.total_amount);
  await tx.run(
    `UPDATE orders SET wallet_paid_amount = '0.00', online_paid_amount = ?, updated_at = ? WHERE id = ? AND wallet_paid_amount = ? AND deleted_at IS NULL`,
    [formatMoney(total), nowIso, order.id, formatMoney(amount)],
  );
  await tx.guard(`(SELECT wallet_paid_amount FROM orders WHERE id = ${order.id}) = 0`);
  const account = await tx.get<Record<string, unknown>>(
    'SELECT * FROM wallet_accounts WHERE user_id = ? AND deleted_at IS NULL',
    [order.user_id],
  );
  const before = account ? parseMoney(account.balance) : 0n;
  const after = before + amount;
  if (!account) {
    throw new Error('wallet_account_not_found');
  }
  await tx.run('UPDATE wallet_accounts SET balance = ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL', [
    formatMoney(after),
    nowIso,
    order.user_id,
  ]);
  await tx.guard(
    `(SELECT balance FROM wallet_accounts WHERE user_id = ${order.user_id} AND deleted_at IS NULL) = ${formatMoney(after)}`,
  );
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     VALUES (?, ?, NULL, ?, NULL, ?, 'in', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txnId,
      order.user_id,
      order.id,
      transactionType,
      formatMoney(amount),
      formatMoney(before),
      formatMoney(after),
      order.currency || 'CNY',
      reference,
      (remark || '').trim() || '订单余额退回',
      nowIso,
      nowIso,
    ],
  );
  order.wallet_paid_amount = '0.00';
  order.online_paid_amount = formatMoney(total);
  order.updated_at = nowIso;
  return amount;
}

export function walletAccountBalance(row: Record<string, unknown> | null): bigint {
  if (!row) return 0n;
  return parseMoney(rowString(row.balance));
}

export { rowInt };
