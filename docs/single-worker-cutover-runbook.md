# 单 Worker 合并发布与回退操作手册（DEV-3182 → DEV-3183）

本手册为公开脱敏操作清单，用于将 `yindongliang.com` 从「站点 Worker + 后端 Worker」双 Worker 架构原地切换为**单 Worker 架构**（保留生产后端 Worker 身份 `tcitry-blog-backend-production`），确保 D1、Durable Objects（`ChatSession`、`RealtimeRoom`）、私有 R2 与 Queues **原地保留、零数据迁移**。

> [!IMPORTANT]
> 本手册及演练通过本身**不构成**生产切换授权。执行 `DEV-3183` 域名接管、`DEV-3184` 旧 Worker 退役与 `DEV-3139` 最终剥离前，必须取得所有者明确确认。

## 1. 角色与版本配对表

| 阶段 / 拓扑 | 承接域名 `yindongliang.com` 的 Worker | 业务/API 处理 Worker | 静态资源与路由表 | 关键环境变量 / 开关 |
| --- | --- | --- | --- | --- |
| 切换前（现网 `split`） | `tcitry-blog`（`worker/index.ts`） | `tcitry-blog-backend-production`（`worker/backend.ts`） | `tcitry-blog` `ASSETS` | `BLOG_WORKER_TOPOLOGY=split`、`BACKEND` Service Binding |
| 过渡兼容（失败路径 #1） | `tcitry-blog`（`worker/index.ts`） | `tcitry-blog-backend-production`（`worker/unified.ts`） | `tcitry-blog` `ASSETS` | 域名尚未切换时，旧站点经 `BACKEND` 仍可访问新合并后端 `/api/v1/*` |
| 目标态（`unified` 单 Worker） | `tcitry-blog-backend-production`（`worker/unified.ts`） | 进程内直调 `handleBackendFetch` | `tcitry-blog-backend-production` `ASSETS`（含 `run_worker_first`） | `BLOG_WORKER_TOPOLOGY=unified`、`APP_ENV=production`、`SITE_ORIGIN=https://yindongliang.com`、`BACKEND_READS_ENABLED=true`、`BACKEND_WRITES_ENABLED=true` |
| 回退基线（拆分生产基线） | `tcitry-blog`（`worker/index.ts`） | `tcitry-blog-backend-production`（`6a4d3f8abbd49a4ddc4f38f353b3b1c4bf5dcf00`） | `tcitry-blog` `ASSETS` | 仅回退代码与域名，**严禁回灌旧备份覆盖新写入** |

固定依赖边界：
- `tcitry-blog-mcp`（`mcp.yindongliang.com`）保持独立，不纳入合并，也不在 `DEV-3183`/`DEV-3184` 中修改。
- `tcitry-blog-backend-preview`（`https://tcitry-blog-backend-preview.iuv.workers.dev`）为独立隔离预览环境（`isolated-worker`），与生产 D1/R2/DO/Queues/Clerk 完全隔离。
- 旧占位 Worker `tcitry-blog-preview` 保留至 `DEV-3184` 统一退役。

## 2. 切换前准入条件（Go / No-Go）

以下任一项不满足，结论即为 **No-Go（禁止切换）**：

1. **备份与独立恢复**：最新生产加密备份已完成并经双 AES-256 卷独立恢复校验（`ok: true`、`independentMatch: true`、`0` FK 违例、`0` 残留挂载），且 Keychain 密钥未被重新生成。
2. **两轮清洁隔离演练**：`DEV-3182` 连续两轮均满足：
   - 产物一致性比对 `diffCount === 0`、`aiDiffCount === 0`、`corpusHashMatch === true`、`leakHits === []`、`convexHits === []`；
   - `npm run check:cloudflare`、`npm run test:cloudflare`、`npm run migration:test`、`npm run migration:rehearsal`、`npm test`、`npm run check:public` 全部退出 `0`；
   - 演练负载 `unexpected === 0`、`oldestOutboxAfterDrainMs === null`；
   - 隔离域名正向接管与写后反向回退均通过，已确认写入零丢失。
