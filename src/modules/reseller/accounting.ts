import { addDaysIso, jsonParam, rowInt, rowString, rowTime, type Db, type Queryable, type Tx } from '../../core/db';
import { formatMoney, parseMoney } from '../../core/money';
import {
  LEDGER_STATUS,
  LEDGER_TYPE,
  ResellerError,
  absBig,
  formatRatio8,
  resellerCfg,
  roundDiv,
  toOrderSnapshot,
} from './common';
import { refreshBalanceAccount } from './finance';

export interface ProfitOrderLike {
  id: number;
  order_no: string;
  reseller_id: number | null;
  currency: string;
  wallet_paid_amount: string;
  online_paid_amount: string;
}

export interface ProfitPaymentLike {
  id: number;
  channel_id: number;
  amount: string;
  status: string;
}

export async function postOrderProfitInTx(
  tx: Tx,
  order: ProfitOrderLike,
  payment: ProfitPaymentLike | null,
  now: string,
  newLedgerId: number,
  newBalanceId: number,
  confirmDays: number,
): Promise<void> {
  if (!order.id || !order.reseller_id) return;
  const snapRow = await tx.get<Record<string, unknown>>(
    'SELECT * FROM reseller_order_snapshots WHERE order_id = ? AND deleted_at IS NULL LIMIT 1',
    [order.id],
  );
  if (!snapRow) {
    console.warn('[reseller] accounting missing snapshot skip', order.id, order.order_no);
    return;
  }
  const snapshot = toOrderSnapshot(snapRow);
  if (!snapshot.profit_eligible) return;
  const profit = parseMoney(snapshot.profit_amount);
  if (profit <= 0n) return;
  const idempotencyKey = `order_profit:${order.id}`;
  const existing = await tx.get<Record<string, unknown>>(
    'SELECT id FROM reseller_ledger_entries WHERE idempotency_key = ? LIMIT 1',
    [idempotencyKey],
  );
  if (existing) return;
  const currency = snapshot.currency.trim() || (order.currency || '').trim();
  if (!currency) throw new ResellerError('ledger_invalid_snapshot');
  const availableAt = addDaysIso(confirmDays, new Date(now));
  const metadata: Record<string, unknown> = {
    order_no: order.order_no,
    reseller_domain: snapshot.domain,
    wallet_paid_amount: order.wallet_paid_amount,
    online_paid_amount: order.online_paid_amount,
    snapshot_id: snapshot.id,
    profit_block_reason: snapshot.profit_block_reason,
  };
  if (payment) {
    metadata.payment_id = payment.id;
    metadata.payment_channel_id = payment.channel_id;
    metadata.payment_amount = payment.amount;
    metadata.payment_status = payment.status;
  }
  await tx.run(
    `INSERT INTO reseller_ledger_entries
       (id, reseller_id, order_id, type, amount, currency, idempotency_key, metadata_json, status, available_at,
        withdraw_request_id, remark, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', ?, ?, NULL)`,
    [
      newLedgerId,
      snapshot.reseller_id,
      order.id,
      LEDGER_TYPE.orderProfit,
      formatMoney(profit),
      currency,
      idempotencyKey,
      jsonParam(metadata),
      LEDGER_STATUS.pendingConfirm,
      availableAt,
      now,
      now,
    ],
  );
  await refreshBalanceAccount(tx, snapshot.reseller_id, currency, now, newBalanceId);
}

export interface RefundOrderLike {
  id: number;
  order_no: string;
  reseller_id: number | null;
  total_amount: string;
  currency: string;
}

export interface RefundRecordLike {
  id: number;
  type: string;
  amount: string;
  currency: string;
}

