# 收藏、阅读标记和批注的跨端同步演练

DEV-3129。站点页面、根 Worker 和默认配置都不启用新接口。只允许测试进程在 `dev` 同时开启读写、配置 `BOOKMARK_PILOT=isolated-v1`，并保持外发和邮件开关关闭。数据库环境必须与 Worker 一致。预览与生产均不能通过打开演练标记获得此能力。

## 请求和订阅

所有操作都验证 Clerk 会话，使用已登记的账户作为查询条件。POST 还要求同源请求头。创建批注允许 48 KiB 的 JSON，足以容纳中文和转义字符，其余请求上限 8 KiB。接口拒绝未知字段、查询串及未授权的请求。旧路径与现行路径使用[同一份映射](../src/lib/article-storage-path.ts)，保留原收藏的标题和时间。

| 路径 | 操作 |
| --- | --- |
| `POST /api/v1/bookmarks/get` | 传入 pathname，返回 bookmarked |
| `POST /api/v1/bookmarks/set` | 传入 pathname、title、bookmarked、requestId，显式设置期望状态 |
| `POST /api/v1/bookmarks/list` | 传入 1–50 的 limit 及可选 cursor，按更新时间、创建时间及 ID 降序翻页 |
| `GET /api/v1/bookmarks/events` | 通过带会话头的 fetch 订阅当前账号的版本变化，流中不出现正文、文章地址或身份 |

阅读接口使用 `POST /api/v1/reader/<操作>`，请求参数与返回值见[客户端类型](../src/components/reader/worker-reader.ts)。写操作携带 requestId。

| 操作 | 功能 |
| --- | --- |
| `getReadingMark`、`setReadingMark`、`clearReadingMark` | 查询、设置和清除稍后读、粗读、细读、精读 |
| `listReadingMarks`、`listTextAnnotations` | 按状态或类型筛选，按更新时间、创建时间和 ID 翻页 |
| `listPageTextAnnotations` | 从最近 200 条中排除旧下划线，返回引文及前后文 |
| `createTextAnnotation`、`deleteTextAnnotation` | 去重创建高亮或笔记，按当前身份删除 |

回执与变更在同一 D1 batch 中提交。有变化时才扣减 readerWrites、写入发件箱和更改业务记录。收藏和阅读标记重试时返回当前状态，重复创建批注返回原始 ID。不同参数重用请求号返回 409。隔离环境另按账号限制每个自然分钟 120 次写请求，覆盖无变化的请求。上线前仍需评估回执增长和留存。

[账号对应的 Durable Object](../worker/lib/bookmark-room.ts) 只保存版本号。使用[流式响应](https://developers.cloudflare.com/durable-objects/examples/readable-stream/)发送 SSE，每个账号最多 32 条连接，单次连接最长 25 秒，到令牌过期时提前结束。每次重连、页面恢复和版本前进都用当前会话重新查询。断线时按间隔退避。退出或切换会话后取消请求、停止订阅并清理旧视图。

阅读列表订阅 `GET /api/v1/reader/events`。文章订阅向同一路径 POST 仅含 pathname 的 JSON。Worker 使用会话身份与规范路径摘要定位文章频道。每个频道分别限制连接数。提交后立即通知，失败的事件留在 D1，隔离演练的 scheduled 处理器只扫描匹配回执的收藏与阅读事件。重复通知只触发重读，不重复改写业务数据。此处尚未启用线上 Cron 或账户订阅。

隔离构建在打包时将两个阅读 hooks 模块指向 [WorkerReaderProvider](../src/components/reader/worker-reader-hooks.tsx)，并检查产物依赖图。默认构建仍使用原有会话提供方。登录前的选区可以随登录交接，同一标签页和会话刷新后可恢复选区，注销换号时清理。历史进度、私密笔记、下划线仍[完整导入](cloudflare-snapshot.md)，不恢复自动滚动或已移除的旧界面。

## 验收

- `npm run migration:test` 测试重放、限流、分页、路径、响应乱序和退出。workerd 运行两个同账号订阅及另一账号的独立订阅，验证增删、断线重连、模拟漏发后的定时补发和非开发环境拒绝。
- [独立 Clerk 验收](cloudflare-identity.md)使用两个测试账号复核浏览器登录后的收藏、重复请求、历史路径、标记、筛选、高亮、笔记和换号隔离，仅写入临时 D1。浏览器夹具只模拟 SSE 握手，独立的 workerd 测试校验真实推送及补发。
- 原站浏览器回归运行 `test:browser:reader`、`test:browser:reader-ui`、`test:browser:annotations`，以及 `SERVICES_TEST_SCOPE=navigation npm run test:browser:services`。第一条需要本地站点地址。浏览器截图可通过 BLOG_SCREENSHOT_DIR 指向临时目录。

线上订阅与页面切换由后续切换任务负责。切换前保留原有数据源为唯一在线写入方。
