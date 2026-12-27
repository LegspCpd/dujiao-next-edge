import { rowBool, rowInt, rowJson, rowJsonOrNull, rowString, rowTime, type Db } from '../../core/db';
import { ApiError, badRequest, buildPagination, ok, okPage, pageParams, q, readJson, type Ctx } from '../../core/http';
import { isValidEmailAddress, sendMail, type SmtpConfig } from '../../core/mailer';
import { parseRfc3339Strict } from '../../core/reporting';
import {
  getSetting,
  invalidatePublicConfigCache,
  normalizeAffiliateSetting,
  parseBool,
  parseNumberArray,
  SETTING_KEYS,
  setSetting,
  type SettingMap,
} from '../../core/settings';
import { decodeOrderRiskControlConfig, defaultOrderRiskControlConfig } from '../orderrisk/service';
import {
  applyOrderEmailTemplateSettingPatch,
  defaultOrderEmailTemplateSetting,
  normalizeOrderEmailTemplateSetting,
  validateOrderEmailTemplateSetting,
  type OrderEmailTemplateSetting,
} from '../order/email';
import {
  applyNotificationCenterPatch,
  buildNotificationTestVariables,
  loadNotificationCenterSetting,
  maskNotificationCenterSetting,
  normalizeNotificationLocale,
  pickNotificationMessage,
  recordNotificationLog,
  renderNotificationTemplate,
  sendNotificationEmail,
  sendNotificationFeishu,
  sendNotificationTelegram,
} from '../notification/service';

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
  let expire = intOr(src.payment_expire_minutes, 15);
  if (expire < 1) expire = 15;
  if (expire > 10080) expire = 10080;
  let refund = intOr(src.max_refund_days, 30);
  if (refund < 0) refund = 30;
  if (refund > 3650) refund = 3650;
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
    return parseRfc3339Strict(text) ? text : '';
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

function clampFloorCeil(value: unknown, min: number, max: number, fallback: number): number {
  let n = intOr(value, fallback);
  if (n < min) n = fallback;
  if (n > max) n = max;
  return n;
}

