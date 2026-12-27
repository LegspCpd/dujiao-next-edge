import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAdminPath, validateAdminPath } from './frontend-common.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function run(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

const { adminPath } = resolveAdminPath([], process.env);
const adminPathError = validateAdminPath(adminPath);
if (adminPathError) {
  console.error(`[edgeone-build] invalid ADMIN_PATH: ${adminPathError}`);
  process.exit(1);
}

function updateEdgeOneRewrites() {
  const file = resolve(root, 'edgeone.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const rewrites = Array.isArray(config.rewrites) ? config.rewrites : [];
  const rest = rewrites.filter((r) => !(r && typeof r.source === 'string' && r.destination === '/admin/index.html'));
  config.rewrites = [
    { source: adminPath, destination: '/admin/index.html' },
    { source: `${adminPath}/`, destination: '/admin/index.html' },
    { source: `${adminPath}/*`, destination: '/admin/index.html' },
    ...rest,
  ];
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
}

updateEdgeOneRewrites();
run(process.execPath, ['scripts/build.mjs', '--target=edgeone']);
run(process.execPath, ['scripts/fetch-frontend.mjs', '--static-admin-base']);

if (process.env.DATABASE_URL) {
  run(process.execPath, ['scripts/migrate-local.mjs', '--postgres']);
} else {
  console.warn('[edgeone-build] DATABASE_URL not set at build time; skipping PostgreSQL migrations');
}

console.log('[edgeone-build] done');
