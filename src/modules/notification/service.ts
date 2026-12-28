import { sha256Hex } from '../../core/crypto';
import { acquireRuntimeLock } from '../../core/locks';
import { rowInt, rowJson, rowString, type Db } from '../../core/db';
import { ApiError, badRequest, type Ctx } from '../../core/http';
import { isPlaceholderEmail, isValidEmailAddress, sendMail, type SmtpConfig } from '../../core/mailer';
import { getSetting, parseBool, parseNumberArray, parseStringArray, SETTING_KEYS } from '../../core/settings';
import { getInventoryAlertItems, getPaymentOrderAlertCounts, loadDashboardAlertSetting, type DashboardAlertSetting, type InventoryAlertRow } from '../admin/dashboard';
import { sendTelegramWithToken } from '../telegram/service';

export const NOTIFICATION_SCENES = ['wallet_recharge_success', 'order_paid_success', 'manual_fulfillment_pending', 'exception_alert'] as const;
export const NOTIFICATION_EVENT_TYPES = [...NOTIFICATION_SCENES, 'exception_alert_check'] as const;
const FEISHU_RECEIVE_TYPES = ['chat_id', 'open_id', 'user_id', 'union_id', 'email'];
const TELEGRAM_CHAT_ID_RE = /^-?\d{5,20}$/;
const LOCALES = ['zh-CN', 'zh-TW', 'en-US'] as const;

export interface NotificationLocalizedTemplate {
  title: string;
  body: string;
}

export interface NotificationCenterSetting {
  default_locale: string;
  channels: {
    email: { enabled: boolean; recipients: string[] };
    telegram: { enabled: boolean; recipients: string[] };
    feishu: { enabled: boolean; app_id: string; app_secret: string; receive_id_type: string; recipients: string[] };
  };
  scenes: {
    wallet_recharge_success: boolean;
    order_paid_success: boolean;
    manual_fulfillment_pending: boolean;
    exception_alert: boolean;
  };
  templates: Record<string, Record<string, NotificationLocalizedTemplate>>;
  dedupe_ttl_seconds: number;
  inventory_alert_interval_seconds: number;
  payment_order_alert_interval_seconds: number;
  payment_order_alert_check_interval_seconds: number;
  ignored_product_ids: number[];
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const t = Math.trunc(n);
  if (t < min || t > max) return fallback;
  return t;
}

export function defaultNotificationCenterSetting(): NotificationCenterSetting {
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

export function normalizeNotificationLocale(locale: unknown): string {
  const value = str(locale);
  return (LOCALES as readonly string[]).includes(value) ? value : 'zh-CN';
}

function normalizeStringList(items: unknown, lower: boolean): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of parseStringArray(items)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = lower ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(lower ? trimmed.toLowerCase() : trimmed);
  }
  return result;
}

