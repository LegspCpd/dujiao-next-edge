import type { AppEnv } from './http';

export interface MailAttachment {
  filename: string;
  content: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  html?: string;
  text?: string;
  attachments?: MailAttachment[];
  fromName?: string;
  replyTo?: string;
}

export function isPlaceholderEmail(email: string): boolean {
  const normalized = String(email ?? '').trim().toLowerCase();
  if (!normalized) return false;
  return normalized.startsWith('telegram_') && normalized.endsWith('@login.local');
}

const MAIL_ATEXT_RE = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~]+$/;

function isMailDotAtom(value: string): boolean {
  if (!value) return false;
  for (const part of value.split('.')) {
    if (!part || !MAIL_ATEXT_RE.test(part)) return false;
  }
  return true;
}

function isMailQuotedString(value: string): boolean {
  if (value.length < 2 || value[0] !== '"' || value[value.length - 1] !== '"') return false;
  let escaped = false;
  for (let i = 1; i < value.length - 1; i++) {
    const ch = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') return false;
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return !escaped;
}

function isMailAddrSpec(value: string): boolean {
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const localOk = local.startsWith('"') ? isMailQuotedString(local) : isMailDotAtom(local);
  if (!localOk) return false;
  if (domain.startsWith('[') && domain.endsWith(']')) {
    const inner = domain.slice(1, -1);
    return inner.length > 0 && !/[\s[\]\\]/.test(inner);
  }
  return isMailDotAtom(domain);
}

// 等价于 Go net/mail.ParseAddress 的收件人校验（支持 "Name <a@b>" 与 <a@b> 形式）。
export function isValidEmailAddress(raw: string): boolean {
  const value = String(raw ?? '').trim();
  if (!value) return false;
  const lt = value.lastIndexOf('<');
  if (lt >= 0) {
    if (!value.endsWith('>')) return false;
    const addr = value.slice(lt + 1, -1).trim();
    const display = value.slice(0, lt).trim();
    if (!isMailAddrSpec(addr)) return false;
    if (!display) return true;
    if (display.startsWith('"')) return isMailQuotedString(display);
    return !/[<>@]/.test(display);
  }
  return isMailAddrSpec(value);
}

// 仅接受裸 addr-spec（不含显示名），等价于 Go 中 parsed.Address == normalized 的校验。
export function isValidBareEmailAddress(raw: string): boolean {
  const value = String(raw ?? '').trim();
  if (!value) return false;
  return isMailAddrSpec(value);
}

function base64EncodeUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export interface SmtpConfig {
  enabled?: boolean;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  from?: string;
  from_name?: string;
  use_tls?: boolean;
  use_ssl?: boolean;
  provider?: string;
  resend_api_key?: string;
  api_key?: string;
  verify_code?: {
    expire_minutes?: number;
    send_interval_seconds?: number;
    max_attempts?: number;
    length?: number;
  };
}

export class MailNotConfiguredError extends Error {
  constructor() {
    super('email service not configured');
    this.name = 'MailNotConfiguredError';
  }
}

export async function sendMail(env: AppEnv, cfg: SmtpConfig, msg: MailMessage): Promise<void> {
  if (isPlaceholderEmail(msg.to)) return;
  const apiKey = String(cfg.resend_api_key || cfg.api_key || env.RESEND_API_KEY || '').trim();
  const from = String(cfg.from || env.MAIL_FROM || '').trim();
  const fromName = String(msg.fromName || cfg.from_name || '').trim();
  const fromHeader = from ? (fromName ? `${fromName} <${from}>` : from) : '';
  const attachments = msg.attachments ?? [];

  if (apiKey && fromHeader) {
    const payload: Record<string, unknown> = {
      from: fromHeader,
      to: [msg.to],
      subject: msg.subject,
    };
    if (msg.html) payload.html = msg.html;
    if (msg.text) payload.text = msg.text;
    if (msg.replyTo) payload.reply_to = msg.replyTo;
    if (attachments.length) {
      payload.attachments = attachments.map((a) => ({ filename: a.filename, content: base64EncodeUtf8(a.content) }));
    }
    const resendBase = String(env.RESEND_API_BASE || 'https://api.resend.com').trim().replace(/\/+$/, '');
    const res = await fetch(`${resendBase}/emails`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (isEmailRecipientRejected(body)) throw new Error('email recipient rejected');
      throw new Error(`resend send failed: ${res.status} ${body.slice(0, 200)}`);
    }
    return;
  }

  const devMode = String(env.MAIL_DEV_MODE || '') === '1' || String(env.MAIL_DEV_MODE || '').toLowerCase() === 'true';
  if (devMode) {
    console.log(`[mail:dev] to=${msg.to} subject=${msg.subject}\n${msg.text || msg.html}`);
    return;
  }

  if (!cfg.enabled) throw new MailNotConfiguredError();

  // Node.js runtimes (EdgeOne Cloud Functions / local dev) can use SMTP directly via nodemailer.
  try {
    let mod: any;
    if (typeof __EDGE_TARGET__ !== 'undefined' && __EDGE_TARGET__ === 'cloudflare') {
      throw new Error('SMTP is not available on Cloudflare Workers; configure Resend (resend_api_key)');
    } else {
      mod = await import('nodemailer');
    }
    const nodemailer = mod.default ?? mod;
    const transporter = nodemailer.createTransport({
      host: cfg.host,
      port: Number(cfg.port || 587),
      secure: Boolean(cfg.use_ssl),
      auth: cfg.username ? { user: cfg.username, pass: cfg.password } : undefined,
      requireTLS: Boolean(cfg.use_tls),
    });
    await transporter.sendMail({
      from: fromHeader || cfg.username,
      to: msg.to,
      subject: msg.subject,
      html: msg.html || undefined,
      text: msg.text,
      ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
      ...(attachments.length ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content })) } : {}),
    });
    return;
  } catch (err: any) {
    if (err && err.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error('SMTP is not available in this runtime; configure Resend (resend_api_key) or deploy on EdgeOne Cloud Functions');
    }
    if (isEmailRecipientRejected(err instanceof Error ? err.message : String(err))) {
      throw new Error('email recipient rejected');
    }
    throw err;
  }
}

