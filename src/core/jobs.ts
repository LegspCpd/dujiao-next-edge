import type { Cache } from './cache';
import { rowInt, type Db } from './db';
import { attachOrderRelations, cancelOrderWithChildren, mapOrderRow, ORDER_STATUS, type OrderEntity } from '../modules/order/service';

export interface ScheduledResult {
  expiredOrders: number;
  expiredPayments: number;
}

export async function runScheduledJobs(db: Db, _cache: Cache): Promise<ScheduledResult> {
  const now = new Date().toISOString();
  const result: ScheduledResult = { expiredOrders: 0, expiredPayments: 0 };

  const expiredPayments = await db.run(
    `UPDATE payments SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ? AND deleted_at IS NULL`,
    [now, now],
  );
  result.expiredPayments = expiredPayments.changes;

  const rows = await db.all<Record<string, unknown>>(
    `SELECT * FROM orders WHERE parent_id IS NULL AND status = ? AND expires_at IS NOT NULL AND expires_at < ? AND deleted_at IS NULL ORDER BY id ASC LIMIT 200`,
    [ORDER_STATUS.pendingPayment, now],
  );
  for (const row of rows) {
    try {
      const order = (await attachOrderRelations(db, mapOrderRow(row) as OrderEntity)) as OrderEntity;
      if (order.status !== ORDER_STATUS.pendingPayment) continue;
      await cancelOrderWithChildren(db, order, true);
      result.expiredOrders += 1;
    } catch (err) {
      console.error('[jobs] cancel expired order failed', rowInt(row.id), err);
    }
  }
  return result;
}
