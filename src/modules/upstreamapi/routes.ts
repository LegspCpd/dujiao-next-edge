import type { Router } from '../../core/http';
import { callbackRateLimit, upstreamApiRateLimit } from '../../core/ratelimit';
import { requireUpstream } from './auth';
import { upstreamHandleCallback } from './callback';
import { upstreamGetProduct, upstreamListCategories, upstreamListProducts, upstreamPing } from './catalog';
import { upstreamCancelOrder, upstreamCreateOrder, upstreamGetOrder } from './orders';

export function registerUpstreamApiRoutes(router: Router): void {
  const mw = [upstreamApiRateLimit(), requireUpstream()];

  router.post('/api/v1/upstream/ping', upstreamPing, mw);
  router.get('/api/v1/upstream/categories', upstreamListCategories, mw);
  router.get('/api/v1/upstream/products', upstreamListProducts, mw);
  router.get('/api/v1/upstream/products/:id', upstreamGetProduct, mw);
  router.post('/api/v1/upstream/orders', upstreamCreateOrder, mw);
  router.get('/api/v1/upstream/orders/:id', upstreamGetOrder, mw);
  router.post('/api/v1/upstream/orders/:id/cancel', upstreamCancelOrder, mw);

  router.post('/api/v1/upstream/callback', upstreamHandleCallback, [callbackRateLimit()]);
}
