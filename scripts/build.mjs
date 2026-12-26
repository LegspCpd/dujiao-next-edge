import { build } from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targetArg = process.argv.find((a) => a.startsWith('--target='))?.slice('--target='.length) || 'all';
const targets = targetArg === 'all' ? ['cloudflare', 'edgeone', 'node'] : [targetArg];

const common = {
  bundle: true,
  logLevel: 'info',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  target: 'es2022',
};

async function buildCloudflare() {
  const outfile = resolve(root, 'dist-worker/worker.mjs');
  mkdirSync(dirname(outfile), { recursive: true });
  await build({
    ...common,
    entryPoints: [resolve(root, 'src/entries/cloudflare.ts')],
    outfile,
    format: 'esm',
    platform: 'browser',
    conditions: ['worker', 'browser'],
    define: { __EDGE_TARGET__: '"cloudflare"' },
    external: ['node:*'],
  });
}

function edgeOneWrapper(importPath) {
  return `import { handle } from '${importPath}';

export function onRequest(context) {
  return handle(context);
}

export default onRequest;
`;
}

async function buildEdgeOne() {
  const libOut = resolve(root, 'cloud-functions/_lib/app.js');
  mkdirSync(dirname(libOut), { recursive: true });
  await build({
    ...common,
    entryPoints: [resolve(root, 'src/entries/edgeone-lib.ts')],
    outfile: libOut,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    define: { __EDGE_TARGET__: '"edgeone"' },
  });

  const wrappers = [
    ['cloud-functions/api/[[default]].js', '../_lib/app.js'],
    ['cloud-functions/uploads/[[default]].js', '../_lib/app.js'],
    ['cloud-functions/health.js', './_lib/app.js'],
    ['cloud-functions/sitemap.xml.js', './_lib/app.js'],
    ['cloud-functions/robots.txt.js', './_lib/app.js'],
  ];
  for (const [rel, importPath] of wrappers) {
    const file = resolve(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, edgeOneWrapper(importPath));
  }
  console.log('[build] edgeone: cloud-functions/_lib/app.js + 5 route wrappers');
}

async function buildNode() {
  const outfile = resolve(root, '.build/node-server.mjs');
  mkdirSync(dirname(outfile), { recursive: true });
  await build({
    ...common,
    entryPoints: [resolve(root, 'src/entries/node-main.ts')],
    outfile,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    define: { __EDGE_TARGET__: '"node"' },
  });
}

for (const target of targets) {
  if (target === 'cloudflare') await buildCloudflare();
  else if (target === 'edgeone') await buildEdgeOne();
  else if (target === 'node') await buildNode();
  else {
    console.error(`Unknown target: ${target} (expected cloudflare | edgeone | node | all)`);
    process.exit(1);
  }
}
