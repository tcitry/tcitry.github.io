# Workers Builds 预览部署

下文记录切换前的默认路径。选择 `BLOG_BACKEND=cloudflare` 时，请按 [Cloudflare 发布路径与发布冻结](cloudflare-publication.md) 配置独立后端、预览、封存和内容补跑。

非 `main` 分支的 push 和 pull request 可以通过 Cloudflare Workers Builds 生成 **Version URL** 预览。预览 Worker 不承接生产流量，前端连接 **共享 staging Convex** 与 **Clerk development（`pk_test_`）**，且 **不会** 同步 AI Search 索引或写入生产 Convex（`hushed-mallard-700`）。

## 命令

| 分支 | 构建命令 | 部署命令 |
| --- | --- | --- |
| `main` | `npm run build:workers` | `npm run deploy:verified` |
| 其他分支 | `npm run build:preview` | `npm run deploy:preview` |

`build:workers` / `deploy:verified` 在非 `main` 分支会立即失败；`build:preview` / `deploy:preview` 在 `main` 分支或 `PREVIEW_*` 指向生产配置时会立即失败。Workers Builds 的生产与非生产分支 **共享** 同一组变量与密钥，因此预览构建会 **忽略并剥离** 环境中的生产 `CONVEX_DEPLOY_KEY`、`wrangler.jsonc` 生产 `PUBLIC_*`、`AI_SEARCH_PUBLIC_URL` 与 Clerk 凭据，只使用 `PREVIEW_*` 映射出的 staging 值。`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 等 Cloudflare 凭据仅传给 `wrangler versions upload`；npm、Astro、内容渲染与 Convex CLI 子进程不会收到 Cloudflare 或 Convex deploy key。

Workers Builds 通过 `WORKERS_CI_BRANCH` 识别分支（见 [Cloudflare 文档](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#environment-variables)）。

## 预览流程

1. `build:preview`：检出私有 Blog 内容，以 `PUBLIC_SITE_ENV=preview` 构建 noindex 站点，校验 staging reader 配置，封存 `.generated/preview-build.json`。
2. `deploy:preview`：用 staging deploy key 将 Convex functions 部署到共享 staging deployment；随后执行 `wrangler versions upload`，用 `--var` 覆盖 Worker 运行时 `PUBLIC_*` 变量，并用 `--preview-alias`（由分支名派生）发布 **不承接生产流量** 的 Worker 版本。

预览 URL 形如 `https://<alias>-tcitry-blog.<subdomain>.workers.dev`。Workers Builds 也会在 PR 上评论 Version URL。

## AI Search binding

`wrangler.jsonc` 中的 `ai_search` binding（`BLOG_SEARCH` → `tcitry-blog-search`）会随版本上传保留，但当前 `worker/index.ts` **未使用** 该 binding（仅服务静态 `ASSETS`）。匿名搜索走 Pagefind；登录后对话走 staging Convex 配置的 `AI_SEARCH_PUBLIC_URL`。

因此预览继承的是对生产 AI Search 实例的 **只读** binding 配置，但预览部署 **从不** 运行 `sync-ai-search.mjs`。若未来 Worker 代码开始使用 `BLOG_SEARCH`，需要重新评估是否应为预览使用独立实例或移除 binding。

## 所有者手动配置清单

按顺序完成以下步骤（与 Cloudflare Dashboard 中的 Workers Builds 设置一致）：

### 1. 共享 staging Convex

1. 在 Convex Dashboard 创建或选定一个 **非生产** deployment（不是 `hushed-mallard-700`），供所有 PR 预览共用。
2. 为该 deployment 生成 **deploy key**（`dev:…` 格式），记下 deployment URL（`https://<name>.convex.cloud`）。

### 2. Staging Convex 环境变量

在 staging deployment 的 Convex Dashboard → Settings → Environment Variables 中配置（与本地 development 同类，但使用 staging 专用值）：

- `CLERK_FRONTEND_API_URL` — Clerk **development** 实例的 Frontend API URL（与 `pk_test_` 匹配）
- `CLERK_PRO_PLAN_SLUG` — development Billing plan slug（若需验收 Pro）
- `CONSULTATION_ADMIN_TOKEN_IDENTIFIER` — development 咨询作者 identity（若需验收咨询）
- `AI_SEARCH_PUBLIC_URL` — 与 `PREVIEW_AI_SEARCH_PUBLIC_URL` 相同的 AI Search public endpoint（origin 或 `/search`）
- `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` — Workers AI（助手对话），若 staging 需要真实生成
- 邮件通知仅保存偏好。预览环境不配置 `CLOUDFLARE_EMAIL_*`，保持外发关闭。

