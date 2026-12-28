# dujiao-next-edge

把 [dujiao-next](../) 的后端用 TypeScript 重写并移植到 **Cloudflare Workers** 与 **EdgeOne Makers**（腾讯云中国站 / 国际站同一套部署步骤），前端直接复用原版 Vue 3 店面（`frontend/user`）与后台（`frontend/admin`），源码不做修改。

- 运行时：Cloudflare Workers（单 Worker + Workers Assets） / EdgeOne Makers Cloud Functions（Node.js）+ 静态站点
- 数据库：Cloudflare D1、Neon（HTTP）、任意 PostgreSQL，或本地 SQLite（`node:sqlite`）；`DB_DRIVER=auto` 自动判断
- 缓存 / 文件存储：Cloudflare KV、EdgeOne Blob、内存（本地开发）；`KV_DRIVER=auto` 自动判断
- 邮件：Resend HTTP API（Workers 可用）、SMTP（Node 运行时）、开发模式打印到日志
- 定时任务：Cloudflare Cron Triggers / EdgeOne schedules → 过期订单与支付清理、采购单同步、Telegram 广播、分销利润到期确认

## 目录结构

```
src/
  app.ts                 路由装配 + 请求入口
  core/                  基础设施：HTTP 路由、DB 适配器、缓存、鉴权/RBAC、设置、i18n、金额、加密、邮件、定时任务
  modules/               业务模块（catalog / order / payment / wallet / auth / content / upload / admin / reseller ...）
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
  frontend-common.mjs    前端构建/下载共用的 ADMIN_PATH 校验与 admin 入口渲染
  fetch-frontend.mjs     从 GitHub Release 下载预构建前端到 dist/（失败回退本地构建）
  cf-provision.mjs       Cloudflare 构建期自动创建 / 复用 D1 与 KV，并生成 wrangler 配置
  cf-build.mjs           Cloudflare 一键构建：Worker + 预构建前端 + 资源自动开通 + 数据库迁移
  cf-deploy.mjs          Cloudflare 部署（wrangler deploy）
  edgeone-build.mjs      EdgeOne 一键构建：Cloud Functions + 预构建前端 + 数据库迁移
  dev.mjs                本地开发服务器（SQLite + 内存缓存）
  migrate-local.mjs      本地 SQLite / PostgreSQL 迁移
frontend/                原版前端（user / admin），未改源码
wrangler.jsonc           Cloudflare Workers 配置（占位 ID 由构建脚本自动替换）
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

`pnpm run dev` 会自动托管已存在的 `dist/`，未构建时只提供 API。也可以直接下载 CI 发布的最新预构建前端（按当前 commit 匹配 `frontend-<sha>` Release，失败时回退本地构建）：

```bash
pnpm run frontend:fetch
```

## 数据库

`DB_DRIVER` 支持 `auto`（默认推荐）：按 **Neon → 平台原生数据库 → 本地 SQLite** 的顺序自动判断。

| 驱动 | `DB_DRIVER` | 说明 |
| --- | --- | --- |
| 自动 | `auto`（或留空） | 有 `DATABASE_URL` 时优先 Neon（Workers 上固定走 Neon HTTP；Node/EdgeOne 上 Neon 域名走 HTTP、其他连接串走 `pg`）；否则 Cloudflare 用 D1 绑定 `DB`，本地 Node 用 SQLite |
| Cloudflare D1 | `d1` | 绑定名 `DB`，迁移文件在 `migrations/sqlite/` |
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
pnpm exec wrangler d1 migrations apply DB --remote
```

> Cloudflare 与 EdgeOne 的在线构建脚本会在构建阶段自动执行迁移（D1 走 `wrangler d1 migrations apply --remote`，Neon/PostgreSQL 走 `migrate-local.mjs --postgres`），无需手动执行。

## 缓存与文件存储

`KV_DRIVER` 支持 `auto`（默认推荐）：有 KV 绑定就用 KV，EdgeOne 上自动使用 Blob，本地开发回退内存。

