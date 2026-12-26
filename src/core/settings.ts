import { cacheGetJson, cacheSetJson, type Cache } from './cache';
import { jsonParam, rowJson, rowString, type Db } from './db';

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
    template_mode: 'grid',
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

export async function getWalletConfig(db: Db): Promise<{ wallet_only_payment: boolean; wallet_recharge_channel_ids: number[] }> {
  const stored = await getSetting(db, SETTING_KEYS.walletConfig);
  return {
    wallet_only_payment: parseBool(stored?.wallet_only_payment, false),
    wallet_recharge_channel_ids: parseNumberArray(stored?.wallet_recharge_channel_ids),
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

export async function getActiveHomeAnnouncement(db: Db): Promise<SettingMap | null> {
  const stored = await getSetting(db, SETTING_KEYS.homeAnnouncement);
  if (!stored) return null;
  if (stored.enabled === false) return null;
  return stored;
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
  const site = await getSiteConfig(db);
  const registration = await getRegistrationConfig(db);
  const wallet = await getWalletConfig(db);
  const captcha = await getCaptchaConfig(db);
  const telegram = await getTelegramAuthConfig(db);
  const google = await getGoogleAuthConfig(db);
  const affiliate = await getAffiliateConfig(db);
  const nav = await getNavConfig(db);
  const smtp = await getSmtpConfig(db);
  const announcement = await getActiveHomeAnnouncement(db);

  const data: SettingMap = {
    ...site,
    languages: site.languages ?? ['zh-CN', 'zh-TW', 'en-US'],
    currency: site.currency ?? 'CNY',
    storefront_template: site.storefront_template ?? 'classic',
    default_theme: site.default_theme ?? 'light',
    contact: site.contact ?? { telegram: '', whatsapp: '' },
    scripts: site.scripts ?? [],
    payment_channels: [],
    captcha: publicCaptchaSetting(captcha),
    telegram_auth: {
      enabled: parseBool(telegram.enabled, false),
      bot_username: String(telegram.bot_username || ''),
      mini_app_url: String(telegram.mini_app_url || ''),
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
  const provider = String(captcha.provider || 'none').toLowerCase();
  const scenesRaw = captcha.scenes;
  const scenes: Record<string, boolean> = {
    login: false,
    register_send_code: false,
    reset_send_code: false,
    guest_create_order: false,
    gift_card_redeem: false,
  };
  if (Array.isArray(scenesRaw)) {
    for (const s of scenesRaw) scenes[String(s)] = true;
  } else if (scenesRaw && typeof scenesRaw === 'object') {
    for (const key of Object.keys(scenes)) scenes[key] = parseBool((scenesRaw as Record<string, unknown>)[key], false);
  }
  const out: SettingMap = { provider, scenes };
  if (provider === 'turnstile') {
    const turnstile = captcha.turnstile ?? {};
    out.turnstile = {
      site_key: String(turnstile.site_key || captcha.turnstile_site_key || captcha.site_key || ''),
    };
  }
  if (provider === 'image') {
    const image = captcha.image ?? {};
    out.image = {
      height: Number(image.height ?? 80),
      width: Number(image.width ?? 240),
      length: Number(image.length ?? 5),
      noise_count: Number(image.noise_count ?? 2),
      show_line: Number(image.show_line ?? 2),
    };
  }
  return out;
}

export function publicAffiliateSetting(affiliate: SettingMap): SettingMap {
  return {
    enabled: parseBool(affiliate.enabled, false),
    commission_rate: Number(affiliate.commission_rate ?? 0) || 0,
    confirm_days: Number(affiliate.confirm_days ?? 0) || 0,
    min_withdraw_amount: Number(affiliate.min_withdraw_amount ?? 0) || 0,
    withdraw_channels: parseStringArray(affiliate.withdraw_channels),
  };
}

export async function invalidatePublicConfigCache(cache: Cache): Promise<void> {
  await cache.delete(PUBLIC_CONFIG_CACHE_KEY);
}