export function normalizeUpstreamSync(value: SettingMap): SettingMap {
  const src = isObj(value) ? value : {};
  return {
    interval_minutes: clampFloorCeil(src.interval_minutes, 5, 1440, 5),
    pre_order_stock_check_enabled: src.pre_order_stock_check_enabled === undefined ? true : parseBool(src.pre_order_stock_check_enabled, true),
    sync_page_size: clampFloorCeil(src.sync_page_size, 10, 200, 50),
    sync_max_pages: clampFloorCeil(src.sync_max_pages, 10, 500, 200),
    sync_conn_concurrency: clampFloorCeil(src.sync_conn_concurrency, 1, 10, 3),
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
  return decodeOrderRiskControlConfig(value, defaultOrderRiskControlConfig()) as unknown as SettingMap;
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

function validateSiteContact(value: SettingMap): void {
  const contact = isObj(value.contact) ? value.contact : {};
  const telegram = typeof contact.telegram === 'string' ? contact.telegram : '';
  if (telegram && !/^(https:\/\/telegram\.me\/|https:\/\/t\.me\/|tg:\/\/)/.test(telegram)) {
    throw new ApiError(400, 'error.reseller_support_telegram_invalid');
  }
  const whatsapp = typeof contact.whatsapp === 'string' ? contact.whatsapp : '';
  if (whatsapp && !/^(https:\/\/wa\.me\/|https:\/\/api\.whatsapp\.com\/)/.test(whatsapp)) {
    throw new ApiError(400, 'error.reseller_support_whatsapp_invalid');
  }
}

export async function adminUpdateSetting(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const key = str(body?.key);
  if (!key) throw badRequest('error.bad_request');
  if (!isObj(body?.value)) throw badRequest('error.bad_request');
  if (DEDICATED_SETTING_ENDPOINTS[key]) {
    throw new ApiError(400, `${key} must be updated through ${DEDICATED_SETTING_ENDPOINTS[key]}`);
  }
  const rawValue = body.value;
  let value: SettingMap = rawValue;
  switch (key) {
    case SETTING_KEYS.siteConfig:
      value = normalizeSiteConfig(rawValue);
      validateSiteContact(value);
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
    use_tls: parseBool(src.use_tls, true),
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
    if (patch[key] !== undefined && patch[key] !== null) next[key] = patch[key];
  }
  if (patch.password !== undefined && patch.password !== null && String(patch.password).trim() !== '') next.password = String(patch.password);
  if (patch.resend_api_key !== undefined && patch.resend_api_key !== null && String(patch.resend_api_key).trim() !== '') next.resend_api_key = String(patch.resend_api_key);
  if (patch.api_key !== undefined && patch.api_key !== null && String(patch.api_key).trim() !== '') next.api_key = String(patch.api_key);
  if (isObj(patch.verify_code)) {
    const verifyPatch: SettingMap = {};
    for (const [key, value] of Object.entries(patch.verify_code)) {
      if (value !== undefined && value !== null) verifyPatch[key] = value;
    }
    next.verify_code = { ...(current.verify_code as SettingMap), ...verifyPatch };
  }
  const normalized = normalizeSmtpSetting(next);
  if (normalized.use_tls && normalized.use_ssl) throw new ApiError(400, 'smtp config invalid: TLS 与 SSL 不能同时开启');
  if (normalized.enabled) {
    if (!normalized.host) throw new ApiError(400, 'smtp config invalid: SMTP 主机不能为空');
    if (!normalized.from) throw new ApiError(400, 'smtp config invalid: 发件人邮箱不能为空');
    if (!isValidEmailAddress(String(normalized.from))) {
      throw new ApiError(400, 'smtp config invalid: 发件人邮箱格式无效');
    }
  }
  await setSetting(c.db, SETTING_KEYS.smtpConfig, normalized);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, maskSmtp(normalized));
}

export async function adminTestSmtp(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  if (typeof body?.to_email !== 'string' || body.to_email === '') throw badRequest('error.bad_request');
  const toEmail = str(body.to_email);
  if (!toEmail) throw new ApiError(400, 'error.email_invalid');
  const setting = await loadSmtpSetting(c.db);
  const apiKey = String(setting.resend_api_key || setting.api_key || c.env.RESEND_API_KEY || '').trim();
  const devMode = String(c.env.MAIL_DEV_MODE || '') === '1' || String(c.env.MAIL_DEV_MODE || '').toLowerCase() === 'true';
  const from = String(setting.from || c.env.MAIL_FROM || '').trim();
  const smtpReady = Boolean(str(setting.host) && Number(setting.port) && str(setting.from));
  const resendReady = Boolean(apiKey && from);
  if (!smtpReady && !resendReady && !devMode) throw new ApiError(400, 'error.email_service_not_configured');
  if (!isValidEmailAddress(toEmail)) throw new ApiError(400, 'error.email_invalid');
  const subject = str(body.subject) || 'SMTP 配置测试邮件';
  const text = str(body.body) || '这是一封来自 Dujiao-Next 的 SMTP 测试邮件，说明当前配置可正常发送。';
  try {
    await sendMail(c.env, { ...(setting as SmtpConfig), enabled: true }, { to: toEmail, subject, text });
  } catch (err) {
    console.error('[smtp:test]', err);
    const message = err instanceof Error ? err.message : String(err);
    if (message === 'invalid email') throw new ApiError(400, 'error.email_invalid');
    if (message === 'email recipient rejected') throw new ApiError(400, 'error.email_recipient_not_found');
    if (message === 'email service disabled' || message === 'email service not configured') {
      throw new ApiError(400, 'error.email_service_not_configured');
    }
    throw new ApiError(500, 'error.send_verify_code_failed');
  }
  return ok(c, { sent: true });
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
  if (normalized.provider === 'turnstile' && !turnstile.secret_key) {
    throw new ApiError(400, 'captcha config invalid: Turnstile Secret Key 不能为空');
  }
  const timeout = Number(turnstile.timeout_ms);
  if (!Number.isFinite(timeout) || timeout < 500 || timeout > 10000) {
    throw new ApiError(400, 'captcha config invalid: Turnstile 超时时间需在 500-10000ms');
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
  let loginExpire = intOr(src.login_expire_seconds, 300);
  if (loginExpire <= 0) loginExpire = 300;
  if (loginExpire < 30) loginExpire = 30;
  if (loginExpire > 86400) loginExpire = 86400;
  let replay = intOr(src.replay_ttl_seconds, loginExpire);
  if (replay <= 0) replay = loginExpire;
  if (replay < 60) replay = 60;
  if (replay > 86400) replay = 86400;
  return {
    enabled: parseBool(src.enabled, false),
    bot_username: str(src.bot_username).replace(/^@/, ''),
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
    if (patch[key] !== undefined && patch[key] !== null) next[key] = patch[key];
  }
  if (patch.bot_token !== undefined && patch.bot_token !== null && String(patch.bot_token).trim() !== '') next.bot_token = String(patch.bot_token);
  if (patch.client_secret !== undefined && patch.client_secret !== null && String(patch.client_secret).trim() !== '') next.client_secret = String(patch.client_secret);
  if (patch.oidc_redirect_uri !== undefined && patch.oidc_redirect_uri !== null && str(patch.oidc_redirect_uri) === '') {
    next.client_secret = '';
  }
  const normalized = normalizeTelegramAuth(next);
  if (normalized.enabled) {
    if (!normalized.bot_username) throw new ApiError(400, 'telegram auth config invalid: Bot 用户名不能为空');
    if (/\s/.test(String(normalized.bot_username))) throw new ApiError(400, 'telegram auth config invalid: Bot 用户名格式无效');
    if (!normalized.bot_token) throw new ApiError(400, 'telegram auth config invalid: Bot Token 不能为空');
    if (normalized.client_secret) {
      if (!normalized.oidc_redirect_uri) throw new ApiError(400, 'telegram auth config invalid: 配置 client_secret 时必须同时填写 OIDC 回调地址');
      let oidcUrl: URL | null = null;
      try {
        oidcUrl = new URL(String(normalized.oidc_redirect_uri));
      } catch {
        oidcUrl = null;
      }
      if (!oidcUrl || (oidcUrl.protocol !== 'http:' && oidcUrl.protocol !== 'https:') || !oidcUrl.host) {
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
    enabled: patch.enabled === undefined || patch.enabled === null ? current.enabled : parseBool(patch.enabled, false),
    client_id: patch.client_id === undefined || patch.client_id === null ? current.client_id : str(patch.client_id),
  };
  if (next.enabled && !next.client_id) throw new ApiError(400, 'google auth config invalid: Client ID 不能为空');
  await setSetting(c.db, SETTING_KEYS.googleAuthConfig, next);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, next);
}

// ---------- Affiliate ----------

export async function adminGetAffiliate(c: Ctx): Promise<Response> {
  const stored = await getSetting(c.db, SETTING_KEYS.affiliateConfig);
  return ok(c, normalizeAffiliateSetting(stored ?? {}));
}

export async function adminUpdateAffiliate(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const normalized = normalizeAffiliateSetting(isObj(body) ? body : {});
  await setSetting(c.db, SETTING_KEYS.affiliateConfig, normalized);
  await invalidatePublicConfigCache(c.cache);
  return ok(c, normalized);
}

// ---------- Order email template ----------

async function loadOrderEmailTemplate(db: Db): Promise<OrderEmailTemplateSetting> {
  const stored = await getSetting(db, SETTING_KEYS.orderEmailTemplateConfig);
  return normalizeOrderEmailTemplateSetting(stored ?? {});
}

export async function adminGetOrderEmailTemplate(c: Ctx): Promise<Response> {
  return ok(c, await loadOrderEmailTemplate(c.db));
}

export async function adminUpdateOrderEmailTemplate(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadOrderEmailTemplate(c.db);
  const next = applyOrderEmailTemplateSettingPatch(current, body);
  if (!validateOrderEmailTemplateSetting(next)) throw new ApiError(400, 'order email template config invalid');
  await setSetting(c.db, SETTING_KEYS.orderEmailTemplateConfig, next);
  return ok(c, next);
}

export async function adminResetOrderEmailTemplate(c: Ctx): Promise<Response> {
  const def = defaultOrderEmailTemplateSetting();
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
    basic: { display_name: '', description: {}, support_url: '', cover_url: '' },
    welcome: { enabled: false, message: {} },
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

function cloneTelegramJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function readTelegramString(source: Record<string, any>, key: string, fallback: string): string {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return fallback;
  const v = source[key];
  if (typeof v !== 'string') return fallback;
  return v.trim();
}

function readTelegramBool(source: Record<string, any>, key: string, fallback: boolean): boolean {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return fallback;
  const v = source[key];
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off'].includes(s)) return false;
  }
  return fallback;
}

function readTelegramInt(source: Record<string, any>, key: string, fallback: number): number {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return fallback;
  const v = source[key];
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^[+-]?\d+$/.test(s)) return Number(s);
  }
  return fallback;
}

function readTelegramLocalized(source: Record<string, any>, key: string, fallback: Record<string, string>): Record<string, string> {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return { ...fallback };
  const raw = source[key];
  if (!isObj(raw)) return { ...fallback };
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') result[k] = v.trim();
  }
  if (!Object.keys(result).length) return { ...fallback };
  return result;
}

