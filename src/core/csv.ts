// CSV helpers matching Go's encoding/csv minimal quoting rules.

export function csvField(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  if (s === '') return '';
  if (s === '\\.') return `"${s}"`;
  let needsQuote = /[",\r\n]/.test(s) || /^\s/.test(s);
  if (!needsQuote) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function csvLine(values: unknown[]): string {
  return values.map(csvField).join(',');
}
