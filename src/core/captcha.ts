import { base64Encode, randomHex } from './crypto';
import { ApiError, type Ctx } from './http';
import { getCaptchaConfig, parseBool } from './settings';

export interface CaptchaPayload {
  captcha_id?: string;
  captcha_code?: string;
  turnstile_token?: string;
}

export interface CaptchaConfig {
  provider: string;
  turnstile_site_key: string;
  turnstile_secret_key: string;
  turnstile_verify_url: string;
  turnstile_timeout_ms: number;
  scenes: string[];
  image: {
    width: number;
    height: number;
    length: number;
    noise_count: number;
    show_line: boolean;
    expire_seconds: number;
    max_store: number;
  };
}

const CAPTCHA_SCENES = ['login', 'register_send_code', 'reset_send_code', 'guest_create_order', 'gift_card_redeem'];
const DEFAULT_TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

function intOr(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
}

function parseShowLine(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value > 0;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'true' || trimmed === '1') return true;
    if (trimmed === 'false' || trimmed === '0') return false;
  }
  return true;
}

export async function loadCaptchaConfig(c: Ctx): Promise<CaptchaConfig> {
  const raw = await getCaptchaConfig(c.db);
  const image = raw.image && typeof raw.image === 'object' ? (raw.image as Record<string, unknown>) : {};
  const turnstile = raw.turnstile && typeof raw.turnstile === 'object' ? (raw.turnstile as Record<string, unknown>) : {};
  const scenesRaw = raw.scenes;
  const scenes: string[] = [];
  if (Array.isArray(scenesRaw)) {
    for (const s of scenesRaw) {
      const key = String(s).trim().toLowerCase();
      if (CAPTCHA_SCENES.includes(key) && !scenes.includes(key)) scenes.push(key);
    }
  } else if (scenesRaw && typeof scenesRaw === 'object') {
    for (const key of CAPTCHA_SCENES) {
      if (parseBool((scenesRaw as Record<string, unknown>)[key], false)) scenes.push(key);
    }
  }
  let provider = String(raw.provider || 'none').trim().toLowerCase();
  if (!['image', 'turnstile', 'none'].includes(provider)) provider = 'none';
  const length = intOr(image.length, 5);
  const width = intOr(image.width, 240);
  const height = intOr(image.height, 80);
  const noise = intOr(image.noise_count, 2);
  const expire = intOr(image.expire_seconds, 300);
  const maxStore = intOr(image.max_store, 10240);
  const timeout = intOr(turnstile.timeout_ms, 2000);
  return {
    provider,
    turnstile_site_key: String(turnstile.site_key || raw.turnstile_site_key || raw.site_key || '').trim(),
    turnstile_secret_key: String(turnstile.secret_key || raw.turnstile_secret_key || raw.secret_key || '').trim(),
    turnstile_verify_url: String(turnstile.verify_url || '').trim() || DEFAULT_TURNSTILE_VERIFY_URL,
    turnstile_timeout_ms: timeout > 0 ? timeout : 2000,
    scenes,
    image: {
      width: width >= 100 ? width : 240,
      height: height >= 40 ? height : 80,
      length: length >= 4 && length <= 8 ? length : 5,
      noise_count: noise >= 0 ? noise : 2,
      show_line: parseShowLine(image.show_line),
      expire_seconds: expire >= 30 && expire <= 3600 ? expire : 300,
      max_store: maxStore >= 100 ? maxStore : 10240,
    },
  };
}

const CAPTCHA_CHARS = '23456789abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';

export async function generateImageCaptcha(c: Ctx): Promise<{ captcha_id: string; image_base64: string }> {
  const cfg = await loadCaptchaConfig(c);
  if (cfg.provider !== 'image') throw new ApiError(400, 'error.captcha_unavailable');
  const len = Math.min(Math.max(cfg.image.length, 4), 8);
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < len; i++) code += CAPTCHA_CHARS[bytes[i] % CAPTCHA_CHARS.length];
  const id = randomHex(16);
  await c.cache.set(`captcha:image:${id}`, code.toLowerCase(), cfg.image.expire_seconds);
  const svg = renderCaptchaSvg(code, cfg.image.width, cfg.image.height, cfg.image.noise_count, cfg.image.show_line);
  return { captcha_id: id, image_base64: `data:image/svg+xml;base64,${base64Encode(new TextEncoder().encode(svg))}` };
}

