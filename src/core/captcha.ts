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
  scenes: string[];
  image: { width: number; height: number; length: number; noise_count: number; show_line: boolean };
}

export async function loadCaptchaConfig(c: Ctx): Promise<CaptchaConfig> {
  const raw = await getCaptchaConfig(c.db);
  const image = raw.image ?? {};
  const turnstile = raw.turnstile ?? {};
  const scenesRaw = raw.scenes;
  let scenes: string[] = [];
  if (Array.isArray(scenesRaw)) {
    scenes = scenesRaw.map(String);
  } else if (scenesRaw && typeof scenesRaw === 'object') {
    for (const [key, value] of Object.entries(scenesRaw as Record<string, unknown>)) {
      if (parseBool(value, false)) scenes.push(key);
    }
  } else {
    scenes = ['login', 'register_send_code', 'reset_send_code', 'guest_create_order', 'gift_card_redeem'];
  }
  return {
    provider: String(raw.provider || 'none').toLowerCase(),
    turnstile_site_key: String(turnstile.site_key || raw.turnstile_site_key || raw.site_key || ''),
    turnstile_secret_key: String(turnstile.secret_key || raw.turnstile_secret_key || raw.secret_key || ''),
    scenes,
    image: {
      width: Number(image.width ?? 240),
      height: Number(image.height ?? 80),
      length: Number(image.length ?? 5),
      noise_count: Number(image.noise_count ?? 2),
      show_line: parseBool(image.show_line, true),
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
  await c.cache.set(`captcha:image:${id}`, code.toLowerCase(), 300);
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
  if (cfg.provider === 'none' || !cfg.provider) return;
  if (!cfg.scenes.includes(scene)) return;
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
    if (!cfg.turnstile_secret_key) throw new ApiError(500, 'error.captcha_config_invalid');
    const form = new URLSearchParams({ secret: cfg.turnstile_secret_key, response: token });
    const ip = c.request.headers.get('CF-Connecting-IP');
    if (ip) form.set('remoteip', ip);
    let ok = false;
    try {
      const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
      const data: any = await res.json();
      ok = Boolean(data?.success);
    } catch {
      throw new ApiError(500, 'error.captcha_verify_failed');
    }
    if (!ok) throw new ApiError(400, 'error.captcha_invalid');
    return;
  }
}
