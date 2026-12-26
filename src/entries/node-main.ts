import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { startNodeServer } from './node';

async function main(): Promise<void> {
  const env: Record<string, unknown> = { ...process.env };
  if (!env.DB_DRIVER) env.DB_DRIVER = 'sqlite';
  if (!env.DATABASE_URL) env.DATABASE_URL = './db/dujiao.db';
  if (!env.JWT_SECRET) env.JWT_SECRET = 'dev-jwt-secret-change-me';
  if (!env.USER_JWT_SECRET) env.USER_JWT_SECRET = 'dev-user-jwt-secret-change-me';
  if (!env.APP_SECRET_KEY) env.APP_SECRET_KEY = 'dev-app-secret-change-me';
  if (!env.MAIL_DEV_MODE) env.MAIL_DEV_MODE = '1';
  if (!env.ADMIN_PATH) env.ADMIN_PATH = '/admin';

  const port = Number(env.PORT || 8787);
  const host = String(env.HOST || '127.0.0.1');
  const staticDir = resolve(process.cwd(), String(env.STATIC_DIR || 'dist'));
  const server = await startNodeServer({
    env: env as any,
    staticDir: existsSync(staticDir) ? staticDir : undefined,
    adminPath: String(env.ADMIN_PATH || '/admin'),
    port,
    host,
  });
  console.log(`[dujiao-edge] API ready at http://${host}:${server.port}/api/v1`);
  console.log(`[dujiao-edge] storefront: http://${host}:${server.port}/  admin: http://${host}:${server.port}${String(env.ADMIN_PATH || '/admin')}`);
  const shutdown = () => {
    void server.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