function renderCaptchaSvg(code: string, width: number, height: number, noise: number, showLine: boolean): string {
  const w = Math.min(Math.max(width, 120), 400);
  const h = Math.min(Math.max(height, 40), 120);
  const rand = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));
  const colors = ['#1f2937', '#0f766e', '#7c3aed', '#b91c1c', '#1d4ed8', '#a16207'];
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#f3f4f6"/>`;
  if (showLine) {
    for (let i = 0; i < Math.max(noise, 1) + 1; i++) {
      svg += `<line x1="${rand(0, w)}" y1="${rand(0, h)}" x2="${rand(0, w)}" y2="${rand(0, h)}" stroke="${colors[rand(0, colors.length - 1)]}" stroke-width="1" opacity="0.5"/>`;
    }
  }
  for (let i = 0; i < noise; i++) {
    svg += `<circle cx="${rand(0, w)}" cy="${rand(0, h)}" r="${rand(1, 3)}" fill="${colors[rand(0, colors.length - 1)]}" opacity="0.4"/>`;
  }
  const step = w / (code.length + 1);
  for (let i = 0; i < code.length; i++) {
    const x = Math.round(step * (i + 1));
    const y = Math.round(h / 2 + rand(-h / 8, h / 8));
    const rotate = rand(-22, 22);
    const size = Math.round(h * 0.55);
    svg += `<text x="${x}" y="${y}" font-size="${size}" font-family="Arial,Helvetica,sans-serif" font-weight="700" fill="${colors[rand(0, colors.length - 1)]}" text-anchor="middle" dominant-baseline="middle" transform="rotate(${rotate} ${x} ${y})">${code[i]}</text>`;
  }
  svg += '</svg>';
  return svg;
}

export async function verifyCaptcha(c: Ctx, scene: string, payload: CaptchaPayload | undefined): Promise<void> {
  const cfg = await loadCaptchaConfig(c);
  const sceneKey = String(scene || '').trim().toLowerCase();
  if (!cfg.scenes.includes(sceneKey)) return;
  const p = payload || {};
  if (cfg.provider === 'image') {
    const id = (p.captcha_id || '').trim();
    const answer = (p.captcha_code || '').trim().toLowerCase();
    if (!id || !answer) throw new ApiError(400, 'error.captcha_required');
    const expected = await c.cache.get(`captcha:image:${id}`);
    if (!expected) throw new ApiError(400, 'error.captcha_invalid');
    await c.cache.delete(`captcha:image:${id}`);
    if (expected.toLowerCase() !== answer) throw new ApiError(400, 'error.captcha_invalid');
    return;
  }
  if (cfg.provider === 'turnstile') {
    const token = (p.turnstile_token || '').trim();
    if (!token) throw new ApiError(400, 'error.captcha_required');
    if (!cfg.turnstile_secret_key || !cfg.turnstile_verify_url) {
      throw new ApiError(500, 'error.captcha_config_invalid');
    }
    const timeout = cfg.turnstile_timeout_ms < 500 || cfg.turnstile_timeout_ms > 10000 ? 2000 : cfg.turnstile_timeout_ms;
    const form = new URLSearchParams({ secret: cfg.turnstile_secret_key, response: token });
    if (c.ip) form.set('remoteip', c.ip);
    let data: any;
    try {
      const res = await fetch(cfg.turnstile_verify_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
        signal: AbortSignal.timeout(timeout),
      });
      data = await res.json();
    } catch {
      throw new ApiError(500, 'error.captcha_verify_failed');
    }
    if (!data?.success) throw new ApiError(400, 'error.captcha_invalid');
    return;
  }
  throw new ApiError(500, 'error.captcha_config_invalid');
}
