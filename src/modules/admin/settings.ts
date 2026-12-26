import { rowBool, rowInt, rowJson, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { sendMail, type SmtpConfig } from '../../core/mailer';
import {
  getSetting,
  invalidatePublicConfigCache,
  parseBool,
  parseNumberArray,
  parseStringArray,
  SETTING_KEYS,
  setSetting,
  type SettingMap,
} from '../../core/settings';

const LOCALES = ['zh-CN', 'zh-TW', 'en-US'] as const;

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function intOr(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = intOr(v, fallback);
  if (n < min || n > max) return fallback;
  return n;
}

function localized(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const src = isObj(v) ? v : {};
  for (const lang of LOCALES) out[lang] = str(src[lang]);
  return out;
}

function localizedBlock(v: unknown, fields: string[]): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  const src = isObj(v) ? v : {};
  for (const field of fields) out[field] = localized(src[field]);
  return out;
}

// ---------- Normalizers ----------

export function normalizeSiteConfig(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  const normalized: SettingMap = { ...src };
  const brand = isObj(src.brand) ? src.brand : {};
  normalized.brand = {
    site_name: str(brand.site_name),
    site_url: str(brand.site_url).replace(/\/+$/, ''),
    site_icon: str(brand.site_icon),
    site_logo: str(brand.site_logo),
    site_description: localized(brand.site_description),
  };
  const contact = isObj(src.contact) ? src.contact : {};
  normalized.contact = { telegram: str(contact.telegram), whatsapp: str(contact.whatsapp) };
  normalized.seo = localizedBlock(src.seo, ['title', 'keywords', 'description']);
  normalized.legal = localizedBlock(src.legal, ['terms', 'privacy']);

  const about = isObj(src.about) ? src.about : {};
  const services = isObj(about.services) ? about.services : {};
  const serviceItems: Array<Record<string, string>> = [];
  if (Array.isArray(services.items)) {
    for (const item of services.items) {
      const loc = localized(item);
      if (Object.values(loc).some((x) => x !== '')) serviceItems.push(loc);
      if (serviceItems.length >= 12) break;
    }
  }
  const aboutContact = isObj(about.contact) ? about.contact : {};
  normalized.about = {
    hero: localizedBlock(about.hero, ['title', 'subtitle']),
    introduction: localized(about.introduction),
    services: { title: localized(services.title), items: serviceItems },
    contact: { title: localized(aboutContact.title), text: localized(aboutContact.text) },
  };

  const scripts: Array<Record<string, unknown>> = [];
  if (Array.isArray(src.scripts)) {
    for (const item of src.scripts) {
      if (!isObj(item)) continue;
      const code = str(item.code).slice(0, 20000);
      if (!code) continue;
      const position = str(item.position) === 'body_end' ? 'body_end' : 'head';
      scripts.push({
        name: str(item.name).slice(0, 120),
        enabled: parseBool(item.enabled, false),
        position,
        code,
      });
      if (scripts.length >= 20) break;
    }
  }
  normalized.scripts = scripts;

  const footerLinks: Array<{ name: string; url: string }> = [];
  if (Array.isArray(src.footer_links)) {
    for (const item of src.footer_links) {
      if (!isObj(item)) continue;
      const name = str(item.name).slice(0, 120);
      if (!name) continue;
      footerLinks.push({ name, url: str(item.url).slice(0, 2000) });
      if (footerLinks.length >= 20) break;
    }
  }
  normalized.footer_links = footerLinks;

  const currency = str(src.currency).toUpperCase();
  normalized.currency = /^[A-Z]{3}$/.test(currency) ? currency : 'CNY';
  normalized.template_mode = str(src.template_mode) === 'list' ? 'list' : 'card';
  const storefront = str(src.storefront_template);
  normalized.storefront_template = storefront === 'vault' || storefront === 'atelier' ? storefront : 'classic';
  const theme = str(src.default_theme);
  normalized.default_theme = theme === 'dark' || theme === 'system' ? theme : 'light';
  if (src.languages !== undefined) {
    const langs = Array.isArray(src.languages) ? src.languages.map((x: unknown) => str(x)).filter(Boolean) : [];
    normalized.languages = langs.length ? [...new Set(langs)] : [...LOCALES];
  }
  return normalized;
}

export function normalizeOrderConfig(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  const expire = clampInt(src.payment_expire_minutes, 1, 10080, 15);
  const refund = clampInt(src.max_refund_days, 0, 3650, 30);
  return { ...src, payment_expire_minutes: expire, max_refund_days: refund };
}

export function normalizeRegistrationConfig(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  const domains: string[] = [];
  const seen = new Set<string>();
  const raw = src.allowed_email_domains;
  const candidates: string[] = Array.isArray(raw)
    ? raw.map((x: unknown) => String(x ?? ''))
    : typeof raw === 'string'
      ? raw.split(/[\s,，;；]+/)
      : [];
  for (const candidate of candidates) {
    const domain = candidate.trim().toLowerCase().replace(/^@+/, '');
    if (!domain || domain.length > 253 || domain.includes('..') || !domain.includes('.')) continue;
    const labels = domain.split('.');
    const valid = labels.every(
      (label) => label.length > 0 && label.length <= 63 && !label.startsWith('-') && !label.endsWith('-') && /^[a-z0-9-]+$/.test(label),
    );
    if (!valid || seen.has(domain)) continue;
    seen.add(domain);
    domains.push(domain);
    if (domains.length >= 100) break;
  }
  return {
    registration_enabled: parseBool(src.registration_enabled, true),
    email_verification_enabled: parseBool(src.email_verification_enabled, true),
    email_domain_allowlist_enabled: parseBool(src.email_domain_allowlist_enabled, false),
    allowed_email_domains: domains,
    invite_only_enabled: parseBool(src.invite_only_enabled, false),
  };
}

export function normalizeDashboardConfig(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  const alert = isObj(src.alert) ? src.alert : {};
  const ranking = isObj(src.ranking) ? src.ranking : {};
  const accounting = isObj(src.accounting) ? src.accounting : {};
  return {
    alert: {
      low_stock_threshold: clampInt(alert.low_stock_threshold, 1, 500, 5),
      out_of_stock_products_threshold: clampInt(alert.out_of_stock_products_threshold, 1, 10000, 1),
      pending_payment_orders_threshold: clampInt(alert.pending_payment_orders_threshold, 1, 100000, 20),
      payments_failed_threshold: clampInt(alert.payments_failed_threshold, 1, 100000, 10),
    },
    ranking: {
      top_products_limit: clampInt(ranking.top_products_limit, 1, 20, 5),
      top_channels_limit: clampInt(ranking.top_channels_limit, 1, 20, 5),
    },
    accounting: { refund_reverses_cost: parseBool(accounting.refund_reverses_cost, false) },
  };
}

export function normalizeNavConfig(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  const builtinRaw = isObj(src.builtin) ? src.builtin : {};
  const builtin = {
    blog: parseBool(builtinRaw.blog, true),
    notice: parseBool(builtinRaw.notice, true),
    about: parseBool(builtinRaw.about, true),
  };
  const items: Array<Record<string, unknown>> = [];
  if (Array.isArray(src.custom_items)) {
    for (const raw of src.custom_items) {
      if (!isObj(raw)) continue;
      const title = localized(raw.title);
      if (!Object.values(title).some((x) => x !== '')) continue;
      for (const lang of LOCALES) title[lang] = title[lang].slice(0, 120);
      const linkType = str(raw.link_type) === 'external' ? 'external' : 'internal';
      const target = str(raw.target) === '_blank' ? '_blank' : '_self';
      const icon = str(raw.icon) || 'link';
      items.push({
        id: Number.isFinite(Number(raw.id)) ? Number(raw.id) : 0,
        title,
        link_type: linkType,
        url: str(raw.url).slice(0, 2000),
        target,
        sort_order: intOr(raw.sort_order, 0),
        enabled: parseBool(raw.enabled, false),
        icon,
      });
      if (items.length >= 10) break;
    }
  }
  return { builtin, custom_items: items };
}

export function normalizeHomeAnnouncement(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  const type = str(src.type);
  const normTime = (v: unknown): string => {
    const text = str(v);
    if (!text) return '';
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? '' : text;
  };
  return {
    enabled: parseBool(src.enabled, false),
    type: type === 'info' || type === 'warning' ? type : 'normal',
    title: localized(src.title),
    content: localized(src.content),
    start_at: normTime(src.start_at),
    end_at: normTime(src.end_at),
  };
}

export function normalizeUpstreamSync(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  return {
    interval_minutes: clampInt(src.interval_minutes, 5, 1440, 5),
    pre_order_stock_check_enabled: src.pre_order_stock_check_enabled === undefined ? true : parseBool(src.pre_order_stock_check_enabled, true),
    sync_page_size: clampInt(src.sync_page_size, 10, 200, 50),
    sync_max_pages: clampInt(src.sync_max_pages, 10, 500, 200),
    sync_conn_concurrency: clampInt(src.sync_conn_concurrency, 1, 10, 3),
  };
}

