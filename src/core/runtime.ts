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

export async function createRuntime(env: AppEnv): Promise<Runtime> {
  const driver = (env.DB_DRIVER || '').toLowerCase();

  let db: Db;
  if (driver === 'd1' || (!driver && env.DB)) {
    if (!env.DB) throw new Error('DB_DRIVER=d1 requires a D1 binding named DB');
    db = new D1Db(env.DB);
  } else if (driver === 'neon' || driver === 'neon-http') {
    if (!env.DATABASE_URL) throw new Error('DB_DRIVER=neon requires DATABASE_URL');
    db = new NeonHttpDb(env.DATABASE_URL);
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
      const file = env.DATABASE_URL || './db/dujiao.db';
      const sqlite = new DatabaseSync(file);
      sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
      db = new NodeSqliteDb(sqlite);
    }
  } else if (env.DATABASE_URL) {
    db = new NeonHttpDb(env.DATABASE_URL);
  } else {
    throw new Error('No database configured: set DB_DRIVER=d1 with a DB binding, or DB_DRIVER=neon/pg with DATABASE_URL');
  }

  const kvDriver = (env.KV_DRIVER || '').toLowerCase();
  let cache: Cache;
  let storage: Storage;

  const kvBinding = pickBinding(env, env.KV_BINDING, 'KV');
  if (kvDriver === 'blob' || (!kvDriver && !kvBinding && env.BLOB)) {
    const store = await createBlobStore(env, 'dujiao-cache');
    if (store) {
      cache = new BlobCache(store);
      storage = new BlobStorage(store);
    } else {
      cache = new MemoryCache();
      storage = new MemoryStorage();
    }
  } else if (kvDriver === 'edgeone-kv' || (kvDriver === 'kv' && kvBinding && typeof kvBinding.getWithMetadata !== 'function')) {
    if (!kvBinding) throw new Error('KV_DRIVER=edgeone-kv requires a KV binding');
    cache = new EdgeOneKvCache(kvBinding);
    storage = new EdgeOneKvStorage(kvBinding);
  } else if (kvBinding) {
    cache = new WorkersKvCache(kvBinding);
    storage = new WorkersKvStorage(kvBinding);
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