3. **凭据与构建对齐**：目标单 Worker 已确认具备 5 项生产密钥及 `CLERK_JWT_AUDIENCE`、`CLERK_PRO_PLAN_SLUG`，Workers Builds 触发器与 `BLOG_WORKER_TOPOLOGY=unified` 对齐。
4. **回退锚点保留**：已记录切换前 `tcitry-blog` 与 `tcitry-blog-backend-production` 的确切 Version ID / Git SHA，旧站点 Worker 至少在观察期内保持可回切状态。
5. **明确授权**：已获得所有者对 `DEV-3183` 生产切换的明确书面确认。

## 3. 生产切换步骤（DEV-3183）

1. **基线快照与只读核对**
   - 运行 `node scripts/check-single-worker-baseline.mjs --live`，确认 `ok: true`、`otherServiceCallers: 0`、目标脚本 tag 与线上 `/blog-release.json` 一致。
   - 执行一次生产只读加密备份并校验 `converged: true`。
2. **发布兼容合并候选包（暂不切域名）**
   - 保持 `yindongliang.com` 仍指向 `tcitry-blog`，使用 `BLOG_WORKER_TOPOLOGY=unified` 与 `candidate` 模式将合并包原地发布至 `tcitry-blog-backend-production`（保留现有生产 `vars`、`secrets`、D1、R2、DO、Queues 与 Cron `*/5 * * * *`）。
   - 验证过渡兼容态（失败路径 #1）：现网 `yindongliang.com` 经 `BACKEND` Service Binding 访问 `/api/v1/health` 返回 `200` 与 `x-backend-compat: prod-v2`，静态页与业务读写正常。
3. **原地直接接管 Custom Domain（零删除窗口）**
   - 通过 Cloudflare Workers Domains API（`PUT /accounts/<ACCOUNT_ID>/workers/domains`，请求体必须携带 `"override_existing_origin": true`，否则返回 HTTP `409` / 错误码 `100116`）将 `yindongliang.com` 的 `service` 直接原子重绑至 `tcitry-blog-backend-production`（同一次调用完成切换，避免先删后建造成的 DNS/TLS 中断）。
4. **切换后即时验收**
   - 运行 `node scripts/verify-deployment.mjs --env production --origin https://yindongliang.com`，核对页面、重定向、退役 URL、feeds、sitemap、Pagefind 与 `/blog-release.json`。
   - 核对 `/api/v1/health` → `200`（`x-backend-compat: prod-v2`）、`/indexnow-pages.json` → `404`、`/agents/*` → `404`、`/api/chat` → `404`、Clerk 生产登录/会员/书签/评论/助手读写与日志零敏感信息。
   - 确认 R2 `references.json` 版本化同步与 Cron 正常触发，且无异常队列堆积。
5. **切换 Workers Builds 单流水线**
   - 按 `docs/cloudflare-publication.md` 将 `main` 构建触发器对齐到 `tcitry-blog-backend-production`（`BLOG_WORKER_TOPOLOGY=unified`），保持旧 `tcitry-blog` 暂停自动覆盖但保留当前版本作为回退锚点，直至 `DEV-3184` 观察期结束。

## 4. 回退步骤与阈值

### 触发回退阈值
- `5xx` 错误率连续 3 分钟 > `1%` 或 `/api/v1/health` 连续 2 次非 `200`；
- 出现任何认证越权、跨账户数据泄漏、`azp`/`origin` 校验失守或敏感信息入日志；
- 关键业务写入（收藏、评论、附件、AI 对话）连续失败或确认写入丢失；
- `outbox` 最老待处理事件年龄持续超过 `15` 分钟且未收敛。

### 失败路径 #1：域名尚未切至合并 Worker
1. 将 `tcitry-blog-backend-production` 回滚至切换前 Version ID（`worker/backend.ts` 或兼容基线）。
2. 验证 `yindongliang.com/api/v1/health` 恢复 `200` 与静态/业务正常。

### 失败路径 #2：域名已切换且合并 Worker 已受理新写入
1. 若需紧急止血，先将 `BACKEND_WRITES_ENABLED=false`（保留只读核查能力），确认在途请求排空。
2. 通过 `PUT /accounts/<ACCOUNT_ID>/workers/domains`（必须携带 `"override_existing_origin": true`）将 `yindongliang.com` 直接原子切回旧站点 `tcitry-blog`（保持其 `BACKEND` Service Binding 指向 `tcitry-blog-backend-production`）。
3. **仅在 schema 兼容前提下**回滚 `tcitry-blog-backend-production` 代码至上一兼容版本（如 `6a4d3f8ab` 或切换前版本）；**严禁回灌旧 D1/DO/R2 备份**，保留已受理的所有新增、修改、删除、退订与未发送队列项。
4. 恢复 `BACKEND_WRITES_ENABLED=true`，核对切换期间的新增/删除数据仍完整可读、队列重放幂等（`deliveries === 1`）且无重复外发。