function normalizeCallbackPath(raw: unknown): string {
  let path = str(raw);
  if (!path) return '';
  const idx = path.search(/[?#]/);
  if (idx !== -1) path = path.slice(0, idx);
  path = path.replace(/\/+$/, '');
  if (!path.startsWith('/api/')) return '';
  const reserved = ['/api/v1/public/', '/api/v1/admin/', '/api/v1/auth/', '/api/v1/guest/', '/api/v1/channel/', '/api/v1/upstream/api/', '/api/v1/user/'];
  const withSlash = path + '/';
  for (const prefix of reserved) {
    if (withSlash.startsWith(prefix) || prefix.startsWith(withSlash)) return '';
  }
  return path;
}

export function normalizeCallbackRoutes(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  const fields = ['payment_callback', 'dujiaopay_webhook', 'paypal_webhook', 'stripe_webhook', 'upstream_callback'];
  const seen = new Set<string>();
  const out: SettingMap = {};
  for (const field of fields) {
    let path = normalizeCallbackPath(src[field]);
    if (path && seen.has(path)) path = '';
    if (path) seen.add(path);
    out[field] = path;
  }
  return out;
}

export function normalizePaymentConfig(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  return {
    customer_fee_enabled: parseBool(src.customer_fee_enabled, false),
    reuse_legacy_order_fee_payment: parseBool(src.reuse_legacy_order_fee_payment, false),
  };
}

export function normalizeOrderRiskControl(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  const defaults = {
    enabled: false,
    common: { ip_blacklist: [] as string[] },
    guest: {
      enabled: true,
      max_pending_orders_per_ip: 2,
      max_quantity_per_product_per_order: 1,
      max_pending_quantity_per_ip_product: 2,
      payment_expire_minutes: 10,
      rate_limit: { enabled: true, window_seconds: 60, max_requests: 3, block_seconds: 120 },
    },
    member: {
      enabled: true,
      max_pending_orders_per_user: 5,
      max_pending_orders_per_ip: 0,
      max_quantity_per_product_per_order: 0,
      rate_limit: { enabled: false, window_seconds: 60, max_requests: 10, block_seconds: 120 },
    },
  };
  const limit = (v: unknown, max: number, fallback: number): number => {
    const n = intOr(v, fallback);
    if (n < 0 || n > max) return fallback;
    return n;
  };
  const rateLimit = (raw: unknown, fallback: { enabled: boolean; window_seconds: number; max_requests: number; block_seconds: number }) => {
    const r = isObj(raw) ? raw : {};
    return {
      enabled: parseBool(r.enabled, fallback.enabled),
      window_seconds: clampInt(r.window_seconds, 10, 3600, fallback.window_seconds),
      max_requests: clampInt(r.max_requests, 1, 100, fallback.max_requests),
      block_seconds: clampInt(r.block_seconds, 0, 86400, fallback.block_seconds),
    };
  };
  const common = isObj(src.common) ? src.common : {};
  const guest = isObj(src.guest) ? src.guest : {};
  const member = isObj(src.member) ? src.member : {};
  const ipBlacklist: string[] = [];
  if (Array.isArray(common.ip_blacklist)) {
    for (const raw of common.ip_blacklist) {
      const entry = str(raw);
      if (!entry || !isValidIpOrCidr(entry) || ipBlacklist.includes(entry)) continue;
      ipBlacklist.push(entry);
    }
  }
  return {
    version: 2,
    enabled: parseBool(src.enabled, defaults.enabled),
    common: { ip_blacklist: ipBlacklist },
    guest: {
      enabled: parseBool(guest.enabled, defaults.guest.enabled),
      max_pending_orders_per_ip: limit(guest.max_pending_orders_per_ip, 100, defaults.guest.max_pending_orders_per_ip),
      max_quantity_per_product_per_order: limit(guest.max_quantity_per_product_per_order, 100000, defaults.guest.max_quantity_per_product_per_order),
      max_pending_quantity_per_ip_product: limit(guest.max_pending_quantity_per_ip_product, 100000, defaults.guest.max_pending_quantity_per_ip_product),
      payment_expire_minutes: limit(guest.payment_expire_minutes, 10080, defaults.guest.payment_expire_minutes),
      rate_limit: rateLimit(guest.rate_limit, defaults.guest.rate_limit),
    },
    member: {
      enabled: parseBool(member.enabled, defaults.member.enabled),
      max_pending_orders_per_user: limit(member.max_pending_orders_per_user, 100, defaults.member.max_pending_orders_per_user),
      max_pending_orders_per_ip: limit(member.max_pending_orders_per_ip, 100, defaults.member.max_pending_orders_per_ip),
      max_quantity_per_product_per_order: limit(member.max_quantity_per_product_per_order, 100000, defaults.member.max_quantity_per_product_per_order),
      rate_limit: rateLimit(member.rate_limit, defaults.member.rate_limit),
    },
  };
}

function isValidIpOrCidr(value: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
    return value.split('.').every((p) => Number(p) >= 0 && Number(p) <= 255);
  }
  if (/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(value)) {
    const [ip, mask] = value.split('/');
    return Number(mask) <= 32 && ip.split('.').every((p) => Number(p) >= 0 && Number(p) <= 255);
  }
  return /^[0-9a-fA-F:]+(\/\d{1,3})?$/.test(value) && value.includes(':');
}

// ---------- Generic settings ----------

const DEDICATED_SETTING_ENDPOINTS: Record<string, string> = {
  [SETTING_KEYS.checkoutConfig]: '/admin/payment-channels/checkout-default',
  [SETTING_KEYS.smtpConfig]: '/admin/settings/smtp',
  [SETTING_KEYS.captchaConfig]: '/admin/settings/captcha',
  [SETTING_KEYS.telegramAuthConfig]: '/admin/settings/telegram-auth',
  [SETTING_KEYS.googleAuthConfig]: '/admin/settings/google-auth',
  [SETTING_KEYS.affiliateConfig]: '/admin/settings/affiliate',
  [SETTING_KEYS.orderEmailTemplateConfig]: '/admin/settings/order-email-template',
  [SETTING_KEYS.telegramBotConfig]: '/admin/settings/telegram-bot',
  [SETTING_KEYS.notificationCenterConfig]: '/admin/settings/notification-center',
};

const PUBLIC_CONFIG_KEYS = new Set<string>([
  SETTING_KEYS.siteConfig,
  SETTING_KEYS.navConfig,
  SETTING_KEYS.registrationConfig,
  SETTING_KEYS.walletConfig,
  SETTING_KEYS.homeAnnouncement,
  SETTING_KEYS.googleAuthConfig,
]);

export async function adminGetSetting(c: Ctx): Promise<Response> {
  const key = (q(c, 'key') || SETTING_KEYS.siteConfig).trim();
  const value = await getSetting(c.db, key);
  return ok(c, value ?? {});
}

export async function adminUpdateSetting(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const key = str(body.key);
  if (!key) throw badRequest('error.bad_request');
  if (DEDICATED_SETTING_ENDPOINTS[key]) {
    throw new ApiError(400, `${key} must be updated through ${DEDICATED_SETTING_ENDPOINTS[key]}`);
  }
  const rawValue = isObj(body.value) ? body.value : {};
  let value: SettingMap = rawValue;
  switch (key) {
    case SETTING_KEYS.siteConfig:
      value = normalizeSiteConfig(rawValue);
      break;
    case SETTING_KEYS.orderConfig:
      value = normalizeOrderConfig(rawValue);
      break;
    case SETTING_KEYS.registrationConfig:
      value = normalizeRegistrationConfig(rawValue);
      break;
    case SETTING_KEYS.dashboardConfig:
      value = normalizeDashboardConfig(rawValue);
      break;
    case SETTING_KEYS.navConfig:
      value = normalizeNavConfig(rawValue);
      break;
    case SETTING_KEYS.homeAnnouncement:
      value = normalizeHomeAnnouncement(rawValue);
      break;
    case SETTING_KEYS.upstreamSyncConfig:
      value = normalizeUpstreamSync(rawValue);
      break;
    case SETTING_KEYS.callbackRoutesConfig:
      value = normalizeCallbackRoutes(rawValue);
      break;
    case SETTING_KEYS.paymentConfig:
      value = normalizePaymentConfig(rawValue);
      break;
    case SETTING_KEYS.orderRiskControlConfig:
      value = normalizeOrderRiskControl(rawValue);
      break;
    default:
      break;
  }
  await setSetting(c.db, key, value);
  if (PUBLIC_CONFIG_KEYS.has(key)) await invalidatePublicConfigCache(c.cache);
  return ok(c, value);
}

// ---------- SMTP ----------

function defaultSmtpSetting(): SettingMap {
  return {
    enabled: false,
    host: '',
    port: 587,
    username: '',
    password: '',
    from: '',
    from_name: '',
    use_tls: true,
    use_ssl: false,
    order_notification_enabled: true,
    verify_code: { expire_minutes: 10, send_interval_seconds: 60, max_attempts: 5, length: 6 },
  };
}

function normalizeSmtpSetting(raw: SettingMap): SettingMap {
  const base = defaultSmtpSetting();
  const src = isObj(raw) ? raw : {};
  const verify = isObj(src.verify_code) ? src.verify_code : {};
  const port = intOr(src.port, 587);
  const length = intOr(verify.length, 6);
  return {
    enabled: parseBool(src.enabled, false),
    host: str(src.host),
    port: port > 0 && port <= 65535 ? port : 587,
    username: str(src.username),
    password: str(src.password),
    from: str(src.from),
    from_name: str(src.from_name),
    use_tls: parseBool(src.use_tls, false),
    use_ssl: parseBool(src.use_ssl, false),
    order_notification_enabled: src.order_notification_enabled === undefined ? true : parseBool(src.order_notification_enabled, true),
    verify_code: {
      expire_minutes: intOr(verify.expire_minutes, 10) > 0 ? intOr(verify.expire_minutes, 10) : 10,
      send_interval_seconds: intOr(verify.send_interval_seconds, 60) > 0 ? intOr(verify.send_interval_seconds, 60) : 60,
      max_attempts: intOr(verify.max_attempts, 5) > 0 ? intOr(verify.max_attempts, 5) : 5,
      length: length >= 4 && length <= 10 ? length : 6,
    },
    ...(src.resend_api_key !== undefined ? { resend_api_key: str(src.resend_api_key) } : {}),
    ...(src.provider !== undefined ? { provider: str(src.provider) } : {}),
    ...(src.api_key !== undefined ? { api_key: str(src.api_key) } : {}),
  };
}

function maskSmtp(setting: SettingMap): SettingMap {
  const out: SettingMap = { ...setting, password: '', has_password: Boolean(setting.password) };
  if (out.resend_api_key) {
    out.has_resend_api_key = true;
    out.resend_api_key = '';
  }
  if (out.api_key) {
    out.has_api_key = true;
    out.api_key = '';
  }
  return out;
}

async function loadSmtpSetting(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.smtpConfig);
  return normalizeSmtpSetting(stored ?? {});
}

