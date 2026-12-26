import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const generated = resolve(root, 'wrangler.generated.jsonc');
const configFile = existsSync(generated) ? 'wrangler.generated.jsonc' : 'wrangler.jsonc';
const extra = process.argv.slice(2);
const args = ['wrangler', 'deploy', '--config', configFile, ...extra];
const res = spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', args, {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});
if (res.error) throw res.error;
process.exit(res.status ?? 1);
