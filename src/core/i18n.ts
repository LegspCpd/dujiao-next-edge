import { MESSAGES, type Locale } from './i18n-messages';

export type { Locale };
export const LOCALES: Locale[] = ['zh-CN', 'zh-TW', 'en-US'];

export function normalizeLocale(locale: string | null | undefined): Locale {
  const l = (locale ?? '').trim().toLowerCase();
  if (l.startsWith('zh-tw') || l.startsWith('zh-hk') || l.startsWith('zh-mo')) return 'zh-TW';
  if (l.startsWith('zh')) return 'zh-CN';
  if (l.startsWith('en')) return 'en-US';
  return 'zh-CN';
}

export function resolveLocale(request: Request): Locale {
  const url = new URL(request.url);
  const q = url.searchParams.get('lang');
  if (q && q.trim()) return normalizeLocale(q);
  const header = request.headers.get('X-Lang');
  if (header && header.trim()) return normalizeLocale(header);
  const accept = request.headers.get('Accept-Language');
  if (!accept || !accept.trim()) return 'zh-CN';
  return normalizeLocale(accept.split(',')[0]);
}

export function t(locale: Locale | string, key: string, args?: Array<string | number>): string {
  const loc = (locale || 'zh-CN') as Locale;
  let msg = MESSAGES[loc]?.[key] ?? MESSAGES['zh-CN']?.[key] ?? key;
  if (args && args.length) {
    let i = 0;
    msg = msg.replace(/%[sdv]/g, () => String(args[i++] ?? ''));
  }
  return msg;
}
