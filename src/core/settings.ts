import { cacheGetJson, cacheSetJson, type Cache } from './cache';
import { jsonParam, rowJson, rowString, type Db } from './db';
import { parseRfc3339Strict } from './reporting';

export const SETTING_KEYS = {
  siteConfig: 'site_config',
  orderConfig: 'order_config',
  smtpConfig: 'smtp_config',
  captchaConfig: 'captcha_config',
  telegramAuthConfig: 'telegram_auth_config',
  googleAuthConfig: 'google_auth_config',
  dashboardConfig: 'dashboard_config',
  notificationCenterConfig: 'notification_center_config',
  affiliateConfig: 'affiliate_config',
  telegramBotConfig: 'telegram_bot_config',
  telegramBotRuntimeStatus: 'telegram_bot_runtime_status',
  orderEmailTemplateConfig: 'order_email_template_config',
  navConfig: 'nav_config',
  walletConfig: 'wallet_config',
  checkoutConfig: 'checkout_config',
  paymentConfig: 'payment_config',
  registrationConfig: 'registration_config',
  orderRiskControlConfig: 'order_risk_control_config',
  upstreamSyncConfig: 'upstream_sync_config',
  callbackRoutesConfig: 'callback_routes_config',
  homeAnnouncement: 'home_announcement',
} as const;

export type SettingMap = Record<string, any>;

export async function getSetting(db: Db, key: string): Promise<SettingMap | null> {
  const row = await db.get<{ value_json: unknown }>('SELECT value_json FROM settings WHERE key = ?', [key]);
  if (!row) return null;
  return rowJson<SettingMap>(row.value_json, {});
}

