import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { randomHex } from '../../core/crypto';
import { rowInt } from '../../core/db';
import { ApiError, badRequest, ok, type Ctx, type Router } from '../../core/http';

const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_IMAGE_WIDTH = 4096;
const DEFAULT_MAX_IMAGE_HEIGHT = 4096;
const DEFAULT_ALLOWED_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
const DEFAULT_ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

interface UploadPolicy {
  maxSize: number;
  maxWidth: number;
  maxHeight: number;
  allowedExtensions: Set<string>;
  allowedTypes: Set<string>;
}

function envList(env: Record<string, unknown>, key: string, fallback: string[]): string[] {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (Array.isArray(raw)) {
    const list = raw.map((item) => String(item).trim()).filter(Boolean);
    return list.length ? list : fallback;
  }
  const list = String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length ? list : fallback;
}

function envInt(env: Record<string, unknown>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function uploadPolicy(env: Record<string, unknown>): UploadPolicy {
  const maxSize = envInt(env, 'UPLOAD_MAX_SIZE', DEFAULT_MAX_UPLOAD_BYTES);
  const maxWidth = envInt(env, 'UPLOAD_MAX_WIDTH', DEFAULT_MAX_IMAGE_WIDTH);
  const maxHeight = envInt(env, 'UPLOAD_MAX_HEIGHT', DEFAULT_MAX_IMAGE_HEIGHT);
  const extensions = envList(env, 'UPLOAD_ALLOWED_EXTENSIONS', DEFAULT_ALLOWED_EXTENSIONS).map((ext) =>
    ext.toLowerCase().replace(/^\./, ''),
  );
  const types = envList(env, 'UPLOAD_ALLOWED_TYPES', DEFAULT_ALLOWED_TYPES).map((type) => type.toLowerCase());
  return {
    maxSize: maxSize > 0 ? maxSize : DEFAULT_MAX_UPLOAD_BYTES,
    maxWidth: maxWidth > 0 ? maxWidth : DEFAULT_MAX_IMAGE_WIDTH,
    maxHeight: maxHeight > 0 ? maxHeight : DEFAULT_MAX_IMAGE_HEIGHT,
    allowedExtensions: new Set(extensions),
    allowedTypes: new Set(types),
  };
}

const ALLOWED_SCENES = new Set(['product', 'post', 'banner', 'editor', 'common', 'category', 'telegram', 'reseller']);

function sanitizeScene(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  return ALLOWED_SCENES.has(cleaned) ? cleaned : 'common';
}

function extensionOf(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx < 0) return '';
  return filename.slice(idx + 1).toLowerCase();
}

function sniffMime(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 6) {
    const head = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return '';
}

function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}

function u16le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function u32le(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

function decodePngDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 24) return null;
  return { width: u32be(b, 16), height: u32be(b, 20) };
}

function decodeGifDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 10) return null;
  return { width: u16le(b, 6), height: u16le(b, 8) };
}

function decodeJpegDimensions(b: Uint8Array): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 <= b.length) {
    if (b[offset] !== 0xff) {
      offset++;
      continue;
    }
    let marker = b[offset + 1];
    while (marker === 0xff && offset + 2 < b.length) {
      offset++;
      marker = b[offset + 1];
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }
    if (offset + 4 > b.length) return null;
    const segLen = u16be(b, offset + 2);
    if (segLen < 2) return null;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (offset + 9 > b.length) return null;
      const height = u16be(b, offset + 5);
      const width = u16be(b, offset + 7);
      return { width, height };
    }
    offset += 2 + segLen;
  }
  return null;
}

function decodeWebpDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 12) return null;
  let offset = 12;
  while (offset + 8 <= b.length) {
    const chunkType = String.fromCharCode(b[offset], b[offset + 1], b[offset + 2], b[offset + 3]);
    const chunkSize = u32le(b, offset + 4);
    const dataStart = offset + 8;
    if (chunkType === 'VP8X') {
      if (dataStart + 10 > b.length) return null;
      const width = 1 + b[dataStart + 4] + (b[dataStart + 5] << 8) + (b[dataStart + 6] << 16);
      const height = 1 + b[dataStart + 7] + (b[dataStart + 8] << 8) + (b[dataStart + 9] << 16);
      return { width, height };
    }
    if (chunkType === 'VP8 ') {
      if (dataStart + 10 > b.length) return null;
      const width = u16le(b, dataStart + 6) & 0x3fff;
      const height = u16le(b, dataStart + 8) & 0x3fff;
      return { width, height };
    }
    if (chunkType === 'VP8L') {
      if (dataStart + 5 > b.length) return null;
      if (b[dataStart] !== 0x2f) return null;
      const bits = u32le(b, dataStart + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height };
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  return null;
}

function decodeImageDimensions(bytes: Uint8Array, mime: string): { width: number; height: number } | null {
  if (mime === 'image/png') return decodePngDimensions(bytes);
  if (mime === 'image/gif') return decodeGifDimensions(bytes);
  if (mime === 'image/jpeg') return decodeJpegDimensions(bytes);
  if (mime === 'image/webp') return decodeWebpDimensions(bytes);
  return null;
}

function filenameWithoutExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx <= 0) return filename;
  return filename.slice(0, idx);
}

