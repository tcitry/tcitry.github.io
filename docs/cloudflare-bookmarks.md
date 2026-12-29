# 收藏接口与跨端同步演练

DEV-3129 的首个独立功能。站点页面、根 Worker 和默认配置都不启用新接口。只允许测试进程在 `dev` 同时开启读写、配置 `BOOKMARK_PILOT=isolated-v1`，并保持外发和邮件开关关闭。数据库环境必须与 Worker 一致。预览与生产均不能通过打开演练标记获得此能力。

## 请求和订阅

所有操作都验证 Clerk 会话，使用已登记的账户作为查询条件。POST 还要求同源请求头和不超过 8 KiB 的 JSON。接口拒绝未知字段、查询串及未授权的请求。旧路径与现行路径使用[同一份映射](../src/lib/article-storage-path.ts)，保留原收藏的标题和时间。

| 路径 | 操作 |
| --- | --- |
| `POST /api/v1/bookmarks/get` | 传入 pathname，返回 bookmarked |
| `POST /api/v1/bookmarks/set` | 传入 pathname、title、bookmarked、requestId，显式设置期望状态 |
| `POST /api/v1/bookmarks/list` | 传入 1–50 的 limit 及可选 cursor，按更新时间、创建时间及 ID 降序翻页 |
| `GET /api/v1/bookmarks/events` | 通过带会话头的 fetch 订阅当前账号的版本变化，流中不出现正文、文章地址或身份 |

每次操作的回执与实际变更在同一 D1 batch 中提交。有变化时才扣减 readerWrites、写入发件箱和更改收藏。相同请求号重试时返回当前状态，旧请求不能撤销之后的操作。不同参数重用请求号返回 409。无变化请求仍保留回执，接入生产前须给入口设置请求量上限，评估回执增长和留存。

[账号对应的 Durable Object](../worker/lib/bookmark-room.ts) 只保存版本号。使用[流式响应](https://developers.cloudflare.com/durable-objects/examples/readable-stream/)发送 SSE，每个账号最多 32 条连接，单次连接最长 25 秒，到令牌过期时提前结束。每次重连、页面恢复和版本前进都用当前会话重新查询。断线时按间隔退避。退出或切换会话后取消请求、停止订阅并清理旧视图。

提交后立即尝试发送失效通知。失败的事件留在 D1，隔离演练的 scheduled 处理器只扫描到期的收藏事件。重复通知至多多触发一次读取，不重复改写业务数据。此处尚未启用线上 Cron 或账户订阅。

## 验收

- `npm run migration:test` 测试重放、限流、分页、路径、响应乱序和退出。workerd 运行两个同账号订阅及另一账号的独立订阅，验证增删、断线重连、模拟漏发后的定时补发和非开发环境拒绝。
- [独立 Clerk 验收](cloudflare-identity.md)使用两个测试账号复核浏览器登录后的收藏、重复请求、历史路径和换号隔离，仅写入临时 D1。
- 原站浏览器回归运行 `test:browser:reader`、`test:browser:reader-ui`、`test:browser:annotations`，以及 `SERVICES_TEST_SCOPE=navigation npm run test:browser:services`。第一条需要本地站点地址。浏览器截图可通过 BLOG_SCREENSHOT_DIR 指向临时目录。

阅读标记、划词、笔记、线上订阅与页面接入仍需分别验证。后续切换前保留原有数据源为唯一在线写入方。
