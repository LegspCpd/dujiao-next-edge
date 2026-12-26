import { hashPassword, randomHex } from './crypto';
import { rowInt, type Db } from './db';

const DEFAULT_BOOTSTRAP_USERNAME = 'admin';

export async function ensureDefaultAdmin(db: Db, env: Record<string, unknown>): Promise<void> {
  const username = String(env.BOOTSTRAP_DEFAULT_ADMIN_USERNAME || '').trim() || DEFAULT_BOOTSTRAP_USERNAME;
  let password = String(env.BOOTSTRAP_DEFAULT_ADMIN_PASSWORD || '');
  try {
    const countRow = await db.get<{ total: unknown }>('SELECT COUNT(*) AS total FROM admins WHERE deleted_at IS NULL');
    const count = rowInt(countRow?.total);
    if (count > 0) {
      const existing = await db.get<Record<string, unknown>>('SELECT id, is_super FROM admins WHERE username = ? AND deleted_at IS NULL', [username]);
      if (existing && !rowInt(existing.is_super)) {
        await db.run('UPDATE admins SET is_super = TRUE WHERE id = ?', [rowInt(existing.id)]);
      }
      return;
    }
    let generated = false;
    if (!password) {
      password = randomHex(16);
      generated = true;
    }
    const hash = await hashPassword(password, 10);
    const now = new Date().toISOString();
    const id = await db.nextId('admins');
    await db.run('INSERT INTO admins (id, username, password_hash, token_version, is_super, created_at) VALUES (?, ?, ?, 0, 1, ?)', [
      id,
      username,
      hash,
      now,
    ]);
    if (generated) {
      console.warn(`[bootstrap] default admin created username=${username} password=${password} (set BOOTSTRAP_DEFAULT_ADMIN_PASSWORD to choose your own)`);
    } else {
      console.warn(`[bootstrap] default admin created username=${username}`);
    }
  } catch (err) {
    console.error('[bootstrap] ensure default admin failed', err);
  }
}
