import { rowInt, rowString, type Tx } from '../../core/db';
import { formatMoney, parseMoney } from '../../core/money';
import type { OrderEntity } from '../order/service';
import {
  creditWalletInTx,
  debitWalletInTx,
  ensureWalletAccount,
  findWalletTransactionByReference,
} from './service';

export { creditWalletInTx, debitWalletInTx, ensureWalletAccount, findWalletTransactionByReference };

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
 *
 * The claim row (wallet transaction) is inserted conditionally on the account balance covering the
 * deduction and the order still having no wallet allocation; a guard aborts the transaction when the
 * claim fails so callers can retry with fresh reads. The balance is decremented atomically.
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
  const onlineAmount = total - deduct < 0n ? 0n : total - deduct;
  const amountStr = formatMoney(deduct);
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     SELECT ?, ?, NULL, ?, NULL, 'order_pay', 'out', ?, a.balance, a.balance - ?, ?, ?, ?, ?, ?
     FROM wallet_accounts a
     WHERE a.user_id = ? AND a.deleted_at IS NULL AND a.balance >= ?
       AND EXISTS (SELECT 1 FROM orders o WHERE o.id = ? AND o.deleted_at IS NULL AND o.wallet_paid_amount = 0)`,
    [
      txnId,
      order.user_id,
      order.id,
      amountStr,
      amountStr,
      order.currency || 'CNY',
      reference,
      '订单余额支付',
      nowIso,
      nowIso,
      order.user_id,
      amountStr,
      order.id,
    ],
  );
  await tx.guard(`(SELECT COUNT(*) FROM wallet_transactions WHERE id = ${txnId}) = 1`);
  await tx.run(
    `UPDATE wallet_accounts SET balance = balance - ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL AND balance >= ?`,
    [amountStr, nowIso, order.user_id, amountStr],
  );
  await tx.guard(
    `(SELECT balance FROM wallet_accounts WHERE user_id = ${order.user_id} AND deleted_at IS NULL) = (SELECT balance_after FROM wallet_transactions WHERE id = ${txnId})`,
  );
  await tx.run(
    `UPDATE orders SET wallet_paid_amount = ?, online_paid_amount = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND wallet_paid_amount = 0`,
    [amountStr, formatMoney(onlineAmount), nowIso, order.id],
  );
  order.wallet_paid_amount = amountStr;
  order.online_paid_amount = formatMoney(onlineAmount);
  order.updated_at = nowIso;
  return deduct;
}

/**
 * Release a previously allocated order wallet balance inside the caller's transaction
 * (Go ReleaseWalletBalance). The wallet account must already exist.
 *
 * The credit transaction row is inserted conditionally only when the order still carries the exact
 * allocation; every follow-up statement is conditional on that claim row, so a concurrent release
 * becomes a no-op instead of double-crediting.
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
  const amountStr = formatMoney(amount);
  const claim = `EXISTS (SELECT 1 FROM wallet_transactions WHERE id = ${txnId})`;
  await tx.run(
    `INSERT INTO wallet_transactions (id, user_id, operator_admin_id, order_id, recharge_order_id, type, direction, amount,
      balance_before, balance_after, currency, reference, remark, created_at, updated_at)
     SELECT ?, ?, NULL, ?, NULL, ?, 'in', ?, a.balance, a.balance + ?, ?, ?, ?, ?, ?
     FROM wallet_accounts a, orders o
     WHERE a.user_id = ? AND a.deleted_at IS NULL
       AND o.id = ? AND o.deleted_at IS NULL AND o.wallet_paid_amount = ?`,
    [
      txnId,
      order.user_id,
      order.id,
      transactionType,
      amountStr,
      amountStr,
      order.currency || 'CNY',
      reference,
      (remark || '').trim() || '订单余额退回',
      nowIso,
      nowIso,
      order.user_id,
      order.id,
      amountStr,
    ],
  );
  await tx.run(
    `UPDATE wallet_accounts SET balance = balance + ?, updated_at = ? WHERE user_id = ? AND deleted_at IS NULL AND ${claim}`,
    [amountStr, nowIso, order.user_id],
  );
  await tx.run(
    `UPDATE orders SET wallet_paid_amount = '0.00', online_paid_amount = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL AND ${claim}`,
    [formatMoney(total), nowIso, order.id],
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
