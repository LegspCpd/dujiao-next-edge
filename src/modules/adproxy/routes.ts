import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { fail, ok, q, readBodyBytes, type Ctx, type Router } from '../../core/http';

const DEFAULT_AD_GATEWAY_URL = 'https://ads-gateway.dujiao-next.com';

function adGatewayBase(c: Ctx): string {
  const raw = typeof c.env.AD_GATEWAY_URL === 'string' ? c.env.AD_GATEWAY_URL.trim() : '';
  return (raw || DEFAULT_AD_GATEWAY_URL).replace(/\/+$/, '');
}

export async function adminGetAdRender(c: Ctx): Promise<Response> {
  const slotCode = c.params.slotCode || '';
  if (!slotCode) return fail(c, 400, 'slot_code is required');

  const params = new URLSearchParams();
  for (const key of ['tenant', 'client', 'locale']) {
    const v = q(c, key);
    if (v) params.set(key, v);
  }
  const query = params.toString();
  const url = `${adGatewayBase(c)}/api/v1/public/ad-slots/${encodeURIComponent(slotCode)}/render${query ? `?${query}` : ''}`;

  try {
    const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) return ok(c, null);
    const body = (await res.json()) as { status_code?: number; data?: unknown } | null;
    if (!body || body.status_code !== 0 || !body.data) return ok(c, null);
    return ok(c, body.data);
  } catch {
    return ok(c, null);
  }
}

export async function adminPostAdImpression(c: Ctx): Promise<Response> {
  let bytes: Uint8Array;
  try {
    bytes = await readBodyBytes(c);
  } catch {
    return fail(c, 400, 'invalid request body');
  }

  try {
    const res = await fetch(`${adGatewayBase(c)}/api/v1/public/ad-events/impression`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bytes as unknown as BodyInit,
      signal: AbortSignal.timeout(5000),
    });
    await res.arrayBuffer().catch(() => undefined);
  } catch {
    /* 曝光上报失败不影响主业务 */
  }
  return ok(c, null);
}

export function registerAdProxyRoutes(router: Router): void {
  const admin = [requireAdmin(), requireAdminRbac()];
  router.get('/api/v1/admin/ads/render/:slotCode', adminGetAdRender, admin);
  router.post('/api/v1/admin/ads/impression', adminPostAdImpression, admin);
}
