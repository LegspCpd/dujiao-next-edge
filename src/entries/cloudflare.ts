import { createApp, handleRequest, isReservedPath, type App } from '../app';
import { createBaseCtx, type AppEnv } from '../core/http';
import { runScheduledJobs } from '../core/jobs';
import { serverConfig } from '../core/runtime';

let cachedApp: App | null = null;
let cachedKey = '';

async function getApp(env: AppEnv): Promise<App> {
  const key = `${env.DB_DRIVER || ''}|${env.KV_DRIVER || ''}|${env.DATABASE_URL || ''}`;
  if (cachedApp && cachedKey === key) return cachedApp;
  cachedApp = await createApp(env);
  cachedKey = key;
  return cachedApp;
}

async function serveSpa(request: Request, env: AppEnv): Promise<Response> {
  const url = new URL(request.url);
  const adminPath = serverConfig(env).adminPath;
  const assets = env.ASSETS;
  if (!assets || typeof assets.fetch !== 'function') {
    return new Response('Not Found', { status: 404 });
  }
  const isAdmin = url.pathname === adminPath || url.pathname.startsWith(adminPath + '/');
  if (isAdmin) {
    const indexUrl = new URL('/admin/index.html', url.origin);
    const indexRes = await assets.fetch(new Request(indexUrl.toString(), { method: 'GET', headers: request.headers }));
    if (indexRes.status === 404) return new Response('Not Found', { status: 404 });
    const html = (await indexRes.text()).replaceAll('__DJ_ADMIN_BASE__', adminPath);
    const headers = new Headers(indexRes.headers);
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Cache-Control', 'no-cache');
    return new Response(html, { status: 200, headers });
  }
  const direct = await assets.fetch(request);
  if (direct.status !== 404) return direct;
  const indexUrl = new URL('/index.html', url.origin);
  const indexRes = await assets.fetch(new Request(indexUrl.toString(), { method: 'GET', headers: request.headers }));
  if (indexRes.status === 404) return new Response('Not Found', { status: 404 });
  const headers = new Headers(indexRes.headers);
  headers.set('Cache-Control', 'no-cache');
  return new Response(indexRes.body, { status: indexRes.status, headers });
}

export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const app = await getApp(env);
    const url = new URL(request.url);
    const ip = request.headers.get('CF-Connecting-IP') || '';
    if (isReservedPath(url.pathname)) {
      const res = await handleRequest(request, env, { app, waitUntil: (p) => ctx.waitUntil(p), ip });
      return res ?? new Response(JSON.stringify({ status_code: 404, msg: 'Not Found', data: null }), {
        status: 404,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }
    return serveSpa(request, env);
  },

  async scheduled(event: ScheduledEvent, env: AppEnv, ctx: ExecutionContext): Promise<void> {
    const app = await getApp(env);
    const cronCtx = createBaseCtx({
      request: new Request('https://internal/api/cron/tick'),
      env,
      db: app.runtime.db,
      cache: app.runtime.cache,
      storage: app.runtime.storage,
    });
    ctx.waitUntil(
      runScheduledJobs(app.runtime.db, app.runtime.cache, cronCtx).catch((err) => {
        console.error('[scheduled]', event.cron, err);
      }),
    );
  },
};