function sanitizeExtension(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  return cleaned.slice(0, 10);
}

export interface StoredUpload {
  url: string;
  filename: string;
  size: number;
  mediaId: number;
}

export async function storeUploadedFile(c: Ctx, file: File, sceneRaw: string): Promise<StoredUpload> {
  const scene = sanitizeScene(sceneRaw);
  const policy = uploadPolicy(c.env);
  const originalName = file.name || 'file';
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length <= 0) throw badRequest('error.file_missing');
  if (bytes.length > policy.maxSize) {
    throw new ApiError(400, 'error.file_too_large');
  }

  let ext = extensionOf(originalName);
  let mime = sniffMime(bytes);
  let width = 0;
  let height = 0;

  if (scene !== 'telegram') {
    if (policy.allowedExtensions.size > 0 && (!ext || !policy.allowedExtensions.has(ext))) {
      throw new ApiError(400, 'error.file_type_not_allowed');
    }
    if (policy.allowedTypes.size > 0 && (!mime || !policy.allowedTypes.has(mime.toLowerCase()))) {
      throw new ApiError(400, 'error.file_type_not_allowed');
    }
    const dims = decodeImageDimensions(bytes, mime);
    if (!dims || dims.width <= 0 || dims.height <= 0) {
      throw new ApiError(400, 'error.file_type_not_allowed');
    }
    if (dims.width > policy.maxWidth || dims.height > policy.maxHeight) {
      throw new ApiError(400, 'error.image_dimensions_exceeded');
    }
    width = dims.width;
    height = dims.height;
  } else {
    ext = sanitizeExtension(ext);
    if (!ext) {
      if (mime === 'image/jpeg') ext = 'jpg';
      else if (mime === 'image/png') ext = 'png';
      else if (mime === 'image/gif') ext = 'gif';
      else if (mime === 'image/webp') ext = 'webp';
      else ext = 'bin';
    }
    if (!mime) {
      const declared = (file.type || '').split(';')[0].trim().toLowerCase();
      mime = declared || 'application/octet-stream';
    }
    if (mime.startsWith('image/')) {
      const dims = decodeImageDimensions(bytes, mime);
      if (dims) {
        width = dims.width;
        height = dims.height;
        if (width > policy.maxWidth || height > policy.maxHeight) {
          throw new ApiError(400, 'error.image_dimensions_exceeded');
        }
      }
    }
  }

  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const key = `${scene}/${year}/${month}/${randomHex(16)}.${ext}`;
  await c.storage.put(key, bytes, mime);
  const url = `/uploads/${key}`;
  const nowIso = now.toISOString();
  let mediaId = 0;
  try {
    const existing = await c.db.get<Record<string, unknown>>('SELECT id FROM media WHERE path = ? LIMIT 1', [url]);
    if (existing) {
      mediaId = rowInt(existing.id);
    } else {
      mediaId = await c.db.nextId('media');
      await c.db.run(
        `INSERT INTO media (id, name, filename, path, mime_type, size, scene, width, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [mediaId, filenameWithoutExtension(originalName), originalName, url, mime, bytes.length, sceneRaw, width, height, nowIso],
      );
    }
  } catch (err) {
    console.error('[upload] record media failed', err);
    mediaId = 0;
  }
  return { url, filename: originalName, size: bytes.length, mediaId };
}

export async function uploadFile(c: Ctx): Promise<Response> {
  const contentType = c.request.headers.get('Content-Type') || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    throw badRequest('error.file_missing');
  }
  let form: FormData;
  try {
    form = await c.request.formData();
  } catch {
    throw badRequest('error.file_missing');
  }
  const file = form.get('file');
  if (!file || typeof file === 'string') throw badRequest('error.file_missing');
  const stored = await storeUploadedFile(c, file as File, String(form.get('scene') ?? 'common'));
  return ok(c, { url: stored.url, filename: stored.filename, size: stored.size, media_id: stored.mediaId });
}

export async function serveUpload(c: Ctx): Promise<Response> {
  const key = (c.params['*'] || '').replace(/^\/+/, '');
  if (!key || key.includes('..')) throw new ApiError(404, 'error.not_found');
  const obj = await c.storage.get(key);
  if (!obj) throw new ApiError(404, 'error.not_found');
  const headers: Record<string, string> = {
    'Content-Type': obj.contentType || 'application/octet-stream',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Security-Policy': "sandbox; script-src 'none'",
    'X-Content-Type-Options': 'nosniff',
  };
  if (key.toLowerCase().endsWith('.svg')) headers['Content-Disposition'] = 'attachment';
  return new Response(obj.body as unknown as BodyInit, { status: 200, headers });
}

export function registerUploadRoutes(router: Router): void {
  router.post('/api/v1/admin/upload', uploadFile, [requireAdmin(), requireAdminRbac()]);
  router.get('/uploads/*', serveUpload);
}

export { rowInt };