function normalizeTelegramLocalized(value: unknown): Record<string, string> {
  const out: Record<string, string> = { 'zh-CN': '', 'zh-TW': '', 'en-US': '' };
  if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string') out[k] = v.trim();
    }
  }
  return out;
}

function readTelegramHelpItems(raw: unknown, fallback: Array<Record<string, any>>): Array<Record<string, any>> {
  if (!Array.isArray(raw)) return cloneTelegramJson(fallback);
  if (!raw.length) return [];
  const items: Array<Record<string, any>> = [];
  for (const v of raw) {
    if (!isObj(v)) continue;
    items.push({
      key: readTelegramString(v, 'key', ''),
      enabled: readTelegramBool(v, 'enabled', true),
      order: readTelegramInt(v, 'order', 0),
      summary: readTelegramLocalized(v, 'summary', {}),
      title: readTelegramLocalized(v, 'title', {}),
      content: readTelegramLocalized(v, 'content', {}),
      show_support_link: readTelegramBool(v, 'show_support_link', false),
    });
  }
  return items;
}

function readTelegramMenuItems(raw: unknown): Array<Record<string, any>> {
  if (!Array.isArray(raw) || !raw.length) return [];
  const items: Array<Record<string, any>> = [];
  for (const v of raw) {
    if (!isObj(v)) continue;
    const action = isObj(v.action) ? v.action : {};
    items.push({
      key: readTelegramString(v, 'key', ''),
      enabled: readTelegramBool(v, 'enabled', true),
      order: readTelegramInt(v, 'order', 0),
      label: readTelegramLocalized(v, 'label', {}),
      action: {
        type: readTelegramString(action, 'type', 'builtin'),
        value: readTelegramString(action, 'value', ''),
      },
    });
  }
  return items;
}

