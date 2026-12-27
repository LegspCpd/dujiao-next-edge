import { rowBool, rowInt, rowString, type Db, type Queryable } from '../../core/db';
import { formatMoney, parseMoney } from '../../core/money';

export class MemberLevelUserNotFoundError extends Error {
  constructor() {
    super('member_level_user_not_found');
    this.name = 'MemberLevelUserNotFoundError';
  }
}

export class MemberLevelUpdateConflictError extends Error {
  constructor() {
    super('member_level_update_conflict');
    this.name = 'MemberLevelUpdateConflictError';
  }
}

export interface MemberLevelRow {
  id: number;
  slug: string;
  discount_rate: string;
  recharge_threshold: string;
  spend_threshold: string;
  is_default: boolean;
  sort_order: number;
  is_active: boolean;
}

interface MemberUserRow {
  id: number;
  member_level_id: number;
  total_recharged: string;
  total_spent: string;
}

function mapLevel(row: Record<string, unknown>): MemberLevelRow {
  return {
    id: rowInt(row.id),
    slug: rowString(row.slug),
    discount_rate: formatMoney(parseMoney(row.discount_rate)),
    recharge_threshold: formatMoney(parseMoney(row.recharge_threshold)),
    spend_threshold: formatMoney(parseMoney(row.spend_threshold)),
    is_default: rowBool(row.is_default),
    sort_order: rowInt(row.sort_order),
    is_active: rowBool(row.is_active),
  };
}

async function listActiveLevels(db: Queryable): Promise<MemberLevelRow[]> {
  const rows = await db.all<Record<string, unknown>>(
    'SELECT * FROM member_levels WHERE deleted_at IS NULL AND is_active = TRUE ORDER BY sort_order DESC, id ASC',
  );
  return rows.map(mapLevel);
}

async function getLevelById(db: Queryable, id: number): Promise<MemberLevelRow | null> {
  if (!id) return null;
  const row = await db.get<Record<string, unknown>>('SELECT * FROM member_levels WHERE id = ? AND deleted_at IS NULL', [id]);
  return row ? mapLevel(row) : null;
}

async function getDefaultLevel(db: Queryable): Promise<MemberLevelRow | null> {
  const row = await db.get<Record<string, unknown>>(
    'SELECT * FROM member_levels WHERE deleted_at IS NULL AND is_default = TRUE AND is_active = TRUE ORDER BY id ASC LIMIT 1',
  );
  return row ? mapLevel(row) : null;
}

async function getUserRow(db: Queryable, userId: number): Promise<MemberUserRow | null> {
  if (!userId) return null;
  const row = await db.get<Record<string, unknown>>(
    'SELECT id, member_level_id, total_recharged, total_spent FROM users WHERE id = ? AND deleted_at IS NULL',
    [userId],
  );
  if (!row) return null;
  return {
    id: rowInt(row.id),
    member_level_id: rowInt(row.member_level_id),
    total_recharged: formatMoney(parseMoney(row.total_recharged)),
    total_spent: formatMoney(parseMoney(row.total_spent)),
  };
}

function meetsThresholdValues(totalRecharged: bigint, totalSpent: bigint, level: MemberLevelRow): boolean {
  const rechargeThreshold = parseMoney(level.recharge_threshold);
  const spendThreshold = parseMoney(level.spend_threshold);
  if (rechargeThreshold > 0n && totalRecharged >= rechargeThreshold) return true;
  if (spendThreshold > 0n && totalSpent >= spendThreshold) return true;
  return false;
}

function meetsThreshold(user: MemberUserRow, level: MemberLevelRow): boolean {
  return meetsThresholdValues(parseMoney(user.total_recharged), parseMoney(user.total_spent), level);
}

async function resolveCurrentSortOrder(db: Queryable, levelId: number, activeLevels: MemberLevelRow[]): Promise<number | null> {
  if (levelId === 0) return -1000000000;
  for (const level of activeLevels) {
    if (level.id === levelId) return level.sort_order;
  }
  const level = await getLevelById(db, levelId);
  if (!level) return null;
  return level.sort_order;
}

export async function checkAndUpgrade(db: Db, userId: number): Promise<void> {
  if (!userId) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const user = await getUserRow(db, userId);
    if (!user) return;
    const levels = await listActiveLevels(db);
    if (!levels.length) return;
    const currentSortOrder = await resolveCurrentSortOrder(db, user.member_level_id, levels);
    if (currentSortOrder === null) return;
    let target: MemberLevelRow | null = null;
    for (const level of levels) {
      if (level.id === user.member_level_id) continue;
      if (level.sort_order <= currentSortOrder) continue;
      if (meetsThreshold(user, level)) {
        target = level;
        break;
      }
    }
    if (!target) return;
    const res = await db.run(
      'UPDATE users SET member_level_id = ?, updated_at = ? WHERE id = ? AND member_level_id = ? AND deleted_at IS NULL',
      [target.id, new Date().toISOString(), userId, user.member_level_id],
    );
    if (res.changes > 0) return;
  }
}

