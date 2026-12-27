import { utf8 } from '../../core/crypto';
import { rowString, type Db } from '../../core/db';
import type { Ctx } from '../../core/http';
import { decryptChannelSecret, findActiveChannelClientByType } from '../channelclient/routes';
import { signUpstream } from '../upstream/adapter';

async function telegramUserIdForUser(db: Db, userId: number): Promise<string> {
  if (!userId) return '';
  const row = await db.get<Record<string, unknown>>(
    "SELECT provider_user_id FROM user_oauth_identities WHERE user_id = ? AND provider = 'telegram' ORDER BY id ASC LIMIT 1",
    [userId],
  );
  return rowString(row?.provider_user_id).trim();
}

function buildBotNotifyUrl(rawUrl: string, path: string): string {
  const parsed = new URL(rawUrl.trim());
  parsed.pathname = path;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

async function sendBotNotify(c: Ctx, path: string, body: Record<string, unknown>): Promise<void> {
  const client = await findActiveChannelClientByType(c.db, 'telegram_bot');
  if (!client || !client.callback_url.trim()) return;
  let secret = '';
  try {
    secret = await decryptChannelSecret(c, client.channel_secret);
  } catch {
    return;
  }
  if (!secret) return;
  let url = '';
  try {
    url = buildBotNotifyUrl(client.callback_url, path);
  } catch {
    return;
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const bodyText = JSON.stringify(body);
  const bodyBytes = utf8(bodyText);
  const signature = await signUpstream(secret, 'POST', path, timestamp, bodyBytes);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Dujiao-Next-Channel-Key': client.channel_key,
        'Dujiao-Next-Channel-Timestamp': String(timestamp),
        'Dujiao-Next-Channel-Signature': signature,
      },
      body: bodyText,
    });
    if (res.status >= 400 && res.status < 500) {
      console.warn('[botnotify] client error', path, res.status);
    }
  } catch (err) {
    console.warn('[botnotify] request failed', path, err);
  }
}

export async function notifyBotOrderPaid(c: Ctx | undefined, order: { id: number; user_id: number }): Promise<void> {
  if (!c || !order || !order.user_id || !order.id) return;
  try {
    const telegramUserId = await telegramUserIdForUser(c.db, order.user_id);
    if (!telegramUserId) return;
    await sendBotNotify(c, '/internal/order-paid', { order_id: order.id, telegram_user_id: telegramUserId });
  } catch (err) {
    console.warn('[botnotify] order paid failed', err);
  }
}

export async function notifyBotOrderFulfilled(c: Ctx | undefined, order: { id: number; user_id: number }): Promise<void> {
  if (!c || !order || !order.user_id || !order.id) return;
  try {
    const telegramUserId = await telegramUserIdForUser(c.db, order.user_id);
    if (!telegramUserId) return;
    await sendBotNotify(c, '/internal/order-fulfilled', { order_id: order.id, telegram_user_id: telegramUserId });
  } catch (err) {
    console.warn('[botnotify] order fulfilled failed', err);
  }
}

export async function notifyBotWalletRechargeSucceeded(
  c: Ctx | undefined,
  recharge: { recharge_no: string; user_id: number; amount: string; currency: string },
): Promise<void> {
  if (!c || !recharge || !recharge.user_id || !recharge.recharge_no.trim()) return;
  try {
    const telegramUserId = await telegramUserIdForUser(c.db, recharge.user_id);
    if (!telegramUserId) return;
    await sendBotNotify(c, '/internal/wallet-recharge-succeeded', {
      recharge_no: recharge.recharge_no.trim(),
      telegram_user_id: telegramUserId,
      amount: recharge.amount,
      currency: recharge.currency.trim().toUpperCase(),
    });
  } catch (err) {
    console.warn('[botnotify] wallet recharge failed', err);
  }
}