function ensureBuiltinMenuItems(items: Array<Record<string, any>>): Array<Record<string, any>> {
  const result: Array<Record<string, any>> = items.map((it) => ({ ...it, action: { ...(it.action || {}) } }));
  const seen = new Set(result.map((it) => String(it.key)));
  let maxOrder = result.reduce((m, it) => Math.max(m, Number(it.order) || 0), 0);
  for (const key of BUILTIN_MENU_KEYS) {
    if (seen.has(key)) continue;
    maxOrder++;
    result.push({
      key,
      enabled: true,
      order: maxOrder,
      label: localized(BUILTIN_MENU_LABELS[key]),
      action: { type: 'builtin', value: '' },
    });
  }
  return result;
}

function decodeTelegramBotConfig(raw: unknown): SettingMap {
  const fallback = defaultTelegramBotConfig();
  if (!isObj(raw)) return fallback;
  if (Object.prototype.hasOwnProperty.call(raw, 'bot_display_name')) {
    const next = cloneTelegramJson(fallback);
    const defaultLocale = readTelegramString(raw, 'default_locale', 'zh-CN');
    next.default_locale = defaultLocale;
    next.basic.display_name = readTelegramString(raw, 'bot_display_name', '');
    const oldDescription = readTelegramString(raw, 'bot_description', '');
    if (oldDescription !== '') next.basic.description = { [defaultLocale]: oldDescription };
    next.basic.support_url = readTelegramString(raw, 'support_link', '');
    next.basic.cover_url = readTelegramString(raw, 'welcome_cover_url', '');
    const oldWelcome = readTelegramString(raw, 'welcome_message', '');
    if (oldWelcome !== '') {
      next.welcome.enabled = true;
      next.welcome.message = { [defaultLocale]: oldWelcome };
    }
    return next;
  }
  const next = cloneTelegramJson(fallback);
  next.enabled = readTelegramBool(raw, 'enabled', next.enabled);
  next.default_locale = readTelegramString(raw, 'default_locale', next.default_locale);
  next.config_version = readTelegramInt(raw, 'config_version', next.config_version);
  if (isObj(raw.basic)) {
    next.basic.display_name = readTelegramString(raw.basic, 'display_name', next.basic.display_name);
    next.basic.description = readTelegramLocalized(raw.basic, 'description', next.basic.description);
    next.basic.support_url = readTelegramString(raw.basic, 'support_url', next.basic.support_url);
    next.basic.cover_url = readTelegramString(raw.basic, 'cover_url', next.basic.cover_url);
  }
  if (isObj(raw.welcome)) {
    next.welcome.enabled = readTelegramBool(raw.welcome, 'enabled', next.welcome.enabled);
    next.welcome.message = readTelegramLocalized(raw.welcome, 'message', next.welcome.message);
  }
  if (isObj(raw.help)) {
    next.help.enabled = readTelegramBool(raw.help, 'enabled', next.help.enabled);
    next.help.title = readTelegramLocalized(raw.help, 'title', next.help.title);
    next.help.intro = readTelegramLocalized(raw.help, 'intro', next.help.intro);
    next.help.center_hint = readTelegramLocalized(raw.help, 'center_hint', next.help.center_hint);
    next.help.support_hint = readTelegramLocalized(raw.help, 'support_hint', next.help.support_hint);
    next.help.items = readTelegramHelpItems(raw.help.items, next.help.items);
  }
  if (isObj(raw.menu)) {
    next.menu.items = readTelegramMenuItems(raw.menu.items);
  }
  next.menu.items = ensureBuiltinMenuItems(next.menu.items);
  return next;
}

