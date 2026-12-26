import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = resolve(root, process.env.DATABASE_URL || './db/dujiao.db');

if (!existsSync(dbPath)) {
  console.log('[dev] local database not found, running migrations...');
  const migrate = spawnSync(process.execPath, [join(root, 'scripts/migrate-local.mjs')], { cwd: root, stdio: 'inherit' });
  if (migrate.status !== 0) process.exit(migrate.status ?? 1);
}

const build = spawnSync(process.execPath, [join(root, 'scripts/build.mjs'), '--target=node'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);

const child = spawn(process.execPath, [join(root, '.build/node-server.mjs')], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env },
});
child.on('exit', (code) => process.exit(code ?? 0));