function normalizeIgnoredProductIds(items: unknown): number[] {
  const result: number[] = [];
  const seen = new Set<number>();
  for (const id of parseNumberArray(items)) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function normalizeNotificationCenterSetting(raw: unknown): NotificationCenterSetting {
  const base = defaultNotificationCenterSetting();
  const src = isObj(raw) ? raw : {};
  const legacyEnabled = parseBool(src.enabled, true);
  const channelsSrc = isObj(src.channels) ? src.channels : {};
  const emailSrc = isObj(channelsSrc.email) ? channelsSrc.email : {};
  const telegramSrc = isObj(channelsSrc.telegram) ? channelsSrc.telegram : {};
  const feishuSrc = isObj(channelsSrc.feishu) ? channelsSrc.feishu : {};
  const scenesSrc = isObj(src.scenes) ? src.scenes : {};
  const templatesSrc = isObj(src.templates) ? src.templates : {};

  const receiveTypeRaw = str(feishuSrc.receive_id_type).toLowerCase();
  const receiveIdType = receiveTypeRaw || 'chat_id';

  const templates: Record<string, Record<string, NotificationLocalizedTemplate>> = {};
  for (const sceneKey of NOTIFICATION_SCENES) {
    const sceneSrc = isObj(templatesSrc[sceneKey]) ? templatesSrc[sceneKey] : {};
    const baseScene = base.templates[sceneKey];
    const scene: Record<string, NotificationLocalizedTemplate> = {};
    for (const lang of LOCALES) {
      const langSrc = isObj(sceneSrc[lang]) ? sceneSrc[lang] : {};
      const baseLang = baseScene[lang];
      scene[lang] = {
        title: langSrc.title === undefined ? baseLang.title : str(langSrc.title),
        body: langSrc.body === undefined ? baseLang.body : str(langSrc.body),
      };
    }
    templates[sceneKey] = scene;
  }

  const paymentIntervalRaw =
    src.payment_order_alert_interval_seconds !== undefined
      ? src.payment_order_alert_interval_seconds
      : src.payment_failed_alert_interval_seconds;

  const setting: NotificationCenterSetting = {
    default_locale: normalizeNotificationLocale(src.default_locale === undefined ? base.default_locale : src.default_locale),
    channels: {
      email: {
        enabled: parseBool(emailSrc.enabled, base.channels.email.enabled),
        recipients: normalizeStringList(emailSrc.recipients, true),
      },
      telegram: {
        enabled: parseBool(telegramSrc.enabled, base.channels.telegram.enabled),
        recipients: normalizeStringList(telegramSrc.recipients, false).filter((item) => TELEGRAM_CHAT_ID_RE.test(item)),
      },
      feishu: {
        enabled: parseBool(feishuSrc.enabled, base.channels.feishu.enabled),
        app_id: str(feishuSrc.app_id),
        app_secret: str(feishuSrc.app_secret),
        receive_id_type: receiveIdType,
        recipients: normalizeStringList(feishuSrc.recipients, receiveIdType === 'email'),
      },
    },
    scenes: {
      wallet_recharge_success: parseBool(scenesSrc.wallet_recharge_success, true),
      order_paid_success: parseBool(scenesSrc.order_paid_success, true),
      manual_fulfillment_pending: parseBool(scenesSrc.manual_fulfillment_pending, true),
      exception_alert: parseBool(scenesSrc.exception_alert, true),
    },
    templates,
    dedupe_ttl_seconds: clampInt(src.dedupe_ttl_seconds, 30, 86400, 300),
    inventory_alert_interval_seconds: clampInt(src.inventory_alert_interval_seconds, 60, 604800, 1800),
    payment_order_alert_interval_seconds: clampInt(paymentIntervalRaw, 60, 604800, 1800),
    payment_order_alert_check_interval_seconds: clampInt(src.payment_order_alert_check_interval_seconds, 60, 604800, 86400),
    ignored_product_ids: normalizeIgnoredProductIds(src.ignored_product_ids),
  };
  if (!legacyEnabled) {
    setting.channels.email.enabled = false;
    setting.channels.telegram.enabled = false;
    setting.channels.feishu.enabled = false;
  }
  return setting;
}

export function validateNotificationCenterSetting(setting: NotificationCenterSetting): void {
  const invalid = (detail: string): never => {
    throw new ApiError(400, `notification config invalid: ${detail}`);
  };
  if (setting.channels.email.enabled) {
    if (!setting.channels.email.recipients.length) invalid('邮件渠道已启用但未配置收件邮箱');
    for (const recipient of setting.channels.email.recipients) {
      if (!isValidEmailAddress(recipient)) invalid('邮件收件人格式不合法');
    }
  }
  if (setting.channels.telegram.enabled) {
    if (!setting.channels.telegram.recipients.length) invalid('Telegram 渠道已启用但未配置接收人ID');
    for (const recipient of setting.channels.telegram.recipients) {
      if (!TELEGRAM_CHAT_ID_RE.test(recipient)) invalid('Telegram 接收人ID格式不合法');
    }
  }
  if (setting.channels.feishu.enabled) {
    if (!setting.channels.feishu.app_id) invalid('飞书 App ID 不能为空');
    if (!setting.channels.feishu.app_secret) invalid('飞书 App Secret 不能为空');
    if (!setting.channels.feishu.recipients.length) invalid('飞书渠道已启用但未配置接收人ID');
    if (!FEISHU_RECEIVE_TYPES.includes(setting.channels.feishu.receive_id_type)) invalid('飞书接收人ID类型不合法');
    if (setting.channels.feishu.receive_id_type === 'email') {
      for (const recipient of setting.channels.feishu.recipients) {
        if (!isValidEmailAddress(recipient)) invalid('飞书接收邮箱格式不合法');
      }
    }
  }
}

export function maskNotificationCenterSetting(setting: NotificationCenterSetting): Record<string, unknown> {
  return {
    ...setting,
    channels: {
      ...setting.channels,
      feishu: { ...setting.channels.feishu, app_secret: '', has_app_secret: Boolean(setting.channels.feishu.app_secret) },
    },
  };
}

export async function loadNotificationCenterSetting(db: Db): Promise<NotificationCenterSetting> {
  const stored = await getSetting(db, SETTING_KEYS.notificationCenterConfig);
  if (stored === null) return defaultNotificationCenterSetting();
  return normalizeNotificationCenterSetting(stored);
}

function patchHas(src: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(src, key) && src[key] !== null && src[key] !== undefined;
}

function patchString(src: Record<string, unknown>, key: string): string | undefined {
  if (!patchHas(src, key)) return undefined;
  if (typeof src[key] !== 'string') throw badRequest('error.bad_request');
  return (src[key] as string).trim();
}

function patchBool(src: Record<string, unknown>, key: string): boolean | undefined {
  if (!patchHas(src, key)) return undefined;
  if (typeof src[key] !== 'boolean') throw badRequest('error.bad_request');
  return src[key] as boolean;
}

function patchInt(src: Record<string, unknown>, key: string): number | undefined {
  if (!patchHas(src, key)) return undefined;
  const value = src[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) throw badRequest('error.bad_request');
  return value;
}

function patchStringArray(src: Record<string, unknown>, key: string): string[] | undefined {
  if (!patchHas(src, key)) return undefined;
  const value = src[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw badRequest('error.bad_request');
  return value.map((item) => (item as string).trim());
}

function patchUintArray(src: Record<string, unknown>, key: string): number[] | undefined {
  if (!patchHas(src, key)) return undefined;
  const value = src[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'number' || !Number.isInteger(item) || item < 0)) {
    throw badRequest('error.bad_request');
  }
  return value as number[];
}

function patchObject(src: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  if (!patchHas(src, key)) return undefined;
  const value = src[key];
  if (!isObj(value)) throw badRequest('error.bad_request');
  return value;
}

export function applyNotificationCenterPatch(current: NotificationCenterSetting, patch: unknown): NotificationCenterSetting {
  if (patch !== undefined && patch !== null && !isObj(patch)) throw badRequest('error.bad_request');
  const src = isObj(patch) ? patch : {};
  const next: NotificationCenterSetting = JSON.parse(JSON.stringify(current));
  const defaultLocale = patchString(src, 'default_locale');
  if (defaultLocale !== undefined) next.default_locale = defaultLocale;
  const dedupe = patchInt(src, 'dedupe_ttl_seconds');
  if (dedupe !== undefined) next.dedupe_ttl_seconds = dedupe;
  const inventory = patchInt(src, 'inventory_alert_interval_seconds');
  if (inventory !== undefined) next.inventory_alert_interval_seconds = inventory;
  const paymentOrder = patchInt(src, 'payment_order_alert_interval_seconds');
  if (paymentOrder !== undefined) next.payment_order_alert_interval_seconds = paymentOrder;
  const paymentCheck = patchInt(src, 'payment_order_alert_check_interval_seconds');
  if (paymentCheck !== undefined) next.payment_order_alert_check_interval_seconds = paymentCheck;
  const ignored = patchUintArray(src, 'ignored_product_ids');
  if (ignored !== undefined) next.ignored_product_ids = ignored;
  const channels = patchObject(src, 'channels');
  if (channels) {
    const email = patchObject(channels, 'email');
    if (email) {
      const enabled = patchBool(email, 'enabled');
      if (enabled !== undefined) next.channels.email.enabled = enabled;
      const recipients = patchStringArray(email, 'recipients');
      if (recipients !== undefined) next.channels.email.recipients = recipients;
    }
    const telegram = patchObject(channels, 'telegram');
    if (telegram) {
      const enabled = patchBool(telegram, 'enabled');
      if (enabled !== undefined) next.channels.telegram.enabled = enabled;
      const recipients = patchStringArray(telegram, 'recipients');
      if (recipients !== undefined) next.channels.telegram.recipients = recipients;
    }
    const feishu = patchObject(channels, 'feishu');
    if (feishu) {
      const enabled = patchBool(feishu, 'enabled');
      if (enabled !== undefined) next.channels.feishu.enabled = enabled;
      const appId = patchString(feishu, 'app_id');
      if (appId !== undefined) next.channels.feishu.app_id = appId;
      const appSecret = patchString(feishu, 'app_secret');
      if (appSecret !== undefined && appSecret !== '') next.channels.feishu.app_secret = appSecret;
      const receiveType = patchString(feishu, 'receive_id_type');
      if (receiveType !== undefined) next.channels.feishu.receive_id_type = receiveType.toLowerCase();
      const recipients = patchStringArray(feishu, 'recipients');
      if (recipients !== undefined) next.channels.feishu.recipients = recipients;
    }
  }
  const scenes = patchObject(src, 'scenes');
  if (scenes) {
    for (const key of NOTIFICATION_SCENES) {
      const enabled = patchBool(scenes, key);
      if (enabled !== undefined) (next.scenes as Record<string, boolean>)[key] = enabled;
    }
  }
  const templates = patchObject(src, 'templates');
  if (templates) {
    for (const sceneKey of NOTIFICATION_SCENES) {
      const scenePatch = patchObject(templates, sceneKey);
      if (!scenePatch) continue;
      for (const lang of LOCALES) {
        const langPatch = patchObject(scenePatch, lang);
        if (!langPatch) continue;
        const title = patchString(langPatch, 'title');
        if (title !== undefined) next.templates[sceneKey][lang].title = title;
        const body = patchString(langPatch, 'body');
        if (body !== undefined) next.templates[sceneKey][lang].body = body;
      }
    }
  }
  const normalized = normalizeNotificationCenterSetting(next);
  validateNotificationCenterSetting(normalized);
  return normalized;
}

// ---------- Templates ----------

export function renderNotificationTemplate(template: string, variables: Record<string, unknown>): string {
  const tmpl = str(template);
  if (!tmpl) return '';
  return tmpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, key)) return '';
    const value = variables[key];
    if (value === undefined || value === null) return '';
    return String(value).trim();
  });
}