function telegramBindError(): never {
  throw new ApiError(400, 'error.bad_request');
}

function bindTelegramBool(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') telegramBindError();
  return v as boolean;
}

function bindTelegramString(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') telegramBindError();
  return v as string;
}

function bindTelegramInt(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v !== 'number' || !Number.isInteger(v)) telegramBindError();
  return v as number;
}

function bindTelegramLocalized(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) telegramBindError();
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val !== 'string') telegramBindError();
    out[k] = val as string;
  }
  return out;
}

function bindTelegramHelpItems(v: unknown): Array<Record<string, any>> {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) telegramBindError();
  const items: Array<Record<string, any>> = [];
  for (const raw of v as unknown[]) {
    const item = raw === null ? {} : raw;
    if (!isObj(item)) telegramBindError();
    const src = item as Record<string, unknown>;
    items.push({
      key: bindTelegramString(src.key),
      enabled: bindTelegramBool(src.enabled),
      order: bindTelegramInt(src.order),
      summary: bindTelegramLocalized(src.summary),
      title: bindTelegramLocalized(src.title),
      content: bindTelegramLocalized(src.content),
      show_support_link: bindTelegramBool(src.show_support_link),
    });
  }
  return items;
}

function bindTelegramMenuItems(v: unknown): Array<Record<string, any>> {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) telegramBindError();
  const items: Array<Record<string, any>> = [];
  for (const raw of v as unknown[]) {
    const item = raw === null ? {} : raw;
    if (!isObj(item)) telegramBindError();
    const src = item as Record<string, unknown>;
    const actionRaw = src.action === undefined || src.action === null ? {} : src.action;
    if (!isObj(actionRaw)) telegramBindError();
    const action = actionRaw as Record<string, unknown>;
    items.push({
      key: bindTelegramString(src.key),
      enabled: bindTelegramBool(src.enabled),
      order: bindTelegramInt(src.order),
      label: bindTelegramLocalized(src.label),
      action: { type: bindTelegramString(action.type), value: bindTelegramString(action.value) },
    });
  }
  return items;
}