| 驱动 | `KV_DRIVER` | 说明 |
| --- | --- | --- |
| 自动 | `auto`（或留空） | Workers KV 绑定 → `kv`；EdgeOne KV 绑定 → `edgeone-kv`；EdgeOne 运行时 → `blob`；其他 → 内存 |
| Cloudflare KV | `kv` | 缓存 + 上传文件，绑定名 `KV` |
| EdgeOne Blob | `blob` | 通过 `@edgeone/pages-blob` 的 `getStore("dujiao-cache")`，缓存与上传都走 Blob；**首次调用时平台自动创建命名空间，后续部署自动复用** |
| EdgeOne KV | `edgeone-kv` | 绑定 `KV`（仅 Edge Functions 可用，Cloud Functions 请用 Blob） |
| 内存 | `memory` | 本地开发 / 测试 |

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `DB_DRIVER` | 否 | `auto`（默认）/ `d1` / `neon` / `pg` / `sqlite` |
| `DATABASE_URL` | Neon/PG/SQLite | 数据库连接串或 SQLite 文件路径；填了它 `auto` 会优先 Neon |
| `KV_DRIVER` | 否 | `auto`（默认）/ `kv` / `blob` / `edgeone-kv` / `memory` |
| `KV_BINDING` | 否 | KV 绑定名，默认 `KV` |
| `JWT_SECRET` | 生产必填 | 管理员 JWT 签名密钥 |
| `USER_JWT_SECRET` | 生产必填 | 用户 JWT 签名密钥 |
| `APP_SECRET_KEY` | 生产必填 | 敏感字段加密密钥（默认回退 `JWT_SECRET`） |
| `ADMIN_PATH` | 否 | 后台挂载路径，默认 `/admin`。Cloudflare / Node 在运行时替换 admin 入口占位符；EdgeOne 在构建期由 `scripts/edgeone-build.mjs` 读取、`fetch-frontend.mjs --static-admin-base` 替换并同步更新 `edgeone.json` rewrites |
| `FRONTEND_RELEASE_TAG` | 否 | 构建期：指定前端 Release tag，默认按当前 commit 匹配 `frontend-<sha>`，无 commit 时用 `frontend-latest` |
| `FRONTEND_REPO` | 否 | 构建期：前端 Release 所在仓库 `owner/repo`，默认 `GITHUB_REPOSITORY` 或 git remote |
| `GITHUB_TOKEN` / `GH_TOKEN` / `FRONTEND_RELEASE_TOKEN` | 私有仓库构建期 | 下载私有仓库 Release 资产用的只读 token（Contents: Read） |
| `FRONTEND_BUNDLE_URL` | 否 | 构建期：直接指定前端 bundle 下载地址，跳过 GitHub Release 查询 |
| `FRONTEND_BUNDLE_TOKEN` | 否 | 构建期：`FRONTEND_BUNDLE_URL` 的 Bearer token（可选） |
| `FRONTEND_WAIT_SECONDS` | 否 | 构建期：等待精确 commit Release 的最长秒数；CI/平台默认 300，本地默认 0 |
| `FRONTEND_PREBUILT` | 否 | 设为 `0` 强制本地构建前端，跳过 Release 下载 |
| `FRONTEND_REQUIRE_PREBUILT` | 否 | 设为 `1` 时下载失败直接报错，不回退本地构建 |
| `FRONTEND_COMMIT_SHA` | 否 | 构建期：覆盖用于匹配 `frontend-<sha>` 的 commit SHA |
| `SITE_URL` | 否 | 站点对外地址，用于回调/邮件链接 |
| `TOTP_ISSUER` | 否 | 2FA 发行方名称，默认 `Dujiao-Next` |
| `BOOTSTRAP_DEFAULT_ADMIN_USERNAME` | 否 | 首次启动创建的管理员用户名，默认 `admin` |
| `BOOTSTRAP_DEFAULT_ADMIN_PASSWORD` | 否 | 首次启动创建的管理员密码；不填则随机生成并打印一次 |
| `RESEND_API_KEY` | 否 | Resend 发信密钥（Cloudflare Workers 上发信推荐方式） |
| `MAIL_FROM` | 否 | 发件人地址（Resend） |
| `MAIL_DEV_MODE` | 否 | `1` / `true` 时邮件内容打印到日志，不真正发送 |
| `RESELLER_ENABLED` | 否 | 开启分销子站白标模式（默认 `false`） |
| `RESELLER_MAIN_HOSTS` | 否 | 主站域名列表（逗号分隔）；开启分销后不在列表且未绑定分销域名的 Host 会返回 404 |
| `RESELLER_TRUSTED_FORWARDED_HOST` | 否 | `true` 时按 `X-Forwarded-Host` 解析租户 |
| `RESELLER_SUBDOMAIN_BASE` | 否 | 分销系统子域名后缀（如 `shop.example.com`） |
| `RESELLER_SELF_APPLY_ENABLED` | 否 | 是否允许用户自助申请分销（默认 `true`） |
| `RESELLER_SETTLEMENT_CONFIRM_DAYS` | 否 | 分销利润待确认天数（默认 `7`） |
| `CORS_ALLOWED_ORIGINS` | 否 | 允许跨域的 Origin 列表（逗号分隔，默认 `*`） |
| `CORS_ALLOWED_METHODS` | 否 | 允许跨域的方法（逗号分隔，默认 `GET,POST,PUT,DELETE,OPTIONS,PATCH`） |
| `CORS_ALLOWED_HEADERS` | 否 | 允许跨域的请求头（逗号分隔，默认与上游 Go 一致） |
| `CORS_ALLOW_CREDENTIALS` | 否 | 是否返回 `Access-Control-Allow-Credentials: true`（默认 `true`） |
| `CORS_MAX_AGE` | 否 | 预检缓存秒数（默认 `600`） |
| `PASSWORD_MIN_LENGTH` | 否 | 密码最小长度（默认 `8`；`0` 表示不限制长度） |
| `PASSWORD_REQUIRE_UPPER` / `PASSWORD_REQUIRE_LOWER` / `PASSWORD_REQUIRE_NUMBER` / `PASSWORD_REQUIRE_SPECIAL` | 否 | 密码复杂度要求（默认 `true/true/true/false`；也兼容 `SECURITY_PASSWORD_POLICY_*` 别名） |
| `UPLOAD_MAX_SIZE` | 否 | 上传文件大小上限（字节，默认 `10485760`） |
| `UPLOAD_ALLOWED_TYPES` | 否 | 允许的上传 MIME 类型（逗号分隔，默认 `image/jpeg,image/png,image/gif,image/webp`） |
| `UPLOAD_ALLOWED_EXTENSIONS` | 否 | 允许的上传扩展名（逗号分隔，默认 `.jpg,.jpeg,.png,.gif,.webp`） |
| `UPLOAD_MAX_WIDTH` / `UPLOAD_MAX_HEIGHT` | 否 | 图片最大宽高（默认 `4096`） |
| `ALLOW_PRIVATE_OUTBOUND` | 否 | 仅本地开发/测试设为 `1` 放行私网出站；生产环境不要设置 |

