# Cloudflare 发布路径与发布冻结

站点与内容仓库继续使用各自的 main。默认发布路径保持原状。只有构建和部署均设置 `BLOG_BACKEND=cloudflare` 才走本文路径。此开关选择站点制品和绑定，不会创建后端资源、解开旧端写屏障或启用尚在隔离验证的业务接口。生产切换前须完成全量演练、回退验证和单写端交接。普通预览仅使用独立测试数据。

## 触发与构建

| 入口 | 构建 | 发布 |
| --- | --- | --- |
| 站点 main 的 Workers Builds | `npm run build:workers` | `npm run deploy:verified` |
| 站点收到 `blog-content-updated` 或手动运行 Build updated Blog content | Deploy Hook 请求同一条 main 构建 | 同一套封存与校验 |
| 非 main 分支 | `npm run build:preview` | `npm run deploy:preview`，仅上传独立预览 Worker 版本 |

继续设置 `SKIP_DEPENDENCY_INSTALL=1`、`BLOG_CONTENT_REPOSITORY`、只读的 `BLOG_READ_TOKEN` 与 `HEROUI_AUTH_TOKEN`。每次使用干净检出。构建从私有仓库检出 main，移除远端信息，复核两份源码版本。默认取最新内容，确需固定时使用属于内容 main 的完整 `BLOG_CONTENT_COMMIT`。通知不传正文、提交号或部署凭据。

新路径从同一锁文件派生仅用于安装的依赖集合，运行 `setup:cloudflare`、`build`、`check:cloudflare`、`test:cloudflare`，最后运行 `verify:release` 或 `finalize-preview-build`。构建不加载旧服务地址、部署密钥或旧 CLI。仅依赖旧 SDK 的源库清点与回退测试由过渡期的完整 `npm test` 保留。不得在两个路径间复用 node_modules、dist 或封存文件。

## 环境与预检

| 用途 | 生产 | 预览 |
| --- | --- | --- |
| 读者登录 | `PUBLIC_CLERK_PUBLISHABLE_KEY` 使用正式实例 | `PREVIEW_PUBLIC_CLERK_PUBLISHABLE_KEY` 使用测试实例 |
| 公开搜索 | `AI_SEARCH_PUBLIC_URL` | `PREVIEW_AI_SEARCH_PUBLIC_URL` 显式指定公开只读端点，可共用现有公开搜索资源 |
| 绑定目标 | `BLOG_BACKEND_WORKER`、`BLOG_BACKEND_D1_ID` | `PREVIEW_BLOG_BACKEND_WORKER`、`PREVIEW_BLOG_BACKEND_D1_ID` |
| 部署身份 | `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` | `PREVIEW_CLOUDFLARE_ACCOUNT_ID`、`PREVIEW_CLOUDFLARE_API_TOKEN`，只授权预览资源 |
| 站点 | 既有正式域名 | `PREVIEW_WORKERS_SUBDOMAIN` 只填子域标签，预先创建独立的 tcitry-blog-preview |
| IndexNow | 发布进程和后端 Worker 分别配置相同的 `INDEXNOW_RELEASE_SECRET`，使用随机生成的 64 位小写十六进制字符串 | 不配置签名密钥、投递或发信凭据 |

先配置目标后端。Worker 名以环境名结尾，数据库、附件桶、引用桶、任务队列及死信队列分别使用该名称追加 `-db`、`-attachments`、`-references`、`-tasks`、`-dlq`。后端的 `SITE_ORIGIN` 必须匹配站点来源，预览使用分支别名对应的完整 HTTPS 来源。不同来源的分支需要各自匹配的后端配置。Clerk 发行方、JWT 验签密钥、搜索端点、环境、读写与外部投递开关均在部署前检查。发布进程需要能读取目标设置、D1 环境标记、两个 SQLite Durable Object 命名空间、桶公开状态和队列配置。任一不符即停止。预览不挂生产路由，不上传引用或搜索语料，不调用 IndexNow。

生产还需通过主分支新旧版本判断、历史网址比对、AI Search 预检和 D1 快照检查。生产后端需同时选择 `CHAT_TARGET=cloudflare` 和 `EMAIL_TARGET=cloudflare`，配置 `EMAIL_TOKEN_KEY`。发信开关独立控制。生产开启外部投递时使用 `INDEXNOW_TARGET=cloudflare`。站点只经 `BACKEND` 服务绑定访问相应后端。上传前后复算制品摘要，通过线上版本、HTML、历史地址、404、Feed、sitemap、robots、Markdown、Pagefind 和旧聊天入口检查后，再向私有 R2 更新公开文章的引用元数据，调用签名发布入口并同步公开语料。不要向引用桶写入会话、私有文档或归档。若语料同步未完成，先确认当前线上版本仍匹配，再按[现有发布流程](continuous-deployment.md)补跑。

## 冻结、补跑和故障处理

