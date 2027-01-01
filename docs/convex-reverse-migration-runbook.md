# 生产回迁切换与回退操作手册（Cloudflare → Convex）

> **强制授权门禁**：本手册仅用于 `DEV-3194` 正式切换与应急回退。**生产停写、正式切换、以及任何 Cloudflare 后端资源清理均须分别取得所有者明确授权。** 停写总预算 **30 分钟**，其中预留 **10 分钟**回退窗口。

## 1. 架构与关键事实基线

- 恢复目标代码分支：`feat/restore-convex-backend`（基于 `27541f043` 选择性恢复，保留 `#467`/`#471`/`#473`/`#474`/`#479`/`#480`/`#481`、`redact_query_string: true`、`BLOG_PUBLISH_FROZEN` 与 `mcp/`）。
- 现网 Worker（切换前）：`tcitry-blog-backend-production`（绑定 `yindongliang.com`，`main` 构建触发器 `e73ccdf8-6ad0-492d-996b-26b19e12a9c6`）。
- 目标站点 Worker（回迁目标）：`tcitry-blog`（`ff93462689c3467aade51b8c03e7ee75`，旧触发器 `a09ce57d-9fe2-48e1-a791-6bea22c05da9`）。
- 目标 Convex 生产部署：`hushed-mallard-700`（当前 `migrationBarrier` 为 `sealed`，含 `MIGRATION_SOURCE_READS_DISABLED`、`EMAIL_UNSUBSCRIBE_TARGET` 环境变量）。
- 独立保留、不受回迁影响：`tcitry-blog-mcp`（`mcp.yindongliang.com`）、AI Search、公共 R2 媒体、Clerk 账号与 Billing。

## 2. 切换前强制前置核验

1. **Clerk 原生 Convex Integration 确认**（须所有者操作）：
   - 在 Clerk Dashboard → Configure → Integrations → **Convex**，分别确认 `dev` 与 `prod` 实例已重新启用（Convex 使用 Clerk 原生 Convex Integration 向 v2 session token 添加 `aud: "convex"`，而非自定义 JWT template；`convex/membership.ts` 校验 `v === 2`、`sid`、`sts`、`pla`）。
