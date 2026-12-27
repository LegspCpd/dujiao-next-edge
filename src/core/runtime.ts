import {
  BlobCache,
  BlobStorage,
  EdgeOneKvCache,
  EdgeOneKvStorage,
  MemoryCache,
  MemoryStorage,
  WorkersKvCache,
  WorkersKvStorage,
  type Cache,
  type Storage,
} from './cache';
import { D1Db, NeonHttpDb, NodeSqliteDb, PgDb } from './db-adapters';
import type { Db } from './db';
import type { AppEnv } from './http';

export interface Runtime {
  db: Db;
  cache: Cache;
  storage: Storage;
}

function pickBinding(env: AppEnv, name: string | undefined, fallback: string): any {
  const key = (name || fallback).trim();
  return env[key];
}

function edgeTarget(): string {
  return typeof __EDGE_TARGET__ !== 'undefined' ? __EDGE_TARGET__ : '';
}

async function createBlobStore(env: AppEnv, name: string): Promise<any | null> {
  if (env.BLOB && typeof env.BLOB === 'object') return env.BLOB;
  if (typeof __EDGE_TARGET__ !== 'undefined' && __EDGE_TARGET__ === 'cloudflare') return null;
  try {
    const mod: any = await import('@edgeone/pages-blob');
    return mod.getStore(name);
  } catch {
    return null;
  }
}

function looksLikeSqlitePath(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  if (v.startsWith('file:')) return true;
  if (v.startsWith('./') || v.startsWith('../') || v.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v)) return true;
  return /\.(db|sqlite3?)(\?|$)/i.test(v);
}

function isNeonUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host.endsWith('.neon.tech') || host.endsWith('.neon.build');
  } catch {
    return false;
  }
}

/** Resolve the effective database driver. Supports DB_DRIVER=auto: Neon (DATABASE_URL) first, then D1, then local SQLite. */
export function resolveDbDriver(env: AppEnv): string {
  const raw = String(env.DB_DRIVER || '').trim().toLowerCase();
  if (raw && raw !== 'auto') return raw;
  const databaseUrl = String(env.DATABASE_URL || '').trim();
  if (databaseUrl) {
    if (looksLikeSqlitePath(databaseUrl)) return edgeTarget() === 'cloudflare' ? 'd1' : 'sqlite';
    if (edgeTarget() === 'cloudflare') return 'neon';
    if (isNeonUrl(databaseUrl)) return 'neon';
    return 'pg';
  }
  if (env.DB) return 'd1';
  if (edgeTarget() === 'node') return 'sqlite';
  if (edgeTarget() === 'edgeone') {
    throw new Error('No database configured: set DATABASE_URL to a Neon/PostgreSQL connection string for EdgeOne Makers');
  }
  throw new Error('No database configured: set DATABASE_URL (Neon) or bind a D1 database named DB');
}

/** Resolve the effective cache/storage driver. Supports KV_DRIVER=auto. */
export function resolveKvDriver(env: AppEnv, kvBinding: any): string {
  const raw = String(env.KV_DRIVER || '').trim().toLowerCase();
  if (raw && raw !== 'auto') return raw;
  if (kvBinding) return typeof kvBinding.getWithMetadata === 'function' ? 'kv' : 'edgeone-kv';
  if (edgeTarget() === 'edgeone' || env.BLOB) return 'blob';
  return 'memory';
}

export async function createRuntime(env: AppEnv): Promise<Runtime> {
  const driver = resolveDbDriver(env);

  let db: Db;
  if (driver === 'd1') {
    if (!env.DB) throw new Error('DB_DRIVER=d1 requires a D1 binding named DB');
    db = new D1Db(env.DB);
  } else if (driver === 'neon' || driver === 'neon-http') {
    if (!env.DATABASE_URL) throw new Error('DB_DRIVER=neon requires DATABASE_URL');
    db = new NeonHttpDb(String(env.DATABASE_URL));
  } else if (driver === 'pg' || driver === 'postgres') {
    if (!env.DATABASE_URL) throw new Error('DB_DRIVER=pg requires DATABASE_URL');
    if (typeof __EDGE_TARGET__ !== 'undefined' && __EDGE_TARGET__ === 'cloudflare') {
      throw new Error('DB_DRIVER=pg is not available on Cloudflare Workers; use DB_DRIVER=neon or DB_DRIVER=d1');
    } else {
      const pg: any = await import('pg');
      const Pool = pg.Pool ?? pg.default?.Pool;
      db = new PgDb(new Pool({ connectionString: env.DATABASE_URL, max: 5 }));
    }
  } else if (driver === 'sqlite' || driver === 'node-sqlite') {
    if (typeof __EDGE_TARGET__ !== 'undefined' && __EDGE_TARGET__ === 'cloudflare') {
      throw new Error('DB_DRIVER=sqlite is not available on Cloudflare Workers; use DB_DRIVER=d1 or DB_DRIVER=neon');
    } else {
      const { DatabaseSync } = await import('node:sqlite');
      const rawFile = String(env.DATABASE_URL || './db/dujiao.db');
      const file = rawFile.startsWith('file:') ? rawFile.slice('file:'.length) : rawFile;
      const sqlite = new DatabaseSync(file);
      sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
      db = new NodeSqliteDb(sqlite);
    }
  } else {
    throw new Error('No database configured: set DB_DRIVER=d1 with a DB binding, or DB_DRIVER=neon/pg with DATABASE_URL');
  }

  const kvBinding = pickBinding(env, env.KV_BINDING, 'KV');
  const kvDriver = resolveKvDriver(env, kvBinding);
  let cache: Cache;
  let storage: Storage;

  if (kvDriver === 'blob') {
    const store = await createBlobStore(env, 'dujiao-cache');
    if (store) {
      cache = new BlobCache(store);
      storage = new BlobStorage(store);
    } else {
      cache = new MemoryCache();
      storage = new MemoryStorage();
    }
  } else if (kvDriver === 'edgeone-kv' || kvDriver === 'kv') {
    if (!kvBinding) throw new Error(`KV_DRIVER=${kvDriver} requires a KV binding`);
    if (kvDriver === 'edgeone-kv' || typeof kvBinding.getWithMetadata !== 'function') {
      cache = new EdgeOneKvCache(kvBinding);
      storage = new EdgeOneKvStorage(kvBinding);
    } else {
      cache = new WorkersKvCache(kvBinding);
      storage = new WorkersKvStorage(kvBinding);
    }
  } else {
    cache = new MemoryCache();
    storage = new MemoryStorage();
  }

  return { db, cache, storage };
}