export async function adminGetSmtp(c: Ctx): Promise<Response> {
  return ok(c, maskSmtp(await loadSmtpSetting(c.db)));
}

export async function adminUpdateSmtp(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadSmtpSetting(c.db);
  const patch = isObj(body) ? body : {};
  const next: SettingMap = { ...current };
  for (const key of ['enabled', 'host', 'port', 'username', 'from', 'from_name', 'use_tls', 'use_ssl', 'order_notification_enabled', 'provider']) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  if (patch.password !== undefined && String(patch.password).trim() !== '') next.password = String(patch.password);
  if (patch.resend_api_key !== undefined && String(patch.resend_api_key).trim() !== '') next.resend_api_key = String(patch.resend_api_key);
  if (patch.api_key !== undefined && String(patch.api_key).trim() !== '') next.api_key = String(patch.api_key);
  if (isObj(patch.verify_code)) {
    next.verify_code = { ...(current.verify_code as SettingMap), ...patch.verify_code };
  }
  const normalized = normalizeSmtpSetting(next);
  if (normalized.use_tls && normalized.use_ssl) throw new ApiError(400, 'smtp config invalid: TLS 与 SSL 不能同时开启');
  if (normalized.enabled) {
    if (!normalized.host) throw new ApiError(400, 'smtp config invalid: SMTP 主机不能为空');
    if (!normalized.from) throw new ApiError(400, 'smtp config invalid: 发件人邮箱不能为空');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(normalized.from))) {
      throw new ApiError(400, 'smtp config invalid: 发件人邮箱格式无效');
    }
  }
  await setSetting(c.db, SETTING_KEYS.smtpConfig, normalized);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, maskSmtp(normalized));
}

export async function adminTestSmtp(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const toEmail = str(body.to_email);
  if (!toEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(toEmail)) throw new ApiError(400, 'error.email_invalid');
  const setting = await loadSmtpSetting(c.db);
  if (!setting.enabled && !setting.resend_api_key && !setting.api_key) {
    throw new ApiError(400, 'error.email_service_not_configured');
  }
  const subject = str(body.subject) || 'SMTP Test';
  const text = str(body.body) || 'This is a test email from Dujiao-Next.';
  try {
    await sendMail(c.env, setting as SmtpConfig, { to: toEmail, subject, html: `<p>${escapeHtml(text)}</p>`, text });
  } catch (err) {
    console.error('[smtp:test]', err);
    throw new ApiError(500, 'error.send_verify_code_failed');
  }
  return ok(c, { sent: true });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] || ch);
}

// ---------- Captcha ----------

function defaultCaptchaSetting(): SettingMap {
  return {
    provider: 'none',
    scenes: { login: false, register_send_code: false, reset_send_code: false, guest_create_order: false, gift_card_redeem: false },
    image: { length: 5, width: 240, height: 80, noise_count: 2, show_line: 2, expire_seconds: 300, max_store: 10240 },
    turnstile: {
      site_key: '',
      secret_key: '',
      verify_url: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      timeout_ms: 2000,
    },
  };
}

function normalizeCaptchaSetting(raw: SettingMap): SettingMap {
  const base = defaultCaptchaSetting();
  const src = isObj(raw) ? raw : {};
  const providerRaw = str(src.provider).toLowerCase();
  const provider = ['image', 'turnstile', 'none'].includes(providerRaw) ? providerRaw : 'none';
  const scenesSrc = isObj(src.scenes) ? src.scenes : {};
  const scenes: Record<string, boolean> = {};
  for (const key of Object.keys(base.scenes as SettingMap)) scenes[key] = parseBool(scenesSrc[key], false);
  const imageSrc = isObj(src.image) ? src.image : {};
  const length = intOr(imageSrc.length, 5);
  const width = intOr(imageSrc.width, 240);
  const height = intOr(imageSrc.height, 80);
  const noise = intOr(imageSrc.noise_count, 2);
  const showLine = intOr(imageSrc.show_line, 2);
  const expire = intOr(imageSrc.expire_seconds, 300);
  const maxStore = intOr(imageSrc.max_store, 10240);
  const turnstileSrc = isObj(src.turnstile) ? src.turnstile : {};
  const timeout = intOr(turnstileSrc.timeout_ms, 2000);
  return {
    provider,
    scenes,
    image: {
      length: length >= 4 && length <= 8 ? length : 5,
      width: width >= 100 ? width : 240,
      height: height >= 40 ? height : 80,
      noise_count: noise >= 0 ? noise : 2,
      show_line: showLine >= 0 ? showLine : 2,
      expire_seconds: expire >= 30 && expire <= 3600 ? expire : 300,
      max_store: maxStore >= 100 ? maxStore : 10240,
    },
    turnstile: {
      site_key: str(turnstileSrc.site_key),
      secret_key: str(turnstileSrc.secret_key),
      verify_url: str(turnstileSrc.verify_url) || 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      timeout_ms: timeout > 0 ? timeout : 2000,
    },
  };
}

function maskCaptcha(setting: SettingMap): SettingMap {
  const turnstile = setting.turnstile as SettingMap;
  return {
    ...setting,
    turnstile: { ...turnstile, secret_key: '', has_secret: Boolean(turnstile.secret_key) },
  };
}

async function loadCaptchaSetting(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.captchaConfig);
  return normalizeCaptchaSetting(stored ?? {});
}

export async function adminGetCaptcha(c: Ctx): Promise<Response> {
  return ok(c, maskCaptcha(await loadCaptchaSetting(c.db)));
}

export async function adminUpdateCaptcha(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadCaptchaSetting(c.db);
  const patch = isObj(body) ? body : {};
  const next: SettingMap = { ...current };
  if (patch.provider !== undefined) next.provider = patch.provider;
  if (isObj(patch.scenes)) next.scenes = { ...(current.scenes as SettingMap), ...patch.scenes };
  if (isObj(patch.image)) next.image = { ...(current.image as SettingMap), ...patch.image };
  if (isObj(patch.turnstile)) {
    const turnstilePatch = { ...patch.turnstile };
    if (turnstilePatch.secret_key === undefined || String(turnstilePatch.secret_key).trim() === '') {
      delete turnstilePatch.secret_key;
    }
    next.turnstile = { ...(current.turnstile as SettingMap), ...turnstilePatch };
  }
  const normalized = normalizeCaptchaSetting(next);
  const scenes = normalized.scenes as Record<string, boolean>;
  const anyScene = Object.values(scenes).some(Boolean);
  if (normalized.provider === 'none' && anyScene) {
    throw new ApiError(400, 'captcha config invalid: 已启用验证码场景时必须选择验证码提供方');
  }
  const turnstile = normalized.turnstile as SettingMap;
  if (normalized.provider === 'turnstile' && !turnstile.site_key) {
    throw new ApiError(400, 'captcha config invalid: Turnstile Site Key 不能为空');
  }
  await setSetting(c.db, SETTING_KEYS.captchaConfig, normalized);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, maskCaptcha(normalized));
}

// ---------- Telegram auth ----------

function defaultTelegramAuth(): SettingMap {
  return {
    enabled: false,
    bot_username: '',
    bot_token: '',
    client_secret: '',
    oidc_redirect_uri: '',
    mini_app_url: '',
    login_expire_seconds: 300,
    replay_ttl_seconds: 300,
  };
}

function normalizeTelegramAuth(raw: SettingMap): SettingMap {
  const src = isObj(raw) ? raw : {};
  const loginExpire = clampInt(src.login_expire_seconds, 30, 86400, 300);
  const replay = clampInt(src.replay_ttl_seconds, 60, 86400, loginExpire);
  return {
    enabled: parseBool(src.enabled, false),
    bot_username: str(src.bot_username).replace(/^@+/, ''),
    bot_token: str(src.bot_token),
    client_secret: str(src.client_secret),
    oidc_redirect_uri: str(src.oidc_redirect_uri).replace(/\/+$/, ''),
    mini_app_url: str(src.mini_app_url),
    login_expire_seconds: loginExpire,
    replay_ttl_seconds: replay,
  };
}

function telegramBotIDFromToken(token: string): string {
  const idx = token.indexOf(':');
  if (idx <= 0) return '';
  const id = token.slice(0, idx);
  return /^\d+$/.test(id) ? id : '';
}

