import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_BASE = 'https://api.cloudflare.com/client/v4';

const RUNTIME_ENV_KEYS = [
  'JWT_SECRET',
  'USER_JWT_SECRET',
  'APP_SECRET_KEY',
  'SITE_URL',
  'TOTP_ISSUER',
  'JWT_EXPIRE_HOURS',
  'JWT_MAX_SESSION_HOURS',
  'USER_JWT_EXPIRE_HOURS',
  'USER_JWT_REMEMBER_HOURS',
  'ADMIN_PATH',
  'RESEND_API_KEY',
  'MAIL_FROM',
  'MAIL_DEV_MODE',
  'BOOTSTRAP_DEFAULT_ADMIN_USERNAME',
  'BOOTSTRAP_DEFAULT_ADMIN_PASSWORD',
  'RESELLER_ENABLED',
  'RESELLER_MAIN_HOSTS',
  'RESELLER_TRUSTED_FORWARDED_HOST',
  'RESELLER_SUBDOMAIN_BASE',
  'RESELLER_SELF_APPLY_ENABLED',
  'RESELLER_SETTLEMENT_CONFIRM_DAYS',
];

/** Strip // and /* *\/ comments plus trailing commas so wrangler.jsonc can be parsed with JSON.parse. */
export function parseJsonc(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, '$1'));
}

async function cfFetch(token, path, init = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!res.ok || (json && json.success === false)) {
    const errors = json && Array.isArray(json.errors) ? json.errors.map((e) => `${e.code}:${e.message}`).join('; ') : '';
    throw new Error(`Cloudflare API ${init.method || 'GET'} ${path} failed (${res.status}): ${errors || text.slice(0, 300)}`);
  }
  return json;
}

export async function ensureKvNamespace(token, accountId, title) {
  for (let page = 1; page <= 50; page++) {
    const json = await cfFetch(token, `/accounts/${accountId}/storage/kv/namespaces?per_page=100&page=${page}`);
    const list = Array.isArray(json.result) ? json.result : [];
    const found = list.find((n) => n.title === title);
    if (found) return { id: found.id, title: found.title, created: false };
    const totalPages = Number(json.result_info?.total_pages ?? 1);
    if (page >= totalPages) break;
  }
  const created = await cfFetch(token, `/accounts/${accountId}/storage/kv/namespaces`, {
    method: 'POST',
    body: JSON.stringify({ title }),
  });
  return { id: created.result.id, title: created.result.title, created: true };
}

export async function ensureD1Database(token, accountId, name) {
  for (let page = 1; page <= 50; page++) {
    const json = await cfFetch(token, `/accounts/${accountId}/d1/database?per_page=100&page=${page}`);
    const list = Array.isArray(json.result) ? json.result : [];
    const found = list.find((d) => d.name === name);
    if (found) return { uuid: found.uuid, name: found.name, created: false };
    const totalPages = Number(json.result_info?.total_pages ?? 1);
    if (page >= totalPages) break;
  }
  const created = await cfFetch(token, `/accounts/${accountId}/d1/database`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  return { uuid: created.result.uuid, name: created.result.name, created: true };
}

export async function provisionCloudflare({ root = process.cwd(), env = process.env, log = console.log } = {}) {
  const configPath = resolve(root, 'wrangler.jsonc');
  const generatedPath = resolve(root, 'wrangler.generated.jsonc');
  if (!existsSync(configPath)) throw new Error(`wrangler.jsonc not found at ${configPath}`);
  const config = parseJsonc(readFileSync(configPath, 'utf8'));
  const vars = { ...(config.vars || {}) };

  const token = String(env.CLOUDFLARE_API_TOKEN || '').trim();
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const dbDriverRaw = String(env.DB_DRIVER || 'auto').trim().toLowerCase();
  const kvDriverRaw = String(env.KV_DRIVER || 'auto').trim().toLowerCase();
  const databaseUrl = String(env.DATABASE_URL || '').trim();
  const d1Name = String(env.CF_D1_DATABASE_NAME || config.d1_databases?.[0]?.database_name || 'dujiao-next-edge-db').trim();
  const kvTitle = String(env.CF_KV_NAMESPACE_NAME || 'dujiao-next-edge-cache').trim();

  const explicitExternalDb = ['neon', 'neon-http', 'pg', 'postgres'].includes(dbDriverRaw);
  const useExternalDb = explicitExternalDb || (dbDriverRaw === 'auto' && databaseUrl !== '');
  const useD1 = !useExternalDb;
  const useKv = !['memory', 'none', 'off'].includes(kvDriverRaw);

  if (useExternalDb) {
    delete config.d1_databases;
    vars.DB_DRIVER = dbDriverRaw === 'auto' ? 'neon' : dbDriverRaw;
    if (databaseUrl) vars.DATABASE_URL = databaseUrl;
    log(`[cf-provision] database: external ${vars.DB_DRIVER} (D1 skipped)`);
  }
  if (!useKv) {
    delete config.kv_namespaces;
    vars.KV_DRIVER = 'memory';
    log('[cf-provision] cache: memory (KV skipped)');
  }

  if (env.CF_SKIP_PROVISION === '1' || env.CF_SKIP_PROVISION === 'true') {
    log('[cf-provision] CF_SKIP_PROVISION=1; using wrangler.jsonc bindings as-is');
    config.vars = vars;
    writeFileSync(generatedPath, `${JSON.stringify(config, null, 2)}
`);
    return { skipped: true, config, configPath: generatedPath };
  }

  if (!token || !accountId) {
    log('[cf-provision] CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID not set; skipping Cloudflare resource provisioning');
    config.vars = vars;
    writeFileSync(generatedPath, `${JSON.stringify(config, null, 2)}\n`);
    return { skipped: true, config, configPath: generatedPath };
  }

  if (useD1) {
    const db = await ensureD1Database(token, accountId, d1Name);
    log(`[cf-provision] D1 database "${db.name}" (${db.uuid}) ${db.created ? 'created' : 'reused'}`);
    config.d1_databases = [
      {
        binding: 'DB',
        database_name: db.name,
        database_id: db.uuid,
        migrations_dir: 'migrations/sqlite',
      },
    ];
    vars.DB_DRIVER = 'd1';
  }
  if (useKv) {
    const ns = await ensureKvNamespace(token, accountId, kvTitle);
    log(`[cf-provision] KV namespace "${ns.title}" (${ns.id}) ${ns.created ? 'created' : 'reused'}`);
    config.kv_namespaces = [{ binding: 'KV', id: ns.id }];
    vars.KV_DRIVER = 'kv';
  }

  for (const key of RUNTIME_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== null && String(value) !== '') vars[key] = String(value);
  }
  config.vars = vars;

  const text = `${JSON.stringify(config, null, 2)}\n`;
  writeFileSync(generatedPath, text);
  const inPlace = Boolean(env.WORKERS_CI) || env.CF_PROVISION_IN_PLACE === '1' || process.argv.includes('--in-place');
  if (inPlace) {
    writeFileSync(configPath, text);
    log('[cf-provision] updated wrangler.jsonc in place');
  }
  return { skipped: false, config, configPath: inPlace ? configPath : generatedPath };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  await provisionCloudflare({ root, env: process.env });
}
