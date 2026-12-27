import { createBaseCtx, errorToResponse, fail, jsonResponse, Router, type AppEnv, type Ctx, type Middleware } from './core/http';
import { createRuntime, serverConfig, validateAdminPath, type Runtime } from './core/runtime';
import { ensureDefaultAdmin } from './core/bootstrap';
import { registerPublicConfigRoutes } from './modules/public-config/routes';
import { registerPublicCatalogRoutes } from './modules/catalog/public';
import { registerAuthRoutes } from './modules/auth/routes';
import { registerCartRoutes } from './modules/cart/routes';
import { registerOrderRoutes } from './modules/order/routes';
import { registerPaymentRoutes } from './modules/payment/routes';
import { registerWalletRoutes } from './modules/wallet/routes';
import { registerContentRoutes } from './modules/content/routes';
import { registerUploadRoutes } from './modules/upload/routes';
import { registerSitemapRoutes } from './modules/sitemap/routes';
import { registerAdminRoutes } from './modules/admin/routes';
import { registerAffiliateRoutes } from './modules/affiliate/routes';
import { registerApiCredentialRoutes } from './modules/apicredential/routes';
import { registerAdProxyRoutes } from './modules/adproxy/routes';
import { registerMappingRoutes } from './modules/catalog/mapping/routes';
import { registerSiteConnectionRoutes } from './modules/siteconnection/routes';
import { registerProcurementRoutes } from './modules/procurement/routes';
import { registerReconciliationRoutes } from './modules/reconciliation/routes';
import { registerTelegramRoutes } from './modules/telegram/routes';
import { registerChannelClientRoutes } from './modules/channelclient/routes';
import { registerResellerRoutes } from './modules/reseller/routes';
import { registerChannelRoutes } from './modules/channelapi/routes';
import { registerUpstreamApiRoutes } from './modules/upstreamapi/routes';
import { resellerTenantMiddleware } from './modules/reseller/tenant';

export interface App {
  router: Router;
  runtime: Runtime;
}

export function buildRouter(): Router {
  const router = new Router();

  router.use(async (c, next) => {
    const res = await next();
    const headers = new Headers(res.headers);
    headers.set('X-Request-ID', c.requestId);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  });

  router.use(corsMiddleware());
  router.use(securityHeadersMiddleware());
  router.use(resellerTenantMiddleware());

  router.get('/health', (c) => jsonResponse({ status: 'ok' }));
  registerPublicConfigRoutes(router);
  registerPublicCatalogRoutes(router);
  registerAuthRoutes(router);
  registerCartRoutes(router);
  registerOrderRoutes(router);
  registerPaymentRoutes(router);
  registerWalletRoutes(router);
  registerContentRoutes(router);
  registerUploadRoutes(router);
  registerSitemapRoutes(router);
  registerAdminRoutes(router);
  registerAffiliateRoutes(router);
  registerApiCredentialRoutes(router);
  registerAdProxyRoutes(router);
  registerMappingRoutes(router);
  registerSiteConnectionRoutes(router);
  registerProcurementRoutes(router);
  registerReconciliationRoutes(router);
  registerTelegramRoutes(router);
  registerChannelClientRoutes(router);
  registerResellerRoutes(router);
  registerChannelRoutes(router);
  registerUpstreamApiRoutes(router);

  return router;
}

function corsMiddleware(): Middleware {
  return async (c, next) => {
    const origin = c.request.headers.get('Origin') || '';
    const headers: Record<string, string> = {
      'Access-Control-Allow-Origin': origin || '*',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Content-Length, Accept-Encoding, Authorization, Cache-Control, X-Requested-With, X-CSRF-Token, X-Lang, X-Request-ID, Dujiao-Next-Channel-Key, Dujiao-Next-Channel-Timestamp, Dujiao-Next-Channel-Signature, Dujiao-Next-Api-Key, Dujiao-Next-Timestamp, Dujiao-Next-Signature, Dujiao-Next-Upstream-Key',
      'Access-Control-Max-Age': '600',
    };
    if (origin) headers.Vary = 'Origin';
    if (c.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }
    const res = await next();
    const merged = new Headers(res.headers);
    for (const [k, v] of Object.entries(headers)) merged.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: merged });
  };
}

function securityHeadersMiddleware(): Middleware {
  return async (c, next) => {
    const res = await next();
    const headers = new Headers(res.headers);
    if (!headers.has('X-Content-Type-Options')) headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
}

export async function createApp(env: AppEnv): Promise<App> {
  const adminPathError = validateAdminPath(serverConfig(env).adminPath);
  if (adminPathError) throw new Error(`invalid ADMIN_PATH: ${adminPathError}`);
  const runtime = await createRuntime(env);
  await ensureDefaultAdmin(runtime.db, env);
  return { router: buildRouter(), runtime };
}

export interface HandleOptions {
  waitUntil?: (p: Promise<unknown>) => void;
  ip?: string;
  app?: App;
}

const RESERVED_PREFIXES = ['/api', '/uploads', '/health', '/sitemap.xml', '/robots.txt'];

export function isReservedPath(pathname: string): boolean {
  return RESERVED_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/'));
}

export async function handleRequest(request: Request, env: AppEnv, opts: HandleOptions = {}): Promise<Response | null> {
  const app = opts.app ?? (await createApp(env));
  const ctx = createBaseCtx({
    request,
    env,
    db: app.runtime.db,
    cache: app.runtime.cache,
    storage: app.runtime.storage,
    waitUntil: opts.waitUntil,
    ip: opts.ip,
  });
  const isApiV1 = ctx.url.pathname === '/api/v1' || ctx.url.pathname.startsWith('/api/v1/');
  const withRobotsTag = (res: Response): Response => {
    if (!isApiV1) return res;
    const headers = new Headers(res.headers);
    if (!headers.has('X-Robots-Tag')) headers.set('X-Robots-Tag', 'noindex');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
  try {
    const res = await app.router.handle(ctx);
    if (res) return withRobotsTag(res);
    if (isReservedPath(ctx.url.pathname)) {
      return fail(ctx, 404, 'Not Found', 404);
    }
    return null;
  } catch (err) {
    return withRobotsTag(errorToResponse(ctx, err));
  }
}
