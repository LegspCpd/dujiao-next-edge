import { spawnSync } from 'node:child_process';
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

run(process.execPath, ['scripts/build-frontend.mjs']);
run(process.execPath, ['scripts/build.mjs', '--target=edgeone']);

if (process.env.DATABASE_URL) {
  run(process.execPath, ['scripts/migrate-local.mjs', '--postgres']);
} else {
  console.warn('[edgeone-build] DATABASE_URL not set at build time; skipping PostgreSQL migrations');
}

console.log('[edgeone-build] done');
