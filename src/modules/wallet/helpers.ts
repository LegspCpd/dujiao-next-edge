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

export async function releaseOrderWalletBalanceInTx(
  db: Db,
  order: OrderEntity,
  transactionType: string,
  remark: string,
): Promise<void> {
  const walletPaid = parseMoney(order.wallet_paid_amount);
  if (order.user_id === 0 || walletPaid <= 0n) return;
  const reference = `order:${order.id}:${transactionType}`;
  const existing = await findWalletTransactionByReference(db, reference);
  if (existing) return;
  const account = await ensureWalletAccount(db, order.user_id);
  const before = parseMoney(account.balance);
  const txnId = await db.nextId('wallet_transactions');
  const nowIso = new Date().toISOString();
  await db.tx(async (tx) => {
    await creditWalletInTx(
      tx,
      before,
      {
        userId: order.user_id,
        amount: walletPaid,
        type: transactionType,
        reference,
        remark,
        currency: order.currency,
        orderId: order.id,
        txnId,
      },
      nowIso,
    );
    await tx.run(
      `UPDATE orders SET wallet_paid_amount = '0.00', online_paid_amount = total_amount, updated_at = ? WHERE id = ?`,
      [nowIso, order.id],
    );
  });
  order.wallet_paid_amount = '0.00';
  order.online_paid_amount = order.total_amount;
}

export function walletAccountBalance(row: Record<string, unknown> | null): bigint {
  if (!row) return 0n;
  return parseMoney(rowString(row.balance));
}

export { rowInt };