// ---------- Server configuration (env vars with config.yml defaults) ----------

export interface ServerConfig {
  jwtSecret: string;
  userJwtSecret: string;
  appSecretKey: string;
  totpIssuer: string;
  adminPath: string;
  jwtExpireHours: number;
  jwtMaxSessionHours: number;
  userJwtExpireHours: number;
  userJwtRememberHours: number;
  siteUrl: string;
}

function envInt(env: AppEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function serverConfig(env: AppEnv): ServerConfig {
  return {
    jwtSecret: String(env.JWT_SECRET || ''),
    userJwtSecret: String(env.USER_JWT_SECRET || ''),
    appSecretKey: String(env.APP_SECRET_KEY || env.JWT_SECRET || ''),
    totpIssuer: String(env.TOTP_ISSUER || 'Dujiao-Next'),
    adminPath: String(env.ADMIN_PATH || '/admin'),
    jwtExpireHours: envInt(env, 'JWT_EXPIRE_HOURS', 24),
    jwtMaxSessionHours: envInt(env, 'JWT_MAX_SESSION_HOURS', 168),
    userJwtExpireHours: envInt(env, 'USER_JWT_EXPIRE_HOURS', 24),
    userJwtRememberHours: envInt(env, 'USER_JWT_REMEMBER_HOURS', 168),
    siteUrl: String(env.SITE_URL || ''),
  };
}

const ADMIN_PATH_SEGMENT = /^[A-Za-z0-9._~@-]+$/;
const ADMIN_RESERVED_PATHS = ['/api', '/uploads', '/health'];

/** Mirrors Go internal/web.ValidateAdminPath. Returns an error message or null. */
export function validateAdminPath(p: string): string | null {
  if (!p.startsWith('/')) return `web.admin_path must start with '/', got ${JSON.stringify(p)}`;
  if (p === '/') return "web.admin_path cannot be '/' (conflicts with user SPA fallback)";
  if (p.endsWith('/')) return `web.admin_path cannot end with '/', got ${JSON.stringify(p)}`;
  for (const seg of p.slice(1).split('/')) {
    if (!ADMIN_PATH_SEGMENT.test(seg)) {
      return `web.admin_path segment ${JSON.stringify(seg)} is invalid in ${JSON.stringify(p)}: each segment must be a literal path made of letters, digits, '-', '.', '_', '~' or '@'`;
    }
    if (seg === '.' || seg === '..') {
      return `web.admin_path cannot contain ${JSON.stringify(seg)} as a path segment, got ${JSON.stringify(p)}`;
    }
  }
  for (const r of ADMIN_RESERVED_PATHS) {
    if (p === r || p.startsWith(r + '/') || r.startsWith(p + '/')) {
      return `web.admin_path ${JSON.stringify(p)} conflicts with reserved path ${JSON.stringify(r)}`;
    }
  }
  return null;
}

// ---------- Reseller configuration (env vars with config.yml defaults) ----------

export interface ResellerConfig {
  enabled: boolean;
  mainHosts: string[];
  trustedForwardedHost: boolean;
  subdomainBase: string;
  selfApplyEnabled: boolean;
  settlementConfirmDays: number;
}

function envBool(env: AppEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

export function resellerConfig(env: AppEnv): ResellerConfig {
  const rawHosts = env.RESELLER_MAIN_HOSTS;
  let mainHosts = ['localhost', '127.0.0.1', '::1'];
  if (Array.isArray(rawHosts)) {
    mainHosts = rawHosts.map((x) => String(x));
  } else if (typeof rawHosts === 'string' && rawHosts.trim()) {
    mainHosts = rawHosts
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  let confirmDays = envInt(env, 'RESELLER_SETTLEMENT_CONFIRM_DAYS', 7);
  if (confirmDays < 0) confirmDays = 0;
  if (confirmDays > 3650) confirmDays = 3650;
  return {
    enabled: envBool(env, 'RESELLER_ENABLED', false),
    mainHosts,
    trustedForwardedHost: envBool(env, 'RESELLER_TRUSTED_FORWARDED_HOST', false),
    subdomainBase: String(env.RESELLER_SUBDOMAIN_BASE || ''),
    selfApplyEnabled: envBool(env, 'RESELLER_SELF_APPLY_ENABLED', true),
    settlementConfirmDays: confirmDays,
  };
}
