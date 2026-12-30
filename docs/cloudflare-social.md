# 在隔离环境验证评论、咨询和通知

DEV-3131 与 DEV-3132 依赖[阅读功能](cloudflare-bookmarks.md)和私有附件。生产站点继续使用原有服务。此阶段只在本地 workerd 和独立 Clerk 应用验收，不开放线上路由，不双写，不发送邮件。

## 启动与关闭

1. 按[环境预检](cloudflare-environment.md)安装依赖。运行 `npm run migration:test`，再运行 `node tests/fixtures/social-client-browser.mjs`。前者在临时数据库验证业务和隔离开关，后者在 Chromium 验证页面与交互。需要浏览器测试依赖。
2. [本地测试入口](../tests/fixtures/cloudflare-session.mjs)只在 dev、读写开启、外部副作用及邮件关闭时设置 `BOOKMARK_PILOT`、`ATTACHMENT_PILOT` 和 `SOCIAL_PILOT` 为 `isolated-v1`。D1 还须有 dev 环境行和 [0008](../migrations/0008_social.sql) 的独立运行标记。迁移本身不会写入标记。封存的恢复库不允许启用该标记。
3. [隔离构建](../tests/fixtures/social-client-build.mjs)将现有评论与咨询页面的会话、查询和错误处理切到 Worker，连同阅读、会员和附件适配器一起测试。生产构建仍用原来的 Provider。要做真实登录验证，按[独立 Clerk 验收](cloudflare-identity.md)准备测试会话。
4. 结束测试时关闭临时 Worker、会话和浏览器，释放临时库。需要暂停排查时保留受控副本，关闭测试开关。禁止把服务路由指向历史恢复副本。正式切换和切换后的增量回退须按[切换验收](cloudflare-cutover-baseline.md)单独演练。

## 访问与事务

[操作清单](../src/lib/social-operations.ts)定义同源 `POST /api/v1/social/<操作名>`。参数放在 JSON 请求体，拒绝查询串。匿名用户只有 `comments.getSummary` 可用，只返回当前文章的评论数和喜欢数。其余读取、写入及事件订阅要求有效的 Clerk 会话。个人和博主视图、通知目标及私有附件分别校验访问权。不要把身份、正文、令牌、图片地址或请求体写进日志。

- 评论保留旧路径映射、原始 ID、创建顺序和 `#comment-<旧ID>`。跨页回复以父 ID 定位。发评时从会话读取用户名和头像，缺少用户名返回 `USERNAME_UNAVAILABLE`，补全后刷新令牌。新增评论、文章喜欢和评论喜欢由客户端附加 `requestId`。同一操作在网络失败时复用请求号，修改输入后换号。重放喜欢时返回当前状态，避免覆盖另一台设备后续的操作。
- [评论写入](../worker/lib/comment-writes.ts)在 [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/) 中检查有效期、父帖与限流，维护邮件偏好、图片归属、统计、通知和待处理事件。删除仅保留原楼层与回复关系，清空可展示内容，停止附件读取。导入身份与登录身份分开，历史源数据不重新抓取。补录和回撤见[离线维护](cloudflare-social-maintenance.md)。
- [私人咨询](../worker/lib/consultations.ts)仅限本人及配置的博主。新增与续写要求 Pro，过期仍可读旧消息。先在可访问范围核对发送者、操作、原始请求号、目标、标题、正文和有序附件，已经受理的重试即使在关闭或过期后也返回原 ID。复用请求号但内容不同会报冲突。新留言、博主回复及关闭分别对应 `waiting`、`replied`、`closed`。
- [通知](../worker/lib/notifications.ts)从真实目标确定接收者，避免自发和重复提醒。目标失效时保留历史行，隐藏跳转。沿用原有未读窗口，先按创建顺序取最多 100 条未读记录，再过滤不可访问目标，界面最高显示 99+。

## 实时更新与故障验证

登录用户用 `GET /api/v1/social/events` 订阅本账号，向同一地址 POST 文章路径订阅文章。Durable Object 的 SSE 只发失效版本。客户端必须重新鉴权取数，重连后重新读取已展开的各页。退出或换号立即取消订阅、请求和缓存。匿名浏览只轮询公开计数。

[推送任务](../worker/lib/social-events.ts)与业务写入同事务按接收范围合并。每次最多处理 24 项，失败后延迟 15 秒再允许重试，写入后及定时处理程序都可触发。仅确认已投递的版本，较新的变更仍待处理。失效推送重放不会产生业务写入。测试阶段没有线上调度。

运行 `npm run migration:snapshot -- --encrypted-rehearsal` 验证两代合成快照，依赖见[历史恢复](cloudflare-snapshot.md)。在合成副本故意改动点赞计数、文章统计、最后更新时间及已读状态，均应被拒绝。真实快照必须在加密隔离环境核对逐表记录、对象及访问语义。真实数据中没有样本的分支用合成测试补齐。正式启用前仍须停写、重核新增和删除记录、复测真实权益变化与回退。
