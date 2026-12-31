# 单 Worker 合并基线与域名接管方案（DEV-3178）

本文记录将现有双 Worker 生产架构（`tcitry-blog` → `BACKEND` → `tcitry-blog-backend-production`）合并为**单一生产业务 Worker**（保留 `tcitry-blog-backend-production` 脚本身份）前的只读核准基线、容量预算、差异清单、域名正反向换绑方案与准入门槛。

本阶段仅做只读核查与方案固定，**不修改生产 Worker、Custom Domain、DNS、D1、DO、R2、Queues、Cron、构建触发器或密钥**。`tcitry-blog-mcp`（`mcp.yindongliang.com`）独立运行、无 Convex 依赖，不在合并范围内。

## 可重复只读核查入口

```sh
node scripts/check-single-worker-baseline.mjs --live
# 可选：写入受限本机快照（mode 0600，切勿提交到 Git）
node scripts/check-single-worker-baseline.mjs --live --write-private .artifacts/isolated-dev/DEV-3178-single-worker-baseline.md
```

脚本仅发起只读 `GET` 请求与固定 D1 `SELECT`，自动脱敏所有密钥、Deploy Hook URL 与认证头，并同时支持切换前（`pre-cutover`）与接管后（`post-cutover`）两种域名归属态校验。

## 一、不可变更的生产资源身份（2026-12-31 UTC 核准）

| 资源 | 绑定 / 角色 | 不可变更标识 | 当前核验状态 |
| --- | --- | --- | --- |
| 生产后端脚本（目标主脚本） | 承载合并后的全部站点与业务 | `tcitry-blog-backend-production`（tag `e058919160a842b6b36de05071a054a8`） | `compatibility_date: 2026-09-07`，`flags: ["nodejs_compat", "global_fetch_strictly_public"]` |
| D1 数据库 | `DB` | `tcitry-blog-backend-production-db`（`9d1912eb-c0be-40b3-bd7b-cc9aac35e8ae`） | 11 条迁移（`0001`–`0011_production_runtime.sql`），`stage=production`、`social_mode=production`、`email_mode=active`，`847,872` B |
| SQLite DO · 会话 | `CHAT` / `ChatSession` | namespace `3fbd2b227619475ea0c6c93c0922d3a0`（migration `v1`） | `use_sqlite: true`，14/14 活跃会话 |
| SQLite DO · 实时 | `REALTIME` / `RealtimeRoom` | namespace `c565ba6badbf4540ac5c7c325dc5e9a2`（migration `v1`） | `use_sqlite: true` |
| 私有 R2 · 附件 | `ATTACHMENTS` | `tcitry-blog-backend-production-attachments` | managed `false`，custom domain `0` |
| 私有 R2 · 引用 | `CHAT_REFERENCES` | `tcitry-blog-backend-production-references` | managed `false`，custom domain `0` |
| 任务队列 | `TASKS` | `tcitry-blog-backend-production-tasks`（`9a532360b1704cecbfd49f2eb48abda0`） | 1 producer / 1 consumer，`max_retries=3`，`batch_size=10` |
| 死信队列 | DLQ | `tcitry-blog-backend-production-dlq`（`a30578471a424e0796d926ca32ae2250`） | 0 consumers，0 积压 |
| Cron | 定时任务 | `*/5 * * * *` | 仅挂载于 `tcitry-blog-backend-production` |
| 生产域名 | Custom Domain | `yindongliang.com`（zone `909e3d648badc090641c16802c4fede7`，record `3787d6019db65239d9828c3f2dd531abac09a54e`） | 切换前归 `tcitry-blog`，切换后直接换绑至 `tcitry-blog-backend-production` |
| Clerk 生产实例 | 登录与 Billing | issuer `https://clerk.yindongliang.com`，audience `blog-api-production`，plan `pro_user` | `allowed_clock_skew: 5`，严格单受众 |
| AI Search / Gateway | 检索与问答 | `tcitry-blog-search`（`51d0a9ac-8952-4f29-a5f1-04b848286708`）/ Gateway `tcitry-blog-chat` | `public_endpoint` 与后端环境变量一致 |
| 生产必需密钥（5 项） | `secret_text` | `CLERK_JWT_KEY`、`CLOUDFLARE_API_TOKEN`、`CONSULTATION_ADMIN_TOKEN_IDENTIFIER`、`EMAIL_TOKEN_KEY`、`INDEXNOW_RELEASE_SECRET` | 全部在位，值不进入仓库与日志 |
| 外部 Service Binding 调用方 | 账号内全部 Worker 排查 | `0` 个其他调用方 | 除 `tcitry-blog` 外无其他脚本绑定生产后端 |

其他相关脚本状态（不在合并范围）：