function bindTelegramBotConfig(body: unknown): SettingMap {
  if (body === null || body === undefined) body = {};
  if (!isObj(body)) telegramBindError();
  const src = body as Record<string, unknown>;
  const basicRaw = src.basic === undefined || src.basic === null ? {} : src.basic;
  if (!isObj(basicRaw)) telegramBindError();
  const basic = basicRaw as Record<string, unknown>;
  const welcomeRaw = src.welcome === undefined || src.welcome === null ? {} : src.welcome;
  if (!isObj(welcomeRaw)) telegramBindError();
  const welcome = welcomeRaw as Record<string, unknown>;
  const helpRaw = src.help === undefined || src.help === null ? {} : src.help;
  if (!isObj(helpRaw)) telegramBindError();
  const help = helpRaw as Record<string, unknown>;
  const menuRaw = src.menu === undefined || src.menu === null ? {} : src.menu;
  if (!isObj(menuRaw)) telegramBindError();
  const menu = menuRaw as Record<string, unknown>;
  return {
    enabled: bindTelegramBool(src.enabled),
    default_locale: bindTelegramString(src.default_locale),
    config_version: bindTelegramInt(src.config_version),
    basic: {
      display_name: bindTelegramString(basic.display_name),
      description: bindTelegramLocalized(basic.description),
      support_url: bindTelegramString(basic.support_url),
      cover_url: bindTelegramString(basic.cover_url),
    },
    welcome: { enabled: bindTelegramBool(welcome.enabled), message: bindTelegramLocalized(welcome.message) },
    help: {
      enabled: bindTelegramBool(help.enabled),
      title: bindTelegramLocalized(help.title),
      intro: bindTelegramLocalized(help.intro),
      center_hint: bindTelegramLocalized(help.center_hint),
      support_hint: bindTelegramLocalized(help.support_hint),
      items: bindTelegramHelpItems(help.items),
    },
    menu: { items: bindTelegramMenuItems(menu.items) },
  };
}

function normalizeTelegramHelpItemsForUpdate(items: Array<Record<string, any>>): Array<Record<string, any>> {
  return items.slice(0, 12).map((item) => ({
    key: String(item.key ?? '').trim(),
    enabled: Boolean(item.enabled),
    order: Number(item.order) || 0,
    summary: normalizeTelegramLocalized(item.summary),
    title: normalizeTelegramLocalized(item.title),
    content: normalizeTelegramLocalized(item.content),
    show_support_link: Boolean(item.show_support_link),
  }));
}

function normalizeTelegramMenuItemsForUpdate(items: Array<Record<string, any>>): Array<Record<string, any>> {
  const result: Array<Record<string, any>> = [];
  for (const item of items.slice(0, 20)) {
    const actionTypeRaw = typeof item.action?.type === 'string' ? item.action.type.trim() : '';
    const actionType = ['builtin', 'url', 'web_app', 'command'].includes(actionTypeRaw) ? actionTypeRaw : 'builtin';
    result.push({
      key: String(item.key ?? '').trim(),
      enabled: Boolean(item.enabled),
      order: Number(item.order) || 0,
      label: normalizeTelegramLocalized(item.label),
      action: {
        type: actionType,
        value: typeof item.action?.value === 'string' ? item.action.value.trim() : '',
      },
    });
  }
  return ensureBuiltinMenuItems(result);
}