export function composePlainTextMessage(title: string, body: string): string {
  const t = str(title);
  const b = str(body);
  if (!t) return b;
  if (!b) return t;
  return `${t}\n\n${b}`;
}

export function pickNotificationMessage(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  const normalized = String(value).trim();
  if (!normalized || normalized === '<nil>') return fallback;
  return normalized;
}

function buildNotificationTestOrderItems(locale: string): string {
  return [
    localizedText(locale, '1. Netflix 年付 / 区域: HK x1 [自动交付]', '1. Netflix 年付 / 區域: HK x1 [自動交付]', '1. Netflix Annual / Region: HK x1 [Auto]'),
    localizedText(locale, '2. ChatGPT Plus 代充 / 周期: 1个月 x1 [人工交付]', '2. ChatGPT Plus 代充 / 週期: 1個月 x1 [人工交付]', '2. ChatGPT Plus Recharge / Cycle: 1 month x1 [Manual]'),
  ].join('\n');
}

function buildNotificationTestFulfillmentItems(locale: string): string {
  return localizedText(
    locale,
    '1. ChatGPT Plus 代充 / 周期: 1个月 x1 [人工交付]',
    '1. ChatGPT Plus 代充 / 週期: 1個月 x1 [人工交付]',
    '1. ChatGPT Plus Recharge / Cycle: 1 month x1 [Manual]',
  );
}

function buildNotificationTestInventoryItems(locale: string): string {
  return [
    localizedText(locale, '1. Netflix 年付 / 区域: HK [自动交付] 剩余 1（低库存）', '1. Netflix 年付 / 區域: HK [自動交付] 剩餘 1（低庫存）', '1. Netflix Annual / Region: HK [Auto] | Remaining 1 (Low stock)'),
    localizedText(locale, '2. ChatGPT Plus 代充 / 周期: 1个月 [人工交付] 剩余 0（缺货）', '2. ChatGPT Plus 代充 / 週期: 1個月 [人工交付] 剩餘 0（缺貨）', '2. ChatGPT Plus Recharge / Cycle: 1 month [Manual] | Remaining 0 (Out of stock)'),
  ].join('\n');
}

export function buildNotificationTestVariables(scene: string, locale: string): Record<string, string> {
  const normalizedLocale = normalizeNotificationLocale(locale || 'zh-CN');
  const customerLabel = localizedText(
    normalizedLocale,
    '张三 <zhangsan@example.com>',
    '張三 <zhangsan@example.com>',
    'Alex Zhang <zhangsan@example.com>',
  );
  switch (str(scene).toLowerCase()) {
    case 'wallet_recharge_success':
      return {
        customer_label: customerLabel,
        customer_email: 'zhangsan@example.com',
        recharge_no: 'RC202603230001',
        amount: '100.00',
        currency: 'USD',
        payment_channel: 'epay/alipay',
      };
    case 'order_paid_success':
      return {
        customer_label: customerLabel,
        customer_email: 'zhangsan@example.com',
        order_no: 'DJ202603230001',
        amount: '299.00',
        currency: 'USD',
        payment_channel: 'epay/alipay',
        items_summary: buildNotificationTestOrderItems(normalizedLocale),
        fulfillment_items_summary: buildNotificationTestFulfillmentItems(normalizedLocale),
        delivery_summary: buildDeliverySummary(normalizedLocale, { total: 2, auto: 1, manual: 1, upstream: 0 }),
      };
    case 'manual_fulfillment_pending':
      return {
        customer_label: customerLabel,
        customer_email: 'zhangsan@example.com',
        order_no: 'DJ202603230001',
        order_status: 'paid',
        fulfillment_items_summary: buildNotificationTestFulfillmentItems(normalizedLocale),
        delivery_summary: buildDeliverySummary(normalizedLocale, { total: 2, auto: 1, manual: 1, upstream: 0 }),
      };
    default: {
      const alertLabel = alertTypeLabel(normalizedLocale, 'low_stock_products');
      return {
        alert_type: alertLabel,
        alert_type_label: alertLabel,
        alert_level: 'warning',
        alert_value: '2',
        alert_threshold: '5',
        affected_items_count: '2',
        affected_product_count: '2',
        affected_items_summary: buildNotificationTestInventoryItems(normalizedLocale),
        message: localizedText(
          normalizedLocale,
          '检测到 2 个低库存商品，涉及 2 个具体库存项；本类告警最短 30 分钟发送一次。',
          '偵測到 2 個低庫存商品，涉及 2 個具體庫存項；本類告警最短 30 分鐘發送一次。',
          'Detected 2 low-stock products across 2 inventory items; this alert is sent at most once every 30 minutes.',
        ),
      };
    }
  }
}

// ---------- Channel senders ----------

export { isPlaceholderEmail };

export async function sendNotificationEmail(c: Ctx, target: string, title: string, body: string): Promise<void> {
  const to = str(target);
  if (isPlaceholderEmail(to)) return;
  const smtp = ((await getSetting(c.db, SETTING_KEYS.smtpConfig)) ?? {}) as SmtpConfig;
  const apiKey = String(smtp.resend_api_key || smtp.api_key || c.env.RESEND_API_KEY || '').trim();
  const devMode = String(c.env.MAIL_DEV_MODE || '') === '1' || String(c.env.MAIL_DEV_MODE || '').toLowerCase() === 'true';
  if (!smtp.enabled && !apiKey && !devMode) throw new Error('email service disabled');
  const from = String(smtp.from || c.env.MAIL_FROM || '').trim();
  const smtpReady = Boolean(str(smtp.host) && Number(smtp.port) && str(smtp.from));
  const resendReady = Boolean(apiKey && from);
  if (!smtpReady && !resendReady && !devMode) throw new Error('email service not configured');
  if (!isValidEmailAddress(to)) throw new Error('invalid email');
  const subject = str(title) || 'SMTP 配置测试邮件';
  const text = str(body) || '这是一封来自 Dujiao-Next 的 SMTP 测试邮件，说明当前配置可正常发送。';
  await sendMail(c.env, smtp, { to, subject, text });
}