function isEmailRecipientRejected(message: string): boolean {
  const normalized = String(message ?? '').trim().toLowerCase();
  if (!normalized) return false;
  const directKeywords = [
    'no such recipient',
    'no such user',
    'recipient not found',
    'recipient address rejected',
    'invalid recipient',
    'user unknown',
    'unknown user',
    'unknown mailbox',
    'mailbox unavailable',
  ];
  for (const keyword of directKeywords) {
    if (normalized.includes(keyword)) return true;
  }
  if (normalized.includes('550')) {
    for (const hint of ['recipient', 'user', 'mailbox', 'address', 'rcpt']) {
      if (normalized.includes(hint)) return true;
    }
  }
  return false;
}

export function verifyCodeEmailHtml(brandName: string, code: string, purpose: string): { subject: string; html: string; text: string } {
  const name = brandName || 'Dujiao-Next';
  const action =
    purpose === 'reset'
      ? '重置密码'
      : purpose === 'register'
        ? '注册账号'
        : purpose === 'change_email_old' || purpose === 'change_email_new'
          ? '更换邮箱'
          : '验证邮箱';
  const subject = `${name} ${action}验证码`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px">
  <h2 style="margin:0 0 16px">${escapeHtml(name)}</h2>
  <p>您正在进行${escapeHtml(action)}操作，验证码为：</p>
  <p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0">${escapeHtml(code)}</p>
  <p style="color:#666">验证码 10 分钟内有效，请勿泄露给他人。</p>
</div>`;
  const text = `${name} ${action}验证码：${code}（10 分钟内有效）`;
  return { subject, html, text };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] || ch);
}
