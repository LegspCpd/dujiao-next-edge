import { createApp, handleRequest, isBackendPath, type App } from '../app';
import { createBaseCtx, type AppEnv } from '../core/http';
import { runScheduledJobs } from '../core/jobs';

let cachedApp: App | null = null;
let cachedKey = '';

function buildEnv(context: any): AppEnv {
  const fromProcess: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) fromProcess[k] = v;
  }
  const fromContext = context && context.env && typeof context.env === 'object' ? context.env : {};
  return { ...fromProcess, ...fromContext } as AppEnv;
}

async function getApp(env: AppEnv): Promise<App> {
  const key = `${env.DB_DRIVER || ''}|${env.KV_DRIVER || ''}|${env.DATABASE_URL || ''}`;
  if (cachedApp && cachedKey === key) return cachedApp;
  cachedApp = await createApp(env);
  cachedKey = key;
  return cachedApp;
}

function rewriteInternalPath(pathname: string): string {
  if (pathname === '/api/health') return '/health';
  if (pathname === '/api/sitemap.xml') return '/sitemap.xml';
  if (pathname === '/api/robots.txt') return '/robots.txt';
  if (pathname.startsWith('/api/uploads/')) return pathname.slice('/api'.length);
  return pathname;
}

export async function handle(context: any): Promise<Response> {
  const env = buildEnv(context);
  const incoming: Request = context.request;
  const url = new URL(incoming.url);
  const ip = String(context.clientIp || '');

  if (url.pathname === '/api/cron/tick' || url.pathname === '/api/scheduled/tick') {
    const app = await getApp(env);
    const cronCtx = createBaseCtx({ request: incoming, env, db: app.runtime.db, cache: app.runtime.cache, storage: app.runtime.storage, ip });
    const result = await runScheduledJobs(app.runtime.db, app.runtime.cache, cronCtx);
    return new Response(JSON.stringify({ status_code: 0, msg: 'success', data: result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const internalPath = rewriteInternalPath(url.pathname);
  let request = incoming;
  if (internalPath !== url.pathname) {
    const rewritten = new URL(incoming.url);
    rewritten.pathname = internalPath;
    request = new Request(rewritten.toString(), incoming);
  }

  const app = await getApp(env);
  if (isBackendPath(internalPath)) {
    const res = await handleRequest(request, env, {
      app,
      ip,
      waitUntil:
        typeof context.waitUntil === 'function'
          ? (p: Promise<unknown>) => context.waitUntil(p)
          : (p: Promise<unknown>) => {
              void p.catch((err) => console.warn('[edgeone] background task failed', err));
            },
    });
    return (
      res ??
      new Response(JSON.stringify({ status_code: 404, msg: 'Not Found', data: null }), {
        status: 404,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    );
  }
  return new Response('Not Found', { status: 404 });
}
