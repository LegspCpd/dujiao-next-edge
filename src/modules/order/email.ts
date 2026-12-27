import { rowInt, rowIntOrNull, rowString, type Db } from '../../core/db';
import { badRequest, type Ctx } from '../../core/http';
import { normalizeLocale, t, type Locale } from '../../core/i18n';
import { isPlaceholderEmail, sendMail, type SmtpConfig } from '../../core/mailer';
import { formatMoney, parseMoney } from '../../core/money';
import { getSetting, getSiteConfig, parseBool, SETTING_KEYS, type SettingMap } from '../../core/settings';
import { normalizeHost } from '../reseller/common';
import { getSiteConfigByResellerID } from '../reseller/management';
import { getOrderById, ORDER_STATUS, type OrderEntity } from './service';

export const ORDER_EMAIL_SCENES = ['default', 'paid', 'delivered', 'delivered_with_content', 'refunded', 'partially_refunded'] as const;
export type OrderEmailSceneKey = (typeof ORDER_EMAIL_SCENES)[number];
const LOCALES: Locale[] = ['zh-CN', 'zh-TW', 'en-US'];
const PAYLOAD_MAX_EMAIL_LINES = 20;

export interface OrderEmailLocalizedTemplate {
  subject: string;
  body: string;
}

export type OrderEmailSceneTemplate = Record<Locale, OrderEmailLocalizedTemplate>;

export interface OrderEmailTemplateSetting {
  templates: Record<OrderEmailSceneKey, OrderEmailSceneTemplate>;
  guest_tip: Record<Locale, string>;
  fulfillment_attachment_tip: Record<Locale, string>;
}

export interface OrderEmailTemplateSettingPatch {
  templates?: Partial<Record<OrderEmailSceneKey, Partial<Record<Locale, { subject?: string; body?: string }>>>>;
  guest_tip?: Partial<Record<Locale, string>>;
  fulfillment_attachment_tip?: Partial<Record<Locale, string>>;
}

export interface OrderEmailBrand {
  siteName: string;
  siteUrl: string;
  fromName: string;
  replyTo: string;
}