`deploy:preview` 会校验 `CLERK_FRONTEND_API_URL` 与 `AI_SEARCH_PUBLIC_URL` 是否与构建侧封存配置一致；不会自动写入这些变量。

### 3. Clerk development 实例

1. 使用现有 Clerk **development** 实例（`pk_test_` publishable key）。
2. 在 Clerk Dashboard 允许的来源中加入 `https://*.workers.dev`（以及需要的 preview 域名模式）。
3. 保留 Google、邮箱等既有登录方式；仅 GitHub 保持禁用。

### 4. Cloudflare Workers Builds

在 Worker `tcitry-blog` → **Settings** → **Builds**：

1. 启用 **non-production branch builds**（非 `main` 分支构建）。
2. 生产分支（`main`）保持：
   - Build command: `npm run build:workers`
   - Deploy command: `npm run deploy:verified`
3. 非生产分支设置：
   - Build command: `npm run build:preview`
   - Deploy command: `npm run deploy:preview`

### 5. Workers Builds 变量与密钥

生产与非生产构建 **共享** 同一组 Build variables / secrets。预览专用值使用 `PREVIEW_*` 前缀，避免与 `wrangler.jsonc` 中的生产 `PUBLIC_*` 混淆。

**Build variables（非密钥）**

| 变量 | 说明 |
| --- | --- |
| `BLOG_CONTENT_REPOSITORY` | 私有 Blog 仓库 `owner/repo` |
| `SKIP_DEPENDENCY_INSTALL` | 固定为 `1` |
| `PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk development `pk_test_` key |
| `PREVIEW_PUBLIC_CONVEX_URL` | 共享 staging Convex URL（非 `hushed-mallard-700`） |
| `PREVIEW_AI_SEARCH_PUBLIC_URL` | staging 构建与 Convex 共用的 AI Search public endpoint |

**Build secrets**

| Secret | 说明 |
| --- | --- |
| `BLOG_READ_TOKEN` | 克隆私有 Blog 内容 |
| `HEROUI_AUTH_TOKEN` | HeroUI Pro 安装 |
| `PREVIEW_CONVEX_DEPLOY_KEY` | staging Convex deploy key（`dev:…`，非 `prod:`） |
| `CONVEX_DEPLOY_KEY` | 生产 deploy key（仅 `main` 部署使用） |
| `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN` | 仅生产 `deploy:verified` 的 AI Search 同步需要 |

生产构建仍使用 `PUBLIC_CLERK_PUBLISHABLE_KEY`、`PUBLIC_CONVEX_URL`、`AI_SEARCH_PUBLIC_URL`（可与 `wrangler.jsonc` vars 一致或由 Dashboard 覆盖）。

### 6. 验证

1. 向非 `main` 分支 push，确认 Workers Builds 使用 `build:preview` / `deploy:preview` 成功。
2. 打开 PR 评论中的 preview URL，确认页面为 noindex，Clerk 登录走 development，Convex 数据写入 staging。
3. 确认未触发 AI Search 文章同步，生产站点与 `hushed-mallard-700` 无变化。

## 统一单 Worker 预览交接与实测结果（DEV-3181 → DEV-3177）

包含 Durable Object 类（`ChatSession` / `RealtimeRoom`）的合并包 `worker/unified.ts` **不支持** `wrangler versions upload --preview-alias` 生成 Version URL。切换至统一单 Worker 预览时，请使用 `BLOG_WORKER_TOPOLOGY=unified` 与以下配置：

| 变量 | 说明 |
| --- | --- |
| `BLOG_WORKER_TOPOLOGY` | 设为 `unified` |
| `PREVIEW_DEPLOY_STRATEGY` | `isolated-worker`（**当前唯一已验证可用策略**，部署到隔离测试 Worker `https://<worker>.<subdomain>.workers.dev`）；`cloudflare-preview` 在 Wrangler `4.155.0` open beta 下需额外 `"previews"` 配置块，且提示 Queue consumers 与 Durable Objects 存在限制/遗漏，暂不用于合并包 |
| `PREVIEW_LOCK_BRANCH` | 推荐设为当前预览分支名；设置后拒绝其他分支覆盖同一隔离预览 Worker（已实测反例 exit `1`） |
| `PREVIEW_BLOG_BACKEND_WORKER` | 隔离预览 Worker 名称（以 `-preview` 结尾，不得与生产相同），当前为 `tcitry-blog-backend-preview` |
| `PREVIEW_BLOG_BACKEND_D1_ID` | 隔离测试 D1 UUID（不得与生产相同） |
| `PREVIEW_BLOG_BACKEND_SCRIPT_TAG` | 可选；锁定目标预览脚本 tag |
| `PREVIEW_CLOUDFLARE_ACCOUNT_ID` / `PREVIEW_CLOUDFLARE_API_TOKEN` | 仅授权预览资源的独立部署凭据 |
| `PREVIEW_WORKERS_SUBDOMAIN` | `workers.dev` 子域标签 |
| `PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk development `pk_test_` key |
| `PREVIEW_AI_SEARCH_PUBLIC_URL` | 公开只读搜索端点 |

非生产 Workers Builds 触发器所需密钥（与生产隔离，不在 Git 提交真实值）：

- `BLOG_READ_TOKEN`：读取私有 `Blog` 内容仓
- `HEROUI_AUTH_TOKEN`：安装私有依赖 `@heroui-pro/react`
- `PREVIEW_CLOUDFLARE_API_TOKEN`：仅授权隔离预览 Worker / D1 / R2 / Queues 的部署令牌

规范 URL 与来源校验规则：
- 隔离预览的规范 origin 固定为 `https://<PREVIEW_BLOG_BACKEND_WORKER>.<PREVIEW_WORKERS_SUBDOMAIN>.workers.dev`（当前为 `https://tcitry-blog-backend-preview.iuv.workers.dev`）。
- `worker/lib/identity.ts`、`worker/lib/site-router.ts`、`scripts/lib/cloudflare-target.mjs` 与 `scripts/lib/cloudflare-publish.mjs` 统一使用 `matchesSiteOrigin(stage, configuredOrigin, requestOrigin)` 校验 `SITE_ORIGIN` / `BLOG_SITE_ORIGIN` / JWT `azp`；缺少 `azp`、`azp` 指向其他域名、伪造 `Origin` 或 `sec-fetch-site: cross-site` 均被拒绝。
- 旧占位 Worker `tcitry-blog-preview` 保留至 `DEV-3184` 统一退役，本阶段不删除。