- `tcitry-blog-mcp`（tag `9e0851039d8e4677bcd040bc83914d8d`）：独立绑定 `mcp.yindongliang.com`，保持不动。
- `tcitry-blog-backend-preview`（tag `df4cd886b9b645a494bc1a100d2be44f`）与 `tcitry-blog-preview`（tag `98866305feaa44b7b8e1ded9e4ea359a`）：非生产预览过渡资源，待 `DEV-3177` 配合 `DEV-3181` 验收。
- `tcitry-blog-probe-3127-dev`（tag `2e66944179de4347a13a1266b4336970`）：历史探针，归 `DEV-3139` 清理。

当前线上发布标记（`https://yindongliang.com/blog-release.json`）：`siteCommit: cacd888112b2939471ca0254dda6ddd31aa8dc48`、`contentCommit: c7526fbefc410655e24a84d6c8c20e5e2afb6f4e`、`backend: "cloudflare"`、`5,925` 个静态资产。

## 二、线上现状与仓库代码差异清单

| 维度 | 线上真实状态 | 仓库现状 | 归属任务 |
| --- | --- | --- | --- |
| 脚本入口与名称 | 站点为 `tcitry-blog`，业务为 `tcitry-blog-backend-production` | 根 `wrangler.jsonc` 仍指向 `tcitry-blog` 且保留旧 `PUBLIC_CONVEX_URL` | `DEV-3180` / `DEV-3181` |
| Observability 隐私 | 后端关闭 `invocation_logs: false`、`traces.enabled: false`、`redact_query_string: true`；旧站点为 `true / true` | `wrangler.jsonc` 仍为 `invocation_logs: true`、`traces.enabled: true` | **必须沿用后端隐私设置（`false / false`）**，归 `DEV-3181` |
| 兼容标志 | 后端启用 `["nodejs_compat", "global_fetch_strictly_public"]`；站点为空 | `wrangler.jsonc` 无 `compatibility_flags` | `DEV-3181` 保留两项标志 |
| 服务绑定与自调用 | 旧站点通过 `BACKEND` 调用后端；`IndexNow` 已加 `global_fetch_strictly_public` 避开 Error 1042 | `scripts/lib/cloudflare-publish.mjs` 强制生成 `BACKEND` 服务绑定与双 Worker 名称校验 | `DEV-3180` 进程内调用 + `ASSETS` 核验，`DEV-3181` 移除双 Worker 强制假设 |
| 发布封存清单 | 当前 `release-manifest.mjs` 校验 `config.main === 'worker/index.ts'` | 合并后需适配统一入口文件名 | `DEV-3181` |
| `A7S_SECRET_KEY` | 当前 `tcitry-blog` **未配置**；Zone Transform Rule `86a6c9f2cccd4074b3d740da36051f44` 已启用（`/_a7s` 重写） | 保留 `/_a7s` 还原逻辑，不强制阻断合并 | `DEV-3180` 兼容，`DEV-3181` 核对可选 secret |
| Workers Builds 与 Deploy Hook | 仅 `tcitry-blog` 挂载 `main` 触发器（`a09ce57d`）、非 `main` 触发器（`aa9321d8`）及 1 个 Deploy Hook；后端暂无触发器 | `content-update.yml` 通过 GitHub `CLOUDFLARE_DEPLOY_HOOK` 触发 | `DEV-3181` 准备、`DEV-3183` 切流时迁移 |
| Clerk 生产 GitHub OAuth | 生产 FAPI 仍报告 `oauth_github` enabled（前端弹窗已隐藏） | 仓库约定停用 GitHub 登录/注册 | 独立核查项（`DEV-3178` 只读记录，不擅自改动） |
| GitHub Pages 工作流 | 仓库仍存在系统动态 `pages-build-deployment` | 无生产域名依赖 | `DEV-3184` / `DEV-3139` 复核 |
| 非 `main` 预览 | 存在 `tcitry-blog-preview` + `tcitry-blog-backend-preview` 及 `feat/dev-3177-preview` 分支（`41087cf1f`） | 保护原分支不改写 | `DEV-3181` / `DEV-3177` 改为单预览合并包 |

## 三、请求与发布路径矩阵

| 阶段 | 公网流量路径 | API 调用路径 | 生产发布触发 |
| --- | --- | --- | --- |
| 切换前（当前） | `yindongliang.com` → `tcitry-blog` | `BACKEND` Service Binding → `tcitry-blog-backend-production` | `tcitry-blog` 触发器 `a09ce57d` |
| 过渡兼容期（`DEV-3183` 第 2 步） | `yindongliang.com` → `tcitry-blog` | `BACKEND` → **已升级为合并代码的** `tcitry-blog-backend-production`（暂未夺取域名） | 冻结自动发布，受控人工发布 |
| 合并终态（`DEV-3183` 第 3 步起） | `yindongliang.com` → `tcitry-blog-backend-production` | 同一 Worker 进程内直接分发（零 Service Binding、零同域回环） | 仅 `tcitry-blog-backend-production` 唯一触发器与 Deploy Hook |

## 四、容量预算与观察阈值