function telegramLoginMode(setting: SettingMap): string {
  if (!setting.enabled) return '';
  if (setting.client_secret && setting.oidc_redirect_uri && telegramBotIDFromToken(String(setting.bot_token))) return 'oidc';
  if (setting.bot_token) return 'widget';
  return '';
}

function maskTelegramAuth(setting: SettingMap): SettingMap {
  return {
    enabled: setting.enabled,
    bot_username: setting.bot_username,
    bot_token: '',
    has_bot_token: Boolean(setting.bot_token),
    mini_app_url: setting.mini_app_url,
    login_expire_seconds: setting.login_expire_seconds,
    replay_ttl_seconds: setting.replay_ttl_seconds,
    client_secret: '',
    has_client_secret: Boolean(setting.client_secret),
    oidc_redirect_uri: setting.oidc_redirect_uri,
    mode: telegramLoginMode(setting),
  };
}

async function loadTelegramAuth(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.telegramAuthConfig);
  return normalizeTelegramAuth(stored ?? {});
}

export async function adminGetTelegramAuth(c: Ctx): Promise<Response> {
  return ok(c, maskTelegramAuth(await loadTelegramAuth(c.db)));
}

export async function adminUpdateTelegramAuth(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadTelegramAuth(c.db);
  const patch = isObj(body) ? body : {};
  const next: SettingMap = { ...current };
  for (const key of ['enabled', 'bot_username', 'mini_app_url', 'login_expire_seconds', 'replay_ttl_seconds', 'oidc_redirect_uri']) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  if (patch.bot_token !== undefined && String(patch.bot_token).trim() !== '') next.bot_token = String(patch.bot_token);
  if (patch.client_secret !== undefined && String(patch.client_secret).trim() !== '') next.client_secret = String(patch.client_secret);
  const normalized = normalizeTelegramAuth(next);
  if (normalized.enabled) {
    if (!normalized.bot_username) throw new ApiError(400, 'telegram auth config invalid: Bot 用户名不能为空');
    if (/\s/.test(String(normalized.bot_username))) throw new ApiError(400, 'telegram auth config invalid: Bot 用户名格式无效');
    if (!normalized.bot_token) throw new ApiError(400, 'telegram auth config invalid: Bot Token 不能为空');
    if (normalized.client_secret) {
      if (!normalized.oidc_redirect_uri) throw new ApiError(400, 'telegram auth config invalid: 配置 client_secret 时必须同时填写 OIDC 回调地址');
      if (!/^https?:\/\/[^/\s]+/i.test(String(normalized.oidc_redirect_uri))) {
        throw new ApiError(400, 'telegram auth config invalid: OIDC 回调地址必须是合法的 http(s) URL');
      }
      if (!telegramBotIDFromToken(String(normalized.bot_token))) {
        throw new ApiError(400, 'telegram auth config invalid: Bot Token 格式无效，无法解析出 OIDC client_id');
      }
    }
  }
  await setSetting(c.db, SETTING_KEYS.telegramAuthConfig, normalized);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, maskTelegramAuth(normalized));
}

// ---------- Google auth ----------

async function loadGoogleAuth(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.googleAuthConfig);
  const src = isObj(stored) ? stored : {};
  return { enabled: parseBool(src.enabled, false), client_id: str(src.client_id) };
}

export async function adminGetGoogleAuth(c: Ctx): Promise<Response> {
  return ok(c, await loadGoogleAuth(c.db));
}

export async function adminUpdateGoogleAuth(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadGoogleAuth(c.db);
  const patch = isObj(body) ? body : {};
  const next = {
    enabled: patch.enabled === undefined ? current.enabled : parseBool(patch.enabled, false),
    client_id: patch.client_id === undefined ? current.client_id : str(patch.client_id),
  };
  if (next.enabled && !next.client_id) throw new ApiError(400, 'google auth config invalid: Client ID 不能为空');
  await setSetting(c.db, SETTING_KEYS.googleAuthConfig, next);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, next);
}

// ---------- Affiliate ----------

function normalizeAffiliate(raw: SettingMap): SettingMap {
  const src = isObj(raw) ? raw : {};
  const round2 = (n: number) => Math.round(n * 100) / 100;
  let rate = Number(src.commission_rate ?? 0);
  if (!Number.isFinite(rate)) rate = 0;
  rate = Math.min(Math.max(round2(rate), 0), 100);
  let confirmDays = intOr(src.confirm_days, 0);
  confirmDays = Math.min(Math.max(confirmDays, 0), 3650);
  let minWithdraw = Number(src.min_withdraw_amount ?? 0);
  if (!Number.isFinite(minWithdraw) || minWithdraw < 0) minWithdraw = 0;
  minWithdraw = round2(minWithdraw);
  const channels: string[] = [];
  const seen = new Set<string>();
  for (const rawChannel of parseStringArray(src.withdraw_channels)) {
    const value = rawChannel.slice(0, 50);
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    channels.push(value);
    if (channels.length >= 20) break;
  }
  return { enabled: parseBool(src.enabled, false), commission_rate: rate, confirm_days: confirmDays, min_withdraw_amount: minWithdraw, withdraw_channels: channels };
}

export async function adminGetAffiliate(c: Ctx): Promise<Response> {
  const stored = await getSetting(c.db, SETTING_KEYS.affiliateConfig);
  return ok(c, normalizeAffiliate(stored ?? {}));
}

export async function adminUpdateAffiliate(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const normalized = normalizeAffiliate(isObj(body) ? body : {});
  await setSetting(c.db, SETTING_KEYS.affiliateConfig, normalized);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, normalized);
}

// ---------- Order email template ----------

function defaultOrderEmailTemplate(): SettingMap {
  const scene = (zhSubject: string, zhBody: string, twSubject: string, twBody: string, enSubject: string, enBody: string) => ({
    'zh-CN': { subject: zhSubject, body: zhBody },
    'zh-TW': { subject: twSubject, body: twBody },
    'en-US': { subject: enSubject, body: enBody },
  });
  return {
    templates: {
      default: scene(
        '订单状态更新：{{status}}',
        '订单号：{{order_no}}\n状态：{{status}}\n金额：{{amount}} {{currency}}\n\n感谢您的购买。\n\n{{site_name}} 的网址：{{site_url}}',
        '訂單狀態更新：{{status}}',
        '訂單號：{{order_no}}\n狀態：{{status}}\n金額：{{amount}} {{currency}}\n\n感謝您的購買。\n\n{{site_name}} 的網址：{{site_url}}',
        'Order status updated: {{status}}',
        "Order No: {{order_no}}\nStatus: {{status}}\nAmount: {{amount}} {{currency}}\n\nThank you for your purchase.\n\n{{site_name}}'s Site URL: {{site_url}}",
      ),
      paid: scene(
        '订单状态更新：{{status}}',
        '订单号：{{order_no}}\n状态：{{status}}\n金额：{{amount}} {{currency}}\n\n我们已收到您的付款，将尽快完成交付。\n\n{{site_name}} 的网址：{{site_url}}',
        '訂單狀態更新：{{status}}',
        '訂單號：{{order_no}}\n狀態：{{status}}\n金額：{{amount}} {{currency}}\n\n已收到付款，將盡快完成交付。\n\n{{site_name}} 的網址：{{site_url}}',
        'Order status updated: {{status}}',
        "Order No: {{order_no}}\nStatus: {{status}}\nAmount: {{amount}} {{currency}}\n\nWe have received your payment and will deliver soon.\n\n{{site_name}}'s Site URL: {{site_url}}",
      ),
      delivered: scene(
        '订单状态更新：{{status}}',
        '订单号：{{order_no}}\n状态：{{status}}\n金额：{{amount}} {{currency}}\n\n交付已完成，感谢您的购买。\n\n{{site_name}} 的网址：{{site_url}}',
        '訂單狀態更新：{{status}}',
        '訂單號：{{order_no}}\n狀態：{{status}}\n金額：{{amount}} {{currency}}\n\n交付已完成，感謝您的購買。\n\n{{site_name}} 的網址：{{site_url}}',
        'Order status updated: {{status}}',
        "Order No: {{order_no}}\nStatus: {{status}}\nAmount: {{amount}} {{currency}}\n\nDelivery completed. Thank you for your purchase.\n\n{{site_name}}'s Site URL: {{site_url}}",
      ),
      delivered_with_content: scene(
        '订单状态更新：{{status}}',
        '订单号：{{order_no}}\n状态：{{status}}\n金额：{{amount}} {{currency}}\n\n交付内容：\n{{fulfillment_info}}\n\n使用说明：\n{{instructions}}\n\n感谢您的购买。\n\n{{site_name}} 的网址：{{site_url}}',
        '訂單狀態更新：{{status}}',
        '訂單號：{{order_no}}\n狀態：{{status}}\n金額：{{amount}} {{currency}}\n\n交付內容：\n{{fulfillment_info}}\n\n使用說明：\n{{instructions}}\n\n感謝您的購買。\n\n{{site_name}} 的網址：{{site_url}}',
        'Order status updated: {{status}}',
        "Order No: {{order_no}}\nStatus: {{status}}\nAmount: {{amount}} {{currency}}\n\nDelivery content:\n{{fulfillment_info}}\n\nUsage instructions:\n{{instructions}}\n\nThank you for your purchase.\n\n{{site_name}}'s Site URL: {{site_url}}",
      ),
      refunded: scene(
        '订单状态更新：{{status}}',
        '订单号：{{order_no}}\n状态：{{status}}\n退款金额：{{refund_amount}} {{currency}}\n退款原因：{{refund_reason}}\n\n订单已退款，如有疑问请联系管理员。\n\n{{site_name}} 的网址：{{site_url}}',
        '訂單狀態更新：{{status}}',
        '訂單號：{{order_no}}\n狀態：{{status}}\n退款金額：{{refund_amount}} {{currency}}\n退款原因：{{refund_reason}}\n\n訂單已退款，如有疑問請聯絡管理員。\n\n{{site_name}} 的網址：{{site_url}}',
        'Order status updated: {{status}}',
        "Order No: {{order_no}}\nStatus: {{status}}\nRefund Amount: {{refund_amount}} {{currency}}\nReason for refund: {{refund_reason}}\n\nThe order has been refunded. Please contact admin if needed.\n\n{{site_name}}'s Site URL: {{site_url}}",
      ),
      partially_refunded: scene(
        '订单状态更新：{{status}}',
        '订单号：{{order_no}}\n状态：{{status}}\n退款金额：{{refund_amount}} {{currency}}\n退款原因：{{refund_reason}}\n\n订单已部分退款，如有疑问请联系管理员。\n\n{{site_name}} 的网址：{{site_url}}',
        '訂單狀態更新：{{status}}',
        '訂單號：{{order_no}}\n狀態：{{status}}\n退款金額：{{refund_amount}} {{currency}}\n退款原因：{{refund_reason}}\n\n訂單已部分退款，如有疑問請聯絡管理員。\n\n{{site_name}} 的網址：{{site_url}}',
        'Order status updated: {{status}}',
        "Order No: {{order_no}}\nStatus: {{status}}\nRefund Amount: {{refund_amount}} {{currency}}\nReason for refund: {{refund_reason}}\n\nThe order has been partially refunded. Please contact admin if needed.\n\n{{site_name}}'s Site URL: {{site_url}}",
      ),
    },
    guest_tip: {
      'zh-CN': '游客订单可使用下单邮箱与订单密码在网站查询订单详情。',
      'zh-TW': '遊客訂單可使用下單信箱與訂單密碼在網站查詢訂單詳情。',
      'en-US': 'Guest orders can be queried on the site using the checkout email and order password.',
    },
    fulfillment_attachment_tip: {
      'zh-CN': '交付内容较多，已作为附件发送，请查看邮件附件获取完整交付内容。',
      'zh-TW': '交付內容較多，已作為附件發送，請查看郵件附件獲取完整交付內容。',
      'en-US': 'The delivery content is included as an attachment. Please check the email attachment for the full content.',
    },
  };
}

