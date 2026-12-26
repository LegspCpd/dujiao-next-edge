import { neon } from '@neondatabase/serverless';
import {
  DbError,
  guardSql,
  normalizeParams,
  rowInt,
  toPgPlaceholders,
  type Db,
  type RunResult,
  type SqlStatement,
  type Tx,
} from './db';

// ---------- Cloudflare D1 ----------

export class D1Db implements Db {
  readonly dialect = 'sqlite' as const;

  constructor(private readonly d1: any) {}

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const res = await this.d1.prepare(sql).bind(...normalizeParams(params, 'sqlite')).all();
    return (res?.results ?? []) as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const rows = await this.all<T>(sql, params);
    return rows[0] ?? null;
  }

  async run(sql: string, params?: unknown[]): Promise<RunResult> {
    const res = await this.d1.prepare(sql).bind(...normalizeParams(params, 'sqlite')).run();
    return { changes: res?.meta?.changes ?? 0, lastId: res?.meta?.last_row_id ?? 0 };
  }

  async batch(statements: SqlStatement[]): Promise<RunResult[]> {
    if (!statements.length) return [];
    const prepared = statements.map((s) => this.d1.prepare(s.sql).bind(...normalizeParams(s.params, 'sqlite')));
    const results = await this.d1.batch(prepared);
    return (results ?? []).map((r: any) => ({ changes: r?.meta?.changes ?? 0, lastId: r?.meta?.last_row_id ?? 0 }));
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const statements: SqlStatement[] = [];
    const tx: Tx = {
      run: async (sql, params) => {
        statements.push({ sql, params });
        return { changes: 0, lastId: 0 };
      },
      all: (sql, params) => this.all(sql, params),
      get: (sql, params) => this.get(sql, params),
      guard: (conditionSql) => {
        statements.push({ sql: guardSql('sqlite', conditionSql) });
      },
    };
    const result = await fn(tx);
    if (statements.length) await this.batch(statements);
    return result;
  }

  async exec(sql: string): Promise<void> {
    await this.d1.exec(sql);
  }

  async nextId(name: string): Promise<number> {
    const rows = await this.all<{ value: unknown }>(
      `INSERT INTO _sequences (name, value) VALUES (?, 1)
       ON CONFLICT(name) DO UPDATE SET value = _sequences.value + 1
       RETURNING value`,
      [name],
    );
    return rowInt(rows[0]?.value);
  }
}

// ---------- Neon / Postgres over HTTP (works on Workers and Node) ----------

export class NeonHttpDb implements Db {
  readonly dialect = 'postgres' as const;
  private readonly sql: any;

  constructor(databaseUrl: string) {
    this.sql = neon(databaseUrl, { fullResults: true });
  }

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const res = await this.sql.query(toPgPlaceholders(sql), normalizeParams(params, 'postgres'));
    return (res?.rows ?? []) as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const rows = await this.all<T>(sql, params);
    return rows[0] ?? null;
  }

  async run(sql: string, params?: unknown[]): Promise<RunResult> {
    const res = await this.sql.query(toPgPlaceholders(sql), normalizeParams(params, 'postgres'));
    return { changes: res?.rowCount ?? 0, lastId: 0 };
  }

  async batch(statements: SqlStatement[]): Promise<RunResult[]> {
    if (!statements.length) return [];
    const results = await this.sql.transaction((tx: any) =>
      statements.map((s) => tx.query(toPgPlaceholders(s.sql), normalizeParams(s.params, 'postgres'))),
    );
    return (results ?? []).map((r: any) => ({ changes: r?.rowCount ?? 0, lastId: 0 }));
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const statements: SqlStatement[] = [];
    const tx: Tx = {
      run: async (sql, params) => {
        statements.push({ sql, params });
        return { changes: 0, lastId: 0 };
      },
      all: (sql, params) => this.all(sql, params),
      get: (sql, params) => this.get(sql, params),
      guard: (conditionSql) => {
        statements.push({ sql: guardSql('postgres', conditionSql) });
      },
    };
    const result = await fn(tx);
    if (statements.length) await this.batch(statements);
    return result;
  }

  async exec(sql: string): Promise<void> {
    // Split simple migration scripts on semicolons outside dollar-quoted blocks.
    for (const stmt of splitSqlStatements(sql)) {
      if (stmt.trim()) await this.sql.query(stmt);
    }
  }

  async nextId(name: string): Promise<number> {
    const rows = await this.all<{ value: unknown }>(
      `INSERT INTO _sequences (name, value) VALUES ($1, 1)
       ON CONFLICT(name) DO UPDATE SET value = _sequences.value + 1
       RETURNING value`,
      [name],
    );
    return rowInt(rows[0]?.value);
  }
}

