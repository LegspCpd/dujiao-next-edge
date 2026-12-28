import { ApiError } from '../../core/http';
import { isValidEmailAddress } from '../../core/mailer';

const FIELD_KEY_RE = /^[a-z0-9_]{1,64}$/;
const PHONE_RE = /^\+?[0-9\-()\s]{6,20}$/;
const SUPPORTED_TYPES = new Set(['text', 'textarea', 'phone', 'email', 'number', 'select', 'radio', 'checkbox']);

interface ManualFormField {
  key: string;
  type: string;
  label: Record<string, string>;
  placeholder: Record<string, string>;
  required: boolean;
  regex: string;
  min?: number;
  max?: number;
  maxLen?: number;
  options: string[];
}

function schemaInvalid(): ApiError {
  return new ApiError(400, 'error.manual_form_schema_invalid');
}
function requiredMissing(): ApiError {
  return new ApiError(400, 'error.manual_form_required_missing');
}
function fieldInvalid(): ApiError {
  return new ApiError(400, 'error.manual_form_field_invalid');
}
function typeInvalid(): ApiError {
  return new ApiError(400, 'error.manual_form_type_invalid');
}
function optionInvalid(): ApiError {
  return new ApiError(400, 'error.manual_form_option_invalid');
}

function parseLocaleTextMapStrict(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw schemaInvalid();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') throw schemaInvalid();
    const trimmed = v.trim();
    if (trimmed) out[k] = trimmed;
  }
  return out;
}

function parseBoolStrict(raw: unknown): boolean {
  if (raw === undefined) return false;
  if (typeof raw === 'boolean') return raw;
  throw schemaInvalid();
}

function parseOptionalStringStrict(raw: unknown): string {
  if (raw === undefined) return '';
  if (typeof raw !== 'string') throw schemaInvalid();
  return raw.trim();
}

function parseSubmissionNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function parseOptionalNumberStrict(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const value = parseSubmissionNumber(raw);
  if (value === null) throw schemaInvalid();
  return value;
}

function parseOptionalIntStrict(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  const value = parseSubmissionNumber(raw);
  if (value === null || !Number.isInteger(value)) throw schemaInvalid();
  return value;
}

function parseStringOptionsStrict(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw schemaInvalid();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw schemaInvalid();
    const trimmed = item.trim();
    if (!trimmed) throw schemaInvalid();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  out.sort();
  return out;
}

function compileRegex(raw: string): RegExp {
  const trimmed = raw.trim();
  if (!trimmed) throw schemaInvalid();
  if (trimmed.startsWith('/')) {
    const last = trimmed.lastIndexOf('/');
    if (last > 0) {
      const pattern = trimmed.slice(1, last);
      const flagsRaw = trimmed.slice(last + 1);
      let flags = '';
      for (const ch of flagsRaw) {
        if (ch === 'i' || ch === 'm' || ch === 's') flags += ch;
        else if (ch === 'g' || ch === 'u' || ch === 'y') continue;
        else throw schemaInvalid();
      }
      try {
        return new RegExp(pattern, flags);
      } catch {
        throw schemaInvalid();
      }
    }
  }
  try {
    return new RegExp(trimmed);
  } catch {
    throw schemaInvalid();
  }
}

function parseSchema(schemaJson: unknown): { fields: ManualFormField[]; normalized: Record<string, unknown> } {
  if (schemaJson === null || schemaJson === undefined) {
    return { fields: [], normalized: { fields: [] } };
  }
  if (typeof schemaJson !== 'object' || Array.isArray(schemaJson)) throw schemaInvalid();
  const obj = schemaJson as Record<string, unknown>;
  if (!('fields' in obj)) {
    if (Object.keys(obj).length === 0) return { fields: [], normalized: { fields: [] } };
    throw schemaInvalid();
  }
  const rawFields = obj.fields;
  if (!Array.isArray(rawFields)) throw schemaInvalid();
  const fields: ManualFormField[] = [];
  const keys = new Set<string>();
  const normalizedFields: Array<Record<string, unknown>> = [];
  for (const rawField of rawFields) {
    if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) throw schemaInvalid();
    const fm = rawField as Record<string, unknown>;
    const key = typeof fm.key === 'string' ? fm.key.trim() : '';
    if (!key || keys.has(key) || !FIELD_KEY_RE.test(key)) throw schemaInvalid();
    keys.add(key);
    const type = typeof fm.type === 'string' ? fm.type.trim() : '';
    if (!type || !SUPPORTED_TYPES.has(type)) throw schemaInvalid();
    const label = parseLocaleTextMapStrict(fm.label);
    const placeholder = parseLocaleTextMapStrict(fm.placeholder);
    const required = parseBoolStrict(fm.required);
    const regex = parseOptionalStringStrict(fm.regex);
    if (regex) compileRegex(regex);
    const min = parseOptionalNumberStrict(fm.min);
    const max = parseOptionalNumberStrict(fm.max);
    if (min !== undefined && max !== undefined && min > max) throw schemaInvalid();
    const maxLen = parseOptionalIntStrict(fm.max_len);
    if (maxLen !== undefined && maxLen <= 0) throw schemaInvalid();
    const options = parseStringOptionsStrict(fm.options);
    if ((type === 'select' || type === 'radio' || type === 'checkbox') && options.length === 0) throw schemaInvalid();
    fields.push({ key, type, label, placeholder, required, regex, min, max, maxLen, options });
    const nf: Record<string, unknown> = { key, type, required };
    if (Object.keys(label).length) nf.label = label;
    if (Object.keys(placeholder).length) nf.placeholder = placeholder;
    if (regex) nf.regex = regex;
    if (min !== undefined) nf.min = min;
    if (max !== undefined) nf.max = max;
    if (maxLen !== undefined) nf.max_len = maxLen;
    if (options.length) nf.options = options;
    normalizedFields.push(nf);
  }
  return { fields, normalized: { fields: normalizedFields } };
}

