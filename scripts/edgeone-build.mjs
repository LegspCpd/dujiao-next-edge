import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const adminPath = (process.env.ADMIN_PATH || '/admin').trim() || '/admin';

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
run(process.execPath, ['scripts/build-frontend.mjs', '--static-admin-base']);
run(process.execPath, ['scripts/build.mjs', '--target=edgeone']);

if (process.env.DATABASE_URL) {
  run(process.execPath, ['scripts/migrate-local.mjs', '--postgres']);
} else {
  console.warn('[edgeone-build] DATABASE_URL not set at build time; skipping PostgreSQL migrations');
}

console.log('[edgeone-build] done');