2. **Convex 部署与变量核验**：
   - `hushed-mallard-700` 可读，环境变量保留 `CLERK_FRONTEND_API_URL`、`CLERK_PRO_PLAN_SLUG`、`CONSULTATION_ADMIN_TOKEN_IDENTIFIER`、`AI_SEARCH_PUBLIC_URL`、`INDEXNOW_RELEASE_SECRET`、`SITE_URL`、`CHAT_ALLOWED_ORIGINS`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`。
   - `dev:fearless-spider-721` 可达。
3. **Cloudflare 触发器核验**：
   - 确认 `a09ce57d-9fe2-48e1-a791-6bea22c05da9`（`tcitry-blog`）存在且完整配置了 `CONVEX_DEPLOY_KEY`、`PUBLIC_CLERK_PUBLISHABLE_KEY`、`PUBLIC_CONVEX_URL`、`AI_SEARCH_PUBLIC_URL`、`HEROUI_AUTH_TOKEN`、`BLOG_READ_TOKEN`。
4. **切前基线提醒**：
   - `DEV-3190`（2027-01-01）已证实全部 18 张非 `indexNow` 表 0 差异、全部 14 个 `ChatSession` DO（22 轮）与 Convex 100% 一致，仅 `indexNow` 有 1 处状态更新。切换窗口仍必须重抓最终封存快照并重跑对账。

## 3. 30 分钟停写窗口时间线（预留 10 分钟回退）

| 时间 | 阶段 | 关键操作 | 通过标准 |
| --- | --- | --- | --- |
| T+0 | 冻结触发与写入 | 1) 暂停/禁用 `tcitry-blog-backend-production` 的 `main` 自动构建触发器 `e73ccdf8`（**合并恢复分支前必须先完成！**）。<br>2) 冻结 Cloudflare 后端业务写入，确认无在途 `assistant_runs` / `outbox` / `email_unsubscribe_inbox`。 | 触发器已停用；在途任务为 0。 |
| T+5 | 终采快照与增量差分 | 采集最终 Cloudflare 只读加密快照（D1 40 表 + R2 + 全部 `ChatSession` DO），运行 `node scripts/reverse-migration/reverse-diff.mjs` 生成增量计划。 | 增量计划无 `RESURRECTED_DELETION` / `MISSING_R2_ATTACHMENT` 阻断；`blockedOutboxEntries` 不重放。 |
| T+10 | 增量同步与全量对账 | 若存在切后业务增量（或 `indexNow` 状态变更），通过受控内部脚本幂等同步（`indexNow` 清空 `lease`/`expires`；评论/头像/软删/退订/AI 轮次按计划写入；不触发任何邮件）。运行 `node scripts/reverse-migration/reverse-verify.mjs`。 | `ok: true`，`unexplainedDifferences: 0`，`verifiedConversations` 与 `verifiedTurns` 100% 匹配。 |
| T+15 | 解封 Convex 并原子切流 | **关键顺序**：<br>1) 在旧 `convex/writeBarrier.ts` 仍在部署时，清除 `MIGRATION_SOURCE_READS_DISABLED` 与 `EMAIL_UNSUBSCRIBE_TARGET`。<br>2) 调用 `writeBarrier:setMode({ mode: "open", reason: "dev-3194-reverse-cutover-unsealed" })`。<br>3) 验证 Convex 读写与 Clerk v2 JWT（`aud: "convex"`）正常。<br>4) 合并 `feat/restore-convex-backend` 到 `main`，将 `yindongliang.com` 原子切回 `tcitry-blog`（`override_existing_origin: true`），部署干净的 `27541f043` `convex/` 函数。<br>5) 恢复 `a09ce57d` 构建触发器并确认 `CLOUDFLARE_DEPLOY_HOOK` 指向 `tcitry-blog`。 | `https://yindongliang.com/blog-release.json` 指向 Convex 版本；`/*.convex.*` 正常；零 `/api/v1/` 后端调用。 |
| T+20 | 线上全量验收 | 验证首页、`/docs/`、`/timeline/`、历史 301、404、Pagefind、真机 Clerk 登录/Pro 权益、收藏/阅读进度、评论/点赞、咨询、AI 历史会话与新追问、退订页、IndexNow 与 `mcp.yindongliang.com`。 | 全部核心链路 200/正常，无 5xx，无重复邮件或任务。 |
| T+20~30 | **回退预留窗口** | 若 T+15~T+20 任一硬性门禁失败，立即执行第 4 节回退流程。 | 停写总耗时 ≤ 30 分钟；回退 ≤ 10 分钟。 |

## 4. 回退流程与演练记录（目标 < 10 分钟）

### 触发条件
- Clerk JWT 校验失败（例如 `aud: "convex"` 尚未生效）；
- Convex 解封或部署异常、`reverse-verify` 出现未解释差异；
- 线上核心接口出现 5xx、越权或历史会话无法读取。

### 执行步骤（新端尚未接受真实写入前）
1. 立即保持或重新将 Convex 设为 `sealed`（`writeBarrier:setMode({ mode: "sealed", reason: "dev-3194-rollback" })`），并恢复 `MIGRATION_SOURCE_READS_DISABLED=true` 与 `EMAIL_UNSUBSCRIBE_TARGET=cloudflare`。
2. 保持（或切回）`yindongliang.com` 指向 `tcitry-blog-backend-production`（`override_existing_origin: true`），恢复 `e73ccdf8` 触发器（如已暂停）。
3. 重新开放 Cloudflare 写入开关并复核健康检查与线上 `blog-release.json`。
4. 确认 Convex 无新增写入、Cloudflare 无丢写、0 双写。

## 5. 回迁后资源保留红线

- 回迁稳定运行并通过 `DEV-3195` 观察期复核前，**完整保留**：
  - `tcitry-blog-backend-production`、`tcitry-blog-backend-preview`
  - 所有 D1 数据库、Durable Objects 命名空间、私有 R2 迁移桶与 Queues
  - 本机钥匙串恢复密钥与全部加密快照备份
- 任何不可逆删除操作须在观察期完成后单独列出清单并取得所有者明确授权。