const ORDER_EMAIL_SCENES = ['default', 'paid', 'delivered', 'delivered_with_content', 'refunded', 'partially_refunded'];

function normalizeOrderEmailTemplate(raw: SettingMap): SettingMap {
  const base = defaultOrderEmailTemplate();
  const src = isObj(raw) ? raw : {};
  const templatesSrc = isObj(src.templates) ? src.templates : {};
  const templates: SettingMap = {};
  for (const sceneKey of ORDER_EMAIL_SCENES) {
    const sceneSrc = isObj(templatesSrc[sceneKey]) ? templatesSrc[sceneKey] : {};
    const baseScene = (base.templates as SettingMap)[sceneKey] as SettingMap;
    const scene: SettingMap = {};
    for (const lang of LOCALES) {
      const langSrc = isObj(sceneSrc[lang]) ? sceneSrc[lang] : {};
      const baseLang = baseScene[lang] as SettingMap;
      scene[lang] = {
        subject: langSrc.subject === undefined ? baseLang.subject : str(langSrc.subject),
        body: langSrc.body === undefined ? baseLang.body : str(langSrc.body),
      };
    }
    templates[sceneKey] = scene;
  }
  const guestTipSrc = isObj(src.guest_tip) ? src.guest_tip : {};
  const attachTipSrc = isObj(src.fulfillment_attachment_tip) ? src.fulfillment_attachment_tip : {};
  const guestTip: SettingMap = {};
  const attachTip: SettingMap = {};
  for (const lang of LOCALES) {
    guestTip[lang] = guestTipSrc[lang] === undefined ? (base.guest_tip as SettingMap)[lang] : str(guestTipSrc[lang]);
    attachTip[lang] = attachTipSrc[lang] === undefined ? (base.fulfillment_attachment_tip as SettingMap)[lang] : str(attachTipSrc[lang]);
  }
  return { templates, guest_tip: guestTip, fulfillment_attachment_tip: attachTip };
}

async function loadOrderEmailTemplate(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.orderEmailTemplateConfig);
  return normalizeOrderEmailTemplate(stored ?? {});
}

export async function adminGetOrderEmailTemplate(c: Ctx): Promise<Response> {
  return ok(c, await loadOrderEmailTemplate(c.db));
}

export async function adminUpdateOrderEmailTemplate(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadOrderEmailTemplate(c.db);
  const patch = isObj(body) ? body : {};
  const next: SettingMap = {
    templates: { ...(current.templates as SettingMap) },
    guest_tip: { ...(current.guest_tip as SettingMap) },
    fulfillment_attachment_tip: { ...(current.fulfillment_attachment_tip as SettingMap) },
  };
  if (isObj(patch.templates)) {
    for (const sceneKey of ORDER_EMAIL_SCENES) {
      const scenePatch = patch.templates[sceneKey];
      if (!isObj(scenePatch)) continue;
      const scene = { ...((next.templates as SettingMap)[sceneKey] as SettingMap) };
      for (const lang of LOCALES) {
        const langPatch = scenePatch[lang];
        if (!isObj(langPatch)) continue;
        scene[lang] = {
          subject: langPatch.subject === undefined ? (scene[lang] as SettingMap).subject : str(langPatch.subject),
          body: langPatch.body === undefined ? (scene[lang] as SettingMap).body : str(langPatch.body),
        };
      }
      (next.templates as SettingMap)[sceneKey] = scene;
    }
  }
  if (isObj(patch.guest_tip)) {
    for (const lang of LOCALES) {
      if (patch.guest_tip[lang] !== undefined) (next.guest_tip as SettingMap)[lang] = str(patch.guest_tip[lang]);
    }
  }
  if (isObj(patch.fulfillment_attachment_tip)) {
    for (const lang of LOCALES) {
      if (patch.fulfillment_attachment_tip[lang] !== undefined) {
        (next.fulfillment_attachment_tip as SettingMap)[lang] = str(patch.fulfillment_attachment_tip[lang]);
      }
    }
  }
  const normalized = normalizeOrderEmailTemplate(next);
  for (const sceneKey of ORDER_EMAIL_SCENES) {
    const scene = (normalized.templates as SettingMap)[sceneKey] as SettingMap;
    for (const lang of LOCALES) {
      const lt = scene[lang] as SettingMap;
      if (!lt.subject || !lt.body) throw new ApiError(400, 'order email template config invalid');
    }
  }
  await setSetting(c.db, SETTING_KEYS.orderEmailTemplateConfig, normalized);
  return ok(c, normalized);
}

export async function adminResetOrderEmailTemplate(c: Ctx): Promise<Response> {
  const def = defaultOrderEmailTemplate();
  await setSetting(c.db, SETTING_KEYS.orderEmailTemplateConfig, def);
  return ok(c, def);
}

// ---------- Telegram bot ----------

const BUILTIN_MENU_KEYS = ['shop_home', 'my_orders', 'my_wallet', 'affiliate', 'gift_card', 'switch_language', 'contact_support'];
const BUILTIN_MENU_LABELS: Record<string, Record<string, string>> = {
  shop_home: { 'zh-CN': '🛍️ 开始购物', 'zh-TW': '🛍️ 開始購物', 'en-US': '🛍️ Shop Now' },
  my_orders: { 'zh-CN': '📦 我的订单', 'zh-TW': '📦 我的訂單', 'en-US': '📦 My Orders' },
  my_wallet: { 'zh-CN': '💰 我的钱包', 'zh-TW': '💰 我的錢包', 'en-US': '💰 My Wallet' },
  affiliate: { 'zh-CN': '📣 推广返利', 'zh-TW': '📣 推廣返利', 'en-US': '📣 Affiliate' },
  gift_card: { 'zh-CN': '🎁 礼品卡兑换', 'zh-TW': '🎁 禮品卡兌換', 'en-US': '🎁 Redeem Gift Card' },
  switch_language: { 'zh-CN': '🌐 切换语言', 'zh-TW': '🌐 切換語言', 'en-US': '🌐 Language' },
  contact_support: { 'zh-CN': '❓ 帮助中心', 'zh-TW': '❓ 幫助中心', 'en-US': '❓ Help' },
};