export function normalizeManualFormSchema(schemaJson: unknown): Record<string, unknown> {
  return parseSchema(schemaJson).normalized;
}

function sanitizeText(text: string): string {
  return text;
}

function normalizeFieldValue(field: ManualFormField, rawValue: unknown): { value?: unknown; hasValue: boolean } {
  switch (field.type) {
    case 'text':
    case 'textarea': {
      if (typeof rawValue !== 'string') throw typeInvalid();
      const text = rawValue.trim();
      if (!text) return { hasValue: false };
      if (field.maxLen !== undefined && Array.from(text).length > field.maxLen) throw fieldInvalid();
      if (field.regex && !compileRegex(field.regex).test(text)) throw fieldInvalid();
      return { value: sanitizeText(text), hasValue: true };
    }
    case 'phone': {
      if (typeof rawValue !== 'string') throw typeInvalid();
      const text = rawValue.trim();
      if (!text) return { hasValue: false };
      if (field.maxLen !== undefined && Array.from(text).length > field.maxLen) throw fieldInvalid();
      if (!PHONE_RE.test(text)) throw fieldInvalid();
      if (field.regex && !compileRegex(field.regex).test(text)) throw fieldInvalid();
      return { value: sanitizeText(text), hasValue: true };
    }
    case 'email': {
      if (typeof rawValue !== 'string') throw typeInvalid();
      const text = rawValue.trim();
      if (!text) return { hasValue: false };
      if (field.maxLen !== undefined && Array.from(text).length > field.maxLen) throw fieldInvalid();
      if (!isValidEmailAddress(text)) throw fieldInvalid();
      if (field.regex && !compileRegex(field.regex).test(text)) throw fieldInvalid();
      return { value: sanitizeText(text), hasValue: true };
    }
    case 'number': {
      let num: number;
      if (typeof rawValue === 'number') num = rawValue;
      else if (typeof rawValue === 'string' && rawValue.trim() !== '' && Number.isFinite(Number(rawValue))) num = Number(rawValue);
      else throw typeInvalid();
      if (!Number.isFinite(num)) throw typeInvalid();
      if (field.min !== undefined && num < field.min) throw fieldInvalid();
      if (field.max !== undefined && num > field.max) throw fieldInvalid();
      return { value: num, hasValue: true };
    }
    case 'select':
    case 'radio': {
      if (typeof rawValue !== 'string') throw typeInvalid();
      const value = rawValue.trim();
      if (!value) return { hasValue: false };
      if (!field.options.includes(value)) throw optionInvalid();
      return { value, hasValue: true };
    }
    case 'checkbox': {
      if (!Array.isArray(rawValue) || !rawValue.every((v) => typeof v === 'string')) throw typeInvalid();
      const values = rawValue.map((v) => String(v).trim()).filter(Boolean);
      if (!values.length) return { hasValue: false };
      const normalized: string[] = [];
      const seen = new Set<string>();
      for (const v of values) {
        if (!field.options.includes(v)) throw optionInvalid();
        if (seen.has(v)) continue;
        seen.add(v);
        normalized.push(v);
      }
      normalized.sort();
      return { value: normalized, hasValue: true };
    }
    default:
      throw schemaInvalid();
  }
}

export function validateAndNormalizeManualForm(
  schemaJson: unknown,
  submissionJson: unknown,
): { schema: Record<string, unknown>; submission: Record<string, unknown> } {
  const { fields, normalized } = parseSchema(schemaJson);
  const submission =
    submissionJson && typeof submissionJson === 'object' && !Array.isArray(submissionJson)
      ? (submissionJson as Record<string, unknown>)
      : {};
  if (!fields.length) {
    if (Object.keys(submission).length > 0) throw fieldInvalid();
    return { schema: normalized, submission: {} };
  }
  if (!Object.keys(submission).length) {
    for (const field of fields) {
      if (field.required) throw requiredMissing();
    }
    return { schema: normalized, submission: {} };
  }
  const allowed = new Map(fields.map((f) => [f.key, f]));
  for (const key of Object.keys(submission)) {
    if (!allowed.has(key)) throw fieldInvalid();
  }
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (!(field.key in submission)) {
      if (field.required) throw requiredMissing();
      continue;
    }
    const res = normalizeFieldValue(field, submission[field.key]);
    if (!res.hasValue) {
      if (field.required) throw requiredMissing();
      continue;
    }
    out[field.key] = res.value;
  }
  return { schema: normalized, submission: out };
}