export async function sendNotificationTelegram(c: Ctx, target: string, title: string, body: string): Promise<void> {
  const auth = (await getSetting(c.db, SETTING_KEYS.telegramAuthConfig)) ?? {};
  let token = str(auth.bot_token);
  if (!token) token = str(c.env.TELEGRAM_BOT_TOKEN);
  if (!token) throw new Error('notification config invalid');
  await sendTelegramWithToken(c, token, {
    chatId: str(target),
    message: composePlainTextMessage(title, body),
    disableWebPagePreview: true,
  });
}

export async function sendFeishuMessage(
  appId: string,
  appSecret: string,
  receiveIdType: string,
  receiveId: string,
  message: string,
): Promise<void> {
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
      content: JSON.stringify({ text: message }),
    }),
  });
  if (!res.ok) throw new Error(`feishu send failed: ${res.status}`);
}

export async function sendNotificationFeishu(
  c: Ctx,
  feishu: NotificationCenterSetting['channels']['feishu'],
  target: string,
  title: string,
  body: string,
): Promise<void> {
  const appId = str(feishu.app_id);
  const appSecret = str(feishu.app_secret);
  const receiveIdType = str(feishu.receive_id_type).toLowerCase();
  const receiveId = str(target);
  const message = str(composePlainTextMessage(title, body));
  if (!appId || !appSecret || !receiveId || !message || !FEISHU_RECEIVE_TYPES.includes(receiveIdType)) {
    throw new Error('notification config invalid');
  }
  await sendFeishuMessage(appId, appSecret, receiveIdType, receiveId, message);
}

// ---------- Logs ----------

interface NotificationLogAttempt {
  eventType: string;
  bizType?: string;
  bizId?: number;
  channel: string;
  recipient: string;
  locale: string;
  title: string;
  body: string;
  error?: unknown;
  isTest?: boolean;
  variables?: Record<string, unknown>;
}

