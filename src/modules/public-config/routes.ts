import { ApiError, ok, type Ctx, type Router } from '../../core/http';
import { buildPublicConfig } from '../../core/settings';
import { listPublicPaymentChannels } from '../payment/channels';
import { getProfileByID, getSiteConfigByResellerID } from '../reseller/management';
import { isResellerTenant, tenantFromCtx, type TenantContext } from '../reseller/tenant';

const SUPPORTED_LOCALES = ['zh-CN', 'zh-TW', 'en-US'];

function cloneConfig(data: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
}

function parseOverlayBool(raw: unknown): boolean {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
  }
  return false;
}

function hasAnnouncementContent(content: Record<string, unknown>): boolean {
  for (const lang of SUPPORTED_LOCALES) {
    const text = content[lang];
    if (typeof text === 'string' && text.trim() !== '') return true;
  }
  return false;
}

function fnv1a32Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = 0x811c9dc5;
  for (const b of bytes) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function announcementVersion(annType: string, title: Record<string, unknown>, content: Record<string, unknown>): string {
  let payload = annType;
  for (const lang of SUPPORTED_LOCALES) {
    payload += '\0' + (typeof title[lang] === 'string' ? (title[lang] as string) : '');
    payload += '\0' + (typeof content[lang] === 'string' ? (content[lang] as string) : '');
  }
  return fnv1a32Hex(payload);
}

async function applyResellerOverlay(
  c: Ctx,
  base: Record<string, unknown>,
  tenant: TenantContext,
): Promise<Record<string, unknown>> {
  const out = cloneConfig(base);
  if (!isResellerTenant(tenant)) {
    out.tenant = { mode: 'main', host: tenant.host };
    return out;
  }
  out.tenant = { mode: 'reseller', host: tenant.host, primary_domain: tenant.primaryDomain };
  out.scripts = [];
  const brand: Record<string, unknown> =
    out.brand && typeof out.brand === 'object' && !Array.isArray(out.brand)
      ? { ...(out.brand as Record<string, unknown>) }
      : {};
  const brandHost = tenant.host || tenant.primaryDomain;
  brand.site_url = brandHost ? `https://${brandHost}` : '';
  out.brand = brand;

  const profile = await getProfileByID(c.db, tenant.resellerId!);
  if (!profile || profile.status !== 'active') return out;
  const cfg = await getSiteConfigByResellerID(c.db, tenant.resellerId!);
  if (!cfg) return out;

  if (cfg.site_name) brand.site_name = cfg.site_name;
  if (cfg.logo) brand.site_logo = cfg.logo;
  if (cfg.favicon) brand.site_icon = cfg.favicon;
  out.brand = brand;

  const contact: Record<string, unknown> = {};
  const support = cfg.support_json ?? {};
  for (const key of ['telegram', 'whatsapp', 'email', 'support_url']) {
    const value = support[key];
    if (typeof value === 'string' && value.trim() !== '') contact[key] = value;
  }
  out.contact = contact;

  if (cfg.seo_json && Object.keys(cfg.seo_json).length) out.seo = cfg.seo_json;

  delete out.announcement;
  const ann = cfg.announcement_json ?? {};
  if (parseOverlayBool(ann.enabled)) {
    const content =
      ann.content && typeof ann.content === 'object' && !Array.isArray(ann.content)
        ? (ann.content as Record<string, unknown>)
        : {};
    if (hasAnnouncementContent(content)) {
      const title =
        ann.title && typeof ann.title === 'object' && !Array.isArray(ann.title)
          ? (ann.title as Record<string, unknown>)
          : {};
      const annType = typeof ann.type === 'string' && ann.type ? ann.type : 'info';
      out.announcement = { type: annType, title, content, version: announcementVersion(annType, title, content) };
    }
  }

  if (cfg.footer_links_json && Object.keys(cfg.footer_links_json).length) {
    const rawItems = (cfg.footer_links_json as Record<string, unknown>).items;
    out.footer_links = Array.isArray(rawItems) ? rawItems : [];
  }
  if (cfg.nav_config_json && Object.keys(cfg.nav_config_json).length) {
    out.nav_config = cfg.nav_config_json;
  }
  return out;
}

export async function getPublicConfig(c: Ctx): Promise<Response> {
  const tenant = tenantFromCtx(c);
  let data: Record<string, unknown> = { ...(await buildPublicConfig(c.db, c.cache)) };
  try {
    data.payment_channels = await listPublicPaymentChannels(c.db);
  } catch (err) {
    console.error('[public-config] payment channels failed', err);
    throw new ApiError(500, 'error.config_fetch_failed');
  }
  data = await applyResellerOverlay(c, data, tenant);
  return ok(c, data);
}

export function registerPublicConfigRoutes(router: Router): void {
  router.get('/api/v1/public/config', getPublicConfig);
}