边界约束：
- 合并预览配置不包含 `services`（无 `BACKEND`）、不包含 `ai_search` 绑定、不包含生产 `triggers.crons`、不调用 IndexNow、不写入 R2 `references.json`、不同步 AI Search 语料。
- `deploy:preview` 上传后使用剥离 Cloudflare 凭据的环境运行 `scripts/verify-deployment.mjs --env preview --origin <preview-origin>`，校验 `noindex` 与 `/blog-release.json` 版本一致。

### DEV-3177 实测记录（2026-12-31，UTC）

- 分支：`feat/dev-3177-single-worker-preview`（内容提交 `c7526fbef`，1,459 页）。
- 策略：`PREVIEW_DEPLOY_STRATEGY=isolated-worker`（`wrangler preview` open beta 因缺少 `"previews"` 块及 DO/Queue 限制被拒绝）。
- 分支锁反例：`PREVIEW_LOCK_BRANCH=feat/other-branch` 退出码 `1`，拒绝覆盖。
- 路由与静态验收：`verify-deployment.mjs --env preview` 全部通过（28/28 页面、7/7 feeds/sitemap、40/40 sitemap URL、480/480 重定向、2/2 退役 URL、56/56 资源/搜索、noindex 与 404）；`/api/v1/health` 返回 `200` 与 `x-backend-compat: prod-v2`；`/indexnow-pages.json`、`POST /indexnow/release`、`/api/chat`、`/api/internal/retrieve`、`/agents/anything` 均返回 `404`。
- 身份与隔离读写验收：Clerk dev JWT 含精确 `azp` 匹配预览 origin，无 `azp` 的后端会话 JWT 被拒（`401`），伪造 `Origin` / `cross-site` 被拒（`404`）；`/api/v1/me/membership` 与 `/api/v1/me/consultation-role` 返回 `200`；预览 D1 收藏增查删、预览 R2 附件上传/读取/废弃（删后 `404`）、预览 DO `ChatSession` 增查列删（删后 `404`）全部通过，临时会话已吊销。
- 生产零影响复核：`yindongliang.com/blog-release.json`、生产 D1（`bookmarks: 0`、`chats: 14`、`outbox: 0`、`attachment_uploads: 0`）与生产 R2 附件桶（`0`）均未发生变化。
