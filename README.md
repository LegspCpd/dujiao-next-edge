# dujiao-next-edge

把 [dujiao-next](../) 的后端用 TypeScript 重写并移植到 **Cloudflare Workers** 与 **EdgeOne Makers**（腾讯云中国站 / 国际站同一套部署步骤），前端直接复用原版 Vue 3 店面（`frontend/user`）与后台（`frontend/admin`），源码不做修改。

- 运行时：Cloudflare Workers（单 Worker + Workers Assets） / EdgeOne Makers Cloud Functions（Node.js）+ 静态站点
- 数据库：Cloudflare D1、Neon（HTTP）、任意 PostgreSQL，或本地 SQLite（`node:sqlite`）
- 缓存 / 文件存储：Cloudflare KV、EdgeOne Blob、内存（本地开发）
- 邮件：Resend HTTP API（Workers 可用）、SMTP（Node 运行时）、开发模式打印到日志
- 定时任务：Cloudflare Cron Triggers / EdgeOne schedules → 过期订单与支付清理

## 目录结构

```
src/
  app.ts                 路由装配 + 请求入口
  core/                  基础设施：HTTP 路由、DB 适配器、缓存、鉴权/RBAC、设置、i18n、金额、加密、邮件、定时任务
  modules/               业务模块（catalog / order / payment / wallet / auth / content / upload / admin ...）
  entries/
    cloudflare.ts        Workers fetch + scheduled 入口
    edgeone-lib.ts       EdgeOne Cloud Functions 处理逻辑
    edgeone.ts           EdgeOne onRequest 包装
    node.ts / node-main.ts  本地 Node HTTP 服务（开发 / 自托管）
migrations/
  sqlite/0001_init.sql   SQLite / D1 建表脚本（63 张业务表 + 辅助表）
  postgres/0001_init.sql PostgreSQL / Neon 建表脚本
scripts/
  build.mjs              esbuild 打包 cloudflare / edgeone / node 入口
  build-frontend.mjs     构建原版 user + admin 前端到 dist/
  dev.mjs                本地开发服务器（SQLite + 内存缓存）
  migrate-local.mjs      本地 SQLite / PostgreSQL 迁移
frontend/                原版前端（user / admin），未改源码
wrangler.jsonc           Cloudflare Workers 配置
edgeone.json             EdgeOne Makers 配置
```

## 本地开发

要求 Node.js ≥ 22（推荐 24），pnpm。

```bash
pnpm install
pnpm run dev
```

`pnpm run dev` 会：

1. 首次运行时创建 `db/dujiao.db` 并执行 `migrations/sqlite/0001_init.sql`；
2. 用 esbuild 打包 Node 入口到 `.build/node-server.mjs`；
3. 在 `http://127.0.0.1:8787` 启动服务（API + 静态文件）。

首次启动会自动创建超级管理员 `admin`。默认随机生成密码并打印在启动日志里（`[bootstrap] default admin created username=admin password=...`）；也可以提前指定：

```bash
BOOTSTRAP_DEFAULT_ADMIN_USERNAME=admin BOOTSTRAP_DEFAULT_ADMIN_PASSWORD=your-password pnpm run dev
```

本地默认环境变量（`src/entries/node-main.ts`）：`DB_DRIVER=sqlite`、`DATABASE_URL=./db/dujiao.db`、`MAIL_DEV_MODE=1`、`ADMIN_PATH=/admin`，以及开发用 JWT 密钥。

构建前端产物（输出到 `dist/`，admin 在 `dist/admin/`）：

```bash
pnpm run build:frontend
```

`pnpm run dev` 会自动托管已存在的 `dist/`，未构建时只提供 API。

## 数据库

