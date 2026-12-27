export const REPORTING_CUSTOM_MAX_DAYS = 90;

export interface ReportingQueryInput {
  range: string;
  from: Date | null;
  to: Date | null;
  timezone: string;
}

export interface ReportingWindow {
  range: string;
  timezone: string;
  startAt: Date;
  endAt: Date;
}

export class ReportingRangeError extends Error {
  constructor() {
    super('range_invalid');
    this.name = 'ReportingRangeError';
  }
}

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function tzOffsetMs(date: Date, tz: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const map: Record<string, number> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(map.year, map.month - 1, map.day, map.hour, map.minute, map.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

export function localDateParts(date: Date, tz: string): { year: number; month: number; day: number } {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const map: Record<string, number> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return { year: map.year, month: map.month, day: map.day };
}

export function zonedMidnightUtc(year: number, month: number, day: number, tz: string): Date {
  let guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  for (let i = 0; i < 4; i++) {
    const offset = tzOffsetMs(new Date(guess), tz);
    const next = Date.UTC(year, month - 1, day, 0, 0, 0) - offset;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

export function addLocalDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function formatRfc3339InZone(date: Date, tz: string): string {
  const offset = tzOffsetMs(date, tz);
  const local = new Date(date.getTime() + offset);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const y = local.getUTCFullYear();
  const mo = pad(local.getUTCMonth() + 1);
  const d = pad(local.getUTCDate());
  const h = pad(local.getUTCHours());
  const mi = pad(local.getUTCMinutes());
  const s = pad(local.getUTCSeconds());
  if (offset === 0) return `${y}-${mo}-${d}T${h}:${mi}:${s}Z`;
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  const oh = pad(Math.floor(abs / 3600000));
  const om = pad(Math.floor((abs % 3600000) / 60000));
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${sign}${oh}:${om}`;
}

export function resolveReportingWindow(input: ReportingQueryInput, now: Date = new Date()): ReportingWindow {
  let rangeKey = (input.range || '').trim().toLowerCase();
  if (!rangeKey) rangeKey = '7d';
  let timezone = (input.timezone || '').trim();
  let location = localTimeZone();
  if (timezone) {
    if (isValidTimeZone(timezone)) location = timezone;
    else timezone = '';
  }
  if (!timezone) timezone = location;

  const local = localDateParts(now, location);
  const todayStart = zonedMidnightUtc(local.year, local.month, local.day, location);
  const nextDay = addLocalDays(local.year, local.month, local.day, 1);
  const tomorrowStart = zonedMidnightUtc(nextDay.year, nextDay.month, nextDay.day, location);

  let startAt: Date;
  let endAt: Date;
  if (rangeKey === 'today') {
    startAt = todayStart;
    endAt = tomorrowStart;
  } else if (rangeKey === '7d') {
    const s = addLocalDays(local.year, local.month, local.day, -6);
    startAt = zonedMidnightUtc(s.year, s.month, s.day, location);
    endAt = tomorrowStart;
  } else if (rangeKey === '30d') {
    const s = addLocalDays(local.year, local.month, local.day, -29);
    startAt = zonedMidnightUtc(s.year, s.month, s.day, location);
    endAt = tomorrowStart;
  } else if (rangeKey === 'custom') {
    if (!input.from || !input.to) throw new ReportingRangeError();
    const from = input.from;
    const to = input.to;
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new ReportingRangeError();
    if (to.getTime() < from.getTime() || to.getTime() - from.getTime() > REPORTING_CUSTOM_MAX_DAYS * 86400000) {
      throw new ReportingRangeError();
    }
    startAt = from;
    endAt = new Date(to.getTime() + 1000);
  } else {
    throw new ReportingRangeError();
  }
  if (endAt.getTime() <= startAt.getTime()) throw new ReportingRangeError();
  return { range: rangeKey, timezone, startAt, endAt };
}

const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function parseRfc3339Strict(raw: string): string | null {
  const s = raw.trim();
  if (!s || !RFC3339_RE.test(s)) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}
