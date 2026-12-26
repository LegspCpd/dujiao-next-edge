import { rowBool, rowInt, rowJson, rowString, type Db } from '../../core/db';
import { cmpMoney, moneyStr, parseMoney } from '../../core/money';
import { getPaymentFeeConfig } from '../../core/settings';

export interface PaymentChannel {
  id: number;
  name: string;
  icon: string;
  provider_type: string;
  channel_type: string;
  interaction_mode: string;
  fee_rate: string;
  fixed_fee: string;
  min_amount: string;
  max_amount: string;
  hide_amount_out_range: boolean;
  payment_roles: string[];
  member_levels: number[];
  payment_types: string[];
  config_json: Record<string, any>;
  is_active: boolean;
  sort_order: number;
}

export function mapChannel(row: Record<string, unknown>): PaymentChannel {
  const roles = rowJson<unknown>(row.payment_roles, []);
  const levels = rowJson<unknown>(row.member_levels, []);
  const types = rowJson<unknown>(row.payment_types, []);
  return {
    id: rowInt(row.id),
    name: rowString(row.name),
    icon: rowString(row.icon),
    provider_type: rowString(row.provider_type),
    channel_type: rowString(row.channel_type),
    interaction_mode: rowString(row.interaction_mode),
    fee_rate: moneyStr(row.fee_rate),
    fixed_fee: moneyStr(row.fixed_fee),
    min_amount: moneyStr(row.min_amount),
    max_amount: moneyStr(row.max_amount),
    hide_amount_out_range: rowBool(row.hide_amount_out_range),
    payment_roles: Array.isArray(roles) ? roles.map(String) : [],
    member_levels: Array.isArray(levels) ? levels.map((x) => Number(x)).filter((n) => Number.isFinite(n)) : [],
    payment_types: Array.isArray(types) ? types.map(String) : [],
    config_json: rowJson<Record<string, any>>(row.config_json, {}),
    is_active: rowBool(row.is_active),
    sort_order: rowInt(row.sort_order),
  };
}

export async function listActiveChannels(db: Db): Promise<PaymentChannel[]> {
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM payment_channels WHERE deleted_at IS NULL AND is_active = ? ORDER BY sort_order DESC, id ASC',
    [true],
  );
  return rows.map(mapChannel);
}

export async function getChannelById(db: Db, id: number): Promise<PaymentChannel | null> {
  const row = await db.get<Record<string, unknown>>('SELECT * FROM payment_channels WHERE id = ? AND deleted_at IS NULL', [id]);
  return row ? mapChannel(row) : null;
}

export interface ChannelFilter {
  targetAmount?: string;
  user?: { id: number; memberLevelId: number } | null;
  paymentType?: string;
}

export function matchesChannelAmount(channel: PaymentChannel, targetAmount?: string): boolean {
  if (!targetAmount || !channel.hide_amount_out_range) return true;
  const amount = parseMoney(targetAmount);
  const min = parseMoney(channel.min_amount);
  const max = parseMoney(channel.max_amount);
  if (min > 0n && amount < min) return false;
  if (max > 0n && amount > max) return false;
  return true;
}

export function matchesChannelRole(channel: PaymentChannel, user?: { id: number } | null): boolean {
  if (!channel.payment_roles.length) return true;
  const role = user ? 'member' : 'guest';
  return channel.payment_roles.includes(role);
}

export function matchesChannelMemberLevel(channel: PaymentChannel, user?: { memberLevelId: number } | null): boolean {
  if (!channel.member_levels.length) return true;
  if (!user || !user.memberLevelId) return false;
  return channel.member_levels.includes(user.memberLevelId);
}

export function matchesChannelPaymentType(channel: PaymentChannel, paymentType?: string): boolean {
  if (!channel.payment_types.length || !paymentType) return true;
  return channel.payment_types.includes(paymentType);
}

export async function getAvailableChannels(db: Db, filter: ChannelFilter = {}): Promise<Array<Record<string, unknown>>> {
  const channels = await listActiveChannels(db);
  const feeCfg = await getPaymentFeeConfig(db);
  const out: Array<Record<string, unknown>> = [];
  for (const ch of channels) {
    if (!matchesChannelAmount(ch, filter.targetAmount)) continue;
    if (!matchesChannelRole(ch, filter.user)) continue;
    if (!matchesChannelMemberLevel(ch, filter.user)) continue;
    if (!matchesChannelPaymentType(ch, filter.paymentType)) continue;
    const item: Record<string, unknown> = {
      id: ch.id,
      name: ch.name,
      provider_type: ch.provider_type,
      channel_type: ch.channel_type,
      interaction_mode: ch.interaction_mode,
      min_amount: ch.min_amount,
      max_amount: ch.max_amount,
      hide_amount_out_range: ch.hide_amount_out_range,
    };
    if (feeCfg.customer_fee_enabled) {
      item.fee_policy = 'customer_surcharge';
      item.fee_rate = ch.fee_rate;
      item.fixed_fee = ch.fixed_fee;
    }
    if (ch.icon) item.icon = ch.icon;
    out.push(item);
  }
  return out;
}

export async function listPublicPaymentChannels(db: Db): Promise<Array<Record<string, unknown>>> {
  return getAvailableChannels(db, { paymentType: 'order' });
}

export function computeChannelFee(amount: string, channel: PaymentChannel, customerFeeEnabled: boolean): { feeAmount: string; payable: string } {
  if (!customerFeeEnabled) return { feeAmount: '0.00', payable: moneyStr(amount) };
  const base = parseMoney(amount);
  const rate = parseMoney(channel.fee_rate);
  const fixed = parseMoney(channel.fixed_fee);
  let fee = (base * rate) / 10000n + fixed;
  if (fee < 0n) fee = 0n;
  return { feeAmount: (Number(fee) / 100).toFixed(2), payable: ((Number(base) + Number(fee)) / 100).toFixed(2) };
}

export function isChannelAmountInRange(channel: PaymentChannel, amount: string): boolean {
  const a = parseMoney(amount);
  const min = parseMoney(channel.min_amount);
  const max = parseMoney(channel.max_amount);
  if (min > 0n && a < min) return false;
  if (max > 0n && a > max) return false;
  return true;
}

export { cmpMoney };