export async function handleRefundDeduct(
  db: Queryable,
  env: Record<string, unknown>,
  order: RefundOrderLike,
  refundRecord: RefundRecordLike,
  refundedBefore: bigint,
  preallocated?: { ledgerId?: number; balanceId?: number },
): Promise<void> {
  if (!order.id || !order.reseller_id || !refundRecord.id) return;
  const refundAmountRaw = parseMoney(refundRecord.amount);
  if (refundAmountRaw <= 0n) return;
  const snapRow = await db.get<Record<string, unknown>>(
    'SELECT * FROM reseller_order_snapshots WHERE order_id = ? AND deleted_at IS NULL LIMIT 1',
    [order.id],
  );
  if (!snapRow) {
    console.warn('[reseller] refund missing snapshot skip', order.id, order.order_no, refundRecord.id);
    return;
  }
  const snapshot = toOrderSnapshot(snapRow);
  if (!snapshot.profit_eligible) return;
  const profit = parseMoney(snapshot.profit_amount);
  if (profit <= 0n) return;
  let orderAmount = parseMoney(snapshot.reseller_amount);
  if (orderAmount <= 0n) orderAmount = parseMoney(order.total_amount);
  if (orderAmount <= 0n) throw new ResellerError('ledger_invalid_snapshot');
  const remainingBefore = orderAmount - refundedBefore;
  if (remainingBefore <= 0n) return;
  let refundAmount = refundAmountRaw;
  if (refundAmount > remainingBefore) refundAmount = remainingBefore;
  const deductedRow = await db.get<Record<string, unknown>>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM reseller_ledger_entries
      WHERE order_id = ? AND type = ? AND deleted_at IS NULL`,
    [order.id, LEDGER_TYPE.refundDeduct],
  );
  const deductedSoFar = absBig(parseMoney(deductedRow?.total));
  const remainingProfit = profit - deductedSoFar;
  if (remainingProfit <= 0n) return;
  let deduct = roundDiv(profit * refundAmount, orderAmount);
  const fullyRefunded = refundedBefore + refundAmount >= orderAmount;
  if (fullyRefunded || deduct > remainingProfit) deduct = remainingProfit;
  if (deduct <= 0n) return;

  const allocationItems: Array<Record<string, unknown>> = [];
  const rawItems =
    snapshot.pricing_snapshot_json && Array.isArray((snapshot.pricing_snapshot_json as any).items)
      ? ((snapshot.pricing_snapshot_json as any).items as unknown[])
      : [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const itemProfit = parseMoney(item.profit_amount ?? 0);
    const itemDeduct = roundDiv(itemProfit * deduct, profit);
    if (itemDeduct <= 0n) continue;
    allocationItems.push({
      order_item_id: String(item.order_item_id ?? '').trim(),
      refund_ratio: formatRatio8(refundAmount, orderAmount),
      original_profit_amount: formatMoney(itemProfit),
      deduct_amount: formatMoney(itemDeduct),
    });
  }

  const now = new Date().toISOString();
  const confirmDays = resellerCfg(env).settlementConfirmDays;
  let deductStatus: string = LEDGER_STATUS.available;
  let deductAvailableAt: string | null = null;
  const profitEntry = await db.get<Record<string, unknown>>(
    'SELECT * FROM reseller_ledger_entries WHERE idempotency_key = ? LIMIT 1',
    [`order_profit:${order.id}`],
  );
  if (profitEntry && rowString(profitEntry.status) === LEDGER_STATUS.pendingConfirm) {
    deductStatus = LEDGER_STATUS.pendingConfirm;
    deductAvailableAt = rowTime(profitEntry.available_at) ?? addDaysIso(confirmDays, new Date(now));
  }
  const currency = snapshot.currency.trim() || (refundRecord.currency || '').trim() || (order.currency || '').trim();
  if (!currency) throw new ResellerError('ledger_invalid_snapshot');
  const metadata = {
    refund_record_id: refundRecord.id,
    refund_type: refundRecord.type,
    refund_amount: formatMoney(refundAmount),
    refunded_before: formatMoney(refundedBefore),
    refund_allocation_json: {
      refund_record_id: refundRecord.id,
      order_id: order.id,
      refund_amount: formatMoney(refundAmount),
      order_amount: formatMoney(orderAmount),
      items: allocationItems,
    },
    snapshot_id: snapshot.id,
    deduct_status: deductStatus,
  };
  const idempotencyKey = `refund_deduct:${refundRecord.id}`;
  const write = async (tx: Queryable, ledgerId: number, balanceId: number): Promise<void> => {
    const existing = await tx.get<Record<string, unknown>>(
      'SELECT id FROM reseller_ledger_entries WHERE idempotency_key = ? LIMIT 1',
      [idempotencyKey],
    );
    if (existing) return;
    await tx.run(
      `INSERT INTO reseller_ledger_entries
         (id, reseller_id, order_id, type, amount, currency, idempotency_key, metadata_json, status, available_at,
          withdraw_request_id, remark, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, '', ?, ?, NULL)`,
      [
        ledgerId,
        snapshot.reseller_id,
        order.id,
        LEDGER_TYPE.refundDeduct,
        formatMoney(-deduct),
        currency,
        idempotencyKey,
        jsonParam(metadata),
        deductStatus,
        deductAvailableAt,
        now,
        now,
      ],
    );
    await refreshBalanceAccount(tx, snapshot.reseller_id, currency, now, balanceId);
  };
  if (preallocated && preallocated.ledgerId && preallocated.balanceId) {
    await write(db, preallocated.ledgerId, preallocated.balanceId);
    return;
  }
  const ledgerId = await (db as Db).nextId('reseller_ledger_entries');
  const balanceId = await (db as Db).nextId('reseller_balance_accounts');
  await (db as Db).tx(async (tx) => {
    await write(tx, ledgerId, balanceId);
  });
}

export async function confirmDueLedgerEntries(db: Db, now: Date = new Date()): Promise<number> {
  const nowStr = now.toISOString();
  const scopes = await db.all<Record<string, unknown>>(
    `SELECT DISTINCT reseller_id, currency FROM reseller_ledger_entries
      WHERE status = ? AND available_at IS NOT NULL AND available_at <= ? AND deleted_at IS NULL`,
    [LEDGER_STATUS.pendingConfirm, nowStr],
  );
  if (!scopes.length) return 0;
  const countRow = await db.get<Record<string, unknown>>(
    `SELECT COUNT(*) AS total FROM reseller_ledger_entries
      WHERE status = ? AND available_at IS NOT NULL AND available_at <= ? AND deleted_at IS NULL`,
    [LEDGER_STATUS.pendingConfirm, nowStr],
  );
  const affected = rowInt(countRow?.total);
  const balanceIds: number[] = [];
  for (let i = 0; i < scopes.length; i++) balanceIds.push(await db.nextId('reseller_balance_accounts'));
  await db.tx(async (tx) => {
    await tx.run(
      `UPDATE reseller_ledger_entries SET status = ?, updated_at = ?
        WHERE status = ? AND available_at IS NOT NULL AND available_at <= ? AND deleted_at IS NULL`,
      [LEDGER_STATUS.available, nowStr, LEDGER_STATUS.pendingConfirm, nowStr],
    );
    for (let i = 0; i < scopes.length; i++) {
      await refreshBalanceAccount(tx, rowInt(scopes[i].reseller_id), rowString(scopes[i].currency), nowStr, balanceIds[i]);
    }
  });
  return affected;
}
