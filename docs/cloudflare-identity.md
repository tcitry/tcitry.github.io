# Worker 身份与会员验收

旧页面继续按[会员服务](member-services.md)使用 Clerk 和 Convex。独立 Worker 无生产路由。保留原登录弹窗、Google 回跳、One Tap、账户设置及 Billing。停用 GitHub 登录的策略不变。此阶段仅供开发和预览环境验证。

## 允许读取的条件

1. [环境预检](cloudflare-environment.md)通过。DB 的环境标识必须匹配。只有测试进程能临时打开 `BACKEND_READS_ENABLED`，生产必须关闭。写入、模型、邮件和索引开关保持关闭。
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

真实开发实例需用两个专用测试账号验证登录回跳、换号、签名密钥轮换、续期、订阅变化与无权限访问。需核对全部历史身份、首次登记、退出时实际组件清理与旧后端不可用的情形。没有上述证据时不得放行，测试夹具不会更改任何 Clerk 配置。
