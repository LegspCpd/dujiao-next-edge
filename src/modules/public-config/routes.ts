import { ok, type Ctx, type Router } from '../../core/http';
import { buildPublicConfig } from '../../core/settings';
import { listPublicPaymentChannels } from '../payment/channels';

export async function getPublicConfig(c: Ctx): Promise<Response> {
  const data = await buildPublicConfig(c.db, c.cache);
  try {
    data.payment_channels = await listPublicPaymentChannels(c.db);
  } catch (err) {
    console.error('[public-config] payment channels failed', err);
    data.payment_channels = [];
  }
  return ok(c, data);
}

export function registerPublicConfigRoutes(router: Router): void {
  router.get('/api/v1/public/config', getPublicConfig);
}
