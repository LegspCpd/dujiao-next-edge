import type { Cache } from './cache';
import { rowInt, type Db } from './db';
import type { Ctx } from './http';
import { attachOrderRelations, cancelOrderWithChildren, mapOrderRow, ORDER_STATUS, type OrderEntity } from '../modules/order/service';
import { syncAcceptedProcurementOrders } from '../modules/procurement/service';
import { processPendingBroadcasts } from '../modules/telegram/service';
import { confirmDueLedgerEntries } from '../modules/reseller/accounting';
import { confirmDueCommissions } from '../modules/affiliate/service';
import { dispatchNotificationEvent } from '../modules/notification/service';
import { expireWalletRechargePayment } from '../modules/payment/service';
import { getOrderConfig } from './settings';
import { getUpstreamSyncConfig, syncAllStock } from '../modules/catalog/mapping/service';
import { retryPendingDownstreamCallbacks } from '../modules/downstreamcallback/service';

export interface ScheduledResult {
  expiredOrders: number;
  expiredPayments: number;
  expiredRecharges: number;
  confirmedLedgerEntries: number;
  downstreamCallbacks: number;
}

export async function runScheduledJobs(db: Db, _cache: Cache, c?: Ctx): Promise<ScheduledResult> {
  const now = new Date().toISOString();
  const result: ScheduledResult = {
    expiredOrders: 0,
    expiredPayments: 0,
    expiredRecharges: 0,
    confirmedLedgerEntries: 0,
    downstreamCallbacks: 0,
  };

  const orderCfg = await getOrderConfig(db);
  const rechargeCutoff = new Date(Date.now() - orderCfg.payment_expire_minutes * 60000).toISOString();
  const expiredRechargeRows = await db.all<Record<string, unknown>>(
    `SELECT id FROM payments WHERE deleted_at IS NULL AND order_id = 0 AND status IN ('initiated', 'pending')
      AND expired_at IS NULL AND created_at IS NOT NULL AND created_at < ? ORDER BY id ASC LIMIT 200`,
    [rechargeCutoff],
  );
  for (const row of expiredRechargeRows) {
    try {
      await expireWalletRechargePayment(db, rowInt(row.id));
      result.expiredRecharges += 1;
    } catch (err) {
      console.error('[jobs] expire wallet recharge payment failed', rowInt(row.id), err);
    }
  }

  const expiredPayments = await db.run(
    `UPDATE payments SET status = 'expired', expired_at = ?, updated_at = ?
      WHERE order_id <> 0 AND status IN ('initiated', 'pending') AND expired_at IS NOT NULL AND expired_at < ? AND deleted_at IS NULL`,
    [now, now, now],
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
      await cancelOrderWithChildren(db, order, true, 'order_expired_canceled');
      result.expiredOrders += 1;
    } catch (err) {
      console.error('[jobs] cancel expired order failed', rowInt(row.id), err);
    }
  }
  try {
    result.confirmedLedgerEntries = await confirmDueLedgerEntries(db, new Date(now));
  } catch (err) {
    console.error('[jobs] reseller confirm ledger failed', err);
  }
  try {
    await confirmDueCommissions(db, new Date(now));
  } catch (err) {
    console.error('[jobs] affiliate confirm commissions failed', err);
  }
  try {
    result.downstreamCallbacks = await retryPendingDownstreamCallbacks(db, new Date(now));
  } catch (err) {
    console.error('[jobs] downstream callback retry failed', err);
  }
  if (c) {
    try {
      const syncCfg = await getUpstreamSyncConfig(db);
      await syncAllStock(c, syncCfg);
    } catch (err) {
      console.error('[jobs] upstream sync stock failed', err);
    }
    try {
      await syncAcceptedProcurementOrders(c);
    } catch (err) {
      console.error('[jobs] procurement sync failed', err);
    }
    try {
      await processPendingBroadcasts(c);
    } catch (err) {
      console.error('[jobs] telegram broadcast sync failed', err);
    }
    try {
      await dispatchNotificationEvent(c, {
        eventType: 'exception_alert_check',
        bizType: 'dashboard_alert',
        bizId: 0,
        data: { message: 'scheduled_inventory_alert_check' },
      });
    } catch (err) {
      console.error('[jobs] notification alert check failed', err);
    }
  }
  return result;
}
