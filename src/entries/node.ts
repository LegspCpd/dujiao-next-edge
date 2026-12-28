import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { createApp, handleRequest, isBackendPath, type App } from '../app';
import { createBaseCtx, type AppEnv } from '../core/http';
import { runScheduledJobs } from '../core/jobs';
import { serverConfig, validateAdminPath } from '../core/runtime';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function readBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolveBody(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function headersToObject(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

async function toRequest(req: IncomingMessage, origin: string): Promise<Request> {
  const url = new URL(req.url || '/', origin);
  const method = (req.method || 'GET').toUpperCase();
  const headers = headersToObject(req);
  if (method === 'GET' || method === 'HEAD') {
    return new Request(url.toString(), { method, headers });
  }
  const body = await readBody(req);
  return new Request(url.toString(), { method, headers, body: body.length ? (body as unknown as BodyInit) : undefined });
}

async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    res.setHeader(key, value);
  });
  const setCookies = (response.headers as any).getSetCookie?.() as string[] | undefined;
  if (setCookies && setCookies.length) res.setHeader('set-cookie', setCookies);
  const buf = new Uint8Array(await response.arrayBuffer());
  res.end(Buffer.from(buf));
}

export interface NodeServerOptions {
  env: AppEnv;
  staticDir?: string;
  adminPath?: string;
  port?: number;
  host?: string;
}

export async function createNodeRequestHandler(options: NodeServerOptions): Promise<(req: IncomingMessage, res: ServerResponse) => Promise<void>> {
  const env = options.env;
  const app: App = await createApp(env);
  const staticDir = options.staticDir ? resolve(options.staticDir) : '';
  const adminPath = options.adminPath || serverConfig(env).adminPath;
  const adminPathError = validateAdminPath(adminPath);
  if (adminPathError) throw new Error(`invalid ADMIN_PATH: ${adminPathError}`);

  function serveStatic(pathname: string): { body: Buffer; contentType: string } | null {
    if (!staticDir || !existsSync(staticDir)) return null;
    const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
    const target = resolve(join(staticDir, rel));
    if (!target.startsWith(staticDir)) return null;
    if (existsSync(target) && statSync(target).isFile()) {
      return { body: readFileSync(target), contentType: MIME[extname(target).toLowerCase()] || 'application/octet-stream' };
    }
    return null;
  }

  function serveSpaIndex(pathname: string): { body: Buffer; contentType: string } | null {
    if (!staticDir || !existsSync(staticDir)) return null;
    const isAdmin = pathname === adminPath || pathname.startsWith(adminPath + '/');
    if (isAdmin) {
      const candidates = [join(staticDir, adminPath, 'index.html'), join(staticDir, 'admin', 'index.html')];
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          const html = readFileSync(candidate, 'utf8').replaceAll('__DJ_ADMIN_BASE__', adminPath);
          return { body: Buffer.from(html, 'utf8'), contentType: 'text/html; charset=utf-8' };
        }
      }
      return null;
    }
    const candidate = join(staticDir, 'index.html');
    if (existsSync(candidate)) return { body: readFileSync(candidate), contentType: 'text/html; charset=utf-8' };
    return null;
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = req.headers.host || `127.0.0.1:${options.port || 8787}`;
      const origin = `http://${host}`;
      const request = await toRequest(req, origin);
      const url = new URL(request.url);
      const ip = String(req.socket.remoteAddress || '127.0.0.1');

      if (url.pathname === '/api/cron/tick') {
        const cronCtx = createBaseCtx({ request, env, db: app.runtime.db, cache: app.runtime.cache, storage: app.runtime.storage, ip });
        const result = await runScheduledJobs(app.runtime.db, app.runtime.cache, cronCtx);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ status_code: 0, msg: 'success', data: result }));
        return;
      }

      if (isBackendPath(url.pathname)) {
        const response = await handleRequest(request, env, {
          app,
          ip,
          waitUntil: (p) => {
            void p.catch((err) => console.warn('[node] background task failed', err));
          },
        });
        if (response) {
          await sendResponse(res, response);
          return;
        }
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ status_code: 404, msg: 'Not Found', data: null }));
        return;
      }

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        res.statusCode = 405;
        res.end('Method Not Allowed');
        return;
      }

      const isAdminPath = url.pathname === adminPath || url.pathname.startsWith(adminPath + '/');
      if (isAdminPath) {
        const adminIndex = serveSpaIndex(url.pathname);
        if (adminIndex) {
          res.statusCode = 200;
          res.setHeader('Content-Type', adminIndex.contentType);
          res.setHeader('Cache-Control', 'no-cache');
          res.end(adminIndex.body);
          return;
        }
      }
      const file = serveStatic(url.pathname);
      if (file) {
        res.statusCode = 200;
        res.setHeader('Content-Type', file.contentType);
        res.end(file.body);
        return;
      }
      const index = serveSpaIndex(url.pathname);
      if (index) {
        res.statusCode = 200;
        res.setHeader('Content-Type', index.contentType);
        res.setHeader('Cache-Control', 'no-cache');
        res.end(index.body);
        return;
      }
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not Found');
    } catch (err) {
      console.error('[node] request failed', err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      res.end(JSON.stringify({ status_code: 500, msg: 'Internal Server Error', data: null }));
    }
  };
}

export async function startNodeServer(options: NodeServerOptions): Promise<{ close: () => Promise<void>; port: number }> {
  const handler = await createNodeRequestHandler(options);
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  const port = options.port ?? 8787;
  const host = options.host ?? '127.0.0.1';
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolveListen());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return {
    port: actualPort,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}