export async function checkAndDowngrade(
  db: Queryable,
  userId: number,
  qualifiedLevel: MemberLevelRow | null,
  override?: { totalRecharged?: bigint; totalSpent?: bigint },
): Promise<void> {
  if (!qualifiedLevel) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const user = await getUserRow(db, userId);
    if (!user) throw new MemberLevelUserNotFoundError();
    if (user.member_level_id !== qualifiedLevel.id) throw new MemberLevelUpdateConflictError();
    const totalRecharged = override?.totalRecharged ?? parseMoney(user.total_recharged);
    const totalSpent = override?.totalSpent ?? parseMoney(user.total_spent);
    if (meetsThresholdValues(totalRecharged, totalSpent, qualifiedLevel)) return;
    const levels = await listActiveLevels(db);
    let targetId = 0;
    for (const level of levels) {
      if (level.sort_order >= qualifiedLevel.sort_order) continue;
      if (meetsThresholdValues(totalRecharged, totalSpent, level)) {
        targetId = level.id;
        break;
      }
    }
    if (!targetId) {
      const fallback = await getDefaultLevel(db);
      if (fallback) targetId = fallback.id;
    }
    if (targetId === user.member_level_id) return;
    const res = await db.run(
      'UPDATE users SET member_level_id = ?, updated_at = ? WHERE id = ? AND member_level_id = ? AND deleted_at IS NULL',
      [targetId, new Date().toISOString(), userId, qualifiedLevel.id],
    );
    if (res.changes > 0) return;
  }
  throw new MemberLevelUpdateConflictError();
}

export async function qualifiedRefundLevel(db: Queryable, userId: number): Promise<MemberLevelRow | null> {
  const user = await getUserRow(db, userId);
  if (!user) throw new MemberLevelUserNotFoundError();
  if (user.member_level_id === 0) return null;
  const level = await getLevelById(db, user.member_level_id);
  if (!level || !level.is_active || !meetsThreshold(user, level)) return null;
  return level;
}

async function incrementMoneyColumn(db: Db, userId: number, column: 'total_recharged' | 'total_spent', amount: bigint): Promise<void> {
  if (!userId || amount <= 0n) return;
  await db.run(
    `UPDATE users SET ${column} = ${column} + ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    [formatMoney(amount), new Date().toISOString(), userId],
  );
}

async function decrementMoneyColumn(db: Db, userId: number, column: 'total_recharged' | 'total_spent', amount: bigint): Promise<void> {
  if (!userId || amount <= 0n) return;
  await db.run(
    `UPDATE users SET ${column} = CASE WHEN ${column} >= ? THEN ${column} - ? ELSE 0 END, updated_at = ? WHERE id = ? AND deleted_at IS NULL`,
    [formatMoney(amount), formatMoney(amount), new Date().toISOString(), userId],
  );
}

export async function onOrderPaid(db: Db, userId: number, amountRaw: string): Promise<void> {
  if (!userId) return;
  const amount = parseMoney(amountRaw);
  if (amount <= 0n) return;
  await incrementMoneyColumn(db, userId, 'total_spent', amount);
  await checkAndUpgrade(db, userId);
}

export async function onOrderRefunded(db: Db, userId: number, amountRaw: string): Promise<void> {
  if (!userId) return;
  const amount = parseMoney(amountRaw);
  if (amount <= 0n) return;
  const level = await qualifiedRefundLevel(db, userId);
  await decrementMoneyColumn(db, userId, 'total_spent', amount);
  await checkAndDowngrade(db, userId, level);
}

export async function onRechargeCompleted(db: Db, userId: number, amountRaw: string): Promise<void> {
  if (!userId) return;
  const amount = parseMoney(amountRaw);
  if (amount <= 0n) return;
  await incrementMoneyColumn(db, userId, 'total_recharged', amount);
  await checkAndUpgrade(db, userId);
}

export async function onRechargeRefunded(db: Db, userId: number, amountRaw: string): Promise<void> {
  if (!userId) return;
  const amount = parseMoney(amountRaw);
  if (amount <= 0n) return;
  const level = await qualifiedRefundLevel(db, userId);
  await decrementMoneyColumn(db, userId, 'total_recharged', amount);
  await checkAndDowngrade(db, userId, level);
}