export interface OrderStatusEmailInput {
  orderNo: string;
  status: string;
  amount: string;
  refundAmount: string;
  refundReason: string;
  currency: string;
  siteName: string;
  siteUrl: string;
  isGuest: boolean;
  fulfillmentInfo: string;
  instructions: string;
  attachmentName: string;
  attachmentContent: string;
  mailBrand?: OrderEmailBrand;
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readStr(src: Record<string, any>, key: string, fallback: string): string {
  const value = src[key];
  return typeof value === 'string' ? value : fallback;
}

function trimStr(v: unknown): string {
  return String(v ?? '').trim();
}

export function defaultOrderEmailTemplateSetting(): OrderEmailTemplateSetting {
  const scene = (
    zhSubject: string,
    zhBody: string,
    twSubject: string,
    twBody: string,
    enSubject: string,
    enBody: string,
  ): OrderEmailSceneTemplate => ({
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

function normalizeSceneTemplate(scene: OrderEmailSceneTemplate): OrderEmailSceneTemplate {
  const out = {} as OrderEmailSceneTemplate;
  for (const lang of LOCALES) {
    out[lang] = {
      subject: trimStr(scene[lang]?.subject),
      body: trimStr(scene[lang]?.body),
    };
  }
  return out;
}

export function normalizeOrderEmailTemplateSetting(raw: unknown): OrderEmailTemplateSetting {
  const fallback = defaultOrderEmailTemplateSetting();
  const src = isObj(raw) ? raw : {};
  const next: OrderEmailTemplateSetting = {
    templates: { ...fallback.templates },
    guest_tip: { ...fallback.guest_tip },
    fulfillment_attachment_tip: { ...fallback.fulfillment_attachment_tip },
  };
  if (isObj(src.templates)) {
    for (const sceneKey of ORDER_EMAIL_SCENES) {
      const sceneRaw = src.templates[sceneKey];
      if (!isObj(sceneRaw)) continue;
      const scene = { ...next.templates[sceneKey] };
      for (const lang of LOCALES) {
        const langRaw = sceneRaw[lang];
        if (!isObj(langRaw)) continue;
        scene[lang] = {
          subject: readStr(langRaw, 'subject', scene[lang].subject),
          body: readStr(langRaw, 'body', scene[lang].body),
        };
      }
      next.templates[sceneKey] = scene;
    }
  }
  if (isObj(src.guest_tip)) {
    for (const lang of LOCALES) {
      next.guest_tip[lang] = readStr(src.guest_tip, lang, next.guest_tip[lang]);
    }
  }
  if (isObj(src.fulfillment_attachment_tip)) {
    for (const lang of LOCALES) {
      next.fulfillment_attachment_tip[lang] = readStr(src.fulfillment_attachment_tip, lang, next.fulfillment_attachment_tip[lang]);
    }
  }
  for (const sceneKey of ORDER_EMAIL_SCENES) {
    next.templates[sceneKey] = normalizeSceneTemplate(next.templates[sceneKey]);
  }
  for (const lang of LOCALES) {
    next.guest_tip[lang] = trimStr(next.guest_tip[lang]);
    next.fulfillment_attachment_tip[lang] = trimStr(next.fulfillment_attachment_tip[lang]);
  }
  return next;
}

export function validateOrderEmailTemplateSetting(setting: OrderEmailTemplateSetting): boolean {
  for (const sceneKey of ORDER_EMAIL_SCENES) {
    const scene = setting.templates[sceneKey];
    for (const lang of LOCALES) {
      const lt = scene?.[lang];
      if (!lt || !lt.subject || !lt.body) return false;
    }
  }
  return true;
}

export function applyOrderEmailTemplateSettingPatch(
  current: OrderEmailTemplateSetting,
  patch: unknown,
): OrderEmailTemplateSetting {
  const next: OrderEmailTemplateSetting = {
    templates: { ...current.templates },
    guest_tip: { ...current.guest_tip },
    fulfillment_attachment_tip: { ...current.fulfillment_attachment_tip },
  };
  for (const sceneKey of ORDER_EMAIL_SCENES) {
    next.templates[sceneKey] = { ...current.templates[sceneKey] };
    for (const lang of LOCALES) {
      next.templates[sceneKey][lang] = { ...current.templates[sceneKey][lang] };
    }
  }
  if (patch !== undefined && patch !== null && !isObj(patch)) throw badRequest('error.bad_request');
  const p = isObj(patch) ? patch : {};
  if (p.templates !== undefined && p.templates !== null) {
    if (!isObj(p.templates)) throw badRequest('error.bad_request');
    for (const sceneKey of ORDER_EMAIL_SCENES) {
      const scenePatch = p.templates[sceneKey];
      if (scenePatch === undefined || scenePatch === null) continue;
      if (!isObj(scenePatch)) throw badRequest('error.bad_request');
      for (const lang of LOCALES) {
        const langPatch = scenePatch[lang];
        if (langPatch === undefined || langPatch === null) continue;
        if (!isObj(langPatch)) throw badRequest('error.bad_request');
        if (langPatch.subject !== undefined && langPatch.subject !== null) {
          if (typeof langPatch.subject !== 'string') throw badRequest('error.bad_request');
          next.templates[sceneKey][lang].subject = trimStr(langPatch.subject);
        }
        if (langPatch.body !== undefined && langPatch.body !== null) {
          if (typeof langPatch.body !== 'string') throw badRequest('error.bad_request');
          next.templates[sceneKey][lang].body = trimStr(langPatch.body);
        }
      }
    }
  }
  if (p.guest_tip !== undefined && p.guest_tip !== null) {
    if (!isObj(p.guest_tip)) throw badRequest('error.bad_request');
    for (const lang of LOCALES) {
      const v = p.guest_tip[lang];
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string') throw badRequest('error.bad_request');
      next.guest_tip[lang] = trimStr(v);
    }
  }
  if (p.fulfillment_attachment_tip !== undefined && p.fulfillment_attachment_tip !== null) {
    if (!isObj(p.fulfillment_attachment_tip)) throw badRequest('error.bad_request');
    for (const lang of LOCALES) {
      const v = p.fulfillment_attachment_tip[lang];
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string') throw badRequest('error.bad_request');
      next.fulfillment_attachment_tip[lang] = trimStr(v);
    }
  }
  return normalizeOrderEmailTemplateSetting(next);
}

export function resolveOrderEmailLocaleTemplate(scene: OrderEmailSceneTemplate, locale: string): OrderEmailLocalizedTemplate {
  const loc = normalizeLocale(locale);
  if (loc === 'zh-TW') return scene['zh-TW'];
  if (loc === 'en-US') return scene['en-US'];
  return scene['zh-CN'];
}

export function resolveOrderEmailFulfillmentAttachmentTip(tip: Record<Locale, string>, locale: string): string {
  const loc = normalizeLocale(locale);
  if (loc === 'zh-TW') return tip['zh-TW'];
  if (loc === 'en-US') return tip['en-US'];
  return tip['zh-CN'];
}

export function resolveOrderEmailGuestTip(tip: Record<Locale, string>, locale: string): string {
  const loc = normalizeLocale(locale);
  if (loc === 'zh-TW') return tip['zh-TW'];
  if (loc === 'en-US') return tip['en-US'];
  return tip['zh-CN'];
}

const TEMPLATE_VAR_PATTERN = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export function renderOrderEmailTemplate(tmpl: string, variables: Record<string, string>): string {
  const source = trimStr(tmpl);
  if (!source) return '';
  return source.replace(TEMPLATE_VAR_PATTERN, (_matched, rawKey: string) => {
    const key = rawKey.trim();
    if (!Object.prototype.hasOwnProperty.call(variables, key)) return '';
    return trimStr(variables[key]);
  });
}

function orderStatusLabel(locale: Locale, status: string): string {
  const statusKey = 'order.status.' + status.toLowerCase().trim();
  const label = t(locale, statusKey);
  return label === statusKey ? status : label;
}

function appendFulfillmentAttachmentTip(locale: Locale, input: OrderStatusEmailInput, body: string): string {
  if (!input.attachmentName) return body;
  const tipKey = 'email.order_status.fulfillment_attachment_tip';
  const tip = t(locale, tipKey);
  if (tip === tipKey) return body;
  return body + '\n\n' + tip;
}

function appendGuestTip(locale: Locale, input: OrderStatusEmailInput, body: string): string {
  if (!input.isGuest) return body;
  const tipKey = 'email.order_status.guest_tip';
  const tip = t(locale, tipKey);
  if (tip === tipKey) return body;
  return body + '\n\n' + tip;
}

export function buildOrderStatusContent(input: OrderStatusEmailInput, localeRaw: string): { subject: string; body: string } {
  const locale = normalizeLocale(localeRaw);
  const status = input.status.toLowerCase().trim();
  const statusLabel = orderStatusLabel(locale, status);
  const amount = input.amount;
  const refundAmount = input.refundAmount;
  const refundReason = trimStr(input.refundReason);
  const currency = trimStr(input.currency);
  const siteName = trimStr(input.siteName);
  const siteUrl = trimStr(input.siteUrl);
  const subject = t(locale, 'email.order_status.subject', [statusLabel]);
  const payload = trimStr(input.fulfillmentInfo);
  let body: string;
  switch (status) {
    case ORDER_STATUS.delivered:
    case ORDER_STATUS.completed:
      if (payload) {
        body = t(locale, 'email.order_status.body_delivered', [
          input.orderNo,
          statusLabel,
          amount,
          currency,
          payload,
          siteName,
          siteUrl,
        ]);
      } else {
        body = t(locale, 'email.order_status.body_delivered_simple', [
          input.orderNo,
          statusLabel,
          amount,
          currency,
          siteName,
          siteUrl,
        ]);
      }
      break;
    case ORDER_STATUS.paid:
      body = t(locale, 'email.order_status.body_paid', [input.orderNo, statusLabel, amount, currency, siteName, siteUrl]);
      break;
    case ORDER_STATUS.refunded:
      body = t(locale, 'email.order_status.body_refunded', [
        input.orderNo,
        statusLabel,
        refundAmount,
        currency,
        refundReason,
        siteName,
        siteUrl,
      ]);
      break;
    case ORDER_STATUS.partiallyRefunded:
      body = t(locale, 'email.order_status.body_partially_refunded', [
        input.orderNo,
        statusLabel,
        refundAmount,
        currency,
        refundReason,
        siteName,
        siteUrl,
      ]);
      break;
    default:
      body = t(locale, 'email.order_status.body', [input.orderNo, statusLabel, amount, currency, siteName, siteUrl]);
      break;
  }
  return {
    subject,
    body: appendGuestTip(locale, input, appendFulfillmentAttachmentTip(locale, input, body)),
  };
}

export function buildOrderStatusContentFromTemplate(
  input: OrderStatusEmailInput,
  localeRaw: string,
  tmplSetting: OrderEmailTemplateSetting,
): { subject: string; body: string } {
  const locale = normalizeLocale(localeRaw);
  const status = input.status.toLowerCase().trim();
  let scene: OrderEmailSceneTemplate;
  switch (status) {
    case ORDER_STATUS.paid:
      scene = tmplSetting.templates.paid;
      break;
    case ORDER_STATUS.delivered:
    case ORDER_STATUS.completed:
      scene = trimStr(input.fulfillmentInfo) ? tmplSetting.templates.delivered_with_content : tmplSetting.templates.delivered;
      break;
    case ORDER_STATUS.refunded:
      scene = tmplSetting.templates.refunded;
      break;
    case ORDER_STATUS.partiallyRefunded:
      scene = tmplSetting.templates.partially_refunded;
      break;
    default:
      scene = tmplSetting.templates.default;
      break;
  }
  const localeTmpl = resolveOrderEmailLocaleTemplate(scene, locale);
  const statusLabel = orderStatusLabel(locale, status);
  const variables: Record<string, string> = {
    order_no: input.orderNo,
    status: statusLabel,
    amount: input.amount,
    refund_amount: '',
    refund_reason: '',
    currency: trimStr(input.currency),
    site_name: trimStr(input.siteName),
    site_url: trimStr(input.siteUrl),
    fulfillment_info: trimStr(input.fulfillmentInfo),
    instructions: trimStr(input.instructions),
  };
  if (status === ORDER_STATUS.refunded || status === ORDER_STATUS.partiallyRefunded) {
    variables.refund_amount = input.refundAmount;
    variables.refund_reason = trimStr(input.refundReason);
  }
  const subject = renderOrderEmailTemplate(localeTmpl.subject, variables);
  let body = renderOrderEmailTemplate(localeTmpl.body, variables);
  if (trimStr(input.instructions) && !localeTmpl.body.includes('{{instructions}}')) {
    body = body.replace(/\n+$/, '') + '\n\n' + trimStr(input.instructions);
  }
  if (input.attachmentName) {
    const tip = trimStr(resolveOrderEmailFulfillmentAttachmentTip(tmplSetting.fulfillment_attachment_tip, locale));
    if (tip) body = body + '\n\n' + tip;
  }
  if (input.isGuest) {
    const tip = trimStr(resolveOrderEmailGuestTip(tmplSetting.guest_tip, locale));
    if (tip) body = body + '\n\n' + tip;
  }
  return { subject, body };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] || ch);
}

export async function sendOrderStatusEmail(
  env: Record<string, unknown>,
  smtp: SmtpConfig,
  toEmail: string,
  input: OrderStatusEmailInput,
  locale: string,
  tmplSetting: OrderEmailTemplateSetting | null,
): Promise<void> {
  if (isPlaceholderEmail(toEmail)) return;
  const { subject, body } = tmplSetting
    ? buildOrderStatusContentFromTemplate(input, locale, tmplSetting)
    : buildOrderStatusContent(input, locale);
  const attachments =
    input.attachmentName && input.attachmentContent
      ? [{ filename: input.attachmentName, content: input.attachmentContent }]
      : undefined;
  await sendMail(env as any, smtp, {
    to: toEmail,
    subject,
    html: `<p>${escapeHtml(body).replace(/\n/g, '<br>')}</p>`,
    text: body,
    attachments,
    fromName: input.mailBrand?.fromName || undefined,
    replyTo: input.mailBrand?.replyTo || undefined,
  });
}

function normalizeReplyTo(raw: string): string {
  const trimmed = trimStr(raw);
  if (!trimmed) return '';
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(trimmed);
  const candidate = angle ? angle[1] : trimmed;
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(candidate) ? candidate : '';
}

export async function resolveOrderEmailBrand(db: Db, order: Pick<OrderEntity, 'reseller_id' | 'reseller_domain'> | null): Promise<OrderEmailBrand> {
  if (order && order.reseller_id !== null && order.reseller_id !== undefined) {
    const host = normalizeHost(order.reseller_domain || '');
    const brand: OrderEmailBrand = {
      siteName: host,
      siteUrl: host ? `https://${host}` : '',
      fromName: host,
      replyTo: '',
    };
    if (order.reseller_id > 0) {
      const cfg = await getSiteConfigByResellerID(db, order.reseller_id);
      if (cfg) {
        const siteName = trimStr(cfg.site_name);
        if (siteName) {
          brand.siteName = siteName;
          brand.fromName = siteName;
        }
        const support = cfg.support_json ?? {};
        if (typeof support.email === 'string') brand.replyTo = normalizeReplyTo(support.email);
      }
    }
    return brand;
  }
  const site = await getSiteConfig(db);
  return {
    siteName: trimStr(site.brand?.site_name),
    siteUrl: trimStr(site.brand?.site_url).replace(/\/+$/, ''),
    fromName: '',
    replyTo: '',
  };
}

export interface OrderStatusEmailRefundDetails {
  amount: string;
  reason: string;
}

export async function resolveOrderStatusEmailRefundDetails(
  db: Db,
  order: Pick<OrderEntity, 'id' | 'refunded_amount'>,
  refundRecordId: number,
): Promise<OrderStatusEmailRefundDetails> {
  const fallback: OrderStatusEmailRefundDetails = { amount: order.refunded_amount, reason: '' };
  if (!refundRecordId) return fallback;
  const record = await db.get<Record<string, unknown>>(
    'SELECT * FROM order_refund_records WHERE id = ? AND deleted_at IS NULL',
    [refundRecordId],
  );
  if (!record) return fallback;
  const details = { amount: formatMoney(parseMoney(record.amount)), reason: trimStr(record.remark) };
  if (rowInt(record.order_id) === order.id) return details;
  const recordOrder = await db.get<Record<string, unknown>>(
    'SELECT id, parent_id FROM orders WHERE id = ? AND deleted_at IS NULL',
    [rowInt(record.order_id)],
  );
  if (recordOrder && rowIntOrNull(recordOrder.parent_id) === order.id) return details;
  return fallback;
}

function stripHtmlToPlainText(raw: string): string {
  let s = trimStr(raw);
  if (!s) return '';
  s = s
    .replace(/<br>/g, '\n')
    .replace(/<br\/>/g, '\n')
    .replace(/<br \/>/g, '\n')
    .replace(/<\/p>/g, '\n\n')
    .replace(/<\/div>/g, '\n')
    .replace(/<\/li>/g, '\n')
    .replace(/<li>/g, '• ');
  let out = '';
  let inTag = false;
  for (const ch of s) {
    if (ch === '<') inTag = true;
    else if (ch === '>') inTag = false;
    else if (!inTag) out += ch;
  }
  out = out
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  const lines = out.split('\n');
  const cleaned: string[] = [];
  let prevBlank = false;
  for (const line of lines) {
    const trimmed = line.replace(/[ \t]+$/, '');
    if (trimmed === '') {
      if (prevBlank) continue;
      prevBlank = true;
    } else {
      prevBlank = false;
    }
    cleaned.push(trimmed);
  }
  return cleaned.join('\n').trim();
}

function localizedInstructionsText(raw: Record<string, unknown> | null | undefined, locale: string): string {
  if (!raw || typeof raw !== 'object') return '';
  const candidates = [trimStr(locale), 'zh-CN', 'en-US', 'zh-TW'];
  for (const key of candidates) {
    if (!key) continue;
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export function buildOrderInstructionsEmailText(order: OrderEntity, locale: string): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  const add = (raw: Record<string, unknown> | null | undefined) => {
    const text = localizedInstructionsText(raw, locale);
    if (!text) return;
    const plain = stripHtmlToPlainText(text);
    if (!plain || seen.has(plain)) return;
    seen.add(plain);
    parts.push(plain);
  };
  for (const item of order.items) add(item.instructions_json);
  for (const child of order.children) {
    for (const item of child.items) add(item.instructions_json);
  }
  return parts.join('\n\n');
}

export function buildOrderFulfillmentEmailPayload(order: OrderEntity): string {
  if (order.fulfillment) {
    const payload = trimStr(order.fulfillment.payload);
    if (payload) return payload;
  }
  if (!order.children.length) return '';
  const parts: string[] = [];
  for (const child of order.children) {
    if (!child.fulfillment) continue;
    const content = trimStr(child.fulfillment.payload);
    if (!content) continue;
    parts.push(`[${trimStr(child.order_no)}]\n${content}`);
  }
  return parts.join('\n\n');
}

export function shouldAttachFulfillmentPayload(payload: string): boolean {
  if (!payload) return false;
  return payload.split('\n').length > PAYLOAD_MAX_EMAIL_LINES;
}

function loadSmtpSetting(db: Db): Promise<SettingMap> {
  return getSetting(db, SETTING_KEYS.smtpConfig).then((v) => v ?? {});
}

function smtpOrderNotificationEnabled(smtp: SettingMap): boolean {
  if (!parseBool(smtp.enabled, false)) return false;
  if (smtp.order_notification_enabled === undefined) return true;
  return parseBool(smtp.order_notification_enabled, true);
}

async function loadOrderEmailTemplateSetting(db: Db): Promise<OrderEmailTemplateSetting> {
  const stored = await getSetting(db, SETTING_KEYS.orderEmailTemplateConfig);
  return normalizeOrderEmailTemplateSetting(stored ?? {});
}

export async function sendOrderStatusEmailForOrder(
  c: Ctx,
  orderId: number,
  statusRaw: string,
  refundRecordId = 0,
): Promise<void> {
  if (!orderId) return;
  try {
    const smtp = await loadSmtpSetting(c.db);
    if (!smtpOrderNotificationEnabled(smtp)) return;
    const order = await getOrderById(c.db, orderId);
    if (!order) return;
    let status = trimStr(statusRaw) || trimStr(order.status);
    if (status === ORDER_STATUS.canceled) return;
    let receiverEmail = '';
    let locale = '';
    if (order.user_id > 0) {
      const user = await c.db.get<Record<string, unknown>>(
        'SELECT email, locale FROM users WHERE id = ? AND deleted_at IS NULL',
        [order.user_id],
      );
      if (user) {
        receiverEmail = trimStr(user.email);
        locale = trimStr(user.locale);
      }
    } else {
      receiverEmail = trimStr(order.guest_email);
      locale = trimStr(order.guest_locale);
    }
    if (!receiverEmail || isPlaceholderEmail(receiverEmail)) return;
    const tmplSetting = await loadOrderEmailTemplateSetting(c.db);
    const payloadText = buildOrderFulfillmentEmailPayload(order);
    const brand = await resolveOrderEmailBrand(c.db, order);
    const refundDetails = await resolveOrderStatusEmailRefundDetails(c.db, order, refundRecordId);
    const input: OrderStatusEmailInput = {
      orderNo: order.order_no,
      status,
      amount: formatMoney(parseMoney(order.total_amount)),
      refundAmount: formatMoney(parseMoney(refundDetails.amount)),
      refundReason: refundDetails.reason,
      currency: order.currency,
      siteName: brand.siteName,
      siteUrl: brand.siteUrl,
      isGuest: order.user_id === 0,
      fulfillmentInfo: '',
      instructions: '',
      attachmentName: '',
      attachmentContent: '',
      mailBrand: brand,
    };
    if (shouldAttachFulfillmentPayload(payloadText)) {
      input.attachmentName = `order_${order.order_no}_delivery.txt`;
      input.attachmentContent = payloadText;
    } else {
      input.fulfillmentInfo = payloadText;
    }
    if (status === ORDER_STATUS.delivered || status === ORDER_STATUS.completed) {
      input.instructions = buildOrderInstructionsEmailText(order, locale);
    }
    await sendOrderStatusEmail(c.env, smtp as SmtpConfig, receiverEmail, input, locale, tmplSetting);
  } catch (err) {
    console.warn('[order-email] send status email failed', orderId, statusRaw, err);
  }
}

export async function sendWalletRechargeRefundEmail(
  c: Ctx,
  rechargeId: number,
  refundId: number,
  statusRaw: string,
): Promise<void> {
  const status = trimStr(statusRaw);
  if (!rechargeId || !refundId || (status !== 'refunded' && status !== 'partially_refunded')) return;
  try {
    const smtp = await loadSmtpSetting(c.db);
    if (!smtpOrderNotificationEnabled(smtp)) return;
    const recharge = await c.db.get<Record<string, unknown>>(
      'SELECT * FROM wallet_recharge_orders WHERE id = ? AND deleted_at IS NULL',
      [rechargeId],
    );
    if (!recharge) return;
    const refunds = await c.db.all<Record<string, unknown>>(
      "SELECT * FROM wallet_transactions WHERE recharge_order_id = ? AND type = 'admin_refund' AND deleted_at IS NULL ORDER BY id DESC",
      [rechargeId],
    );
    const refund = refunds.find((r) => rowInt(r.id) === refundId && rowInt(r.user_id) === rowInt(recharge.user_id));
    if (!refund) return;
    const user = await c.db.get<Record<string, unknown>>(
      'SELECT email, locale FROM users WHERE id = ? AND deleted_at IS NULL',
      [rowInt(recharge.user_id)],
    );
    if (!user) return;
    const receiver = trimStr(user.email);
    if (!receiver || isPlaceholderEmail(receiver)) return;
    const tmplSetting = await loadOrderEmailTemplateSetting(c.db);
    const brand = await resolveOrderEmailBrand(c.db, null);
    const input: OrderStatusEmailInput = {
      orderNo: rowString(recharge.recharge_no),
      status,
      amount: formatMoney(parseMoney(recharge.amount)),
      refundAmount: formatMoney(parseMoney(refund.amount)),
      refundReason: trimStr(refund.remark),
      currency: rowString(recharge.currency),
      siteName: brand.siteName,
      siteUrl: brand.siteUrl,
      isGuest: false,
      fulfillmentInfo: '',
      instructions: '',
      attachmentName: '',
      attachmentContent: '',
      mailBrand: brand,
    };
    await sendOrderStatusEmail(c.env, smtp as SmtpConfig, receiver, input, trimStr(user.locale), tmplSetting);
  } catch (err) {
    console.warn('[order-email] send wallet recharge refund email failed', rechargeId, refundId, err);
  }
}