function encodeTelegramBotConfig(cfg: SettingMap): SettingMap {
  return {
    enabled: Boolean(cfg.enabled),
    default_locale: String(cfg.default_locale ?? '').trim(),
    config_version: Number(cfg.config_version) || 0,
    basic: {
      display_name: String(cfg.basic?.display_name ?? '').trim(),
      description: { ...(cfg.basic?.description ?? {}) },
      support_url: String(cfg.basic?.support_url ?? '').trim(),
      cover_url: String(cfg.basic?.cover_url ?? '').trim(),
    },
    welcome: { enabled: Boolean(cfg.welcome?.enabled), message: { ...(cfg.welcome?.message ?? {}) } },
    help: {
      enabled: Boolean(cfg.help?.enabled),
      title: { ...(cfg.help?.title ?? {}) },
      intro: { ...(cfg.help?.intro ?? {}) },
      center_hint: { ...(cfg.help?.center_hint ?? {}) },
      support_hint: { ...(cfg.help?.support_hint ?? {}) },
      items: (cfg.help?.items ?? []).map((it: any) => ({
        key: String(it.key ?? '').trim(),
        enabled: Boolean(it.enabled),
        order: Number(it.order) || 0,
        summary: { ...(it.summary ?? {}) },
        title: { ...(it.title ?? {}) },
        content: { ...(it.content ?? {}) },
        show_support_link: Boolean(it.show_support_link),
      })),
    },
    menu: {
      items: (cfg.menu?.items ?? []).map((it: any) => ({
        key: String(it.key ?? '').trim(),
        enabled: Boolean(it.enabled),
        order: Number(it.order) || 0,
        label: { ...(it.label ?? {}) },
        action: { type: String(it.action?.type ?? '').trim(), value: String(it.action?.value ?? '').trim() },
      })),
    },
  };
}

export async function loadTelegramBotConfig(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.telegramBotConfig);
  return decodeTelegramBotConfig(stored);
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
  const bound = bindTelegramBotConfig(body);
  const current = await loadTelegramBotConfig(c.db);
  bound.config_version = rowInt(current.config_version) + 1;
  bound.basic.description = normalizeTelegramLocalized(bound.basic.description);
  bound.welcome.message = normalizeTelegramLocalized(bound.welcome.message);
  bound.help.title = normalizeTelegramLocalized(bound.help.title);
  bound.help.intro = normalizeTelegramLocalized(bound.help.intro);
  bound.help.center_hint = normalizeTelegramLocalized(bound.help.center_hint);
  bound.help.support_hint = normalizeTelegramLocalized(bound.help.support_hint);
  bound.help.items = normalizeTelegramHelpItemsForUpdate(bound.help.items);
  bound.menu.items = normalizeTelegramMenuItemsForUpdate(bound.menu.items);
  await setSetting(c.db, SETTING_KEYS.telegramBotConfig, encodeTelegramBotConfig(bound));
  const status = await getSetting(c.db, SETTING_KEYS.telegramBotRuntimeStatus);
  await setSetting(c.db, SETTING_KEYS.telegramBotRuntimeStatus, { ...(status ?? {}), config_version: bound.config_version });
  return ok(c, bound);
}

export async function adminGetTelegramBotRuntimeStatus(c: Ctx): Promise<Response> {
  return ok(c, await loadTelegramBotRuntimeStatus(c.db));
}

// ---------- Notification center ----------

export async function adminGetNotificationCenter(c: Ctx): Promise<Response> {
  return ok(c, maskNotificationCenterSetting(await loadNotificationCenterSetting(c.db)));
}

