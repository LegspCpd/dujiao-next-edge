import { createBaseCtx, errorToResponse, jsonResponse, Router, type AppEnv, type Ctx, type Middleware } from './core/http';
import { createRuntime, serverConfig, validateAdminPath, type Runtime } from './core/runtime';
import { ensureDefaultAdmin } from './core/bootstrap';
import { registerPublicConfigRoutes } from './modules/public-config/routes';
import { registerPublicCatalogRoutes } from './modules/catalog/public';
import { registerAuthRoutes } from './modules/auth/routes';
import { registerCartRoutes } from './modules/cart/routes';
import { registerOrderRoutes } from './modules/order/routes';
import { paymentCallback, paymentWebhook, registerPaymentRoutes } from './modules/payment/routes';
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
import { upstreamHandleCallback } from './modules/upstreamapi/callback';
import { getCallbackRoutes } from './core/settings';
import { resellerTenantMiddleware } from './modules/reseller/tenant';

export interface App {
  router: Router;
  runtime: Runtime;
}

export function buildRouter(env: AppEnv = {}): Router {
  const router = new Router();

  router.use(async (c, next) => {
    const res = await next();
    const headers = new Headers(res.headers);
    headers.set('X-Request-ID', c.requestId);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  });

  router.use(corsMiddleware(env));
  router.use(securityHeadersMiddleware());
  router.use(callbackRouteMiddleware());
  router.use(resellerTenantMiddleware());
  router.setFallback(
    () =>
      new Response('404 page not found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }),
  );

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

function envList(env: AppEnv, key: string, fallback: string[]): string[] {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (Array.isArray(raw)) {
    const list = raw.map((item) => String(item).trim()).filter(Boolean);
    return list.length ? list : fallback;
  }
  const list = String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length ? list : fallback;
}

function envBool(env: AppEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const value = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return fallback;
}

function envInt(env: AppEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function resolveAllowedOrigin(origin: string, allowedOrigins: string[], allowCredentials: boolean): string {
  if (!allowedOrigins.length) return '';
  for (const allowed of allowedOrigins) {
    if (allowed === '*') {
      if (allowCredentials && origin !== '') return origin;
      return '*';
    }
  }
  if (!origin) return '';
  for (const allowed of allowedOrigins) {
    if (allowed.toLowerCase() === origin.toLowerCase()) return origin;
  }
  return '';
}

function corsMiddleware(env: AppEnv): Middleware {
  const allowedOrigins = envList(env, 'CORS_ALLOWED_ORIGINS', ['*']);
  const allowedMethods = envList(env, 'CORS_ALLOWED_METHODS', ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']);
  const allowedHeaders = envList(env, 'CORS_ALLOWED_HEADERS', [
    'Content-Type',
    'Content-Length',
    'Accept-Encoding',
    'Authorization',
    'Cache-Control',
    'X-Requested-With',
    'X-CSRF-Token',
  ]);
  const allowCredentials = envBool(env, 'CORS_ALLOW_CREDENTIALS', true);
  const maxAge = envInt(env, 'CORS_MAX_AGE', 600);
  return async (c, next) => {
    const origin = c.request.headers.get('Origin') || '';
    const headers: Record<string, string> = {};
    const allowedOrigin = resolveAllowedOrigin(origin, allowedOrigins, allowCredentials);
    if (allowedOrigin) {
      headers['Access-Control-Allow-Origin'] = allowedOrigin;
      if (allowedOrigin !== '*') headers.Vary = 'Origin';
    }
    if (allowCredentials) headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Headers'] = allowedHeaders.join(', ');
    headers['Access-Control-Allow-Methods'] = allowedMethods.join(', ');
    if (maxAge > 0) headers['Access-Control-Max-Age'] = String(maxAge);
    if (c.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }
    const res = await next();
    const merged = new Headers(res.headers);
    for (const [k, v] of Object.entries(headers)) merged.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: merged });
  };
}

function callbackRouteMiddleware(): Middleware {
  return async (c, next) => {
    const path = c.url.pathname.replace(/\/+$/, '');
    if (!path.startsWith('/api/')) return next();
    if (c.method !== 'POST' && c.method !== 'GET') return next();
    const routes = await getCallbackRoutes(c.db);
    if (!routes) return next();
    if (routes.payment_callback && path === routes.payment_callback && (c.method === 'POST' || c.method === 'GET')) {
      return paymentCallback(c);
    }
    if (routes.dujiaopay_webhook && path === routes.dujiaopay_webhook && c.method === 'POST') {
      c.params.provider = 'dujiaopay';
      return paymentWebhook(c);
    }
    if (routes.paypal_webhook && path === routes.paypal_webhook && c.method === 'POST') {
      c.params.provider = 'paypal';
      return paymentWebhook(c);
    }
    if (routes.stripe_webhook && path === routes.stripe_webhook && c.method === 'POST') {
      c.params.provider = 'stripe';
      return paymentWebhook(c);
    }
    if (routes.upstream_callback && path === routes.upstream_callback && c.method === 'POST') {
      return upstreamHandleCallback(c);
    }
    const defaults: Array<[string, string]> = [
      ['/api/v1/payments/callback', routes.payment_callback],
      ['/api/v1/payments/webhook/dujiaopay', routes.dujiaopay_webhook],
      ['/api/v1/payments/webhook/paypal', routes.paypal_webhook],
      ['/api/v1/payments/webhook/stripe', routes.stripe_webhook],
      ['/api/v1/upstream/callback', routes.upstream_callback],
    ];
    for (const [defaultPath, customPath] of defaults) {
      if (path === defaultPath && customPath) {
        return new Response(null, { status: 404 });
      }
    }
    return next();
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
  return { router: buildRouter(env), runtime };
}

export interface HandleOptions {
  waitUntil?: (p: Promise<unknown>) => void;
  ip?: string;
  app?: App;
}

const RESERVED_PREFIXES = ['/api', '/uploads', '/health'];

export function isReservedPath(pathname: string): boolean {
  return RESERVED_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/'));
}

export function isBackendPath(pathname: string): boolean {
  return isReservedPath(pathname) || pathname === '/sitemap.xml' || pathname === '/robots.txt';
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
      return withRobotsTag(
        new Response('404 page not found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        }),
      );
    }
    return null;
  } catch (err) {
    return withRobotsTag(errorToResponse(ctx, err));
  }
}