1. 在站点 GitHub 仓库变量和 Workers Builds 环境分别设置 `BLOG_PUBLISH_FROZEN=1`。前者让通知工作流记录待处理摘要并跳过 Deploy Hook，后者让生产部署命令跳过上传、索引和后端部署。检查已启动的云构建并排空。变量变更不会停止已运行的进程。源端写入、邮件与退订按切换流程单独控制。
2. 内容仍可合并到 Blog main。Git 历史保留每次提交，待处理通知合并为一次补跑。记录冻结前最后成功的站点和内容版本，检查旧 IndexNow 租约已结束后再取最终快照。导入保留主机、验证密钥、原快照字节、状态、时间和计数。禁止用空表或当前站点重建起始基线。
3. 核对唯一写入端和回退点后，先解除 Workers Builds 冻结，再解除 GitHub 冻结。两处值均清空或设为 `0`，取消临时内容版本固定。在站点 main 手动运行一次 **Build updated Blog content**。核对云构建结果与线上 `/blog-release.json` 的两个版本、环境和语料摘要。工作流收到成功响应只表示请求已受理。
4. IndexNow 通过原验证文件响应 GET 和 HEAD。生产发布钩子仅受理 60 秒内签名的空 POST，核对线上标记、页面清单和密钥文件，使用 D1 时钟申请 120 秒租约。无差异不投递。单批超过 10,000 条、摘要变化、超时或服务失败均不推进基线。仅 200 或 202 推进，202 仍待服务商验证。若失败，检查租约与失败阶段，确认当前线上版本后补跑最新构建。服务商可能已收到超时请求，避免并发重试。不得手工清租约、强改快照或通过预览补发。
5. 目标已接收业务写入后，只回退到兼容当前 D1、Durable Objects 和 R2 的已验证应用版本。不要简单清除后端选择开关或用旧备份覆盖新写入。

## 统一单 Worker 拓扑（DEV-3181）

`DEV-3183` 正式切换前，仓库默认仍按 `BLOG_WORKER_TOPOLOGY=split` 走现有双 Worker 路径，确保普通 `main` 构建与内容更新继续安全发布 `tcitry-blog`。需要生成或部署合并单 Worker 时，显式设置 `BLOG_WORKER_TOPOLOGY=unified`：

| 阶段 | `BLOG_WORKER_TOPOLOGY` | 关键变量 | 目标 Worker / 入口 | 路由与域名行为 | 备注 |
| --- | --- | --- | --- | --- | --- |
| 切换前日常（默认） | `split`（或缺省） | `BLOG_BACKEND=cloudflare` | `tcitry-blog` / `worker/index.ts` → `BACKEND` | `yindongliang.com` 归 `tcitry-blog` | 兼容回退路径，不变更既有生产拓扑 |
| 切换前候选上传 | `unified` | `BLOG_UNIFIED_ROUTE_MODE=candidate`，可选 `BLOG_UNIFIED_DEPLOY_ACTION=upload-version` | `BLOG_BACKEND_WORKER` / `worker/unified.ts` | `routes: []`，仅在域名仍归 `tcitry-blog` 时放行 | 跳过线上域名验收、R2 指针切换、IndexNow 与语料同步 |
| 正式接管与切换后 | `unified` | `BLOG_UNIFIED_ROUTE_MODE=custom-domain`；仅首次换绑设 `BLOG_ALLOW_DOMAIN_TAKEOVER=1` | `BLOG_BACKEND_WORKER` / `worker/unified.ts` | `yindongliang.com` Custom Domain | 保留全部线上绑定、变量、密钥、Cron 与隐私日志配置 |

### 生成配置与预检

- 本地干跑配置：`npm run migration:env -- <dev|preview|production> --local --unified [--check]`，生成受限文件 `.generated/wrangler-unified.<env>.json`（`0600`，`account_id: "local-dry-run-only"`，禁止 `services`、`ARCHIVES` 与 `PUBLIC_CONVEX_URL`）。
- 统一目标预检：`scripts/lib/cloudflare-target.mjs` 在 `unified` 模式下额外校验：
  - 无 `service` 自绑定或遗留 `BACKEND` / `EMAIL_BACKEND`；
  - `compatibility_date: "2026-09-07"` 与 `compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"]`；
  - 隐私日志：`observability.redact_query_string: true`、`logs.invocation_logs: false`、`traces.enabled: false`；
  - 生产必须具备 `CLERK_JWT_AUDIENCE`、`CLERK_PRO_PLAN_SLUG` 及 5 项必需 secret（`CLERK_JWT_KEY`、`CLOUDFLARE_API_TOKEN`、`CONSULTATION_ADMIN_TOKEN_IDENTIFIER`、`EMAIL_TOKEN_KEY`、`INDEXNOW_RELEASE_SECRET`）；
  - 生产 Cron 固定 `*/5 * * * *`，Custom Domain 归属与 `routeMode` 精确匹配；
  - 可选 `BLOG_BACKEND_SCRIPT_TAG` 校验脚本 tag 不漂移；
  - `assertBuildsTriggerAlignment` 核对 Builds 触发器数量、分支、仓库、构建/部署命令与 Deploy Hook。
- 生成发布配置时完整继承已核实的线上 plain-text vars，不写入空 vars、不推导新数据库/桶/队列、不修改 DO migration `v1`，也不把 secret 名称写入 `vars`。

### 版本化 R2 引用同步

`syncReferences` 改为两步写入：先上传不可变版本对象 `versions/<corpusHash>.json`，再次复核线上 `/blog-release.json` 未被新版本覆盖后，才切换当前指针 `references.json`。任何一步失败或发布被新版本取代时，线上 `references.json` 保持前一版本不变。

### 回退命令要点

- **切换前 / 候选期**：不设 `BLOG_WORKER_TOPOLOGY`（或设为 `split`），`tcitry-blog` 原路径完全不受影响。
- **接管后仅需回退静态/路由入口**：先确认 D1/DO/R2 兼容，再在受控授权下执行 Custom Domain 反向换绑回 `tcitry-blog`（`override_existing_origin: true`），严禁用旧 D1/DO 快照覆盖新写入，也不得在回退期间重新开启 Convex。
