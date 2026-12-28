import { utf8 } from '../../core/crypto';
import type { Ctx } from '../../core/http';
import { validateOutboundUrl } from '../../core/net';
import { rowBool, rowInt, rowIntOrNull, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { attachOrderRelations, mapOrderRow, type OrderEntity } from '../order/service';
import { HEADER_API_KEY, HEADER_SIGNATURE, HEADER_TIMESTAMP, signUpstream } from '../upstream/adapter';

const MAX_CALLBACK_RETRIES = 5;
const CALLBACK_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000];
const SIGNATURE_PATH = '/api/v1/upstream/callback';

export interface DownstreamRefRow {
  id: number;
  order_id: number;
  api_credential_id: number;
  downstream_order_no: string;
  callback_url: string;
  callback_status: string;
  callback_retry_count: number;
  last_callback_at: string | null;
}

function mapRef(row: Record<string, unknown>): DownstreamRefRow {
  return {
    id: rowInt(row.id),
    order_id: rowInt(row.order_id),
    api_credential_id: rowInt(row.api_credential_id),
    downstream_order_no: rowString(row.downstream_order_no),
    callback_url: rowString(row.callback_url),
    callback_status: rowString(row.callback_status) || 'pending',
    callback_retry_count: rowInt(row.callback_retry_count),
    last_callback_at: rowTime(row.last_callback_at),
  };
}

async function getRefByOrderId(db: Db, orderId: number): Promise<DownstreamRefRow | null> {
  if (!orderId) return null;
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM downstream_order_refs WHERE order_id = ? ORDER BY id DESC LIMIT 1',
    [orderId],
  );
  return row ? mapRef(row) : null;
}

async function getRefById(db: Db, refId: number): Promise<DownstreamRefRow | null> {
  if (!refId) return null;
  const row = await db.get<Record<string, unknown>>('SELECT * FROM downstream_order_refs WHERE id = ? LIMIT 1', [refId]);
  return row ? mapRef(row) : null;
}

function deliveredFulfillment(order: OrderEntity): Record<string, unknown> | null {
  let source = order.fulfillment;
  if (!source) {
    for (const child of order.children) {
      if (child.fulfillment) {
        source = child.fulfillment;
        break;
      }
    }
  }
  if (!source || source.status !== 'delivered') return null;
  return {
    type: source.type,
    status: source.status,
    payload: source.payload,
    delivery_data: source.logistics_json ?? {},
    ...(source.delivered_at ? { delivered_at: source.delivered_at } : {}),
  };
}

async function credentialActive(db: Db, credentialId: number): Promise<{ apiKey: string; apiSecret: string } | null> {
  const cred = await db.get<Record<string, unknown>>('SELECT * FROM api_credentials WHERE id = ? AND deleted_at IS NULL', [credentialId]);
  if (!cred) return null;
  if (rowString(cred.status) !== 'approved' || !rowBool(cred.is_active)) return null;
  const user = await db.get<Record<string, unknown>>('SELECT status FROM users WHERE id = ? AND deleted_at IS NULL', [rowInt(cred.user_id)]);
  if (!user || rowString(user.status).toLowerCase() !== 'active') return null;
  return { apiKey: rowString(cred.api_key), apiSecret: rowString(cred.api_secret) };
}

async function deliverCallback(
  url: string,
  apiKey: string,
  apiSecret: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const bodyText = JSON.stringify(payload);
  const bodyBytes = utf8(bodyText);
  const timestamp = Number(payload.timestamp ?? Math.floor(Date.now() / 1000));
  const signature = await signUpstream(apiSecret, 'POST', SIGNATURE_PATH, timestamp, bodyBytes);
  try {
    const target = await validateOutboundUrl(url);
    const res = await fetch(target.toString(), {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        [HEADER_API_KEY]: apiKey,
        [HEADER_TIMESTAMP]: String(timestamp),
        [HEADER_SIGNATURE]: signature,
      },
      body: bodyText,
      signal: AbortSignal.timeout(15000),
    });
    if (res.status >= 300 && res.status < 400) return false;
    const text = await res.text().catch(() => '');
    if (res.status !== 200) return false;
    try {
      const parsed = JSON.parse(text);
      return Boolean(parsed && typeof parsed === 'object' && parsed.ok === true);
    } catch {
      return false;
    }
  } catch (err) {
    console.warn('[downstreamcallback] request failed', url, err);
    return false;
  }
}