| 驱动 | `DB_DRIVER` | 说明 |
| --- | --- | --- |
| Cloudflare D1 | `d1`（或留空且绑定了 `DB`） | 绑定名 `DB`，迁移文件在 `migrations/sqlite/` |
| Neon | `neon` | 需要 `DATABASE_URL`（`postgres://...`），走 `@neondatabase/serverless` HTTP |
| PostgreSQL | `pg` | 需要 `DATABASE_URL`，仅 Node 运行时（EdgeOne / 本地） |
| 本地 SQLite | `sqlite` | 仅 Node 运行时，`DATABASE_URL` 为文件路径 |

迁移：

```bash
# 本地 SQLite（默认 ./db/dujiao.db）
pnpm run db:migrate:local

# PostgreSQL / Neon
DATABASE_URL=postgres://... pnpm run db:migrate:postgres

# Cloudflare D1（远程）
pnpm exec wrangler d1 migrations apply dujiao-next --remote
```

## 缓存与文件存储

| 驱动 | `KV_DRIVER` | 说明 |
| --- | --- | --- |
| Cloudflare KV | `kv`（默认，绑定 `KV`） | 缓存 + 上传文件 |
| EdgeOne Blob | `blob` | 通过 `@edgeone/pages-blob` 的 `getStore()`，缓存与上传都走 Blob |
| EdgeOne KV | `edgeone-kv` | 绑定 `KV`（提供 `getWithMetadata` 风格的 API） |
| 内存 | 留空且无绑定 | 本地开发 / 测试 |

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DB_DRIVER` | 是 | `d1` / `neon` / `pg` / `sqlite` |
| `DATABASE_URL` | Neon/PG/SQLite | 数据库连接串或 SQLite 文件路径 |
| `KV_DRIVER` | 否 | `kv` / `blob` / `edgeone-kv`，默认按绑定自动判断 |
| `KV_BINDING` | 否 | KV 绑定名，默认 `KV` |
| `JWT_SECRET` | 生产必填 | 管理员 JWT 签名密钥 |
| `USER_JWT_SECRET` | 生产必填 | 用户 JWT 签名密钥 |
| `APP_SECRET_KEY` | 生产必填 | 敏感字段加密密钥（默认回退 `JWT_SECRET`） |
| `ADMIN_PATH` | 否 | 后台挂载路径，默认 `/admin`（需与前端构建时的 `--admin-path` 一致） |
| `SITE_URL` | 否 | 站点对外地址，用于回调/邮件链接 |
| `TOTP_ISSUER` | 否 | 2FA 发行方名称，默认 `Dujiao-Next` |
| `BOOTSTRAP_DEFAULT_ADMIN_USERNAME` | 否 | 首次启动创建的管理员用户名，默认 `admin` |
| `BOOTSTRAP_DEFAULT_ADMIN_PASSWORD` | 否 | 首次启动创建的管理员密码；不填则随机生成并打印一次 |
| `RESEND_API_KEY` | 否 | Resend 发信密钥（Cloudflare Workers 上发信推荐方式） |
| `MAIL_FROM` | 否 | 发件人地址（Resend） |
| `MAIL_DEV_MODE` | 否 | `1` / `true` 时邮件内容打印到日志，不真正发送 |

> 生产环境务必通过平台密钥管理（`wrangler secret put` / EdgeOne 环境变量）配置 `JWT_SECRET`、`USER_JWT_SECRET`、`APP_SECRET_KEY`、`DATABASE_URL`、`RESEND_API_KEY` 等敏感值，不要写进仓库。

## 部署到 Cloudflare Workers

1. 登录并创建资源：

   ```bash
   pnpm exec wrangler login
   pnpm exec wrangler d1 create dujiao-next
   pnpm exec wrangler kv namespace create KV
   ```

2. 把输出的 `database_id` 与 KV `id` 填入 `wrangler.jsonc`（替换占位值）。

3. 配置密钥：

   ```bash
   pnpm exec wrangler secret put JWT_SECRET
   pnpm exec wrangler secret put USER_JWT_SECRET
   pnpm exec wrangler secret put APP_SECRET_KEY
   pnpm exec wrangler secret put RESEND_API_KEY   # 可选
   pnpm exec wrangler secret put MAIL_FROM        # 可选
   ```

   如果改用 Neon：把 `wrangler.jsonc` 里的 `vars.DB_DRIVER` 改为 `neon`，并 `wrangler secret put DATABASE_URL`，同时执行 `pnpm run db:migrate:postgres`。

4. 构建并部署：

   ```bash
   pnpm run build:frontend
   pnpm run deploy:cloudflare
   ```

   `deploy:cloudflare` 会先打包 `dist-worker/worker.mjs`，再执行 `wrangler deploy`。静态资源来自 `dist/`（`assets.binding = ASSETS`，`run_worker_first = true`，由 Worker 负责双 SPA 回退），定时任务由 `triggers.crons`（默认每 5 分钟）触发 `scheduled`。

5. 首次访问 `https://<worker>.<subdomain>.workers.dev/admin`，用启动日志中的管理员账号登录。