> 生产环境务必通过平台密钥管理配置 `JWT_SECRET`、`USER_JWT_SECRET`、`APP_SECRET_KEY`、`DATABASE_URL`、`RESEND_API_KEY` 等敏感值，不要写进仓库。

## 部署到 Cloudflare Workers（推荐：控制台连接 Git 仓库自动构建）

不需要在本地克隆、配置或构建。在 Cloudflare 控制台把仓库连上 Worker，填好构建命令和环境变量，之后每次 push 都会自动构建、自动开通/复用资源并部署。

1. 打开 Cloudflare 控制台 → **Workers & Pages** → **Create application** → **Workers** → **Connect to Git**（或先建一个名为 `dujiao-next-edge` 的 Worker，再进 **Settings → Builds → Connect**），选择 `LegspCpd/dujiao-next-edge` 仓库与 `main` 分支。
2. 在 **Build settings** 填写：
   - **Build command**：`node scripts/cf-build.mjs`
   - **Deploy command**：保持默认 `npx wrangler deploy`（构建脚本已在 CI 工作区把 `wrangler.jsonc` 更新为真实资源 ID）
   - **Root directory**：留空（仓库根目录）
3. 在 **Build variables and secrets** 填写环境变量（构建脚本会把下面这些变量同步写入 Worker 的 `vars`，构建与运行时共用一份）：
   - 必填：`JWT_SECRET`、`USER_JWT_SECRET`、`APP_SECRET_KEY`（建议设为 Secret）
   - 首次部署建议：`BOOTSTRAP_DEFAULT_ADMIN_PASSWORD`（管理员初始密码）
   - 可选：`SITE_URL`、`ADMIN_PATH`、`RESEND_API_KEY`、`MAIL_FROM`、`RESELLER_*` 等（见上方环境变量表）
   - 数据库：**什么都不填**即自动使用 D1（`DB_DRIVER=auto`）；想用 Neon 就填 `DATABASE_URL=postgres://...`（`auto` 会优先 Neon，并跳过 D1 开通）
