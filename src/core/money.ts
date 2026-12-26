// Fixed-point money helpers. Amounts are stored/transported as two-decimal strings
// (matching Go's money.Amount JSON contract) and computed with BigInt cents.

export type MoneyInput = unknown;

function divRoundHalfAway(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error('division by zero');
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = n / d;
  const r = n % d;
  const rounded = r * 2n >= d ? q + 1n : q;
  return negative ? -rounded : rounded;
}

/** Parse a decimal string/number into integer cents (2 decimals, half away from zero). */
export function parseMoney(value: MoneyInput): bigint {
  if (value === null || value === undefined || value === '') return 0n;
  if (typeof value === 'bigint') return value;
  let s = typeof value === 'number' ? value.toFixed(10) : String(value).trim();
  if (!s) return 0n;
  let negative = false;
  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  if (!/^\d*(\.\d*)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return 0n;
    s = Math.abs(n).toFixed(10);
    negative = n < 0;
  }
  const [intPart = '0', fracPart = ''] = s.split('.');
  const frac = (fracPart + '000').slice(0, 3);
  let cents = BigInt(intPart || '0') * 100n + BigInt(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) cents += 1n;
  return negative ? -cents : cents;
}

/** Format integer cents as fixed two-decimal string. */
export function formatMoney(cents: bigint | number | string): string {
  let c: bigint;
  if (typeof cents === 'bigint') c = cents;
  else if (typeof cents === 'number') c = BigInt(Math.round(cents));
  else c = parseMoney(cents);
  const negative = c < 0n;
  const abs = negative ? -c : c;
  const intPart = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${intPart}.${frac}`;
}

/** Normalize a DB/JSON money value to a fixed two-decimal string. */
export function moneyStr(value: unknown): string {
  if (value === null || value === undefined || value === '') return '0.00';
  if (typeof value === 'string') return formatMoney(parseMoney(value));
  if (typeof value === 'number') return formatMoney(parseMoney(value));
  return formatMoney(parseMoney(String(value)));
}

export function addMoney(a: MoneyInput, b: MoneyInput): string {
  return formatMoney(parseMoney(a) + parseMoney(b));
}

export function subMoney(a: MoneyInput, b: MoneyInput): string {
  return formatMoney(parseMoney(a) - parseMoney(b));
}

export function cmpMoney(a: MoneyInput, b: MoneyInput): number {
  const x = parseMoney(a);
  const y = parseMoney(b);
  return x === y ? 0 : x > y ? 1 : -1;
}

export function maxMoney(a: MoneyInput, b: MoneyInput): string {
  return cmpMoney(a, b) >= 0 ? moneyStr(a) : moneyStr(b);
}

export function minMoney(a: MoneyInput, b: MoneyInput): string {
  return cmpMoney(a, b) <= 0 ? moneyStr(a) : moneyStr(b);
}

/** Multiply a money amount by a percentage (e.g. 2.5 means 2.5%), rounded to cents. */
export function percentOf(amount: MoneyInput, percent: MoneyInput): string {
  const cents = parseMoney(amount);
  const rate = parseMoney(percent); // percent scaled by 100 (2.5 -> 250)
  return formatMoney(divRoundHalfAway(cents * rate, 10000n));
}

/** Multiply a money amount by a decimal factor (e.g. 0.9), rounded to cents. */
export function mulFactor(amount: MoneyInput, factor: MoneyInput): string {
  const cents = parseMoney(amount);
  const f = parseMoney(factor);
  return formatMoney(divRoundHalfAway(cents * f, 100n));
}

/** Divide money by an integer count, rounded to cents. */
export function divMoney(amount: MoneyInput, divisor: number | bigint): string {
  const cents = parseMoney(amount);
  const d = typeof divisor === 'bigint' ? divisor : BigInt(divisor);
  return formatMoney(divRoundHalfAway(cents, d));
}

/** Convert a percentage string (e.g. "12.5") to a discount factor string (e.g. "0.875"). */
export function discountFactorFromPercent(percent: MoneyInput): string {
  const p = parseMoney(percent);
  const factor = 10000n - p; // 100.00 - percent, scaled by 100
  return formatMoney(divRoundHalfAway(factor, 100n));
}

export function isPositiveMoney(value: MoneyInput): boolean {
  return parseMoney(value) > 0n;
}
