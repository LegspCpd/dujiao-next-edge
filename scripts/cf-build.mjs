import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { provisionCloudflare } from './cf-provision.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...(opts.env || {}) },
  });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

run(process.execPath, ['scripts/build.mjs', '--target=cloudflare']);

let provision;
try {
  provision = await provisionCloudflare({ root, env: process.env });
} catch (err) {
  console.error('[cf-build] failed to provision Cloudflare resources:', err instanceof Error ? err.message : err);
  console.error(
    '[cf-build] create an API token with Workers Scripts:Edit, D1:Edit and Workers KV Storage:Edit permissions, then set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Build variables and secrets. Alternatively create D1/KV manually, fill wrangler.jsonc and set CF_SKIP_PROVISION=1.',
  );
  process.exit(1);
}
const configFile = existsSync(resolve(root, 'wrangler.generated.jsonc')) ? 'wrangler.generated.jsonc' : 'wrangler.jsonc';
const dbDriver = String(provision.config?.vars?.DB_DRIVER || process.env.DB_DRIVER || 'auto').toLowerCase();

run(process.execPath, ['scripts/fetch-frontend.mjs']);

if (dbDriver === 'd1') {
  if (provision.skipped) {
    console.warn('[cf-build] skipping D1 migrations because Cloudflare credentials are not available');
  } else {
    run(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--remote', '--config', configFile]);
  }
} else if (process.env.DATABASE_URL) {
  run(process.execPath, ['scripts/migrate-local.mjs', '--postgres']);
} else {
  console.warn('[cf-build] DATABASE_URL not set; skipping PostgreSQL migrations');
}

console.log('[cf-build] done');