基于本机 `wrangler deploy --dry-run` 实测（`2026-12-31`）与 `DEV-3137` / `DEV-3160` 历史演练数据：

| 指标 | 实测 / 当前值 | 平台限额 / 预算 | 余量 / 结论 |
| --- | --- | --- | --- |
| 合并包体（压缩估算） | 后端 `757,541` B + 站点 `47,534` B ≈ **`805,075` B（`0.77 MiB`）** | Cloudflare Paid `10 MiB` 压缩上限 | 仅占 **7.7%**，余量充裕 |
| 合并包体（原始估算） | `3,793,511` B + `436,169` B（含 `415,897` B 跳转表）≈ `4.03 MiB` | — | 正常 |
| 静态资产数量 | `5,925` 个文件 | `20,000` 个静态资产 | 占 **29.6%** |
| 启动耗时 | 后端当前 `75 ms` | `400 ms` 限制 | 余量充裕 |
| D1 数据库大小 | `847,872` B（`0.81 MiB`） | `10 GB` 单库上限 | 占 **< 0.01%** |
| SQLite DO | 2 个命名空间，14 个活跃 `ChatSession` | `10 GB` / 实例 | 余量充裕 |
| 队列与死信 | `outbox=0`，`outbox_reviews=0`，DLQ `0` | `max_retries=3` | 正常 |

观察阈值（参考 `DEV-3160` 实测基线并按单 Worker 接管后重测校准）：

- **意外错误率**：`0%`（预期 401/403/404 另计）；任意新增 5xx 或跨账号越权立即冻结受影响操作。
- **后端延迟 p95**：本地压测基线 53–60 ms；公网 AI Search 只读 p95 基线 6.89 s（预算 `< 10 s` 工具超时）。
- **队列 / outbox 最老任务年龄**：正常排空 `< 60 s`，DLQ 新增消息须立即告警排查。
- **回退时间预算**：若需短时停写窗口，总上限 30 min（前 20 min 推进、预留 10 min 回退；第 20 min 未达标即中止）。

## 五、同账号 Custom Domain 直接换绑与反向回退

**绝不先删除 Custom Domain 或证书。** Cloudflare 支持通过 API 在同账号同 Zone 内原子替换目标 Worker（需 `override_existing_origin: true`，否则返回 HTTP `409` / 错误码 `100116`）：

```json
PUT /accounts/204c96c4c30f2f25afd657495d67fe4d/workers/domains
{
  "zone_id": "909e3d648badc090641c16802c4fede7",
  "hostname": "yindongliang.com",
  "service": "tcitry-blog-backend-production",
  "environment": "production",
  "override_existing_origin": true
}
```

### 两套回退组合与非代码跟随项

1. **组合 A（域名回切，保留兼容合并后端）**：将同一接口的 `service` 改回 `"tcitry-blog"`（`override_existing_origin: true`），利用仍保留的 `BACKEND` 服务绑定继续访问同一份 D1/DO/R2。
2. **组合 B（单 Worker 版本回退）**：在 `tcitry-blog-backend-production` 内回退至上一兼容合并版本（`V_prev`），**严禁跨 DO 生命周期变更回退，严禁用旧快照覆盖已接收新写入的 D1/DO/R2，严禁重开旧 Convex**。

不随 Worker 代码自动回退、必须单独核对与恢复的平台项：

1. Custom Domain 归属（`yindongliang.com`）与证书状态
2. Workers Builds 触发器、分支规则与 Deploy Hook（及 GitHub `CLOUDFLARE_DEPLOY_HOOK`）
3. Cron（`*/5 * * * *`）与 Queue 消费者归属（确保始终只有唯一消费者）
4. R2 `references.json`（按版本核对与站点语料摘要一致）
5. 全部 5 项生产 `secret_text` 与 `observability` 隐私开关

## 六、预检中止条件、负责人与授权门禁

出现以下任一情况立即中止推进并保留证据：

- `check-single-worker-baseline.mjs --live` 存在任意 `blockers`；
- D1 UUID、迁移头、DO namespace ID、`use_sqlite`、R2 私有性或 Queue 拓扑出现漂移；
- 发现未预期的第三方 Service Binding 调用方或 Zone Route 冲突；
- 缺少可用加密备份/独立恢复验证（`DEV-3179`）或两轮完整演练报告（`DEV-3182`）；
- 缺少合并后版本在旧站点下的兼容验证。

**负责人与授权点**：

- 执行与回退操作人：仓库所有者 / 授权执行 Agent；
- 必须取得用户**明确书面授权**后方可执行：`DEV-3183`（生产域名接管与触发器切换）、任何停写操作、`DEV-3184`（旧 `tcitry-blog` 退役删除）以及 `DEV-3139`（旧 Convex 停用与销毁）。

受限原始核查清单保存于本机 Git 忽略路径 `.artifacts/isolated-dev/DEV-3178-single-worker-baseline.md`（权限 `0600`），不含任何密钥值或用户数据。