4. 点击 **Save and Deploy**。构建脚本 `scripts/cf-build.mjs` 会依次：
   1. 打包 Worker 到 `dist-worker/worker.mjs`；
   2. 用 Workers Builds 注入的 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 调用 Cloudflare API：按名称查找 D1 数据库 `dujiao-next-edge-db` 与 KV 命名空间 `dujiao-next-edge-cache`，**不存在就创建，已存在就复用**（可用 `CF_D1_DATABASE_NAME` / `CF_KV_NAMESPACE_NAME` 改名）；
   3. 把真实 ID 写回 `wrangler.jsonc`（仅 CI 工作区，不会提交）；
   4. 调用 `scripts/fetch-frontend.mjs` 从 GitHub Release 下载当前 commit 的预构建前端并解压到 `dist/`（等待 CI 发布最多 300 秒；下载失败时回退本地构建）；
   5. 自动执行数据库迁移（D1 远程迁移或 Neon/PostgreSQL 迁移）；
   6. 默认 Deploy command 执行 `npx wrangler deploy` 上线。
5. 首次访问 `https://<worker>.<subdomain>.workers.dev/admin`，用管理员账号登录。

> 前端由 GitHub Actions 在线构建并发布到 Release，Cloudflare 构建脚本只下载预构建产物，不在平台侧重复构建。本仓库是私有仓库时，需要在 **Build variables and secrets** 里添加只读 `GITHUB_TOKEN`（或 `GH_TOKEN` / `FRONTEND_RELEASE_TOKEN`，权限只需 Contents: Read），或设置 `FRONTEND_BUNDLE_URL`；否则下载失败会回退到平台侧本地构建。详见下文「CI / 自动构建」。

> 如果 Workers Builds 自动生成的构建 Token 没有 D1/KV 权限，构建日志会提示：请到 Cloudflare 控制台创建一个带 **Workers Scripts:Edit、D1:Edit、Workers KV Storage:Edit** 权限的 API Token，并在 **Build variables and secrets** 里设置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`。也可以手动创建 D1/KV 并把 ID 填进 `wrangler.jsonc`，再设置 `CF_SKIP_PROVISION=1` 跳过自动开通。

### 可选：本地 / CLI 部署

```bash
pnpm install
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
pnpm run deploy:cloudflare
```

`deploy:cloudflare` = `node scripts/cf-build.mjs && node scripts/cf-deploy.mjs`，同样会自动开通/复用 D1 与 KV、执行迁移并部署（本地会把结果写到 `wrangler.generated.jsonc`，不改动仓库里的 `wrangler.jsonc`）。

### 可选：GitHub Actions 部署（仅 Cloudflare）

仓库自带 `.github/workflows/deploy-cloudflare.yml`：在仓库 Secrets 配置 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`（可选 `DATABASE_URL`、`JWT_SECRET` 等）后，push 到 `main` 或手动触发即可自动执行 `scripts/cf-build.mjs` + `scripts/cf-deploy.mjs`；未配置密钥时自动跳过。该方式只适配 Cloudflare，EdgeOne 请使用平台自带的 Git 仓库导入。

## 部署到 EdgeOne Makers（中国站 / 国际站步骤相同）

同样不需要本地构建，直接让 EdgeOne 连接 GitHub 仓库在线构建部署：

1. 把本仓库推到 GitHub，在 EdgeOne Makers 控制台选择「导入 Git 仓库」，选择仓库与 `main` 分支。
2. 构建配置由 `edgeone.json` 自动覆盖（控制台里无需再填）：
   - 安装命令：`pnpm install`
   - 构建命令：`node scripts/edgeone-build.mjs`（构建 Cloud Functions、下载预构建前端并替换 admin 路径，并在检测到 `DATABASE_URL` 时自动执行 PostgreSQL/Neon 迁移）
   - 输出目录：`dist`
   - Node 版本：`22.11.0`