function defaultTelegramBotConfig(): SettingMap {
  return {
    enabled: false,
    default_locale: 'zh-CN',
    config_version: 0,
    basic: { display_name: '', description: localized({}), support_url: '', cover_url: '' },
    welcome: { enabled: false, message: localized({}) },
    help: {
      enabled: true,
      title: localized({ 'zh-CN': '❓ 帮助中心', 'zh-TW': '❓ 幫助中心', 'en-US': '❓ Help Center' }),
      intro: localized({
        'zh-CN': '这里整理了下单、订单、钱包和客服入口，先点最接近你问题的按钮。',
        'zh-TW': '這裡整理了下單、訂單、錢包與客服入口，先點最接近你問題的按鈕。',
        'en-US': 'Quick answers for shopping, orders, wallet, and support are listed here. Start with the closest topic.',
      }),
      center_hint: localized({
        'zh-CN': '如果还是没解决，再进入客服入口即可。',
        'zh-TW': '如果還是沒解決，再進入客服入口即可。',
        'en-US': 'If the issue remains, open the support topic from below.',
      }),
      support_hint: localized({
        'zh-CN': '当前还没有配置客服链接，你可以先查看上面的常见问题，或稍后再试。',
        'zh-TW': '目前還沒有配置客服連結，你可以先查看上面的常見問題，或稍後再試。',
        'en-US': 'The support link is not configured yet. You can review the common topics above or try again later.',
      }),
      items: [
        {
          key: 'shop',
          enabled: true,
          order: 1,
          summary: localized({ 'zh-CN': '🛍️ 怎么下单', 'zh-TW': '🛍️ 怎麼下單', 'en-US': '🛍️ How to buy' }),
          title: localized({ 'zh-CN': '🛍️ 怎么下单', 'zh-TW': '🛍️ 怎麼下單', 'en-US': '🛍️ How to buy' }),
          content: localized({
            'zh-CN': '先点“开始购物”，进入分类后选择商品与规格，再确认数量并完成支付。支付成功后，订单会自动进入处理流程。',
            'zh-TW': '先點「開始購物」，進入分類後選擇商品與規格，再確認數量並完成付款。付款成功後，訂單會自動進入處理流程。',
            'en-US': 'Tap "Shop Now", choose a category, pick the product and spec, confirm quantity, then finish payment. Your order enters processing right after payment succeeds.',
          }),
          show_support_link: false,
        },
        {
          key: 'orders',
          enabled: true,
          order: 2,
          summary: localized({ 'zh-CN': '📦 订单问题', 'zh-TW': '📦 訂單問題', 'en-US': '📦 Order issues' }),
          title: localized({ 'zh-CN': '📦 订单问题', 'zh-TW': '📦 訂單問題', 'en-US': '📦 Order issues' }),
          content: localized({
            'zh-CN': '在“我的订单”里可以查看状态、支付结果与发货内容。若支付完成但暂时没发货，先刷新订单状态；仍有问题再联系人工客服。',
            'zh-TW': '在「我的訂單」裡可以查看狀態、付款結果與發貨內容。若付款完成但暫時沒發貨，先刷新訂單狀態；仍有問題再聯繫人工客服。',
            'en-US': 'Use "My Orders" to review status, payment result, and delivery content. If payment is done but delivery is pending, refresh the order status first and contact support if it still looks wrong.',
          }),
          show_support_link: false,
        },
        {
          key: 'wallet',
          enabled: true,
          order: 3,
          summary: localized({ 'zh-CN': '💰 钱包充值', 'zh-TW': '💰 錢包儲值', 'en-US': '💰 Wallet help' }),
          title: localized({ 'zh-CN': '💰 钱包充值', 'zh-TW': '💰 錢包儲值', 'en-US': '💰 Wallet help' }),
          content: localized({
            'zh-CN': '打开“我的钱包”可以查看余额、充值记录并发起充值。充值成功后，余额会更新，可直接用于支付订单。',
            'zh-TW': '打開「我的錢包」可以查看餘額、儲值記錄並發起儲值。儲值成功後，餘額會更新，可直接用於支付訂單。',
            'en-US': 'Open "My Wallet" to view balance, recharge history, and create a recharge. Once the recharge succeeds, the balance updates and can be used for orders.',
          }),
          show_support_link: false,
        },
        {
          key: 'support',
          enabled: true,
          order: 4,
          summary: localized({ 'zh-CN': '💬 联系客服', 'zh-TW': '💬 聯繫客服', 'en-US': '💬 Contact support' }),
          title: localized({ 'zh-CN': '💬 联系客服', 'zh-TW': '💬 聯繫客服', 'en-US': '💬 Contact support' }),
          content: localized({
            'zh-CN': '如果上面的自助说明仍然无法解决问题，请通过下方客服入口联系人工，并尽量附上订单号、商品名和问题截图。',
            'zh-TW': '如果上面的自助說明仍然無法解決問題，請透過下方客服入口聯繫人工，並盡量附上訂單號、商品名與問題截圖。',
            'en-US': 'If the self-service guides above do not solve the issue, contact support using the link below and include your order number, product name, and screenshots when possible.',
          }),
          show_support_link: true,
        },
      ],
    },
    menu: {
      items: BUILTIN_MENU_KEYS.map((key, index) => ({
        key,
        enabled: true,
        order: index + 1,
        label: localized(BUILTIN_MENU_LABELS[key]),
        action: { type: 'builtin', value: '' },
      })),
    },
  };
}

function normalizeTelegramBot(raw: SettingMap): SettingMap {
  const base = defaultTelegramBotConfig();
  const src = isObj(raw) ? raw : {};
  const basicSrc = isObj(src.basic) ? src.basic : {};
  const welcomeSrc = isObj(src.welcome) ? src.welcome : {};
  const helpSrc = isObj(src.help) ? src.help : {};
  const menuSrc = isObj(src.menu) ? src.menu : {};
  const localeRaw = str(src.default_locale);
  const defaultLocale = ['zh-CN', 'zh-TW', 'en-US'].includes(localeRaw) ? localeRaw : 'zh-CN';

  const helpItems: Array<Record<string, unknown>> = [];
  if (Array.isArray(helpSrc.items)) {
    for (const item of helpSrc.items) {
      if (!isObj(item)) continue;
      helpItems.push({
        key: str(item.key),
        enabled: parseBool(item.enabled, true),
        order: intOr(item.order, 0),
        summary: localized(item.summary),
        title: localized(item.title),
        content: localized(item.content),
        show_support_link: parseBool(item.show_support_link, false),
      });
      if (helpItems.length >= 12) break;
    }
  }

  const menuItems: Array<Record<string, unknown>> = [];
  const menuSrcItems = Array.isArray(menuSrc.items) ? menuSrc.items : [];
  for (const item of menuSrcItems) {
    if (!isObj(item)) continue;
    const action = isObj(item.action) ? item.action : {};
    const actionType = ['builtin', 'url', 'web_app', 'command'].includes(str(action.type)) ? str(action.type) : 'builtin';
    menuItems.push({
      key: str(item.key),
      enabled: parseBool(item.enabled, true),
      order: intOr(item.order, 0),
      label: localized(item.label),
      action: { type: actionType, value: str(action.value) },
    });
    if (menuItems.length >= 20) break;
  }
  const seenKeys = new Set(menuItems.map((it) => String(it.key)));
  let maxOrder = menuItems.reduce((m, it) => Math.max(m, Number(it.order) || 0), 0);
  for (const key of BUILTIN_MENU_KEYS) {
    if (seenKeys.has(key)) continue;
    maxOrder++;
    menuItems.push({
      key,
      enabled: true,
      order: maxOrder,
      label: localized(BUILTIN_MENU_LABELS[key]),
      action: { type: 'builtin', value: '' },
    });
  }

  return {
    enabled: parseBool(src.enabled, false),
    default_locale: defaultLocale,
    config_version: intOr(src.config_version, 0),
    basic: {
      display_name: str(basicSrc.display_name),
      description: localized(basicSrc.description),
      support_url: str(basicSrc.support_url),
      cover_url: str(basicSrc.cover_url),
    },
    welcome: { enabled: parseBool(welcomeSrc.enabled, false), message: localized(welcomeSrc.message) },
    help: {
      enabled: helpSrc.enabled === undefined ? true : parseBool(helpSrc.enabled, true),
      title: helpSrc.title === undefined ? (base.help as SettingMap).title : localized(helpSrc.title),
      intro: helpSrc.intro === undefined ? (base.help as SettingMap).intro : localized(helpSrc.intro),
      center_hint: helpSrc.center_hint === undefined ? (base.help as SettingMap).center_hint : localized(helpSrc.center_hint),
      support_hint: helpSrc.support_hint === undefined ? (base.help as SettingMap).support_hint : localized(helpSrc.support_hint),
      items: helpItems,
    },
    menu: { items: menuItems },
  };
}

export async function loadTelegramBotConfig(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.telegramBotConfig);
  return normalizeTelegramBot(stored ?? {});
}

export async function loadTelegramBotRuntimeStatus(db: Db): Promise<Record<string, unknown>> {
  const stored = await getSetting(db, SETTING_KEYS.telegramBotRuntimeStatus);
  const src = isObj(stored) ? stored : {};
  return {
    connected: parseBool(src.connected, false),
    last_seen_at: str(src.last_seen_at),
    bot_version: str(src.bot_version),
    webhook_status: str(src.webhook_status),
    machine_code: str(src.machine_code),
    license_status: str(src.license_status),
    license_expires_at: str(src.license_expires_at),
    warnings: Array.isArray(src.warnings) ? src.warnings.map(String) : [],
    config_version: intOr(src.config_version, 0),
    last_config_sync_at: str(src.last_config_sync_at),
  };
}

export async function adminGetTelegramBot(c: Ctx): Promise<Response> {
  return ok(c, await loadTelegramBotConfig(c.db));
}

