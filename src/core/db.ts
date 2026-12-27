export type Dialect = 'sqlite' | 'postgres';

export interface SqlStatement {
  sql: string;
  params?: unknown[];
}

export interface RunResult {
  changes: number;
  lastId: number;
}

export interface Queryable {
  run(sql: string, params?: unknown[]): Promise<RunResult>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
}

export interface Tx extends Queryable {
  /** Append an assertion that aborts (rolls back) the transaction when conditionSql is false. */
  guard(conditionSql: string): Promise<void> | void;
}

export interface Db extends Queryable {
  dialect: Dialect;
  batch(statements: SqlStatement[]): Promise<RunResult[]>;
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  /** Allocate a monotonically increasing integer id for a table/sequence name. */
  nextId(name: string): Promise<number>;
}

/** True when an error came from a `tx.guard` assertion failing (SQLite CHECK or Postgres RAISE). */
export function isTxGuardError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /tx_guard_failed|CHECK constraint failed/i.test(msg);
}

export class DbError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'DbError';
  }
}

/** Convert `?` placeholders to `$1..$n` for Postgres, skipping quoted literals. */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let idx = 1;
  let inSingle = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingle && sql[i + 1] === "'") {
        out += sql[i + 1];
        i++;
      } else {
        inSingle = !inSingle;
      }
      continue;
    }
    if (ch === '?' && !inSingle) {
      out += `$${idx++}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function normalizeParam(value: unknown, dialect: Dialect): unknown {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'boolean') return dialect === 'sqlite' ? (value ? 1 : 0) : value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  return value;
}

export function normalizeParams(params: unknown[] | undefined, dialect: Dialect): unknown[] {
  if (!params) return [];
  return params.map((p) => normalizeParam(p, dialect));
}

export function jsonParam(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export const SEARCH_LOCALES = ['zh-CN', 'zh-TW', 'en-US'];

export function jsonTextExpr(dialect: Dialect, column: string, key: string): string {
  if (dialect === 'postgres') return `(${column}::jsonb ->> '${key}')`;
  return `json_extract(${column}, '$."${key}"')`;
}

export function jsonArrayLengthExpr(dialect: Dialect, column: string): string {
  if (dialect === 'postgres') return `jsonb_array_length(COALESCE(${column}::jsonb, '[]'::jsonb))`;
  return `json_array_length(COALESCE(${column}, '[]'))`;
}

export function localizedLikeCondition(
  dialect: Dialect,
  plainColumns: string[],
  jsonColumns: string[],
  like: string,
): { sql: string; params: unknown[] } {
  const op = dialect === 'postgres' ? 'ILIKE' : 'LIKE';
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const column of plainColumns) {
    const trimmed = column.trim();
    if (!trimmed) continue;
    parts.push(`${trimmed} ${op} ?`);
    params.push(like);
  }
  for (const column of jsonColumns) {
    const trimmed = column.trim();
    if (!trimmed) continue;
    for (const key of SEARCH_LOCALES) {
      parts.push(`${jsonTextExpr(dialect, trimmed, key)} ${op} ?`);
      params.push(like);
    }
  }
  return { sql: parts.join(' OR '), params };
}

export function guardSql(dialect: Dialect, conditionSql: string): string {
  if (dialect === 'sqlite') {
    return `INSERT INTO _tx_guard(ok) SELECT CASE WHEN (${conditionSql}) THEN 1 ELSE 0 END`;
  }
  return `DO $$ BEGIN IF NOT (${conditionSql}) THEN RAISE EXCEPTION 'tx_guard_failed'; END IF; END $$`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function addSecondsIso(seconds: number, from: Date = new Date()): string {
  return new Date(from.getTime() + seconds * 1000).toISOString();
}

export function addHoursIso(hours: number, from: Date = new Date()): string {
  return new Date(from.getTime() + hours * 3600 * 1000).toISOString();
}

export function addDaysIso(days: number, from: Date = new Date()): string {
  return new Date(from.getTime() + days * 86400 * 1000).toISOString();
}

// ---------- Row value helpers (normalize SQLite/Postgres differences) ----------

export function rowInt(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export function rowIntOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

export function rowBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value === '1' || value.toLowerCase() === 'true' || value === 't';
  return false;
}

export function rowString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function rowStringOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function rowTime(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  // SQLite CURRENT_TIMESTAMP yields "YYYY-MM-DD HH:MM:SS"
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)) {
    const d = new Date(s.replace(' ', 'T') + (s.endsWith('Z') ? '' : 'Z'));
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString();
  return s;
}

export function rowJson<T = Record<string, unknown>>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value as T;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

export function rowJsonOrNull<T = unknown>(value: unknown): T | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') return value as T;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return null;
  }
}
