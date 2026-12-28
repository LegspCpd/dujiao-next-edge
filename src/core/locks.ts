import { rowInt, rowString, type Db } from './db';

export async function acquireRuntimeLock(db: Db, key: string, ttlSeconds: number): Promise<boolean> {
  const ttl = Math.max(1, Math.trunc(ttlSeconds || 0));
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();
  const inserted = await db.run(
    'INSERT INTO runtime_locks (key, expires_at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
    [key, expiresAt],
  );
  if (inserted.changes === 1) return true;
  const updated = await db.run(
    'UPDATE runtime_locks SET expires_at = ? WHERE key = ? AND expires_at <= ?',
    [expiresAt, key, nowIso],
  );
  return updated.changes === 1;
}

export async function releaseRuntimeLock(db: Db, key: string): Promise<void> {
  await db.run('DELETE FROM runtime_locks WHERE key = ?', [key]);
}

export interface RuntimeCounterResult {
  count: number;
  expiresAt: string;
}

export async function incrementRuntimeCounter(
  db: Db,
  key: string,
  windowSeconds: number,
  maxRequests: number,
  blockSeconds: number,
): Promise<RuntimeCounterResult> {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const windowExpires = new Date(now + Math.max(1, windowSeconds) * 1000).toISOString();
  const blockExpires = new Date(now + Math.max(1, blockSeconds) * 1000).toISOString();
  const rows = await db.all<Record<string, unknown>>(
    `INSERT INTO runtime_counters (key, count, expires_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN runtime_counters.expires_at <= ? THEN 1 ELSE runtime_counters.count + 1 END,
       expires_at = CASE
         WHEN runtime_counters.expires_at <= ? THEN excluded.expires_at
         WHEN runtime_counters.count + 1 = ? AND ? > 0 AND ? > 0 THEN ?
         ELSE runtime_counters.expires_at
       END
     RETURNING count, expires_at`,
    [key, windowExpires, nowIso, nowIso, maxRequests + 1, maxRequests, blockSeconds, blockExpires],
  );
  const row = rows[0];
  return { count: rowInt(row?.count), expiresAt: rowString(row?.expires_at) };
}
