import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderAdminIndexHtml, resolveAdminPath, validateAdminPath } from './frontend-common.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(root, 'dist');
const userDir = resolve(root, 'frontend/user');
const adminDir = resolve(root, 'frontend/admin');

const { adminPath, adminBase, staticAdminBase } = resolveAdminPath(process.argv, process.env);

const adminPathError = validateAdminPath(adminPath);
if (adminPathError) {
  console.error(`[build-frontend] invalid ADMIN_PATH: ${adminPathError}`);
  process.exit(1);
}

function runPnpm(args, cwd, extraEnv = {}) {
  const res = spawnSync('pnpm', args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv },
    shell: process.platform === 'win32',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    console.error(`[build-frontend] pnpm ${args.join(' ')} failed in ${cwd} (exit ${res.status})`);
    process.exit(res.status ?? 1);
  }
}

function ensureDeps(dir, name) {
  if (existsSync(join(dir, 'node_modules'))) return;
  console.log(`[build-frontend] installing ${name} dependencies...`);
  runPnpm(['install', '--frozen-lockfile', '--ignore-workspace'], dir);
}

function buildSpa(dir, name, extraEnv = {}) {
  ensureDeps(dir, name);
  console.log(`[build-frontend] building ${name}...`);
  runPnpm(['--ignore-workspace', 'exec', 'vite', 'build'], dir, extraEnv);
  const out = join(dir, 'dist');
  if (!existsSync(join(out, 'index.html'))) {
    console.error(`[build-frontend] ${name} build did not produce dist/index.html`);
    process.exit(1);
  }
  return out;
}

const userDist = buildSpa(userDir, 'user');
const adminDist = buildSpa(adminDir, 'admin', { VITE_FULLSTACK: '1' });

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });
cpSync(userDist, distDir, { recursive: true });

// Admin is mounted at `adminBase` (default /admin). Its hashed assets are merged into
// the shared root /assets/ directory so that the /admin/* SPA fallback rewrite on
// EdgeOne never shadows admin asset requests.
mkdirSync(join(distDir, 'admin'), { recursive: true });
const adminIndexHtml = readFileSync(join(adminDist, 'index.html'), 'utf8');
let rewrittenIndex;
try {
  rewrittenIndex = renderAdminIndexHtml(adminIndexHtml, { adminBase, staticAdminBase });
} catch (err) {
  console.error(`[build-frontend] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
writeFileSync(join(distDir, 'admin', 'index.html'), rewrittenIndex);

for (const entry of readdirSync(adminDist, { withFileTypes: true })) {
  if (entry.name === 'index.html') continue;
  const src = join(adminDist, entry.name);
  if (entry.name === 'assets') {
    cpSync(src, join(distDir, 'assets'), { recursive: true });
  } else {
    cpSync(src, join(distDir, entry.name), { recursive: true });
  }
}

console.log(
  `[build-frontend] done: dist/ (storefront) + dist/admin/ (admin, ${staticAdminBase ? `base ${adminBase}` : 'runtime __DJ_ADMIN_BASE__ placeholder'})`,
);