### 可用回退时限
- 代码与域名回退（共享原地 D1/DO/R2 schema）：**观察期内即时可用**（目标 RTO < 2 分钟，无需数据迁移）。
- 若后续 `DEV-3139` 删除了旧 `tcitry-blog` 或引入了不可逆 schema 变更，则必须在变更前重新建立备份与回退窗口。

## 5. 两轮清洁隔离演练汇总（DEV-3182，2026-12-31 UTC）

基线提交 `4d031ded2`；固定内容提交 `c7526fbef`（1,459 页）；拆分回退基线 `6a4d3f8ab`（DEV-3178）。

| 指标 | Round 1 | Round 2 |
| --- | --- | --- |
| 无 Convex 双端构建 & 产物比对 | `5925/5925` 文件，归一化 `astro-island uid` 后 `diffCount: 0`；AI Search `aiDiffCount: 0`；`corpusHash` 一致；`leakHits: []`、`convexHits: []` | `5925/5925` 文件，仅 `20` 个 JS chunk 因 Rolldown interop 别名顺序变动（字节数全一致，语义 HTML 差异 `0`）；`aiDiffCount: 0`；`corpusHash` 一致 |
| 统一包 `wrangler deploy --dry-run` | `4112.31 KiB / gzip: 785.05 KiB` | `4112.31 KiB / gzip: 785.05 KiB` |
| `migration:rehearsal` 负载（reload / rollback） | `n=115`, `p95=41.1ms` / `49.16ms`, `peak=133/s`, `unexpected=0`, `deliveries=1`, `oldestOutboxAfterDrainMs=null` | `n=115`, `p95=35.65ms` / `38.69ms`, `peak=133/s`, `unexpected=0`, `deliveries=1`, `oldestOutboxAfterDrainMs=null` |
| `cloudflare-services` / `cloudflare-chat-rehearsal`（真实 `worker/unified.ts`） | `6864ms` / `resumed=4/4`, `migratedFollowUps=2/2`, `firstTextMs=197–215ms`, `reconnectMs=37–92ms` | `6293ms` / `resumed=4/4`, `migratedFollowUps=2/2`, `firstTextMs=103–206ms`, `reconnectMs=37–96ms` |
| 独立双卷 AES-256 备份恢复 | `ok: true`, `independentMatch: true`, `40/40` 表, `220` 行, `0` FK 违例, `5253ms`, `0` 残留挂载 | `ok: true`, `independentMatch: true`, `40/40` 表, `220` 行, `0` FK 违例, `5649ms`, `0` 残留挂载 |
| 隔离域名 `PUT /workers/domains` 反例 | 省略 `override_existing_origin` 返回 HTTP `409` / `100116` | 同上 |
| 隔离域名正向原子接管（零删域） | 等待 `5096ms`（总 `13172ms`），D1/DO/R2 新写全过 | 等待 `5407ms`（总 `15858ms`），D1/DO/R2 新写全过 |
| 隔离域名写后反向回退（零旧备份回灌） | 等待 `3855ms`（总 `10877ms`），D1 A/B、DO、R2 全存留 | 等待 `5929ms`（总 `13281ms`），D1 A/B、DO、R2 全存留 |
| 隔离域名内容重发 marker | 等待 `5787ms`（总 `28616ms`） | 等待 `11874ms`（总 `31817ms`） |

范围说明：AI 推理流、队列拒收/幂等、邮件与 IndexNow 外发在本地隔离 `workerd` 模拟验证（严禁真实外发）；Custom Domain 正反向原子切换、TLS 1.3、Clerk dev `azp`、隔离 D1/DO/R2 读写与生产只读备份双卷恢复均为真实实测。生产流量峰值与公网跨区域时延将在 `DEV-3183` 切流后的观察期内继续核实。

> [!NOTE]
> 两轮演练全部通过（Go 就绪条件已满足），但**不构成生产切换授权**。执行 `DEV-3183` 前需取得所有者明确确认。