export async function adminUpdateNotificationCenter(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const current = await loadNotificationCenterSetting(c.db);
  const next = applyNotificationCenterPatch(current, body);
  await setSetting(c.db, SETTING_KEYS.notificationCenterConfig, next);
  return ok(c, maskNotificationCenterSetting(next));
}

export async function adminListNotificationLogs(c: Ctx): Promise<Response> {
  const { page, pageSize, offset } = pageParams(c, 20, 200);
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
  const isTestRaw = q(c, 'is_test').trim();
  if (isTestRaw) {
    let isTest: boolean;
    if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(isTestRaw)) isTest = true;
    else if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(isTestRaw)) isTest = false;
    else throw badRequest('error.bad_request');
    where.push(isTest ? 'is_test = TRUE' : 'is_test = FALSE');
  }
  const createdFromRaw = q(c, 'created_from').trim();
  if (createdFromRaw) {
    const createdFrom = parseRfc3339Strict(createdFromRaw);
    if (!createdFrom) throw badRequest('error.bad_request');
    where.push('created_at >= ?');
    params.push(createdFrom);
  }
  const createdToRaw = q(c, 'created_to').trim();
  if (createdToRaw) {
    const createdTo = parseRfc3339Strict(createdToRaw);
    if (!createdTo) throw badRequest('error.bad_request');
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
    variables: rowJsonOrNull(r.variables_json),
    created_at: rowTime(r.created_at),
  }));
  return okPage(c, items, buildPagination(page, pageSize, total));
}

export async function adminTestNotificationCenter(c: Ctx): Promise<Response> {
  const body = await readJson<any>(c);
  const rawChannel = body.channel;
  const rawTarget = body.target;
  if (typeof rawChannel !== 'string' || rawChannel.trim() === '' || typeof rawTarget !== 'string' || rawTarget === '') {
    throw badRequest('error.bad_request');
  }
  const channel = rawChannel.trim().toLowerCase();
  if (!['email', 'telegram', 'feishu'].includes(channel)) throw badRequest('error.bad_request');
  if (body.variables !== undefined && body.variables !== null && !isObj(body.variables)) {
    throw badRequest('error.bad_request');
  }
  const target = rawTarget.trim();
  if (!target) throw new ApiError(400, 'notification config invalid');
  const setting = await loadNotificationCenterSetting(c.db);
  const scene = str(body.scene).toLowerCase() || 'exception_alert';
  const locale = normalizeNotificationLocale(str(body.locale) || setting.default_locale);
  const sceneTemplate = setting.templates[scene] ?? setting.templates.exception_alert;
  const lt = sceneTemplate[locale] ?? sceneTemplate['zh-CN'];
  const variables: Record<string, unknown> = isObj(body.variables) ? { ...body.variables } : {};
  const defaults = buildNotificationTestVariables(scene, locale);
  for (const [key, value] of Object.entries(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(variables, key)) variables[key] = value;
  }
  variables.event_type = scene;
  variables.message = pickNotificationMessage(variables.message, 'test message');
  let title = renderNotificationTemplate(lt?.title ?? '', variables);
  let text = renderNotificationTemplate(lt?.body ?? '', variables);
  if (!text.trim()) text = title;
  if (!title.trim()) title = 'Notification Test';
  let sendError: unknown = null;
  try {
    if (channel === 'email') {
      await sendNotificationEmail(c, target, title, text);
    } else if (channel === 'telegram') {
      await sendNotificationTelegram(c, target, title, text);
    } else {
      await sendNotificationFeishu(c, setting.channels.feishu, target, title, text);
    }
  } catch (err) {
    sendError = err;
  }
  await recordNotificationLog(c.db, {
    eventType: scene,
    channel,
    recipient: target,
    locale,
    title,
    body: text,
    error: sendError ?? undefined,
    isTest: true,
    variables,
  });
  if (sendError) {
    const message = sendError instanceof Error ? sendError.message : String(sendError);
    if (message === 'notification config invalid') throw new ApiError(400, message);
    throw new ApiError(500, 'error.notification_send_failed');
  }
  return ok(c, { sent: true });
}