export async function recordNotificationLog(db: Db, attempt: NotificationLogAttempt): Promise<void> {
  const channel = str(attempt.channel).toLowerCase();
  const recipient = str(attempt.recipient);
  if (!channel || !recipient) return;
  const status = attempt.error ? 'failed' : 'success';
  const errorMessage = attempt.error ? str(attempt.error instanceof Error ? attempt.error.message : String(attempt.error)) : '';
  const id = await db.nextId('notification_logs');
  await db.run(
    `INSERT INTO notification_logs (id, event_type, biz_type, biz_id, channel, recipient, locale, title, body, status, error_message, is_test, variables_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      str(attempt.eventType).toLowerCase(),
      str(attempt.bizType).toLowerCase(),
      attempt.bizId ?? 0,
      channel,
      recipient,
      str(attempt.locale),
      str(attempt.title),
      str(attempt.body),
      status,
      errorMessage || null,
      Boolean(attempt.isTest),
      JSON.stringify(attempt.variables ?? {}),
      new Date().toISOString(),
    ],
  );
}

// ---------- Dispatch ----------

export interface NotificationDispatchPayload {
  eventType: string;
  bizType?: string;
  bizId?: number;
  locale?: string;
  force?: boolean;
  data?: Record<string, unknown>;
}

function isNotificationEventSupported(eventType: string): boolean {
  return (NOTIFICATION_EVENT_TYPES as readonly string[]).includes(eventType);
}

function isSceneEnabled(setting: NotificationCenterSetting, eventType: string): boolean {
  switch (eventType) {
    case 'wallet_recharge_success':
      return setting.scenes.wallet_recharge_success;
    case 'order_paid_success':
      return setting.scenes.order_paid_success;
    case 'manual_fulfillment_pending':
      return setting.scenes.manual_fulfillment_pending;
    case 'exception_alert':
    case 'exception_alert_check':
      return setting.scenes.exception_alert;
    default:
      return false;
  }
}

function templateByEvent(setting: NotificationCenterSetting, eventType: string): Record<string, NotificationLocalizedTemplate> {
  switch (eventType) {
    case 'wallet_recharge_success':
      return setting.templates.wallet_recharge_success;
    case 'order_paid_success':
      return setting.templates.order_paid_success;
    case 'manual_fulfillment_pending':
      return setting.templates.manual_fulfillment_pending;
    default:
      return setting.templates.exception_alert;
  }
}

function resolveLocale(locale: unknown, fallback: string): string {
  const value = str(locale);
  return normalizeNotificationLocale(value || fallback);
}

function buildTemplateVariables(payload: NotificationDispatchPayload): Record<string, unknown> {
  const data: Record<string, unknown> = { ...(payload.data ?? {}) };
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  data.event_type = str(payload.eventType).toLowerCase();
  data.biz_type = str(payload.bizType);
  data.biz_id = String(payload.bizId ?? 0);
  data.occurred_at = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return data;
}

async function acquireNotificationDedupe(db: Db, ttlSeconds: number, payload: NotificationDispatchPayload): Promise<boolean> {
  const ttl = ttlSeconds <= 0 ? 300 : ttlSeconds;
  const data = payload.data ?? {};
  const keys = Object.keys(data)
    .filter((key) => key !== 'occurred_at')
    .sort();
  let signature = `${str(payload.eventType).toLowerCase()}|${str(payload.bizType).toLowerCase()}|${payload.bizId ?? 0}|`;
  for (const key of keys) {
    const value = data[key];
    signature += `${key}=${value === undefined || value === null ? '' : String(value).trim()};`;
  }
  const hash = await sha256Hex(signature);
  return acquireRuntimeLock(db, `notification:dedupe:${hash}`, ttl);
}

async function dispatchSingleEvent(c: Ctx, setting: NotificationCenterSetting, payload: NotificationDispatchPayload): Promise<void> {
  if (!payload.force) {
    try {
      const allowed = await acquireNotificationDedupe(c.db, setting.dedupe_ttl_seconds, payload);
      if (!allowed) return;
    } catch (err) {
      console.error('[notification] dedupe failed', err);
    }
  }
  const eventType = str(payload.eventType).toLowerCase();
  const locale = resolveLocale(payload.locale, setting.default_locale);
  const sceneTemplate = templateByEvent(setting, eventType);
  const localized = sceneTemplate[locale] ?? sceneTemplate['zh-CN'];
  const variables = buildTemplateVariables(payload);
  let title = renderNotificationTemplate(localized?.title ?? '', variables);
  let body = renderNotificationTemplate(localized?.body ?? '', variables);
  if (!str(body)) body = title;
  if (!str(title)) title = 'Notification';

  let firstErr: unknown = null;
  const recordFailure = (err: unknown) => {
    if (!firstErr) firstErr = err;
  };

  if (setting.channels.email.enabled && setting.channels.email.recipients.length) {
    for (const recipient of setting.channels.email.recipients) {
      let sendErr: unknown = null;
      try {
        await sendNotificationEmail(c, recipient, title, body);
      } catch (err) {
        sendErr = err;
        recordFailure(err);
      }
      await recordNotificationLog(c.db, {
        eventType,
        bizType: payload.bizType,
        bizId: payload.bizId,
        channel: 'email',
        recipient,
        locale,
        title,
        body,
        error: sendErr ?? undefined,
        variables,
      }).catch((err) => console.error('[notification] log failed', err));
    }
  }
  if (setting.channels.telegram.enabled && setting.channels.telegram.recipients.length) {
    for (const recipient of setting.channels.telegram.recipients) {
      let sendErr: unknown = null;
      try {
        await sendNotificationTelegram(c, recipient, title, body);
      } catch (err) {
        sendErr = err;
        recordFailure(err);
      }
      await recordNotificationLog(c.db, {
        eventType,
        bizType: payload.bizType,
        bizId: payload.bizId,
        channel: 'telegram',
        recipient,
        locale,
        title,
        body,
        error: sendErr ?? undefined,
        variables,
      }).catch((err) => console.error('[notification] log failed', err));
    }
  }
  if (setting.channels.feishu.enabled && setting.channels.feishu.recipients.length) {
    for (const recipient of setting.channels.feishu.recipients) {
      let sendErr: unknown = null;
      try {
        await sendNotificationFeishu(c, setting.channels.feishu, recipient, title, body);
      } catch (err) {
        sendErr = err;
        recordFailure(err);
      }
      await recordNotificationLog(c.db, {
        eventType,
        bizType: payload.bizType,
        bizId: payload.bizId,
        channel: 'feishu',
        recipient,
        locale,
        title,
        body,
        error: sendErr ?? undefined,
        variables,
      }).catch((err) => console.error('[notification] log failed', err));
    }
  }
  if (firstErr) throw firstErr;
}

// ---------- Alert payload builders ----------

const ALERT_TYPE_LABELS: Record<string, { zhCN: string; zhTW: string; enUS: string }> = {
  out_of_stock_products: { zhCN: '售罄商品', zhTW: '售罄商品', enUS: 'Out of Stock' },
  low_stock_products: { zhCN: '低库存商品', zhTW: '低庫存商品', enUS: 'Low Stock' },
  pending_payment_orders: { zhCN: '待支付订单', zhTW: '待支付訂單', enUS: 'Pending Payment' },
  payments_failed: { zhCN: '支付失败', zhTW: '支付失敗', enUS: 'Payment Failed' },
};

function localizedText(locale: string, zhCN: string, zhTW: string, enUS: string): string {
  switch (normalizeNotificationLocale(locale)) {
    case 'zh-TW':
      return zhTW;
    case 'en-US':
      return enUS;
    default:
      return zhCN;
  }
}

function alertTypeLabel(locale: string, alertType: string): string {
  const labels = ALERT_TYPE_LABELS[alertType];
  if (!labels) return alertType;
  return localizedText(locale, labels.zhCN, labels.zhTW, labels.enUS);
}

function normalizeInventoryAlertTypeKey(value: unknown): string {
  const normalized = str(value).toLowerCase();
  if (!normalized) return '';
  for (const alertType of ['out_of_stock_products', 'low_stock_products']) {
    if (normalized === alertType) return alertType;
    for (const locale of LOCALES) {
      if (normalized === alertTypeLabel(locale, alertType).toLowerCase()) return alertType;
    }
  }
  return '';
}

function resolveInventoryAlertTypeKey(data: Record<string, unknown>): string {
  return normalizeInventoryAlertTypeKey(data.alert_type_key) || normalizeInventoryAlertTypeKey(data.alert_type);
}

function resolvePaymentOrderAlertTypeKey(data: Record<string, unknown>): string {
  const candidates = [str(data.alert_type_key).toLowerCase(), str(data.alert_type).toLowerCase()];
  for (const candidate of candidates) {
    if (candidate === 'pending_payment_orders' || candidate === 'payments_failed') return candidate;
  }
  return '';
}

function thresholdValueByAlertType(setting: DashboardAlertSetting, alertType: string): number {
  switch (alertType) {
    case 'out_of_stock_products':
      return setting.outOfStockProductsThreshold;
    case 'low_stock_products':
      return setting.lowStockThreshold;
    case 'pending_payment_orders':
      return setting.pendingPaymentOrdersThreshold;
    case 'payments_failed':
      return setting.paymentsFailedThreshold;
    default:
      return 0;
  }
}

function formatAlertInterval(locale: string, seconds: number): string {
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return localizedText(locale, `${hours} 小时`, `${hours} 小時`, `${hours} hours`);
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return localizedText(locale, `${minutes} 分钟`, `${minutes} 分鐘`, `${minutes} minutes`);
  }
  return localizedText(locale, `${seconds} 秒`, `${seconds} 秒`, `${seconds} seconds`);
}

function resolveNotificationLocalizedJson(value: unknown, locale: string, defaultLocale = 'zh-CN'): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const obj = value as Record<string, unknown>;
  for (const key of [locale, defaultLocale]) {
    const v = obj[key];
    if (v !== undefined && v !== null) {
      const text = str(v);
      if (text && text !== '<nil>') return text;
    }
  }
  for (const v of Object.values(obj)) {
    if (v !== undefined && v !== null) {
      const text = str(v);
      if (text && text !== '<nil>') return text;
    }
  }
  return '';
}

function normalizeFulfillmentType(value: unknown): string {
  const normalized = str(value).toLowerCase();
  if (normalized === 'auto') return 'auto';
  if (normalized === 'upstream') return 'upstream';
  return 'manual';
}

function notificationFulfillmentLabel(locale: string, fulfillmentType: unknown): string {
  switch (normalizeFulfillmentType(fulfillmentType)) {
    case 'auto':
      return localizedText(locale, '自动交付', '自動交付', 'Auto');
    case 'upstream':
      return localizedText(locale, '上游交付', '上游交付', 'Upstream');
    default:
      return localizedText(locale, '人工交付', '人工交付', 'Manual');
  }
}

function buildInventoryAlertSummary(locale: string, rows: InventoryAlertRow[]): string {
  if (!rows.length) return '';
  const sorted = [...rows].sort((a, b) => {
    if (a.productId !== b.productId) return a.productId - b.productId;
    if (a.skuId !== b.skuId) return a.skuId - b.skuId;
    return a.alertType < b.alertType ? -1 : a.alertType > b.alertType ? 1 : 0;
  });
  const lines = sorted.map((row, idx) => {
    let title = resolveNotificationLocalizedJson(row.productTitleJson, locale);
    if (!title) title = localizedText(locale, '未命名商品', '未命名商品', 'Unnamed item');
    let skuText = resolveNotificationLocalizedJson(row.skuSpecValuesJson, locale);
    if (!skuText) {
      const code = str(row.skuCode);
      if (code && code.toUpperCase() !== 'DEFAULT') skuText = code;
    }
    const fulfillmentLabel = notificationFulfillmentLabel(locale, row.fulfillmentType);
    const statusLabel =
      row.alertType === 'out_of_stock_products'
        ? localizedText(locale, '缺货', '缺貨', 'Out of stock')
        : localizedText(locale, '低库存', '低庫存', 'Low stock');
    let line = `${idx + 1}. ${title}`;
    if (skuText) line += ` / ${skuText}`;
    if (fulfillmentLabel) line += ` [${fulfillmentLabel}]`;
    line += localizedText(
      locale,
      ` 剩余 ${row.availableStock}（${statusLabel}）`,
      ` 剩餘 ${row.availableStock}（${statusLabel}）`,
      ` | Remaining ${row.availableStock} (${statusLabel})`,
    );
    return line;
  });
  return lines.join('\n');
}

function buildInventoryAlertMessage(locale: string, alertType: string, productCount: number, itemCount: number, intervalSeconds: number): string {
  const intervalText = formatAlertInterval(locale, intervalSeconds);
  if (alertType === 'out_of_stock_products') {
    return localizedText(
      locale,
      `检测到 ${itemCount} 个 SKU 缺货（涉及 ${productCount} 个商品）；本类告警最短 ${intervalText} 发送一次。`,
      `偵測到 ${itemCount} 個 SKU 缺貨（涉及 ${productCount} 個商品）；本類告警最短 ${intervalText} 發送一次。`,
      `Detected ${itemCount} out-of-stock SKUs across ${productCount} products; this alert is sent at most once every ${intervalText}.`,
    );
  }
  return localizedText(
    locale,
    `检测到 ${itemCount} 个 SKU 低库存（涉及 ${productCount} 个商品）；本类告警最短 ${intervalText} 发送一次。`,
    `偵測到 ${itemCount} 個 SKU 低庫存（涉及 ${productCount} 個商品）；本類告警最短 ${intervalText} 發送一次。`,
    `Detected ${itemCount} low-stock SKUs across ${productCount} products; this alert is sent at most once every ${intervalText}.`,
  );
}

function buildInventoryAlertDispatchPayloads(
  setting: NotificationCenterSetting,
  alertSetting: DashboardAlertSetting,
  payload: NotificationDispatchPayload,
  rows: InventoryAlertRow[],
): NotificationDispatchPayload[] {
  const ignored = new Set(setting.ignored_product_ids.filter((id) => id !== 0));
  const filtered = rows.filter((row) => !ignored.has(row.productId));
  if (!filtered.length) return [];
  const locale = resolveLocale(payload.locale, setting.default_locale);
  const groups: Record<string, InventoryAlertRow[]> = { out_of_stock_products: [], low_stock_products: [] };
  for (const row of filtered) {
    const alertType = str(row.alertType).toLowerCase();
    if (alertType !== 'out_of_stock_products' && alertType !== 'low_stock_products') continue;
    groups[alertType].push(row);
  }
  const result: NotificationDispatchPayload[] = [];
  for (const alertType of ['out_of_stock_products', 'low_stock_products']) {
    const group = groups[alertType];
    if (!group.length) continue;
    const productCount = new Set(group.map((row) => row.productId).filter((id) => id !== 0)).size;
    const threshold = thresholdValueByAlertType(alertSetting, alertType);
    if (alertType === 'out_of_stock_products' && productCount < threshold) continue;
    const data: Record<string, unknown> = { ...(payload.data ?? {}) };
    const label = alertTypeLabel(locale, alertType);
    data.alert_type = label;
    data.alert_type_label = label;
    data.alert_type_key = alertType;
    data.alert_level = alertType === 'out_of_stock_products' ? 'error' : 'warning';
    data.alert_value = String(group.length);
    data.alert_threshold = String(threshold);
    data.affected_items_count = String(group.length);
    data.affected_product_count = String(productCount);
    data.affected_items_summary = buildInventoryAlertSummary(locale, group);
    data.inventory_alert_scope = 'inventory';
    data.message = buildInventoryAlertMessage(locale, alertType, productCount, group.length, setting.inventory_alert_interval_seconds);
    result.push({ ...payload, eventType: 'exception_alert', bizType: 'dashboard_alert', data });
  }
  return result;
}

function buildPaymentOrderAlertMessage(locale: string, alertType: string, value: number, threshold: number, intervalSeconds: number): string {
  const intervalText = formatAlertInterval(locale, intervalSeconds);
  if (alertType === 'pending_payment_orders') {
    return localizedText(
      locale,
      `当前统计周期内待支付订单 ${value} 笔，已达到告警阈值 ${threshold} 笔；本类告警最短 ${intervalText} 发送一次。`,
      `目前統計週期內待支付訂單 ${value} 筆，已達到告警門檻 ${threshold} 筆；本類告警最短 ${intervalText} 發送一次。`,
      `Pending payment orders reached ${value} in the current alert window, meeting the threshold of ${threshold}; this alert is sent at most once every ${intervalText}.`,
    );
  }
  return localizedText(
    locale,
    `当前统计周期内支付失败 ${value} 笔，已达到告警阈值 ${threshold} 笔；本类告警最短 ${intervalText} 发送一次。`,
    `目前統計週期內支付失敗 ${value} 筆，已達到告警門檻 ${threshold} 筆；本類告警最短 ${intervalText} 發送一次。`,
    `Payment failures reached ${value} in the current alert window, meeting the threshold of ${threshold}; this alert is sent at most once every ${intervalText}.`,
  );
}

function buildPaymentOrderAlertDispatchPayloads(
  setting: NotificationCenterSetting,
  alertSetting: DashboardAlertSetting,
  payload: NotificationDispatchPayload,
  counts: { pendingPaymentOrders: number; paymentsFailed: number },
): NotificationDispatchPayload[] {
  const result: NotificationDispatchPayload[] = [];
  const items: Array<{ alertType: string; value: number; threshold: number }> = [
    { alertType: 'pending_payment_orders', value: counts.pendingPaymentOrders, threshold: alertSetting.pendingPaymentOrdersThreshold },
    { alertType: 'payments_failed', value: counts.paymentsFailed, threshold: alertSetting.paymentsFailedThreshold },
  ];
  const locale = resolveLocale(payload.locale, setting.default_locale);
  for (const item of items) {
    if (item.value < item.threshold) continue;
    const data: Record<string, unknown> = { ...(payload.data ?? {}) };
    const label = alertTypeLabel(locale, item.alertType);
    data.alert_type = label;
    data.alert_type_label = label;
    data.alert_type_key = item.alertType;
    data.alert_level = 'warning';
    data.alert_value = String(item.value);
    data.alert_threshold = String(item.threshold);
    data.message = buildPaymentOrderAlertMessage(locale, item.alertType, item.value, item.threshold, setting.payment_order_alert_interval_seconds);
    result.push({ ...payload, eventType: 'exception_alert', bizType: 'dashboard_alert', data });
  }
  return result;
}

async function dispatchExceptionAlertCheck(c: Ctx, setting: NotificationCenterSetting, payload: NotificationDispatchPayload): Promise<void> {
  const alertSetting = await loadDashboardAlertSetting(c.db);
  let firstErr: unknown = null;

  const inventoryAlerts = await getInventoryAlertItems(c.db, alertSetting.lowStockThreshold);
  for (const itemPayload of buildInventoryAlertDispatchPayloads(setting, alertSetting, payload, inventoryAlerts)) {
    const alertType = resolveInventoryAlertTypeKey(itemPayload.data ?? {});
    if (alertType === 'out_of_stock_products' || alertType === 'low_stock_products') {
      try {
        const allowed = await acquireRuntimeLock(
          c.db,
          `notification:inventory_interval:${alertType}`,
          setting.inventory_alert_interval_seconds,
        );
        if (!allowed) continue;
      } catch (err) {
        console.error('[notification] inventory alert interval failed', err);
      }
    }
    try {
      await dispatchSingleEvent(c, setting, itemPayload);
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
  }

  const now = new Date();
  const start = new Date(now.getTime() - setting.payment_order_alert_check_interval_seconds * 1000);
  const counts = await getPaymentOrderAlertCounts(c.db, start, now);
  for (const itemPayload of buildPaymentOrderAlertDispatchPayloads(setting, alertSetting, payload, counts)) {
    const alertType = resolvePaymentOrderAlertTypeKey(itemPayload.data ?? {});
    if (alertType === 'pending_payment_orders' || alertType === 'payments_failed') {
      try {
        const allowed = await acquireRuntimeLock(
          c.db,
          `notification:payment_order_interval:${alertType}`,
          setting.payment_order_alert_interval_seconds,
        );
        if (!allowed) continue;
      } catch (err) {
        console.error('[notification] payment order alert interval failed', err);
      }
    }
    try {
      await dispatchSingleEvent(c, setting, itemPayload);
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
  }
  if (firstErr) throw firstErr;
}

export async function dispatchNotificationEvent(c: Ctx, payload: NotificationDispatchPayload): Promise<void> {
  const eventType = str(payload.eventType).toLowerCase();
  if (!isNotificationEventSupported(eventType)) throw new Error('notification event invalid');
  const setting = await loadNotificationCenterSetting(c.db);
  if (!isSceneEnabled(setting, eventType)) return;
  if (eventType === 'exception_alert_check') {
    await dispatchExceptionAlertCheck(c, setting, payload);
    return;
  }
  await dispatchSingleEvent(c, setting, payload);
}

export interface EnqueueNotificationInput {
  eventType: string;
  bizType?: string;
  bizId?: number;
  locale?: string;
  force?: boolean;
  data?: Record<string, unknown>;
}

export async function enqueueNotificationEvent(c: Ctx | undefined, input: EnqueueNotificationInput): Promise<void> {
  if (!c) return;
  try {
    await dispatchNotificationEvent(c, input);
  } catch (err) {
    console.error('[notification] dispatch failed', input.eventType, err);
  }
}

// ---------- Business payload builders ----------

export interface NotificationOrderItem {
  title_json?: Record<string, unknown> | null;
  sku_snapshot_json?: Record<string, unknown> | null;
  fulfillment_type?: string | null;
  quantity?: number | null;
}

export interface NotificationOrderLike {
  id: number;
  order_no: string;
  user_id: number;
  guest_email?: string | null;
  status: string;
  currency: string;
  total_amount: string;
  wallet_paid_amount?: string | null;
  items?: NotificationOrderItem[];
  children?: Array<{ items?: NotificationOrderItem[] }>;
}

export interface NotificationPaymentLike {
  id?: number;
  provider_type?: string | null;
  channel_type?: string | null;
  provider_payload?: unknown;
}

export interface NotificationRechargeLike {
  id: number;
  recharge_no: string;
  user_id: number;
  amount: string;
  currency: string;
  provider_type?: string | null;
  channel_type?: string | null;
}

interface OrderItemCounts {
  total: number;
  auto: number;
  manual: number;
  upstream: number;
}

function buildNotificationSkuSummary(snapshot: Record<string, unknown> | null | undefined, locale: string): string {
  if (!snapshot || typeof snapshot !== 'object' || !Object.keys(snapshot).length) return '';
  const specText = resolveNotificationLocalizedJson(snapshot.spec_values, locale);
  if (specText) return specText;
  const code = str(snapshot.sku_code);
  if (!code || code === '<nil>') return '';
  return code;
}

export function buildOrderItemSummaries(
  items: NotificationOrderItem[],
  locale: string,
): { itemsSummary: string; fulfillmentItemsSummary: string; counts: OrderItemCounts } {
  const counts: OrderItemCounts = { total: items.length, auto: 0, manual: 0, upstream: 0 };
  if (!items.length) {
    const empty = localizedText(locale, '暂无商品明细', '暫無商品明細', 'No item details');
    return { itemsSummary: empty, fulfillmentItemsSummary: empty, counts };
  }
  const allLines: string[] = [];
  const fulfillmentLines: string[] = [];
  items.forEach((item, idx) => {
    let title = resolveNotificationLocalizedJson(item.title_json, locale);
    if (!title) title = localizedText(locale, '未命名商品', '未命名商品', 'Unnamed item');
    const skuText = buildNotificationSkuSummary(item.sku_snapshot_json, locale);
    const fulfillmentLabel = notificationFulfillmentLabel(locale, item.fulfillment_type);
    let line = `${idx + 1}. ${title}`;
    if (skuText) line += ` / ${skuText}`;
    line += ` x${Number(item.quantity ?? 0) || 0}`;
    if (fulfillmentLabel) line += ` [${fulfillmentLabel}]`;
    allLines.push(line);
    switch (normalizeFulfillmentType(item.fulfillment_type)) {
      case 'auto':
        counts.auto++;
        break;
      case 'upstream':
        counts.upstream++;
        fulfillmentLines.push(line);
        break;
      default:
        counts.manual++;
        fulfillmentLines.push(line);
        break;
    }
  });
  if (!fulfillmentLines.length) {
    fulfillmentLines.push(localizedText(locale, '无需人工跟进', '無需人工跟進', 'No manual follow-up required'));
  }
  return { itemsSummary: allLines.join('\n'), fulfillmentItemsSummary: fulfillmentLines.join('\n'), counts };
}

export function buildDeliverySummary(locale: string, counts: OrderItemCounts): string {
  return localizedText(
    locale,
    `共${counts.total}项，自动交付${counts.auto}项，人工交付${counts.manual}项，上游交付${counts.upstream}项`,
    `共${counts.total}項，自動交付${counts.auto}項，人工交付${counts.manual}項，上游交付${counts.upstream}項`,
    `Total ${counts.total} items, auto ${counts.auto}, manual ${counts.manual}, upstream ${counts.upstream}`,
  );
}

async function resolveUserNotificationIdentity(db: Db, userId: number): Promise<{ email: string; label: string }> {
  if (!userId) return { email: '', label: '' };
  const user = await db.get<Record<string, unknown>>('SELECT email, display_name FROM users WHERE id = ? AND deleted_at IS NULL', [userId]);
  if (!user) return { email: '', label: '' };
  const email = str(user.email);
  const displayName = str(user.display_name);
  if (displayName && email) return { email, label: `${displayName} <${email}>` };
  if (email) return { email, label: email };
  if (displayName) return { email: '', label: displayName };
  return { email: '', label: `user#${userId}` };
}

async function resolveNotificationCustomer(db: Db, order: NotificationOrderLike): Promise<{ email: string; label: string; type: string }> {
  if (!order.user_id) {
    const guestEmail = str(order.guest_email);
    return { email: guestEmail, label: guestEmail, type: 'guest' };
  }
  const identity = await resolveUserNotificationIdentity(db, order.user_id);
  let email = identity.email;
  let label = identity.label;
  if (!email) email = str(order.guest_email);
  if (!label) label = email;
  if (!label) label = `user#${order.user_id}`;
  return { email, label, type: 'registered' };
}

function notificationPaymentChannel(order: NotificationOrderLike, payment: NotificationPaymentLike | null): { providerType: string; channelType: string; paymentChannel: string } {
  let providerType = '';
  let channelType = '';
  if (payment) {
    providerType = str(payment.provider_type);
    channelType = str(payment.channel_type);
    const payload = isObj(payment.provider_payload) ? payment.provider_payload : {};
    const displayChannelType = str(payload.display_channel_type);
    if (displayChannelType) channelType = displayChannelType;
  }
  if (!providerType && order.wallet_paid_amount && Number(order.wallet_paid_amount) > 0) {
    providerType = 'wallet';
    channelType = 'balance';
  }
  let paymentChannel = providerType;
  if (paymentChannel && channelType) paymentChannel += `/${channelType}`;
  else if (!paymentChannel) paymentChannel = channelType;
  return { providerType, channelType, paymentChannel };
}

function collectNotificationOrderItems(order: NotificationOrderLike): NotificationOrderItem[] {
  if (order.items && order.items.length) return order.items;
  const items: NotificationOrderItem[] = [];
  for (const child of order.children ?? []) {
    for (const item of child.items ?? []) items.push(item);
  }
  return items;
}

export async function buildOrderNotificationPayload(
  db: Db,
  order: NotificationOrderLike,
  payment: NotificationPaymentLike | null,
): Promise<Record<string, unknown>> {
  const setting = await loadNotificationCenterSetting(db);
  const locale = setting.default_locale;
  const customer = await resolveNotificationCustomer(db, order);
  const items = collectNotificationOrderItems(order);
  const { itemsSummary, fulfillmentItemsSummary, counts } = buildOrderItemSummaries(items, locale);
  const { providerType, channelType, paymentChannel } = notificationPaymentChannel(order, payment);
  const payload: Record<string, unknown> = {
    order_id: String(order.id),
    order_no: str(order.order_no),
    user_id: String(order.user_id),
    guest_email: str(order.guest_email),
    amount: str(order.total_amount),
    currency: str(order.currency).toUpperCase(),
    order_status: str(order.status),
    customer_email: customer.email,
    customer_label: customer.label,
    customer_type: customer.type,
    items_summary: itemsSummary,
    fulfillment_items_summary: fulfillmentItemsSummary,
    delivery_summary: buildDeliverySummary(locale, counts),
    item_count: String(counts.total),
    auto_item_count: String(counts.auto),
    manual_item_count: String(counts.manual),
    upstream_item_count: String(counts.upstream),
    payment_channel: paymentChannel,
  };
  if (payment && payment.id) payload.payment_id = String(payment.id);
  if (providerType) payload.provider_type = providerType;
  if (channelType) payload.channel_type = channelType;
  return payload;
}

export async function buildWalletRechargeNotificationPayload(
  db: Db,
  recharge: NotificationRechargeLike,
  payment: NotificationPaymentLike | null,
): Promise<Record<string, unknown>> {
  const identity = await resolveUserNotificationIdentity(db, recharge.user_id);
  const providerType = str(recharge.provider_type);
  const channelType = str(recharge.channel_type);
  let paymentChannel = providerType;
  if (paymentChannel && channelType) paymentChannel += `/${channelType}`;
  else if (!paymentChannel) paymentChannel = channelType;
  const payload: Record<string, unknown> = {
    user_id: String(recharge.user_id),
    recharge_id: String(recharge.id),
    recharge_no: str(recharge.recharge_no),
    amount: str(recharge.amount),
    currency: str(recharge.currency).toUpperCase(),
    provider_type: providerType,
    channel_type: channelType,
    payment_channel: paymentChannel,
    customer_email: identity.email,
    customer_label: identity.label,
  };
  if (payment && payment.id) payload.payment_id = String(payment.id);
  return payload;
}

export async function buildManualFulfillmentNotificationPayload(
  db: Db,
  order: NotificationOrderLike,
  parent: NotificationOrderLike | null,
): Promise<Record<string, unknown>> {
  const payload = await buildOrderNotificationPayload(db, order, null);
  if (parent) {
    payload.parent_order_id = String(parent.id);
    payload.parent_order_no = str(parent.order_no);
  }
  return payload;
}

export function hasManualFulfillmentItems(order: { items?: NotificationOrderItem[] } | null | undefined): boolean {
  if (!order || !order.items) return false;
  return order.items.some((item) => normalizeFulfillmentType(item.fulfillment_type) === 'manual');
}

export function notificationOrderItemsFromRows(rows: Record<string, unknown>[]): NotificationOrderItem[] {
  return rows.map((row) => ({
    title_json: rowJson<Record<string, unknown>>(row.title_json, {}),
    sku_snapshot_json: rowJson<Record<string, unknown>>(row.sku_snapshot_json, {}),
    fulfillment_type: rowString(row.fulfillment_type),
    quantity: rowInt(row.quantity),
  }));
}
