# 构建与发布

下文记录切换前的默认路径。选择 `BLOG_BACKEND=cloudflare` 时，请按 [Cloudflare 发布路径与发布冻结](cloudflare-publication.md) 配置独立后端、预览、封存和内容补跑。

`tcitry-blog` 通过 Cloudflare Workers Static Assets 发布，生产 Worker 名为 `tcitry-blog`。`main` 是唯一生产分支；命令定义以 `package.json` 为准。

## 环境与分支

- 站点 `main`：生产入口，push 会触发 Workers Builds。
- `astro`：迁移历史和本地核对，不对应远端环境。
- `master` / `hugo-book`：迁移前 Hugo 备份，不参与当前发布。
- Blog 内容仓库 `main`：独立更新，通过通知触发站点云端构建。

只有一个生产 Worker（`tcitry-blog`）承接 `yindongliang.com` 流量。`PUBLIC_SITE_ENV=production` 控制产物收录策略，不代表第二个 Cloudflare 环境。非 `main` 分支通过 `wrangler versions upload` 发布 **不承接生产流量** 的预览版本；配置与手动步骤见 [Workers Builds 预览部署](workers-preview-builds.md)。`www.yindongliang.com` 的 301 跳转由 Cloudflare Redirect Rule 维护，不需要额外 Worker。

### 静态资源路由

正常 HTML、脚本、样式和图片优先由 Workers Static Assets 直接返回。构建生成的 `_headers` 给首页和以斜杠结尾的页面加上 Context7 搜索链接。只有 Markdown、`/api/*`、`/404/` 和内部爬虫路径优先执行 Worker。IndexNow 验证文件没有同名静态文件，自动进入 Worker。

保留 `_redirects` 的 301 和 Worker 的完整旧地址表。不要为旧地址生成占位 HTML，否则没有末尾斜杠的地址会先收到 307。不要开启 `not_found_handling: "404-page"`，它可能先于 Worker 回答浏览器导航。未命中的请求由 Worker 先检查大小写和迁移映射、退役状态，再按需读取 `/404/` 模板并返回 HTTP 404。

#### A7S 服务端统计

