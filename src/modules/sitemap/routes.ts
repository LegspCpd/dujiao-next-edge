import { rowString, rowTime } from '../../core/db';
import { type Ctx, type Router } from '../../core/http';
import { getSiteConfig } from '../../core/settings';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function resolveBaseUrl(c: Ctx): Promise<string> {
  const site = await getSiteConfig(c.db);
  const configured = String(site.brand?.site_url || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const proto = c.request.headers.get('X-Forwarded-Proto') || c.url.protocol.replace(':', '') || 'https';
  const host = c.request.headers.get('X-Forwarded-Host') || c.url.host;
  return `${proto}://${host}`;
}

function day(value: string | null): string {
  if (!value) return new Date().toISOString().slice(0, 10);
  return value.slice(0, 10);
}

export async function getSitemap(c: Ctx): Promise<Response> {
  const baseUrl = await resolveBaseUrl(c);
  const cacheKey = `sitemap:xml:${baseUrl}`;
  const cached = await c.cache.get(cacheKey);
  if (cached) {
    return new Response(cached, {
      status: 200,
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
    });
  }
  const today = new Date().toISOString().slice(0, 10);
  const entries: Array<{ loc: string; lastmod: string; changefreq: string; priority: string }> = [];
  const staticPages: Array<[string, string, string]> = [
    ['/', 'daily', '1.0'],
    ['/products', 'daily', '0.9'],
    ['/blog', 'weekly', '0.6'],
    ['/notice', 'weekly', '0.5'],
    ['/about', 'monthly', '0.3'],
    ['/terms', 'yearly', '0.2'],
    ['/privacy', 'yearly', '0.2'],
  ];
  for (const [path, freq, priority] of staticPages) {
    entries.push({ loc: baseUrl + path, lastmod: today, changefreq: freq, priority });
  }
  const categories = await c.db.all<Record<string, unknown>>(
    'SELECT slug, created_at FROM categories WHERE deleted_at IS NULL AND is_active = ? ORDER BY sort_order DESC, id ASC',
    [true],
  );
  for (const cat of categories) {
    entries.push({
      loc: `${baseUrl}/categories/${encodeURIComponent(rowString(cat.slug))}`,
      lastmod: day(rowTime(cat.created_at)),
      changefreq: 'weekly',
      priority: '0.7',
    });
  }
  const products = await c.db.all<Record<string, unknown>>(
    `SELECT slug, updated_at FROM products WHERE deleted_at IS NULL AND is_active = ?
       AND EXISTS (SELECT 1 FROM categories c WHERE c.id = products.category_id AND c.is_active = TRUE AND c.deleted_at IS NULL)
     ORDER BY sort_order DESC, created_at DESC, id DESC LIMIT 50000`,
    [true],
  );
  for (const p of products) {
    entries.push({
      loc: `${baseUrl}/products/${encodeURIComponent(rowString(p.slug))}`,
      lastmod: day(rowTime(p.updated_at)),
      changefreq: 'daily',
      priority: '0.8',
    });
  }
  const posts = await c.db.all<Record<string, unknown>>(
    'SELECT slug, created_at, published_at FROM posts WHERE deleted_at IS NULL AND is_published = ? ORDER BY published_at DESC, created_at DESC, id DESC LIMIT 50000',
    [true],
  );
  for (const post of posts) {
    entries.push({
      loc: `${baseUrl}/blog/${encodeURIComponent(rowString(post.slug))}`,
      lastmod: day(rowTime(post.published_at) || rowTime(post.created_at)),
      changefreq: 'monthly',
      priority: '0.5',
    });
  }
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
  for (const e of entries) {
    lines.push('  <url>');
    lines.push(`    <loc>${escapeXml(e.loc)}</loc>`);
    lines.push(`    <lastmod>${escapeXml(e.lastmod)}</lastmod>`);
    lines.push(`    <changefreq>${e.changefreq}</changefreq>`);
    lines.push(`    <priority>${e.priority}</priority>`);
    lines.push('  </url>');
  }
  lines.push('</urlset>');
  const xml = lines.join('\n') + '\n';
  await c.cache.set(cacheKey, xml, 300);
  return new Response(xml, {
    status: 200,
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
  });
}

export async function getRobots(c: Ctx): Promise<Response> {
  const baseUrl = (await resolveBaseUrl(c)).replace(/\/+$/, '');
  const lines = [
    'User-agent: *',
    'Allow: /api/v1/public/',
    'Disallow: /api/',
    'Disallow: /admin/',
    'Disallow: /me/',
    'Disallow: /cart',
    'Disallow: /checkout',
    'Disallow: /pay',
    'Disallow: /orders/',
    'Disallow: /recharge-orders/',
    'Disallow: /guest/',
    'Disallow: /auth/',
  ];
  if (baseUrl) {
    lines.push('', `Sitemap: ${baseUrl}/sitemap.xml`);
  }
  return new Response(lines.join('\n') + '\n', {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
  });
}

export function registerSitemapRoutes(router: Router): void {
  router.get('/sitemap.xml', getSitemap);
  router.get('/robots.txt', getRobots);
}
