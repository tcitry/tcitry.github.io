# Worker 身份与会员验收

旧页面继续按[会员服务](member-services.md)使用 Clerk 和 Convex。独立 Worker 无生产路由。保留原登录弹窗、Google 回跳、One Tap、账户设置及 Billing。停用 GitHub 登录的策略不变。此阶段仅供开发和预览环境验证。

## 允许读取的条件

1. [环境预检](cloudflare-environment.md)通过。DB 的环境标识必须匹配。只有测试进程能临时打开 `BACKEND_READS_ENABLED`，生产必须关闭。[收藏与阅读](cloudflare-bookmarks.md)、私有附件、[评论与咨询](cloudflare-social.md)演练只允许在隔离开发库显式启用测试写入。模型、邮件和索引开关保持关闭。
2. 用独立 Clerk 测试实例的公钥验证签名。配置 `CLERK_JWT_KEY`、`CLERK_FRONTEND_API_URL` 和精确的同站 HTTPS `SITE_ORIGIN`。配置通过受控环境注入。禁止把用户令牌、管理员标识或实例配置放入仓库。公钥轮换应先在隔离环境验证。
3. [服务端校验](../worker/lib/identity.ts)用 [Clerk verifyToken](https://clerk.com/docs/reference/backend/verify-token) 检查签名及有效期，核对 `iss`、`azp`、`sub`、会话版本、`sid`、状态与受众。当前实验约定为单一 `blog-api-dev` 或 `blog-api-preview`。必须先验证实例确实能签发含完整 v2 声明的令牌。旧受众 `convex` 继续服务旧客户端。切勿改写共享实例令牌来做演练。缺少所需声明时保持入口关闭。
4. 根据签发方与用户标识读取 [identity_map](../migrations/0003_identity.sql)。只接受与原 `issuer|subject` 完全一致的归属。尚未完成导入或注册的账户返回 403。GitHub 历史标识单列，无法唯一证明的旧身份保留为 `unresolved`。导入须先比对已存在的行，禁止覆盖或按邮箱匹配。新用户登记需单独的受控写入路径，当前读取不自动建档。
5. 只读请求走 Authorization Bearer。请求来源必须匹配站点。拒绝跨站请求、查询参数和升级连接。后续 WebSocket 需设计同站短时握手及续期，禁止在 URL 携带令牌。文件入口与每次重连均须重新鉴权。

| 接口 | 可见结果 |
| --- | --- |
| `GET /api/v1/me/membership` | 保留原五个字段。仅个人计划范围 `u`、`ou`、`uo` 与配置的 `CLERK_PRO_PLAN_SLUG` 精确匹配时授予 Pro。未配置返回 configured=false，声明无法核验时返回 503。有效期仍交给 Billing 展示。 |
| `GET /api/v1/me/consultation-role` | 只返回 isAdmin 与 ready。咨询作者通过受控配置 `CONSULTATION_ADMIN_TOKEN_IDENTIFIER` 精确核对。作者在咨询中的可见权限不扩展到个人笔记或 AI 会话。 |

[浏览器适配器](../src/components/auth/worker-session.ts)还未接入线上页面。按账户和会话创建，视图卸载、退出和换号时调用 close，注册清理订阅、草稿、缓存和图片地址的回调。读取令牌、网络响应和 JSON 返回后都检查当前会话，401 最多强制刷新一次，拒绝跨站重定向。先完成离线与双账户验收，再替换现有 Provider。

## 验收与剩余工作

运行 `npm run migration:test`。本地 workerd 通过临时密钥和合成身份核对签名、受众、来源、时效、管理员、会员范围及跨账户隔离。测试结束销毁临时数据库。浏览器夹具另用 `npm run test:browser:clerk-ui`、`npm run test:browser:clerk-load-failure`、`npm run test:browser:clerk-navigation` 和 `npm run test:browser:convex-lifecycle`。

## 独立 Clerk 验收

本地登录 Clerk CLI 后，将专用应用 ID 放在忽略提交的 `.artifacts/isolated-dev/clerk-instance.json` 的 `id` 字段。目录权限设为 0700，文件权限设为 0600。运行 `npm run migration:clerk -- --isolated`。检查程序要求应用名为 `tcitry-blog-migration-dev`，只有一个 development 实例，启用 test mode 和测试账单，令牌受众为 `blog-api-dev`，且仅有脚本指定的两个[测试邮箱](https://clerk.com/docs/guides/development/testing/test-emails-and-phones)。不得指向共享、预览或生产实例。

Chromium 从本地加载站点 Provider 和会话适配器，使用真实测试登录和续期令牌访问本地 workerd。临时 D1 仅使用两个测试身份及合成业务数据，第二个账号模拟咨询作者。验证匿名和跨站拒绝、账号切换、资料及账单面板、退出清理和回跳地址。各账号的个人计划与 Clerk 后端独立比对。检查历史别名、重复请求、附件及账号隔离。默认命令会创建短期测试令牌和登录会话，不修改计划、用户或配置。

评论演练使用独立实例的可选用户名，不要求使用用户名登录。[自定义会话声明](https://clerk.com/docs/guides/sessions/customize-session-tokens)保留原受众，增加 `preferred_username` 和 `picture`，分别映射 `{{user.username}}` 和 `{{user.image_url}}`。首次准备可显式运行 `npm run migration:clerk -- --isolated --set-test-username`，只给第一个缺少用户名的指定测试账号设置固定测试名并核对新令牌。第二个测试账号可保留空用户名，验证发评被拒。日常复测只用 `--isolated`。

订阅变更另行在隔离的测试账单中验收。分别在免费、零扣款试用 Pro、结束试用恢复免费后重跑，两账户权益必须始终独立。此次三个阶段均通过。尚需在具体业务接入后逐资源复核历史归属、首次登记、页面清理和重连，发布前另验密钥轮换和真实第三方登录回跳。隔离测试不切换在线 Provider。