export async function adminUpdateTelegramBot(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadTelegramBotConfig(c.db);
  const normalized = normalizeTelegramBot(isObj(body) ? body : {});
  normalized.config_version = rowInt(current.config_version) + 1;
  await setSetting(c.db, SETTING_KEYS.telegramBotConfig, normalized);
  const status = await getSetting(c.db, SETTING_KEYS.telegramBotRuntimeStatus);
  await setSetting(c.db, SETTING_KEYS.telegramBotRuntimeStatus, { ...(status ?? {}), config_version: normalized.config_version });
  return ok(c, normalized);
}

export async function adminGetTelegramBotRuntimeStatus(c: Ctx): Promise<Response> {
  return ok(c, await loadTelegramBotRuntimeStatus(c.db));
}

// ---------- Notification center ----------

function defaultNotificationCenter(): SettingMap {
  return {
    default_locale: 'zh-CN',
    channels: {
      email: { enabled: false, recipients: [] },
      telegram: { enabled: false, recipients: [] },
      feishu: { enabled: false, app_id: '', app_secret: '', receive_id_type: 'chat_id', recipients: [] },
    },
    scenes: { wallet_recharge_success: true, order_paid_success: true, manual_fulfillment_pending: true, exception_alert: true },
    templates: {
      wallet_recharge_success: {
        'zh-CN': { title: '用户充值成功通知', body: '用户：{{customer_label}}\n邮箱：{{customer_email}}\n充值单号：{{recharge_no}}\n充值金额：{{amount}} {{currency}}\n支付渠道：{{payment_channel}}' },
        'zh-TW': { title: '用戶儲值成功通知', body: '用戶：{{customer_label}}\n郵箱：{{customer_email}}\n儲值單號：{{recharge_no}}\n儲值金額：{{amount}} {{currency}}\n支付渠道：{{payment_channel}}' },
        'en-US': { title: 'Wallet Recharge Succeeded', body: 'Customer: {{customer_label}}\nEmail: {{customer_email}}\nRecharge No: {{recharge_no}}\nAmount: {{amount}} {{currency}}\nChannel: {{payment_channel}}' },
      },
      order_paid_success: {
        'zh-CN': { title: '订单支付成功通知', body: '购买人：{{customer_label}}\n邮箱：{{customer_email}}\n订单号：{{order_no}}\n订单金额：{{amount}} {{currency}}\n支付渠道：{{payment_channel}}\n商品明细：\n{{items_summary}}\n交付摘要：{{delivery_summary}}' },
        'zh-TW': { title: '訂單支付成功通知', body: '購買人：{{customer_label}}\n郵箱：{{customer_email}}\n訂單號：{{order_no}}\n訂單金額：{{amount}} {{currency}}\n支付渠道：{{payment_channel}}\n商品明細：\n{{items_summary}}\n交付摘要：{{delivery_summary}}' },
        'en-US': { title: 'Order Payment Succeeded', body: 'Customer: {{customer_label}}\nEmail: {{customer_email}}\nOrder No: {{order_no}}\nAmount: {{amount}} {{currency}}\nChannel: {{payment_channel}}\nItems:\n{{items_summary}}\nDelivery Summary: {{delivery_summary}}' },
      },
      manual_fulfillment_pending: {
        'zh-CN': { title: '待人工交付订单提醒', body: '购买人：{{customer_label}}\n邮箱：{{customer_email}}\n订单号：{{order_no}}\n订单状态：{{order_status}}\n待处理商品：\n{{fulfillment_items_summary}}\n交付摘要：{{delivery_summary}}' },
        'zh-TW': { title: '待人工交付訂單提醒', body: '購買人：{{customer_label}}\n郵箱：{{customer_email}}\n訂單號：{{order_no}}\n訂單狀態：{{order_status}}\n待處理商品：\n{{fulfillment_items_summary}}\n交付摘要：{{delivery_summary}}' },
        'en-US': { title: 'Manual Fulfillment Required', body: 'Customer: {{customer_label}}\nEmail: {{customer_email}}\nOrder No: {{order_no}}\nOrder Status: {{order_status}}\nPending Items:\n{{fulfillment_items_summary}}\nDelivery Summary: {{delivery_summary}}' },
      },
      exception_alert: {
        'zh-CN': { title: '系统异常告警', body: '告警类型：{{alert_type}}\n告警级别：{{alert_level}}\n当前值：{{alert_value}}\n阈值：{{alert_threshold}}\n详情：{{message}}\n{{affected_items_summary}}' },
        'zh-TW': { title: '系統異常告警', body: '告警類型：{{alert_type}}\n告警級別：{{alert_level}}\n當前值：{{alert_value}}\n閾值：{{alert_threshold}}\n詳情：{{message}}\n{{affected_items_summary}}' },
        'en-US': { title: 'System Exception Alert', body: 'Type: {{alert_type}}\nLevel: {{alert_level}}\nCurrent: {{alert_value}}\nThreshold: {{alert_threshold}}\nDetails: {{message}}\n{{affected_items_summary}}' },
      },
    },
    dedupe_ttl_seconds: 300,
    inventory_alert_interval_seconds: 1800,
    payment_order_alert_interval_seconds: 1800,
    payment_order_alert_check_interval_seconds: 86400,
    ignored_product_ids: [],
  };
}

const NOTIFICATION_SCENES = ['wallet_recharge_success', 'order_paid_success', 'manual_fulfillment_pending', 'exception_alert'];
const FEISHU_RECEIVE_TYPES = ['chat_id', 'open_id', 'user_id', 'union_id', 'email'];

function normalizeNotificationCenter(raw: SettingMap): SettingMap {
  const base = defaultNotificationCenter();
  const src = isObj(raw) ? raw : {};
  const channelsSrc = isObj(src.channels) ? src.channels : {};
  const emailSrc = isObj(channelsSrc.email) ? channelsSrc.email : {};
  const telegramSrc = isObj(channelsSrc.telegram) ? channelsSrc.telegram : {};
  const feishuSrc = isObj(channelsSrc.feishu) ? channelsSrc.feishu : {};
  const scenesSrc = isObj(src.scenes) ? src.scenes : {};
  const templatesSrc = isObj(src.templates) ? src.templates : {};
  const localeRaw = str(src.default_locale);
  const defaultLocale = ['zh-CN', 'zh-TW', 'en-US'].includes(localeRaw) ? localeRaw : 'zh-CN';
  const receiveType = FEISHU_RECEIVE_TYPES.includes(str(feishuSrc.receive_id_type)) ? str(feishuSrc.receive_id_type) : 'chat_id';
  const templates: SettingMap = {};
  for (const sceneKey of NOTIFICATION_SCENES) {
    const sceneSrc = isObj(templatesSrc[sceneKey]) ? templatesSrc[sceneKey] : {};
    const baseScene = (base.templates as SettingMap)[sceneKey] as SettingMap;
    const scene: SettingMap = {};
    for (const lang of LOCALES) {
      const langSrc = isObj(sceneSrc[lang]) ? sceneSrc[lang] : {};
      const baseLang = baseScene[lang] as SettingMap;
      scene[lang] = {
        title: langSrc.title === undefined ? baseLang.title : str(langSrc.title),
        body: langSrc.body === undefined ? baseLang.body : str(langSrc.body),
      };
    }
    templates[sceneKey] = scene;
  }
  const scenes: SettingMap = {};
  for (const key of NOTIFICATION_SCENES) scenes[key] = parseBool(scenesSrc[key], true);
  return {
    default_locale: defaultLocale,
    channels: {
      email: { enabled: parseBool(emailSrc.enabled, false), recipients: parseStringArray(emailSrc.recipients) },
      telegram: { enabled: parseBool(telegramSrc.enabled, false), recipients: parseStringArray(telegramSrc.recipients) },
      feishu: {
        enabled: parseBool(feishuSrc.enabled, false),
        app_id: str(feishuSrc.app_id),
        app_secret: str(feishuSrc.app_secret),
        receive_id_type: receiveType,
        recipients: parseStringArray(feishuSrc.recipients),
      },
    },
    scenes,
    templates,
    dedupe_ttl_seconds: clampInt(src.dedupe_ttl_seconds, 0, 86400, 300),
    inventory_alert_interval_seconds: clampInt(src.inventory_alert_interval_seconds, 60, 604800, 1800),
    payment_order_alert_interval_seconds: clampInt(src.payment_order_alert_interval_seconds, 60, 604800, 1800),
    payment_order_alert_check_interval_seconds: clampInt(src.payment_order_alert_check_interval_seconds, 60, 604800, 86400),
    ignored_product_ids: parseNumberArray(src.ignored_product_ids),
  };
}

function maskNotificationCenter(setting: SettingMap): SettingMap {
  const channels = setting.channels as SettingMap;
  const feishu = channels.feishu as SettingMap;
  return {
    ...setting,
    channels: {
      ...channels,
      feishu: { ...feishu, app_secret: '', has_app_secret: Boolean(feishu.app_secret) },
    },
  };
}

async function loadNotificationCenter(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.notificationCenterConfig);
  return normalizeNotificationCenter(stored ?? {});
}

export async function adminGetNotificationCenter(c: Ctx): Promise<Response> {
  return ok(c, maskNotificationCenter(await loadNotificationCenter(c.db)));
}

