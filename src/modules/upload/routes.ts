import { requireAdmin, requireAdminRbac } from '../../core/auth';
import { randomHex } from '../../core/crypto';
import { rowInt } from '../../core/db';
import { ApiError, badRequest, ok, type Ctx, type Router } from '../../core/http';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_EXTENSIONS: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
};

function sanitizeScene(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return cleaned || 'common';
}

function extensionOf(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx < 0) return '';
  return filename.slice(idx + 1).toLowerCase();
}

export interface StoredUpload {
  url: string;
  filename: string;
  size: number;
  mediaId: number;
}

export async function storeUploadedFile(c: Ctx, file: File, sceneRaw: string): Promise<StoredUpload> {
  const scene = sanitizeScene(sceneRaw);
  const originalName = file.name || 'file';
  const ext = extensionOf(originalName);
  if (!ext || !ALLOWED_EXTENSIONS[ext]) {
    throw new ApiError(400, 'error.file_type_not_allowed');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length <= 0) throw badRequest('error.file_missing');
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new ApiError(400, 'error.file_too_large');
  }
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const key = `${scene}/${year}/${month}/${randomHex(16)}.${ext}`;
  const mime = ALLOWED_EXTENSIONS[ext];
  await c.storage.put(key, bytes, mime);
  const url = `/uploads/${key}`;
  const nowIso = now.toISOString();
  let mediaId = 0;
  try {
    mediaId = await c.db.nextId('media');
    await c.db.run(
      `INSERT INTO media (id, name, filename, path, mime_type, size, scene, width, height, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
      [mediaId, originalName, originalName, url, mime, bytes.length, scene, nowIso],
    );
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
  return new Response(obj.body as unknown as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': obj.contentType || 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
}

export function registerUploadRoutes(router: Router): void {
  router.post('/api/v1/admin/upload', uploadFile, [requireAdmin(), requireAdminRbac()]);
  router.get('/uploads/*', serveUpload);
}

export { rowInt };
