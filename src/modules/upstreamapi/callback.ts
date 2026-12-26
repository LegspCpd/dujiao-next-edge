import { rowInt } from '../../core/db';
import { jsonResponse, readBodyBytes, type Ctx } from '../../core/http';
import { handleUpstreamCallback } from '../procurement/service';
import { decryptConnectionSecret, toConnection } from '../siteconnection/service';
import {
  HEADER_API_KEY,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  isTimestampValid,
  parseTimestamp,
  verifyUpstreamSignature,
  type UpstreamFulfillment,
} from '../upstream/adapter';

const MAX_CALLBACK_BODY_BYTES = 1 << 20;

function callbackFail(c: Ctx, message: string): Response {
  return jsonResponse({ ok: false, message }, 200);
}

function mapCallbackStatus(status: string): string {
  const normalized = status.trim().toLowerCase();
  switch (normalized) {
    case 'delivered':
    case 'completed':
    case 'fulfilled':
      return 'delivered';
    case 'canceled':
    case 'cancelled':
      return 'canceled';
    default:
      return normalized;
  }
}

interface CallbackPayload {
  event?: unknown;
  order_id?: unknown;
  order_no?: unknown;
  downstream_order_no?: unknown;
  status?: unknown;
  fulfillment?: {
    type?: unknown;
    status?: unknown;
    payload?: unknown;
    delivery_data?: unknown;
    delivered_at?: unknown;
  } | null;
  timestamp?: unknown;
}

export async function upstreamHandleCallback(c: Ctx): Promise<Response> {
  const apiKey = (c.request.headers.get(HEADER_API_KEY) || '').trim();
  const timestampStr = (c.request.headers.get(HEADER_TIMESTAMP) || '').trim();
  const signature = (c.request.headers.get(HEADER_SIGNATURE) || '').trim();
  if (!apiKey || !timestampStr || !signature) {
    return callbackFail(c, 'missing authentication headers');
  }

  const timestamp = parseTimestamp(timestampStr);
  if (!timestamp) return callbackFail(c, 'invalid timestamp');
  if (!isTimestampValid(timestamp)) return callbackFail(c, 'timestamp expired');

  let connRow: Record<string, unknown> | null;
  try {
    connRow = await c.db.get<Record<string, unknown>>(
      'SELECT * FROM site_connections WHERE api_key = ? AND deleted_at IS NULL LIMIT 1',
      [apiKey],
    );
  } catch (err) {
    console.error('[upstream] callback lookup connection failed', apiKey, err);
    return callbackFail(c, 'internal error');
  }
  if (!connRow) return callbackFail(c, 'invalid api key');
  const conn = toConnection(connRow);
  if (conn.status !== 'active') return callbackFail(c, 'invalid api key');

  const body = await readBodyBytes(c);
  if (body.length > MAX_CALLBACK_BODY_BYTES) return callbackFail(c, 'failed to read request body');

  let apiSecret: string;
  try {
    apiSecret = await decryptConnectionSecret(c, conn.api_secret);
  } catch (err) {
    console.error('[upstream] callback secret decrypt failed', conn.id, err);
    return callbackFail(c, 'internal error');
  }

  const valid = await verifyUpstreamSignature(apiSecret, 'POST', '/api/v1/upstream/callback', signature, timestamp, body);
  if (!valid) {
    console.warn('[upstream] callback signature invalid', apiKey);
    return callbackFail(c, 'signature verification failed');
  }

  let payload: CallbackPayload;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return callbackFail(c, 'invalid request body');
    payload = parsed as CallbackPayload;
  } catch {
    return callbackFail(c, 'invalid request body');
  }

  const downstreamOrderNo = String(payload.downstream_order_no ?? '').trim();
  const statusRaw = String(payload.status ?? '').trim();
  if (!downstreamOrderNo || !statusRaw) return callbackFail(c, 'missing required fields');

  let procOrderRow: Record<string, unknown> | null;
  try {
    procOrderRow = await c.db.get<Record<string, unknown>>(
      'SELECT * FROM procurement_orders WHERE local_order_no = ? AND deleted_at IS NULL LIMIT 1',
      [downstreamOrderNo],
    );
  } catch (err) {
    console.error('[upstream] callback procurement lookup failed', downstreamOrderNo, err);
    return callbackFail(c, 'internal error');
  }
  if (!procOrderRow) {
    console.warn('[upstream] callback procurement not found', downstreamOrderNo, payload.order_id);
    return callbackFail(c, 'procurement order not found');
  }

  const procOrderId = rowInt(procOrderRow.id);
  const procConnectionId = rowInt(procOrderRow.connection_id);
  const procUpstreamOrderId = rowInt(procOrderRow.upstream_order_id);
  const payloadOrderId = Number(payload.order_id ?? 0) || 0;
  if (procConnectionId !== conn.id || (procUpstreamOrderId !== 0 && payloadOrderId !== procUpstreamOrderId)) {
    console.warn('[upstream] callback ownership mismatch', apiKey, conn.id, procConnectionId, downstreamOrderNo, payloadOrderId, procUpstreamOrderId);
    return callbackFail(c, 'procurement order not found');
  }

  let fulfillment: UpstreamFulfillment | null = null;
  if (payload.fulfillment && typeof payload.fulfillment === 'object') {
    const f = payload.fulfillment;
    const deliveredAt = typeof f.delivered_at === 'string' && f.delivered_at ? f.delivered_at : undefined;
    fulfillment = {
      type: String(f.type ?? ''),
      status: String(f.status ?? ''),
      payload: typeof f.payload === 'string' ? f.payload : f.payload === undefined || f.payload === null ? '' : String(f.payload),
      delivery_data:
        f.delivery_data && typeof f.delivery_data === 'object' && !Array.isArray(f.delivery_data)
          ? (f.delivery_data as Record<string, unknown>)
          : {},
      ...(deliveredAt ? { delivered_at: deliveredAt } : {}),
    };
  }

  const upstreamStatus = mapCallbackStatus(statusRaw);
  try {
    await handleUpstreamCallback(c, procOrderId, upstreamStatus, fulfillment);
  } catch (err) {
    console.warn('[upstream] callback handle failed', procOrderId, upstreamStatus, err);
    return callbackFail(c, 'callback processing failed');
  }

  return jsonResponse({ ok: true, message: 'received' }, 200);
}