export async function adminUpdateNotificationCenter(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadNotificationCenter(c.db);
  const patch = isObj(body) ? body : {};
  const next: SettingMap = JSON.parse(JSON.stringify(current));
  for (const key of ['default_locale', 'dedupe_ttl_seconds', 'inventory_alert_interval_seconds', 'payment_order_alert_interval_seconds', 'payment_order_alert_check_interval_seconds', 'ignored_product_ids']) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  if (isObj(patch.scenes)) next.scenes = { ...(next.scenes as SettingMap), ...patch.scenes };
  if (isObj(patch.channels)) {
    const channels = next.channels as SettingMap;
    for (const ch of ['email', 'telegram']) {
      if (isObj(patch.channels[ch])) channels[ch] = { ...(channels[ch] as SettingMap), ...patch.channels[ch] };
    }
    if (isObj(patch.channels.feishu)) {
      const feishuPatch = { ...patch.channels.feishu };
      if (feishuPatch.app_secret === undefined || String(feishuPatch.app_secret).trim() === '') delete feishuPatch.app_secret;
      channels.feishu = { ...(channels.feishu as SettingMap), ...feishuPatch };
    }
  }
  if (isObj(patch.templates)) {
    const templates = next.templates as SettingMap;
    for (const sceneKey of NOTIFICATION_SCENES) {
      const scenePatch = patch.templates[sceneKey];
      if (!isObj(scenePatch)) continue;
      const scene = templates[sceneKey] as SettingMap;
      for (const lang of LOCALES) {
        if (!isObj(scenePatch[lang])) continue;
        scene[lang] = { ...(scene[lang] as SettingMap), ...scenePatch[lang] };
      }
    }
  }
  const normalized = normalizeNotificationCenter(next);
  const channels = normalized.channels as SettingMap;
  const email = channels.email as SettingMap;
  const telegram = channels.telegram as SettingMap;
  const feishu = channels.feishu as SettingMap;
  if (email.enabled && (email.recipients as string[]).length === 0) throw new ApiError(400, 'notification config invalid: 邮件渠道已启用但未配置收件邮箱');
  if (telegram.enabled && (telegram.recipients as string[]).length === 0) throw new ApiError(400, 'notification config invalid: Telegram 渠道已启用但未配置接收人ID');
  if (feishu.enabled) {
    if (!feishu.app_id) throw new ApiError(400, 'notification config invalid: 飞书 App ID 不能为空');
    if (!feishu.app_secret) throw new ApiError(400, 'notification config invalid: 飞书 App Secret 不能为空');
    if ((feishu.recipients as string[]).length === 0) throw new ApiError(400, 'notification config invalid: 飞书渠道已启用但未配置接收人ID');
  }
  await setSetting(c.db, SETTING_KEYS.notificationCenterConfig, normalized);
  return ok(c, maskNotificationCenter(normalized));
}

export async function adminListNotificationLogs(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 100);
  const where: string[] = ['1 = 1'];
  const params: unknown[] = [];
  const channel = q(c, 'channel').trim().toLowerCase();
  if (channel) {
    where.push('channel = ?');
    params.push(channel);
  }
  const status = q(c, 'status').trim().toLowerCase();
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  const eventType = q(c, 'event_type').trim().toLowerCase();
  if (eventType) {
    where.push('event_type = ?');
    params.push(eventType);
  }
  const isTestRaw = q(c, 'is_test').trim().toLowerCase();
  if (isTestRaw === 'true' || isTestRaw === '1') {
    where.push('is_test = 1');
  } else if (isTestRaw === 'false' || isTestRaw === '0') {
    where.push('is_test = 0');
  }
  const createdFrom = q(c, 'created_from').trim();
  if (createdFrom) {
    where.push('created_at >= ?');
    params.push(createdFrom);
  }
  const createdTo = q(c, 'created_to').trim();
  if (createdTo) {
    where.push('created_at <= ?');
    params.push(createdTo);
  }
  const whereSql = where.join(' AND ');
  const countRow = await c.db.get<{ total: unknown }>(`SELECT COUNT(*) AS total FROM notification_logs WHERE ${whereSql}`, params);
  const total = rowInt(countRow?.total);
  const rows = await c.db.all<Record<string, unknown>>(
    `SELECT * FROM notification_logs WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset],
  );
  const items = rows.map((r) => ({
    id: rowInt(r.id),
    event_type: rowString(r.event_type),
    biz_type: rowString(r.biz_type),
    biz_id: rowInt(r.biz_id),
    channel: rowString(r.channel),
    recipient: rowString(r.recipient),
    locale: rowString(r.locale),
    title: rowString(r.title),
    body: rowString(r.body),
    status: rowString(r.status),
    error_message: rowString(r.error_message),
    is_test: rowBool(r.is_test),
    variables: rowJson(r.variables_json, {}),
    created_at: rowTime(r.created_at),
  }));
  return okPage(c, items, buildPagination(page, pageSize, total));
}

function renderNotificationTemplate(template: string, variables: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => {
    const v = variables[key];
    return v === undefined || v === null ? '' : String(v);
  });
}

function sampleNotificationVariables(scene: string, locale: string): Record<string, string> {
  const zh = locale !== 'en-US';
  const base: Record<string, string> = {
    customer_label: zh ? '测试用户' : 'Test User',
    customer_email: 'test@example.com',
    order_no: 'DJ202601010001',
    recharge_no: 'RC202601010001',
    amount: '10.00',
    currency: 'CNY',
    payment_channel: zh ? '测试渠道' : 'Test Channel',
    order_status: zh ? '已支付' : 'paid',
    items_summary: zh ? '测试商品 x1' : 'Test Product x1',
    delivery_summary: zh ? '自动交付' : 'Auto delivery',
    fulfillment_items_summary: zh ? '测试商品 x1' : 'Test Product x1',
    alert_type: 'inventory_low',
    alert_level: 'warning',
    alert_value: '1',
    alert_threshold: '5',
    message: zh ? '这是一条测试通知' : 'This is a test notification',
    affected_items_summary: '',
    event_type: scene,
  };
  return base;
}

async function sendTelegramMessage(token: string, chatId: string, text: string): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
  });
  if (!res.ok) throw new Error(`telegram send failed: ${res.status}`);
}

async function sendFeishuMessage(appId: string, appSecret: string, receiveIdType: string, receiveId: string, title: string, body: string): Promise<void> {
  const tokenRes = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const tokenData: any = await tokenRes.json().catch(() => ({}));
  const token = tokenData?.tenant_access_token;
  if (!token) throw new Error('feishu token failed');
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      receive_id: receiveId,
      msg_type: 'text',
      content: JSON.stringify({ text: `${title}\n${body}` }),
    }),
  });
  if (!res.ok) throw new Error(`feishu send failed: ${res.status}`);
}

export async function adminTestNotificationCenter(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const channel = str(body.channel).toLowerCase();
  const target = str(body.target);
  if (!['email', 'telegram', 'feishu'].includes(channel) || !target) throw badRequest('error.bad_request');
  const setting = await loadNotificationCenter(c.db);
  const scene = str(body.scene).toLowerCase() || 'exception_alert';
  const locale = ['zh-CN', 'zh-TW', 'en-US'].includes(str(body.locale)) ? str(body.locale) : String(setting.default_locale || 'zh-CN');
  const templates = setting.templates as SettingMap;
  const sceneTemplate = (templates[scene] ?? templates.exception_alert) as SettingMap;
  const lt = (sceneTemplate[locale] ?? sceneTemplate['zh-CN']) as SettingMap;
  const variables: Record<string, unknown> = { ...sampleNotificationVariables(scene, locale), ...(isObj(body.variables) ? body.variables : {}) };
  let title = renderNotificationTemplate(String(lt.title || ''), variables) || 'Notification Test';
  let text = renderNotificationTemplate(String(lt.body || ''), variables) || title;
  const now = new Date().toISOString();
  let errorMessage = '';
  try {
    if (channel === 'email') {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(target)) throw new ApiError(400, 'error.email_invalid');
      const smtp = await loadSmtpSetting(c.db);
      if (!smtp.enabled && !smtp.resend_api_key && !smtp.api_key) throw new ApiError(400, 'error.email_service_not_configured');
      await sendMail(c.env, smtp as SmtpConfig, { to: target, subject: title, html: `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`, text });
    } else if (channel === 'telegram') {
      const auth = await loadTelegramAuth(c.db);
      const token = String(auth.bot_token || '');
      if (!token) throw new ApiError(400, 'error.email_service_not_configured');
      await sendTelegramMessage(token, target, `<b>${escapeHtml(title)}</b>\n${escapeHtml(text)}`);
    } else {
      const channels = setting.channels as SettingMap;
      const feishu = channels.feishu as SettingMap;
      if (!feishu.app_id || !feishu.app_secret) throw new ApiError(400, 'error.email_service_not_configured');
      await sendFeishuMessage(String(feishu.app_id), String(feishu.app_secret), String(feishu.receive_id_type || 'chat_id'), target, title, text);
    }
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  const logId = await c.db.nextId('notification_logs');
  await c.db.run(
    `INSERT INTO notification_logs (id, event_type, biz_type, biz_id, channel, recipient, locale, title, body, status, error_message, is_test, variables_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [logId, scene, '', 0, channel, target, locale, title, text, errorMessage ? 'failed' : 'success', errorMessage || null, true, JSON.stringify(variables), now],
  );
  if (errorMessage) {
    if (errorMessage.includes('email_invalid')) throw new ApiError(400, 'error.email_invalid');
    if (errorMessage.includes('email_service_not_configured')) throw new ApiError(400, 'error.email_service_not_configured');
    throw new ApiError(500, 'error.notification_send_failed');
  }
  return ok(c, { sent: true });
}