浏览器统计脚本仍随文章加载。爬虫统计需要生产 Worker 的加密运行时变量 `A7S_SECRET_KEY` 和域名下的一条 URL Rewrite Rule。密钥来自本站 [A7S 服务端设置](https://a7s.ai/docs/server-side.md)，不要放入构建变量或仓库。先发布支持 `/_a7s/` 的 Worker，再启用以下规则。回滚到旧 Worker 前先禁用规则。

- 在 Cloudflare 的 Rules → Overview → URL Rewrite Rules 中使用下方自定义筛选表达式。路径选择 Dynamic，填入 `concat("/_a7s", http.request.uri.path)`，查询字符串保持原样。修改爬虫匹配范围时同步检查 `worker/index.ts`。
- 用普通浏览器和 `curl -A GPTBot` 分别读取相同的公开文章。两者都应返回相同 HTML，只有后者包含 `X-Blog-Route: crawler`。再检查 A7S 统计和 Worker 的上报失败日志。路由头仅证明经过分流。
- Worker 只将命中公开资源的爬虫候选请求异步发送给 A7S，字段包括时间、路径、User-Agent、客户端 IP、来源站点、状态码及可选的 Signature-Agent。过滤 Cookie、查询参数和来源路径。A7S 不可用不会阻塞页面加载。

```text
(http.host eq "yindongliang.com" and http.request.method in {"GET" "HEAD"} and (ends_with(http.request.uri.path, "/") or ends_with(http.request.uri.path, ".xml") or http.request.uri.path in {"/llms.txt" "/llms-full.txt" "/robots.txt"} or starts_with(http.request.uri.path, "/_a7s/")) and not starts_with(http.request.uri.path, "/cdn-cgi/") and (lower(http.user_agent) contains "bot" or lower(http.user_agent) contains "crawl" or lower(http.user_agent) contains "spider" or lower(http.user_agent) contains "slurp" or lower(http.user_agent) contains "scrap" or lower(http.user_agent) contains "fetch" or lower(http.user_agent) contains "preview" or lower(http.user_agent) contains "headless" or lower(http.user_agent) contains "python" or lower(http.user_agent) contains "curl" or lower(http.user_agent) contains "wget" or lower(http.user_agent) contains "http-client" or lower(http.user_agent) contains "httpclient" or lower(http.user_agent) contains "okhttp" or lower(http.user_agent) contains "axios" or lower(http.user_agent) contains "undici" or lower(http.user_agent) contains "go-http" or lower(http.user_agent) contains "java/" or lower(http.user_agent) contains "chatgpt" or lower(http.user_agent) contains "openai" or lower(http.user_agent) contains "claude" or lower(http.user_agent) contains "anthropic" or lower(http.user_agent) contains "perplexity" or lower(http.user_agent) contains "googleother" or lower(http.user_agent) contains "meta-external" or lower(http.user_agent) contains "mistral" or lower(http.user_agent) contains "cohere" or lower(http.user_agent) contains "deepseek" or any(http.request.headers["signature-agent"][*] ne "")))
```

## 配置位置

| 位置 | 配置 | 用途 |
| --- | --- | --- |
| `.env.local` | `PUBLIC_CLERK_PUBLISHABLE_KEY`、`PUBLIC_CONVEX_URL`、`AI_SEARCH_PUBLIC_URL` | 本地 development |
| `.env.production.local` | 同名公开变量 | 手动生产构建的本地覆盖 |
| Cloudflare Build variables | 三项 `PUBLIC_*` | 云端生产构建 |
| Cloudflare Build secrets | `CONVEX_DEPLOY_KEY`、同步或发布所需 secret | 云端部署步骤 |
| Convex development / production | `CLERK_FRONTEND_API_URL`、`CLERK_PRO_PLAN_SLUG`、`CONSULTATION_ADMIN_TOKEN_IDENTIFIER`、`AI_SEARCH_PUBLIC_URL` | 对应后端环境；production 必须单独配置 Pro slug 与咨询作者 identity |
| GitHub Actions secret | `CLOUDFLARE_DEPLOY_HOOK` | Blog 内容更新通知 |

规则：

- Clerk 和 Convex 的 development / production 必须分别配置。
- 前端 `AI_SEARCH_PUBLIC_URL` 与对应 Convex `AI_SEARCH_PUBLIC_URL` 必须指向同一 AI Search public endpoint hostname。
- Clerk 启用 Convex integration；Convex `auth.config.ts` 校验 audience `convex`。
- Secret、Deploy Key、API token 和真实 endpoint 不进入 Git；模板只维护 `.env.example`。
- 本地 env 不会自动更新 Cloudflare 或 Convex Dashboard。

账户与权限变量见 [账户服务](member-services.md)，AI Search 同步凭据见 [AI Search](ai-search.md)。

## 本地 review

```sh
npm run setup
npm run check:local
```

普通 `build` 是 noindex 预览，不得发布到生产域名。需要核对页面时运行 `npm run preview` 和相应浏览器测试；具体检查项见 [本地验收](astro-preview.md)。

推送 `main` 前必须完成：

1. 人工 review diff，并运行 `npm run check:public`。
2. 使用真实 development Clerk/Convex 验收登录、账户隔离和权限负向场景。
3. 验证 AI Search 匿名搜索、登录后 AI 对话、引用过滤及失败恢复。
4. 运行项目 check、test、production build 和 release verify。
5. 确认 production 平台变量已配置且与本次构建一致。

Clerk、Convex 和前端发布不具备跨平台原子性。Schema 或 API 变更必须兼容仍在线的前端，并在发布后立即核验真实链路。

## 手动生产发布

生产发布必须在独立、干净的检出中进行，使用独立依赖、缓存和 `dist/`，并固定已经审查的 Blog 内容提交。

```sh
npm run build:production
npm run verify:release
npm run deploy:verified
```

职责边界：

- `build:production` 生成允许收录的生产产物。
- `verify:release` 校验来源提交、配置、产物和 AI Search 语料并封存 release。
- `deploy:verified` 只上传该封存产物，完成线上核验后尽力同步 AI Search。文章同步失败或只完成一部分不会让这次 verified deploy 失败。

生产构建与验证会比较上一版已发布的累计 URL 清单，阻止未声明的历史地址消失。清单首次启用、迁移与退役规则、离线 preview 限制以及站内 canonical 链接检查见 [公开 URL 与历史兼容](url-lifecycle.md)。

封存后不得重建或修改 `dist/`、配置、引用清单或语料。Wrangler 上传期间如有其他进程可能改写产物，应中止并从新的独立检出重建。

若站点已上传但线上核验失败，在同一封存目录修复外部条件后运行项目定义的 deployment verify；不要手工制造 deployment receipt。AI Search 文章同步是发布后的尽力而为步骤：Workers Builds 变绿只表示 Worker/Convex 与线上核验（含 AI Search corpus/chat API）成功，不等于全部文章已经索引完成。

Workers Builds 的 GitHub check 对应 `deploy:verified` 的硬失败步骤：封存校验、Convex/Worker 部署、`verify-deployment` 和 `verify-ai-search-deployment`。预发布 AI Search dry-run 仍会因凭据、实例或同步计划无法建立而失败。全量文章同步改为 best-effort：在时间预算内尽量提交，超时、中途发布切换或索引未完成会打印 `WARNING`，但退出码为 0。预算内新增文章仍会先全部提交再等待索引。

## Workers Builds

Workers Builds 在 `main` 上运行 `build:workers` / `deploy:verified`；其他分支运行 `build:preview` / `deploy:preview`（见 [Workers Builds 预览部署](workers-preview-builds.md)）。连续合并会并行构建。`deploy:verified` 在 `WORKERS_CI=1` 时先 `git fetch origin main`：封存提交若已是当前 `origin/main` 的祖先，就不再部署 Convex 或 Worker，并成功退出，避免较慢的旧构建覆盖新版本。线上核验失败时，若生产 marker 已是包含本次提交的更新 `main`，同样成功退出。手动回滚不设置 `WORKERS_CI`，仍可发布指定的旧提交。`build:workers` 会：

1. 获取 Blog 远端 `main` 并解析为固定提交；
2. 在隔离目录安装准确依赖；
3. 部署对应 Convex production functions；
4. 构建并验证生产站点；
5. 交给 Cloudflare 上传已经封存的产物。

`deploy:verified` 随后核验线上站点并尽力同步 AI Search。公开主题 CI 或 GitHub Actions 通知成功不等于这次 Workers Builds check 已经成功；check 变绿也不等于 AI Search 已索引完全部公开文章。日常不维护 `BLOG_CONTENT_COMMIT`；它只用于回滚、复现或一次静默回填。

## IndexNow 增量通知

生产构建从 Sitemap 的规范地址生成 `/indexnow-pages.json`。每条记录只有公开路径和 SHA-256 指纹。指纹覆盖标题、描述、正文、封面、外链、标签、分类、发布日期及列表条目的地址。单独修改文件时间、主题脚本或样式不会触发全站推送。纯组件内部变化没有对应的正文变动时，指纹也可能不变。预览不生成清单。

`deploy:verified` 在站点和线上版本核验成功后，从生产 Convex 读取专用的 `INDEXNOW_RELEASE_SECRET`（32 个随机字节编码为 64 位小写十六进制，仅在平台配置）。发布脚本用 HMAC-SHA256 签署时间、版本标记摘要和页面清单摘要，向该部署的 `/indexnow/release` 发送签名请求。签名有效期为 60 秒。入口验证通过后才调用内部操作 `indexNow:publish`，构建凭据无需运行任意内部操作的权限。操作从生产域名读取并核对两者，首次建立基线，此后按上次已受理的清单比较增删改。地址迁移会同时通知旧地址和新地址。没有变化时不请求 IndexNow。

Convex 首次运行生成本站专用验证值。Worker 只在生产域名的对应根目录文本路径返回匹配值。验证路径随 `keyLocation` 提交，勿将验证值或完整路径写入日志。公开的 Convex HTTP 接口只能核对候选值。发布凭据和文章内容不会送到搜索引擎。

提交使用 [IndexNow 全球接口](https://www.indexnow.org/documentation)。HTTP 200 表示收到，202 表示已接收、等待密钥验证，收录情况由搜索引擎决定。提交失败保留原基线，下次成功发布时重新比较。同步失败只产生警告。重叠执行时只允许一个任务持有写入权，超时两分钟后释放。单次差异超过 10,000 条或清单超过 900,000 字节时停止并告警，扩容前请先拆分检查点和批次。

在已配置生产权限的站点检出中用 `npx convex run indexNow:status --prod` 查看最后一次状态、变更数、基线页数和时间。若提示版本不一致，等待边缘节点切换，下一次发布会再次同步。必要时只对已通过线上核验且仍在线的同一版本，用 `npx convex run indexNow:publish --prod` 传入 JSON 参数，`marker` 和 `pages` 分别取封存文件 `.generated/release.json` 中 `assets["blog-release.json"]` 和 `assets["indexnow-pages.json"]`。不要修改基线或手工提交历史页面。

## 一次静默回填

首次把约 800+ 篇公开文章补进 `tcitry-blog-search` 时，不要依赖一次会被取消的超长 Workers Builds 步骤。

每次生产发布会在时间预算内尽量推进索引（默认 8 分钟，可用 `AI_SEARCH_SYNC_BUDGET_MS` 覆盖，单位毫秒）。已索引且 `content_hash` 未变的文章下次会跳过，因此频繁合并也能累积进度。

要在不重新上传 Worker 的情况下，针对**当前已发布**的生产版本一次跑完剩余文章：

1. 打开 `https://yindongliang.com/blog-release.json`，记下 `siteCommit` 与 `contentCommit`。
2. 期间暂停合并站点 `main` 和 Blog 内容更新，避免线上 marker 前进。
3. 在独立检出中 checkout 该 `siteCommit`，设置 `BLOG_CONTENT_COMMIT` 为该 `contentCommit`。
4. 运行 `npm run setup && npm run build:production && npm run verify:release`。确认封存的 revision / `corpusHash` 与线上 marker 一致。
5. 配置与生产发布相同的 `CLOUDFLARE_ACCOUNT_ID` 和受限 `CLOUDFLARE_API_TOKEN`（只放在本地 env 或平台 secret，不要写入 Git）。
6. 运行 `npm run ai-search:sync:published`。

该命令会核验线上 marker、写入 deployment receipt，再执行**无时间预算**的 `--apply`。每次远端写入前仍会核对当前生产 release；若期间有新版本上线，同步会停止，应改用新版本重跑。不要手工编辑 `.generated/deployment.json`。

## Blog 内容更新触发

Blog 仓库发送 `blog-content-updated` repository dispatch。站点 `.github/workflows/content-update.yml` 接收后调用 `CLOUDFLARE_DEPLOY_HOOK`，请求 Workers Builds 从最新 Blog `main` 重新构建。

通知不携带私有内容或凭据，也不把通知中的 SHA 当作构建输入。Deploy Hook 只需配置一次；变更 hook 或工作流后要用一次真实内容更新验证完整链路。

## 发布后核验

- 主域关键页面、历史 URL、404、RSS、sitemap、robots 和 release marker 正确。
- 普通构建未误发，生产页面允许预期的索引策略。
- Clerk 登录、Convex 私人数据隔离、评论、收藏、咨询和通知使用 production 环境。
- AI Search `/search` 与 Convex `/chat/completions` 使用同一 production public endpoint，引用匹配当前发布语料。Workers Builds 变绿不代表全部公开文章已经索引完成。
- 已删除的 `/api/chat` 和 `/api/internal/retrieve` 保持 404。
- Cloudflare、Convex 和浏览器日志中没有凭据、私人正文或跨账户数据。