3. 在项目「环境变量」中配置：
   - `DATABASE_URL=<Neon 或 PostgreSQL 连接串>`（`DB_DRIVER=auto` 会自动识别：Neon 域名走 HTTP，其他连接串走 `pg`；EdgeOne Cloud Functions 是 Node 运行时，可直接连 PostgreSQL/Neon）
   - `JWT_SECRET`、`USER_JWT_SECRET`、`APP_SECRET_KEY`
   - 首次部署建议：`BOOTSTRAP_DEFAULT_ADMIN_PASSWORD`
   - 可选：`SITE_URL`、`ADMIN_PATH`、`RESEND_API_KEY`、`MAIL_FROM`、`RESELLER_*` 等
   - 私有仓库推荐：`GITHUB_TOKEN=<只读 Contents 权限的 GitHub token>`，用于下载 GitHub Release 中的预构建前端；不配置时会回退到 EdgeOne 构建期本地构建前端
   - 缓存无需配置：`KV_DRIVER=auto` 会自动使用 EdgeOne Blob（`getStore("dujiao-cache")` 首次调用时平台自动创建命名空间，后续部署自动复用）
4. 部署完成后：
   - 前台：`https://<项目域名>/`
   - 后台：`https://<项目域名>/admin`
   - API：`https://<项目域名>/api/v1/...`

构建脚本会生成 `cloud-functions/_lib/app.js`（单文件后端 bundle）以及 `api/[[default]]`、`uploads/[[default]]`、`health`、`sitemap.xml`、`robots.txt` 五个路由包装文件；`edgeone.json` 的 `rewrites` 负责 `/admin/*` 与前台 SPA 回退，`schedules` 每天触发一次 `/api/cron/tick`（EdgeOne 定时任务最小间隔为一天；过期订单在读取时也会惰性取消）。

> 说明：
> - EdgeOne 的 `rewrites` 只用于 SPA 回退；`/uploads/*`、`/health`、`/sitemap.xml`、`/robots.txt` 由独立函数文件直接响应，不依赖 rewrite 到函数。
> - EdgeOne KV 目前仅支持 Edge Functions，Cloud Functions 无法使用，因此缓存与上传统一走 Blob。
> - EdgeOne 托管 PostgreSQL 的 Data API（`@edgeone/makers-pg`）不是 PostgreSQL 线协议，本项目未接入；请使用外部 Neon 或其他提供标准连接串的 PostgreSQL。

## 管理后台路径

原版 admin 前端在 fullstack 构建时把 `__DJ_ADMIN_BASE__` 占位符写入 `index.html`，由后端替换为实际挂载路径。本项目在 `pnpm run build:frontend` 时默认保留该占位符，并把 admin 的静态资源合并到根 `/assets/`，这样 SPA 回退不会拦截 admin 资源请求。

- **Cloudflare Workers / Node**：运行时按 `ADMIN_PATH` 校验并替换 `dist/admin/index.html` 里的 `__DJ_ADMIN_BASE__`，因此改后台路径只需设置运行环境变量 `ADMIN_PATH`（Cloudflare 在构建变量或 `wrangler.jsonc` 的 `vars`，Node 在进程环境变量），无需重新构建前端。
- **EdgeOne Makers**：构建期由 `scripts/edgeone-build.mjs` 读取 `ADMIN_PATH`，调用 `scripts/fetch-frontend.mjs --static-admin-base` 把下载到的预构建前端里的占位符替换为实际路径，并自动改写 `edgeone.json` 的 admin rewrites（`/admin`、`/admin/`、`/admin/*` → `/admin/index.html`）。因此 EdgeOne 改后台路径时，在项目环境变量里设置 `ADMIN_PATH` 后重新部署即可，不需要手工改 `edgeone.json`。

`ADMIN_PATH` 必须满足与原版 `web.admin_path` 相同的约束：以 `/` 开头、不能是 `/`、不能以 `/` 结尾、每段只允许 `[A-Za-z0-9._~@-]`、不能包含 `.`/`..`，且不能与 `/api`、`/uploads`、`/health` 冲突；非法值会在启动或构建时直接报错。

## CI / 自动构建（GitHub Actions）

仓库自带 `.github/workflows/ci.yml`，分为两个并行 job：

