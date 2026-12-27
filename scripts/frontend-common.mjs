export const FRONTEND_BUNDLE_ASSET = 'dujiao-frontend-dist.tar.gz';
export const FRONTEND_MANIFEST_ASSET = 'frontend-manifest.json';
export const ADMIN_BASE_PLACEHOLDER = '__DJ_ADMIN_BASE__';

export function resolveAdminPath(argv = process.argv, env = process.env) {
  const adminPathArg = argv.find((a) => a.startsWith('--admin-path='))?.slice('--admin-path='.length);
  const adminPath = (adminPathArg || env.ADMIN_PATH || '/admin').trim() || '/admin';
  const adminBase = `/${adminPath.replace(/^\/+|\/+$/g, '')}`;
  const staticAdminBase = argv.includes('--static-admin-base');
  return { adminPath, adminBase, staticAdminBase };
}

export function validateAdminPath(p) {
  if (!p.startsWith('/')) return `web.admin_path must start with '/', got ${JSON.stringify(p)}`;
  if (p === '/') return "web.admin_path cannot be '/' (conflicts with user SPA fallback)";
  if (p.endsWith('/')) return `web.admin_path cannot end with '/', got ${JSON.stringify(p)}`;
  for (const seg of p.slice(1).split('/')) {
    if (!/^[A-Za-z0-9._~@-]+$/.test(seg)) return `web.admin_path segment ${JSON.stringify(seg)} is invalid in ${JSON.stringify(p)}`;
    if (seg === '.' || seg === '..') return `web.admin_path cannot contain ${JSON.stringify(seg)} as a path segment, got ${JSON.stringify(p)}`;
  }
  for (const r of ['/api', '/uploads', '/health']) {
    if (p === r || p.startsWith(r + '/') || r.startsWith(p + '/')) {
      return `web.admin_path ${JSON.stringify(p)} conflicts with reserved path ${JSON.stringify(r)}`;
    }
  }
  return null;
}

export function renderAdminIndexHtml(html, { adminBase, staticAdminBase }) {
  if (!html.includes(ADMIN_BASE_PLACEHOLDER)) {
    throw new Error(`admin index.html is missing the ${ADMIN_BASE_PLACEHOLDER} placeholder (was VITE_FULLSTACK=1 applied?)`);
  }
  return (staticAdminBase ? html.replaceAll(ADMIN_BASE_PLACEHOLDER, adminBase) : html).replaceAll('./assets/', '/assets/');
}