export async function sendDownstreamCallback(db: Db, refId: number): Promise<void> {
  const ref = await getRefById(db, refId);
  if (!ref) return;
  if (!ref.callback_url.trim()) return;
  const orderRow = await db.get<Record<string, unknown>>('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL', [ref.order_id]);
  if (!orderRow) return;
  const order = await attachOrderRelations(db, mapOrderRow(orderRow) as OrderEntity);
  const cred = await credentialActive(db, ref.api_credential_id);
  const nowIso = new Date().toISOString();
  if (!cred) {
    await db.run("UPDATE downstream_order_refs SET callback_status = 'failed', updated_at = ? WHERE id = ?", [nowIso, ref.id]);
    return;
  }
  const event = order.status === 'delivered' || order.status === 'completed' ? 'order.fulfilled' : 'order.status_changed';
  const fulfillment = deliveredFulfillment(order);
  const timestamp = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    event,
    order_id: order.id,
    order_no: order.order_no,
    downstream_order_no: ref.downstream_order_no,
    status: order.status,
    ...(fulfillment ? { fulfillment } : {}),
    timestamp,
  };
  const ok = await deliverCallback(ref.callback_url, cred.apiKey, cred.apiSecret, payload);
  if (ok) {
    await db.run(
      "UPDATE downstream_order_refs SET callback_status = 'sent', last_callback_at = ?, updated_at = ? WHERE id = ?",
      [nowIso, nowIso, ref.id],
    );
    return;
  }
  const retryCount = ref.callback_retry_count + 1;
  const status = retryCount >= MAX_CALLBACK_RETRIES ? 'failed' : 'pending';
  await db.run(
    'UPDATE downstream_order_refs SET callback_status = ?, callback_retry_count = ?, last_callback_at = ?, updated_at = ? WHERE id = ?',
    [status, retryCount, nowIso, nowIso, ref.id],
  );
}

export async function enqueueDownstreamCallback(db: Db, orderId: number, c?: Ctx): Promise<void> {
  if (!orderId) return;
  try {
    let ref = await getRefByOrderId(db, orderId);
    if (!ref) {
      const orderRow = await db.get<Record<string, unknown>>('SELECT id, parent_id FROM orders WHERE id = ? AND deleted_at IS NULL', [orderId]);
      const parentId = orderRow ? rowIntOrNull(orderRow.parent_id) : null;
      if (!parentId) return;
      ref = await getRefByOrderId(db, parentId);
      if (!ref) return;
    }
    if (!ref.callback_url.trim()) return;
    if (ref.callback_status !== 'pending') {
      await db.run(
        "UPDATE downstream_order_refs SET callback_status = 'pending', callback_retry_count = 0, updated_at = ? WHERE id = ?",
        [new Date().toISOString(), ref.id],
      );
    }
    const refId = ref.id;
    if (c) {
      c.waitUntil(
        sendDownstreamCallback(db, refId).catch((err) => {
          console.warn('[downstreamcallback] background send failed', refId, err);
        }),
      );
      return;
    }
    await sendDownstreamCallback(db, refId);
  } catch (err) {
    console.warn('[downstreamcallback] enqueue failed', orderId, err);
  }
}

export async function retryPendingDownstreamCallbacks(db: Db, now: Date = new Date()): Promise<number> {
  const rows = await db.all<Record<string, unknown>>(
    "SELECT * FROM downstream_order_refs WHERE callback_status = 'pending' AND callback_url IS NOT NULL AND callback_url <> '' ORDER BY id ASC LIMIT 100",
  );
  let sent = 0;
  for (const row of rows) {
    const ref = mapRef(row);
    if (ref.last_callback_at) {
      const lastMs = new Date(ref.last_callback_at).getTime();
      const index = Math.max(0, Math.min(ref.callback_retry_count - 1, CALLBACK_RETRY_DELAYS_MS.length - 1));
      const delay = CALLBACK_RETRY_DELAYS_MS[index];
      if (Number.isFinite(lastMs) && now.getTime() - lastMs < delay) continue;
    }
    await sendDownstreamCallback(db, ref.id);
    sent += 1;
  }
  return sent;
}

export { rowJson };