export async function setSetting(db: Db, key: string, value: unknown): Promise<void> {
  await db.run(
    `INSERT INTO settings (key, value_json) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    [key, jsonParam(value)],
  );
  if (key === SETTING_KEYS.callbackRoutesConfig) invalidateCallbackRoutesCache(db);
}

export async function getAllSettings(db: Db): Promise<Record<string, SettingMap>> {
  const rows = await db.all<{ key: string; value_json: unknown }>('SELECT key, value_json FROM settings');
  const out: Record<string, SettingMap> = {};
  for (const row of rows) out[rowString(row.key)] = rowJson<SettingMap>(row.value_json, {});
  return out;
}

export function parseBool(v: unknown, fallback = false): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(s)) return false;
  }
  return fallback;
}

export function parseStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') {
    return v
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

export function parseNumberArray(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.trunc(n));
}

// ---------- Typed getters ----------

export interface SiteConfig {
  brand: {
    site_name: string;
    site_url: string;
    site_icon: string;
    site_logo: string;
    site_description: Record<string, string>;
  };
  contact: { telegram: string; whatsapp: string };
  seo: Record<string, Record<string, string>>;
  legal: Record<string, Record<string, string>>;
  about: Record<string, any>;
  scripts: any[];
  footer_links: Array<{ name: string; url: string }>;
  currency: string;
  template_mode: string;
  storefront_template: string;
  default_theme: string;
  languages: string[];
  [key: string]: any;
}

export function defaultSiteConfig(): SiteConfig {
  return {
    brand: {
      site_name: '',
      site_url: '',
      site_icon: '',
      site_logo: '',
      site_description: { 'zh-CN': '', 'zh-TW': '', 'en-US': '' },
    },
    contact: { telegram: '', whatsapp: '' },
    seo: {
      title: { 'zh-CN': '', 'zh-TW': '', 'en-US': '' },
      keywords: { 'zh-CN': '', 'zh-TW': '', 'en-US': '' },
      description: { 'zh-CN': '', 'zh-TW': '', 'en-US': '' },
    },
    legal: {
      terms: { 'zh-CN': '', 'zh-TW': '', 'en-US': '' },
      privacy: { 'zh-CN': '', 'zh-TW': '', 'en-US': '' },
    },
    about: {},
    scripts: [],
    footer_links: [],
    currency: 'CNY',
    template_mode: 'card',
    storefront_template: 'classic',
    default_theme: 'light',
    languages: ['zh-CN', 'zh-TW', 'en-US'],
  };
}

export async function getSiteConfig(db: Db): Promise<SiteConfig> {
  const base = defaultSiteConfig();
  const stored = await getSetting(db, SETTING_KEYS.siteConfig);
  if (!stored) return base;
  return { ...base, ...stored } as SiteConfig;
}

export interface OrderConfig {
  payment_expire_minutes: number;
  max_refund_days: number;
}

export async function getOrderConfig(db: Db): Promise<OrderConfig> {
  const stored = await getSetting(db, SETTING_KEYS.orderConfig);
  const expire = Number(stored?.payment_expire_minutes ?? 15);
  const refund = Number(stored?.max_refund_days ?? 30);
  return {
    payment_expire_minutes: Number.isFinite(expire) && expire >= 1 ? Math.min(Math.trunc(expire), 10080) : 15,
    max_refund_days: Number.isFinite(refund) && refund >= 0 ? Math.min(Math.trunc(refund), 3650) : 30,
  };
}

export interface RegistrationConfig {
  registration_enabled: boolean;
  email_verification_enabled: boolean;
  email_domain_allowlist_enabled: boolean;
  allowed_email_domains: string[];
  invite_only_enabled: boolean;
}

export async function getRegistrationConfig(db: Db): Promise<RegistrationConfig> {
  const stored = await getSetting(db, SETTING_KEYS.registrationConfig);
  return {
    registration_enabled: parseBool(stored?.registration_enabled, true),
    email_verification_enabled: parseBool(stored?.email_verification_enabled, true),
    email_domain_allowlist_enabled: parseBool(stored?.email_domain_allowlist_enabled, false),
    allowed_email_domains: parseStringArray(stored?.allowed_email_domains).map((d) => d.toLowerCase()),
    invite_only_enabled: parseBool(stored?.invite_only_enabled, false),
  };
}

export interface CallbackRoutesSetting {
  payment_callback: string;
  dujiaopay_webhook: string;
  paypal_webhook: string;
  stripe_webhook: string;
  upstream_callback: string;
}

function normalizeCallbackRoutePath(raw: unknown): string {
  let path = typeof raw === 'string' ? raw.trim() : '';
  if (!path) return '';
  const idx = path.search(/[?#]/);
  if (idx !== -1) path = path.slice(0, idx);
  path = path.replace(/\/+$/, '');
  if (!path.startsWith('/api/')) return '';
  const reserved = [
    '/api/v1/public/',
    '/api/v1/admin/',
    '/api/v1/auth/',
    '/api/v1/guest/',
    '/api/v1/channel/',
    '/api/v1/upstream/api/',
    '/api/v1/user/',
  ];
  const withSlash = path + '/';
  for (const prefix of reserved) {
    if (withSlash.startsWith(prefix) || prefix.startsWith(withSlash)) return '';
  }
  return path;
}

export function normalizeCallbackRoutes(value: unknown): CallbackRoutesSetting {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const fields = ['payment_callback', 'dujiaopay_webhook', 'paypal_webhook', 'stripe_webhook', 'upstream_callback'] as const;
  const seen = new Set<string>();
  const out = {} as CallbackRoutesSetting;
  for (const field of fields) {
    let path = normalizeCallbackRoutePath(src[field]);
    if (path && seen.has(path)) path = '';
    if (path) seen.add(path);
    out[field] = path;
  }
  return out;
}

export function hasCustomCallbackRoutes(routes: CallbackRoutesSetting): boolean {
  return Boolean(
    routes.payment_callback ||
      routes.dujiaopay_webhook ||
      routes.paypal_webhook ||
      routes.stripe_webhook ||
      routes.upstream_callback,
  );
}

const callbackRoutesCache = new WeakMap<Db, { value: CallbackRoutesSetting | null; expiresAt: number }>();
const CALLBACK_ROUTES_CACHE_TTL_MS = 5 * 60 * 1000;

export function invalidateCallbackRoutesCache(db: Db): void {
  callbackRoutesCache.delete(db);
}

export async function getCallbackRoutes(db: Db): Promise<CallbackRoutesSetting | null> {
  const now = Date.now();
  const cached = callbackRoutesCache.get(db);
  if (cached && cached.expiresAt > now) return cached.value;
  let stored: SettingMap | null = null;
  try {
    stored = await getSetting(db, SETTING_KEYS.callbackRoutesConfig);
  } catch (err) {
    console.warn('[settings] load callback routes failed', err);
    return null;
  }
  const routes = stored ? normalizeCallbackRoutes(stored) : null;
  const value = routes && hasCustomCallbackRoutes(routes) ? routes : null;
  callbackRoutesCache.set(db, { value, expiresAt: now + CALLBACK_ROUTES_CACHE_TTL_MS });
  return value;
}

export async function getWalletConfig(db: Db): Promise<{ wallet_only_payment: boolean; wallet_recharge_channel_ids: number[] }> {
  const stored = await getSetting(db, SETTING_KEYS.walletConfig);
  const rawIds = stored?.recharge_channel_ids !== undefined ? stored.recharge_channel_ids : stored?.wallet_recharge_channel_ids;
  return {
    wallet_only_payment: parseBool(stored?.wallet_only_payment, false),
    wallet_recharge_channel_ids: parseNumberArray(rawIds),
  };
}

export async function getCheckoutConfig(db: Db): Promise<{ default_payment_channel_id: number }> {
  const stored = await getSetting(db, SETTING_KEYS.checkoutConfig);
  const id = Number(stored?.default_payment_channel_id ?? 0);
  return { default_payment_channel_id: Number.isFinite(id) && id > 0 ? Math.trunc(id) : 0 };
}

export async function getPaymentFeeConfig(db: Db): Promise<{ customer_fee_enabled: boolean; reuse_legacy_order_fee_payment: boolean }> {
  const stored = await getSetting(db, SETTING_KEYS.paymentConfig);
  return {
    customer_fee_enabled: parseBool(stored?.customer_fee_enabled, false),
    reuse_legacy_order_fee_payment: parseBool(stored?.reuse_legacy_order_fee_payment, false),
  };
}

export async function getCaptchaConfig(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.captchaConfig);
  return stored ?? {};
}

export async function getAffiliateConfig(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.affiliateConfig);
  return stored ?? {};
}

export async function getNavConfig(db: Db): Promise<SettingMap> {
  const stored = await getSetting(db, SETTING_KEYS.navConfig);
  return (
    stored ?? {
      builtin: { blog: true, notice: true, about: true },
      custom_items: [],
    }
  );
}

const HOME_ANNOUNCEMENT_TYPES = new Set(['normal', 'info', 'warning']);
const ANNOUNCEMENT_LOCALES = ['zh-CN', 'zh-TW', 'en-US'];

function normalizeAnnouncementText(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function normalizeAnnouncementLocalizedField(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const lang of ANNOUNCEMENT_LOCALES) out[lang] = '';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const lang of ANNOUNCEMENT_LOCALES) out[lang] = normalizeAnnouncementText(obj[lang]);
  return out;
}

function normalizeAnnouncementTime(raw: unknown): string {
  const text = normalizeAnnouncementText(raw);
  if (!text) return '';
  return parseRfc3339Strict(text) ? text : '';
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  const bytes = new TextEncoder().encode(input);
  for (const b of bytes) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function homeAnnouncementVersion(annType: string, title: Record<string, string>, content: Record<string, string>): string {
  let payload = annType;
  for (const lang of ANNOUNCEMENT_LOCALES) {
    payload += '\0' + (title[lang] ?? '') + '\0' + (content[lang] ?? '');
  }
  return fnv1a32(payload).toString(16).padStart(8, '0');
}

export async function getActiveHomeAnnouncement(db: Db): Promise<SettingMap | null> {
  const stored = await getSetting(db, SETTING_KEYS.homeAnnouncement);
  if (!stored) return null;
  let annType = normalizeAnnouncementText(stored.type);
  if (!HOME_ANNOUNCEMENT_TYPES.has(annType)) annType = 'normal';
  if (!parseBool(stored.enabled, false)) return null;
  const startAt = normalizeAnnouncementTime(stored.start_at);
  const endAt = normalizeAnnouncementTime(stored.end_at);
  const now = Date.now();
  if (startAt) {
    const start = Date.parse(startAt);
    if (!Number.isNaN(start) && now < start) return null;
  }
  if (endAt) {
    const end = Date.parse(endAt);
    if (!Number.isNaN(end) && now > end) return null;
  }
  const title = normalizeAnnouncementLocalizedField(stored.title);
  const content = normalizeAnnouncementLocalizedField(stored.content);
  if (!ANNOUNCEMENT_LOCALES.some((lang) => content[lang].trim() !== '')) return null;
  return { type: annType, title, content, version: homeAnnouncementVersion(annType, title, content) };
}

export async function getTelegramAuthConfig(db: Db): Promise<SettingMap> {
  return (await getSetting(db, SETTING_KEYS.telegramAuthConfig)) ?? {};
}

export async function getGoogleAuthConfig(db: Db): Promise<SettingMap> {
  return (await getSetting(db, SETTING_KEYS.googleAuthConfig)) ?? {};
}

export async function getSmtpConfig(db: Db): Promise<SettingMap> {
  return (await getSetting(db, SETTING_KEYS.smtpConfig)) ?? {};
}

// ---------- Public config ----------

export const PUBLIC_CONFIG_CACHE_KEY = 'public:config';

export async function buildPublicConfig(db: Db, cache: Cache, appVersion = 'edge'): Promise<SettingMap> {
  const cached = await cacheGetJson<SettingMap>(cache, PUBLIC_CONFIG_CACHE_KEY);
  if (cached) {
    return { ...cached, server_time: Date.now(), app_version: appVersion };
  }
  const storedSite = await getSetting(db, SETTING_KEYS.siteConfig);
  const site: SettingMap = storedSite && typeof storedSite === 'object' && !Array.isArray(storedSite) ? { ...storedSite } : {};
  const registration = await getRegistrationConfig(db);
  const wallet = await getWalletConfig(db);
  const checkout = await getCheckoutConfig(db);
  const captcha = await getCaptchaConfig(db);
  const telegram = await getTelegramAuthConfig(db);
  const google = await getGoogleAuthConfig(db);
  const affiliate = await getAffiliateConfig(db);
  const nav = await getNavConfig(db);
  const smtp = await getSmtpConfig(db);
  const announcement = await getActiveHomeAnnouncement(db);

  const telegramEnabled = parseBool(telegram.enabled, false);
  const telegramBotToken = String(telegram.bot_token || '').trim();
  const telegramClientSecret = String(telegram.client_secret || '').trim();
  const telegramOidcRedirect = String(telegram.oidc_redirect_uri || '').trim();
  const botIdMatch = telegramBotToken.match(/^(\d+):/);
  const telegramMode = !telegramEnabled
    ? ''
    : telegramClientSecret && telegramOidcRedirect && botIdMatch
      ? 'oidc'
      : telegramBotToken
        ? 'widget'
        : '';

  const data: SettingMap = {
    languages: ['zh-CN', 'zh-TW', 'en-US'],
    currency: 'CNY',
    storefront_template: 'classic',
    default_theme: 'light',
    contact: { telegram: 'https://telegram.me/dujiaoka', whatsapp: 'https://wa.me/1234567890' },
    scripts: [],
    ...site,
    payment_channels: [],
    default_payment_channel_id: checkout.default_payment_channel_id,
    captcha: publicCaptchaSetting(captcha),
    telegram_auth: {
      enabled: telegramEnabled,
      bot_username: String(telegram.bot_username || '').trim(),
      mini_app_url: String(telegram.mini_app_url || '').trim(),
      mode: telegramMode,
    },
    google_auth: {
      enabled: parseBool(google.enabled, false) && String(google.client_id || '').trim() !== '',
      client_id: String(google.client_id || '').trim(),
    },
    affiliate: publicAffiliateSetting(affiliate),
    smtp_enabled: parseBool(smtp.enabled, false),
    registration_enabled: registration.registration_enabled,
    email_verification_enabled: registration.email_verification_enabled,
    invite_only_enabled: registration.registration_enabled && registration.invite_only_enabled,
    email_domain_allowlist_enabled: registration.email_domain_allowlist_enabled,
    allowed_email_domains: registration.allowed_email_domains,
    nav_config: nav,
    tenant: { mode: 'main', host: '' },
  };
  if (wallet.wallet_recharge_channel_ids.length) data.wallet_recharge_channel_ids = wallet.wallet_recharge_channel_ids;
  if (wallet.wallet_only_payment) data.wallet_only_payment = true;
  if (announcement) data.announcement = announcement;

  await cacheSetJson(cache, PUBLIC_CONFIG_CACHE_KEY, data, 60);
  return { ...data, server_time: Date.now(), app_version: appVersion };
}

export function publicCaptchaSetting(captcha: SettingMap): SettingMap {
  let provider = String(captcha.provider || 'none').trim().toLowerCase();
  if (!['image', 'turnstile', 'none'].includes(provider)) provider = 'none';
  const scenesRaw = captcha.scenes;
  const scenes: Record<string, boolean> = {
    login: false,
    register_send_code: false,
    reset_send_code: false,
    guest_create_order: false,
    gift_card_redeem: false,
  };
  if (Array.isArray(scenesRaw)) {
    for (const s of scenesRaw) {
      const key = String(s).trim().toLowerCase();
      if (key in scenes) scenes[key] = true;
    }
  } else if (scenesRaw && typeof scenesRaw === 'object') {
    for (const key of Object.keys(scenes)) scenes[key] = parseBool((scenesRaw as Record<string, unknown>)[key], false);
  }
  const out: SettingMap = { provider, scenes };
  if (provider === 'turnstile') {
    const turnstile = captcha.turnstile && typeof captcha.turnstile === 'object' ? (captcha.turnstile as SettingMap) : {};
    out.turnstile = {
      site_key: String(turnstile.site_key || captcha.turnstile_site_key || captcha.site_key || '').trim(),
    };
  }
  return out;
}

function parseSettingFloat(value: unknown, fallback: number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function parseSettingInt(value: unknown, fallback: number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  }
  return fallback;
}

export function normalizeAffiliateSetting(raw: SettingMap): SettingMap {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const round2 = (n: number) => Math.round(n * 100) / 100;
  let commissionRate = round2(parseSettingFloat(src.commission_rate, 0));
  if (commissionRate < 0) commissionRate = 0;
  if (commissionRate > 100) commissionRate = 100;
  let confirmDays = parseSettingInt(src.confirm_days, 0);
  if (confirmDays < 0) confirmDays = 0;
  if (confirmDays > 3650) confirmDays = 3650;
  let minWithdraw = round2(parseSettingFloat(src.min_withdraw_amount, 0));
  if (minWithdraw < 0) minWithdraw = 0;
  const channels: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(src.withdraw_channels)) {
    for (const item of src.withdraw_channels) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const value = Array.from(trimmed).slice(0, 50).join('');
      if (!value) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      channels.push(value);
      if (channels.length >= 20) break;
    }
  }
  return {
    enabled: parseBool(src.enabled, false),
    commission_rate: commissionRate,
    confirm_days: confirmDays,
    min_withdraw_amount: minWithdraw,
    withdraw_channels: channels,
  };
}

export function publicAffiliateSetting(affiliate: SettingMap): SettingMap {
  return normalizeAffiliateSetting(affiliate);
}

export async function invalidatePublicConfigCache(cache: Cache): Promise<void> {
  await cache.delete(PUBLIC_CONFIG_CACHE_KEY);
}