## 部署到 EdgeOne Makers（中国站 / 国际站步骤相同）

1. 把本仓库推到 GitHub，在 EdgeOne Makers 控制台选择「导入 Git 仓库」，选择仓库与 `main` 分支。
2. 构建配置由 `edgeone.json` 覆盖：
   - 安装命令：`pnpm install`
   - 构建命令：`node scripts/build-frontend.mjs && node scripts/build.mjs --target=edgeone`
   - 输出目录：`dist`
   - Node 版本：`22.11.0`
3. 在项目「环境变量」中配置：
   - `DB_DRIVER=neon`（或 `pg`）、`DATABASE_URL=<Neon/PostgreSQL 连接串>`（EdgeOne 的 Cloud Functions 是 Node 运行时，可直接连 PostgreSQL/Neon；也可使用 EdgeOne PostgreSQL）
   - `KV_DRIVER=blob`（使用 EdgeOne Blob 存缓存与上传文件）
   - `JWT_SECRET`、`USER_JWT_SECRET`、`APP_SECRET_KEY`
   - `ADMIN_PATH=/admin`（默认）
   - 可选：`RESEND_API_KEY`、`MAIL_FROM`；或直接在后台配置 SMTP（Node 运行时支持 nodemailer 直连 SMTP）
4. 首次部署前对数据库执行迁移：`DATABASE_URL=... pnpm run db:migrate:postgres`。
5. 部署完成后：
   - 前台：`https://<项目域名>/`
   - 后台：`https://<项目域名>/admin`
   - API：`https://<项目域名>/api/v1/...`

构建脚本会生成 `cloud-functions/_lib/app.js`（单文件后端 bundle）以及 `api/[[default]]`、`uploads/[[default]]`、`health`、`sitemap.xml`、`robots.txt` 五个路由包装文件；`edgeone.json` 的 `rewrites` 负责 `/admin/*` 与前台 SPA 回退，`schedules` 每天触发一次 `/api/cron/tick`（EdgeOne 定时任务最小间隔为一天；过期订单在读取时也会惰性取消）。

> 说明：EdgeOne 的 `rewrites` 只用于 SPA 回退；`/uploads/*`、`/health`、`/sitemap.xml`、`/robots.txt` 由独立函数文件直接响应，不依赖 rewrite 到函数。

## 管理后台路径

原版 admin 前端在 fullstack 构建时把 `__DJ_ADMIN_BASE__` 占位符写入 `index.html`，由后端替换为实际挂载路径。本项目在 `pnpm run build:frontend` 时把占位符替换为 `--admin-path`（默认 `/admin`），并把 admin 的静态资源合并到根 `/assets/`，这样 EdgeOne 的 `/admin/*` SPA 回退不会拦截 admin 资源请求。

如需改后台路径：

```bash
ADMIN_PATH=/dj-mgmt pnpm run build:frontend
```