- `backend`：`pnpm install`、`pnpm run typecheck`、`node scripts/build.mjs`（Cloudflare / EdgeOne / Node 三个目标），上传 `dist-worker/`、`cloud-functions/`；
- `frontend`：`node scripts/build-frontend.mjs` 构建原版 user + admin 前端，上传 `dist/`；在 push `main` 或手动触发时，把 `dist/` 打包为 `dujiao-frontend-dist.tar.gz` 并附带 `frontend-manifest.json`，发布到 GitHub Release：
  - `frontend-<完整 commit sha>`：精确对应某次提交的前端产物；
  - `frontend-latest`：滚动更新的最新前端产物（`frontend-manifest.json` 记录实际 commit）。

PR 只构建和校验，不发布 Release。Cloudflare / EdgeOne 的构建脚本 `scripts/cf-build.mjs`、`scripts/edgeone-build.mjs` 会先构建后端，再调用 `scripts/fetch-frontend.mjs` 下载当前 commit 对应的 `frontend-<sha>` Release（必要时等待 CI 发布，默认最多 300 秒），解压到 `dist/`；EdgeOne 额外用 `--static-admin-base` 替换 admin 路径。下载失败时回退到本地 `scripts/build-frontend.mjs`，保证部署不中断；设置 `FRONTEND_REQUIRE_PREBUILT=1` 可禁止回退。

私有仓库的 Release 资产需要认证：在 Cloudflare Workers Builds 的 **Build variables and secrets** 或 EdgeOne 项目环境变量里添加只读 `GITHUB_TOKEN`（或 `GH_TOKEN` / `FRONTEND_RELEASE_TOKEN`，只需 Contents: Read），或设置 `FRONTEND_BUNDLE_URL` 指向可直接下载的 `dujiao-frontend-dist.tar.gz`；否则平台构建会回退到本地构建前端。GitHub Actions 的 `deploy-cloudflare.yml` 已自动传入 `GITHUB_TOKEN`。

如果平台构建环境没有注入 commit SHA 且没有 `.git`，可设置 `FRONTEND_COMMIT_SHA` 或 `FRONTEND_RELEASE_TAG`；如果平台没有设置 `CI` 等环境变量导致不等待 Release，可显式设置 `FRONTEND_WAIT_SECONDS=300`。

- 正式部署优先使用 **Cloudflare Workers Builds 连接 Git 仓库** 与 **EdgeOne Makers 导入 Git 仓库**（见上文），两者都在平台侧在线构建，不需要本地构建或推送产物。
- `.github/workflows/deploy-cloudflare.yml` 仅作为 Cloudflare 的可选备用部署方式，未配置密钥时自动跳过。

## 功能覆盖

后端按原版 Go 的 431 条路由逐条移植（`src/app.ts` 装配，路由对比脚本可核对），包含：

- 公开配置、商品目录（分类 / 商品 / SKU / 会员价 / 专属价 / 批发价 / 促销 / 卡密自动库存）、购物车、订单（预览 / 下单 / 取消 / 退款 / 游客订单 / 发货下载）
- 支付渠道与 11 种网关适配器、支付回调、钱包余额与充值、礼品卡
- 用户认证（邮箱 / 注册验证码 / 找回密码 / 2FA / 会话）、Google 与 Telegram 登录绑定、邮箱换绑、邀请注册
- 推广返利（点击归因、佣金结算、提现审核）、API 凭证申请审核、广告代理、上传与媒体
- 上游站点连接与商品映射、采购单（支付后自动下单 / 轮询 / 定时补投）、对账任务与差异处理
- Telegram 广播与渠道 Bot 配置心跳、分销商（reseller）管理与分销财务
- 分销子站白标租户：按 Host 解析分销域名（缓存 + 负缓存）、分销价展示与下单定价（SKU → 商品 → 默认加价 → 继承底价）、未上架商品/SKU 隐藏与下单拦截、自交易风控（店主/关联账号不计利润）、订单快照、支付成功利润入账（待确认）、退款按比例扣减利润、到期确认转可用、公开站点配置按租户覆盖（品牌/联系方式/公告/页脚/导航/SEO，清空主站脚本）、支付回跳地址按租户域名生成、主站专属能力（推广返利、分销控制台）在子站禁用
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
- 分销子站开启（`RESELLER_ENABLED=true`）后，主站域名必须在 `RESELLER_MAIN_HOSTS` 中，否则未匹配分销域名的 Host 会按原版行为返回 404 `site unavailable`。
- EdgeOne 托管 PostgreSQL 的 Data API 未接入，EdgeOne 部署请使用 Neon 或标准 PostgreSQL 连接串。