// ---------- node-postgres (Node.js runtimes: EdgeOne Cloud Functions, local dev) ----------

export class PgDb implements Db {
  readonly dialect = 'postgres' as const;

  constructor(private readonly pool: any) {}

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const res = await this.pool.query(toPgPlaceholders(sql), normalizeParams(params, 'postgres'));
    return (res?.rows ?? []) as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const rows = await this.all<T>(sql, params);
    return rows[0] ?? null;
  }

  async run(sql: string, params?: unknown[]): Promise<RunResult> {
    const res = await this.pool.query(toPgPlaceholders(sql), normalizeParams(params, 'postgres'));
    return { changes: res?.rowCount ?? 0, lastId: 0 };
  }

  async batch(statements: SqlStatement[]): Promise<RunResult[]> {
    if (!statements.length) return [];
    return this.tx(async (tx) => {
      const out: RunResult[] = [];
      for (const s of statements) out.push(await tx.run(s.sql, s.params));
      return out;
    });
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: Tx = {
        run: async (sql, params) => {
          const res = await client.query(toPgPlaceholders(sql), normalizeParams(params, 'postgres'));
          return { changes: res?.rowCount ?? 0, lastId: 0 };
        },
        all: async (sql, params) => {
          const res = await client.query(toPgPlaceholders(sql), normalizeParams(params, 'postgres'));
          return (res?.rows ?? []) as any[];
        },
        get: async (sql, params) => {
          const res = await client.query(toPgPlaceholders(sql), normalizeParams(params, 'postgres'));
          return (res?.rows?.[0] ?? null) as any;
        },
        guard: async (conditionSql) => {
          await client.query(guardSql('postgres', conditionSql));
        },
      };
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async exec(sql: string): Promise<void> {
    await this.pool.query(sql);
  }

  async nextId(name: string): Promise<number> {
    const rows = await this.all<{ value: unknown }>(
      `INSERT INTO _sequences (name, value) VALUES ($1, 1)
       ON CONFLICT(name) DO UPDATE SET value = _sequences.value + 1
       RETURNING value`,
      [name],
    );
    return rowInt(rows[0]?.value);
  }
}

// ---------- node:sqlite (local development / tests) ----------

export class NodeSqliteDb implements Db {
  readonly dialect = 'sqlite' as const;

  constructor(private readonly db: any) {}

  async all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    return stmt.all(...normalizeParams(params, 'sqlite')) as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...normalizeParams(params, 'sqlite'));
    return (row ?? null) as T | null;
  }

  async run(sql: string, params?: unknown[]): Promise<RunResult> {
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...normalizeParams(params, 'sqlite'));
    return { changes: Number(res?.changes ?? 0), lastId: Number(res?.lastInsertRowid ?? 0) };
  }

  async batch(statements: SqlStatement[]): Promise<RunResult[]> {
    if (!statements.length) return [];
    return this.tx(async (tx) => {
      const out: RunResult[] = [];
      for (const s of statements) out.push(await tx.run(s.sql, s.params));
      return out;
    });
  }

  async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const tx: Tx = {
        run: (sql, params) => this.run(sql, params),
        all: (sql, params) => this.all(sql, params),
        get: (sql, params) => this.get(sql, params),
        guard: (conditionSql) => {
          this.db.exec(guardSql('sqlite', conditionSql));
        },
      };
      const result = await fn(tx);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async nextId(name: string): Promise<number> {
    const rows = await this.all<{ value: unknown }>(
      `INSERT INTO _sequences (name, value) VALUES (?, 1)
       ON CONFLICT(name) DO UPDATE SET value = _sequences.value + 1
       RETURNING value`,
      [name],
    );
    return rowInt(rows[0]?.value);
  }
}

export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDollar = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDollar) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (!inSingle && sql.startsWith('$$', i)) {
      inDollar = !inDollar;
      cur += '$$';
      i++;
      continue;
    }
    if (ch === ';' && !inSingle && !inDollar) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

export function assertDb(db: Db | null | undefined): Db {
  if (!db) throw new DbError('database is not configured');
  return db;
}
