import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const usePostgres = process.argv.includes('--postgres');
const fileArg = process.argv.find((a) => a.startsWith('--file='))?.slice('--file='.length);

async function migrateSqlite() {
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = resolve(root, process.env.DATABASE_URL || './db/dujiao.db');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const dir = join(root, 'migrations/sqlite');
  const files = fileArg ? [fileArg] : readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    const name = file;
    const applied = db.prepare('SELECT name FROM schema_migrations WHERE name = ?').get(name);
    if (applied) continue;
    const sql = readFileSync(join(dir, file), 'utf8');
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    console.log(`[migrate] applied sqlite migration ${name}`);
  }
  db.close();
  console.log(`[migrate] sqlite database ready: ${dbPath}`);
}

async function migratePostgres() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('[migrate] DATABASE_URL is required for --postgres');
    process.exit(1);
  }
  const pg = await import('pg');
  const Client = pg.Client ?? pg.default?.Client;
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL)');
    const dir = join(root, 'migrations/postgres');
    const files = fileArg ? [fileArg] : readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const applied = await client.query('SELECT name FROM schema_migrations WHERE name = $1', [file]);
      if (applied.rowCount > 0) continue;
      const sql = readFileSync(join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)', [file, new Date().toISOString()]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
      console.log(`[migrate] applied postgres migration ${file}`);
    }
  } finally {
    await client.end();
  }
  console.log('[migrate] postgres database ready');
}

if (usePostgres) {
  await migratePostgres();
} else {
  await migrateSqlite();
}