同时把运行时的 `ADMIN_PATH` 设为相同值（Cloudflare 在 `wrangler.jsonc` 的 `vars`，EdgeOne 在环境变量；EdgeOne 还需同步修改 `edgeone.json` 的 `/admin` 相关 rewrites）。

## CI / 自动构建（GitHub Actions）

仓库自带 `.github/workflows/ci.yml`：每次 push / PR 在 GitHub 托管 runner 上执行 `pnpm install`、`pnpm run typecheck`、`node scripts/build.mjs`（Cloudflare / EdgeOne / Node 三个目标）与 `node scripts/build-frontend.mjs`（原版 user + admin 前端），并把 `dist/`、`dist-worker/`、`cloud-functions/` 作为构建产物上传，本地无需等待完整构建。

- `.github/workflows/deploy-cloudflare.yml`：在仓库 Secrets 配置 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 后，push 到 `main` 或手动触发即可自动执行 D1 迁移并 `wrangler deploy`；未配置密钥时自动跳过。
- EdgeOne Makers 直接连接 GitHub 仓库，由平台按 `edgeone.json` 的构建命令在线构建部署，无需额外 workflow。

## 功能覆盖

后端按原版 Go 的 431 条路由逐条移植（`src/app.ts` 装配，路由对比脚本可核对），包含：

- 公开配置、商品目录（分类 / 商品 / SKU / 会员价 / 专属价 / 批发价 / 促销 / 卡密自动库存）、购物车、订单（预览 / 下单 / 取消 / 退款 / 游客订单 / 发货下载）
- 支付渠道与 11 种网关适配器、支付回调、钱包余额与充值、礼品卡
- 用户认证（邮箱 / 注册验证码 / 找回密码 / 2FA / 会话）、Google 与 Telegram 登录绑定、邮箱换绑、邀请注册
- 推广返利（点击归因、佣金结算、提现审核）、API 凭证申请审核、广告代理、上传与媒体
- 上游站点连接与商品映射、采购单（支付后自动下单 / 轮询 / 定时补投）、对账任务与差异处理
- Telegram 广播与渠道 Bot 配置心跳、分销商（reseller）管理与分销财务
- 渠道 API（`/api/v1/channel/*`：Telegram 身份、目录、订单、支付、钱包、礼品卡、推广、会员等级）
- 上游开放 API（`/api/v1/upstream/*`：ping / 分类 / 商品 / 下单 / 查询 / 取消）与回调接收（`/api/v1/upstream/callback`）
- 管理后台全部接口（RBAC 策略与 `internal/authz/bootstrap.go` 对齐）

## 与原版的关系

- 前端：`frontend/user`、`frontend/admin` 直接复制自 dujiao-next，未修改源码。
- 后端：按原版 Go 的路由、请求/响应结构、金额定点规则、RBAC 策略与设置项用 TypeScript 重写；数据库表结构由原版 GORM 模型导出（`migrations/`）。
- 许可证：GPL-3.0-only，保留原仓库 `LICENSE`。

## 已知差异与限制

- Cloudflare Workers 不支持 SMTP 直连，发信请配置 Resend（`RESEND_API_KEY` + `MAIL_FROM`）或改用 EdgeOne Cloud Functions。
- 系统自更新 / 进程重启在 Serverless 上不可用，相关接口返回 `update_not_supported` / `restart_not_supported`。
- EdgeOne 定时任务最小间隔为一天，Cloudflare Cron 默认每 5 分钟。
- 支付网关适配器按原版协议实现，但上线前请用沙箱/小额真实订单逐一验证签名与回调。
- 无 Redis 环境下，上游下单幂等由 `downstream_order_refs (api_credential_id, downstream_order_no)` 唯一索引保证（替代原版 Redis 锁）。
- 分销商（reseller）租户域名解析与分销订单利润入账尚未接入下单/支付主流程，分销站白标模式需后续补齐。
