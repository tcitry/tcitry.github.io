# D1 应用表与历史数据恢复

[0002_application.sql](../migrations/0002_application.sql) 覆盖[源模型](../convex/schema.ts)的 19 张应用表。迁移仅创建表、索引和约束。账户映射、任务投递和限流另有迁移。附件字节放入私有 R2，助手消息、工具步骤和流由后续 Durable Object 迁移处理。完整切换仍需通过[源端盘点](cloudflare-migration-inventory.md)和[停写验收](cloudflare-cutover-baseline.md)。

## 字段和边界

- 每张表采用 `STRICT`。旧 `_id` 原样写入 `id TEXT PRIMARY KEY`，保留评论锚点和所有引用。新 ID 由服务端生成，禁止重用。多个来源的导入记录按环境、组件、表和原 ID 分开核对，环境之间禁止合并。
- `_creationTime` 对应 `creation_time REAL`。保留毫秒的小数部分，禁止取整或经日期字符串中转。`createdAt`、`updatedAt`、`deletedAt` 等业务时间与 `expires` 使用整数毫秒。导入时拒绝非有限数、非整数业务时间和超出安全整数范围的值，先查明差异。
- 其余字段逐个转为蛇形命名。布尔值映射为整数 0 和 1，源端可选字段缺失映射为 SQL `NULL`。空串、零、空数组各自保留，回写时恢复字段缺失。显式 `null` 或未知字段与当前声明不符时先隔离。`STRICT` 允许无损类型转换，导入器仍须检查原始类型。
- `owner`、`sender_identity`、`recipient` 沿用原身份串。仅按服务端已验证映射授权，历史 GitHub 身份和无法解析的标识单独保留。不得按昵称或邮箱认领。文章路径沿用[原存储键](../convex/articleStoragePath.ts)，切换前逐条校验旧 URL 和新 URL 命中同一数据。
- `image_ids`、`sources` 以有序 JSON 数组保存。`snapshot` 保存原始 JSON 数组字符串。数据库检查容器类型和图片数量。导入器和 Worker 验证元素结构、重复项、引用、归属和内容权限。`legacy_fields` 仅接收评审过的旧邮件字段，保留原键和类型。
- 导出、导入和校验材料限于授权环境。退订凭据、地址、原始失败原因、私信、令牌和附件对象键不得进入日志、公开报告或客户端列表。

## 业务约束

[0008](../migrations/0008_social.sql) 增加隔离运行标记、实时更新待投递表和历史补录批次。三表与历史源数据分开，初始化时均为空。详见[评论、咨询与通知](cloudflare-social.md)。

| 表 | 约束与读取方式 |
| --- | --- |
| `bookmarks`、`reading_marks`、`reading_progress`、`private_notes` | 每个 `(owner, pathname)` 最多一行。阅读状态可筛选。旧滚动比例和整页笔记完整保留，不新增自动滚动。 |
| `text_annotations` | 同页允许多条划词，保留引文、前后文、时间和笔记。历史 `underline` 保留，展示和新写入仍按现有规则过滤。 |
| `comments` | `external_id` 非空时唯一。保留旧来源、头像、讨论编号、登录名和原链接。同页父子关系和软删除见下节。主页按路径读取，个人及管理列表过滤 `deleted_at IS NULL`。 |
| `article_likes`、`comment_likes`、`comment_stats` | 各按文章与身份、评论与身份、文章路径唯一。可见评论数只计未删除行，文章喜欢数独立计算。另核对每条可见评论的喜欢数。历史删除占位保留旧关联但显示零。 |
| `consultation_threads`、`consultation_messages` | 分别按 `(owner, request_id)` 和 `(sender_identity, request_id)` 去重，消息须有对应线程。重试在返回旧 ID 前还须比较角色、目标、内容、图片顺序和标题。 |
| `comment_images` | 老附件保留 `storage_id`，新上传可空。每行均需私有 `object_key` 和内容 `sha256`。评论附件与评论作者匹配，咨询附件须同时关联同一消息、线程和发送者。保留未绑定上传的原到期起点。 |
| `notifications` | 保留四类事件、目标和已读时间。原目标可能已消失，按原 ID 留存，读取时重新判断可见性并分别核对原始和可见未读数。 |
| `email_preferences`、`email_send_log`、`email_thread_throttle` | 每身份一份偏好，旧退订凭据唯一。日志允许原通知已失效，非空通知 ID 和幂等键分别唯一。保留供应商字段、禁发状态和收件人每串最近发送时间，延续十分钟节流。 |
| `assistant_conversations`、`assistant_runs` | 线程唯一。运行与会话同属一人，会话内请求 ID 和轮次分别唯一，同时至多一个排队或运行中任务。保留引用、出处、截止时间、流标识、阶段和错误。 |
| `index_now` | 按主机保存唯一基线、验证材料、租约和最后结果。停写前处理完在途提交。迁移不触发索引提交。 |

## 恢复顺序和删除语义

1. 在隔离库启用外键，按源快照验证主键、业务唯一键、引用、枚举和原始类型。只用受控导入直接写入，禁止调用普通业务写入口、`INSERT OR REPLACE` 或无条件忽略冲突。重复导入先比较同键记录与摘要，不一致时按已核对的快照差量处理。未经评审的表、字段、冲突或孤儿记录保留原件并阻止放行。
2. 评论按父子拓扑顺序写入。缺少父帖、跨文章、自指或成环均应停止。正常新增回复由数据库检查父帖存在、同页且未删除。评论 ID、归属、路径和父链写入后固定。已删除评论禁止清空删除时间。
3. 历史回复可能早于父帖删除。恢复这种子树时保留原 ID，先写入已清空正文、作者名、头像和图片的占位，暂留 `deleted_at` 为空。写完历史回复再填原始 `deleted_at`。尽量同批原子提交，大树分批期间整个目标库必须隔离，重启时重新核对全部占位。若 S0 已封存父帖而 S1 出现更早的历史回复，在新隔离库按 S1 重建该图。不得复活旧帖或关闭检查。对外前逐条核对占位和删除时间。
4. 导入评论及文章喜欢和原计数，另算可见计数进行对账。先建咨询线程再建消息。私有 R2 文件逐个核对大小、类型和摘要，再建附件行，双向核对图片 ID 顺序、用途、绑定和过期时间。已删除正文和附件不得因恢复再次可见。
5. 助手会话先留空 `active_run_id`，按会话写入运行后，才可回填同一会话的指针。验证指针指向活跃状态、线程所有权和每一轮的持久消息。最终切换须排空活跃运行。删除会话时先清指针，再移除运行和会话，另核对消息清理。
6. 独立恢复通知、邮件与索引基线。历史日志不重新入队，未决投递先核实。核对 `PRAGMA foreign_key_check` 无结果、每表行数、逐行摘要和引用，并验证无新增任务、通知、邮件、索引提交或模型调用。恢复结束后按[停写验收](cloudflare-cutover-baseline.md)合并退订和最终差量，包括硬删除。

## 稳定分页

列表按业务时间、原始创建时间、ID 同向排序。首屏省去游标条件，后续页以末行三个原值为边界。对游标验证查询类型、身份、筛选条件和版本。切换后旧分页令牌失效时从首页重读。以个人收藏为例，参数按身份、上页末行三元组、数量上限依次绑定。

```sql
SELECT id, pathname, title, updated_at, creation_time
FROM bookmarks
WHERE owner = ?
  AND (updated_at, creation_time, id) < (?, ?, ?)
ORDER BY updated_at DESC, creation_time DESC, id DESC
LIMIT ?;
```

`article_likes.created_at` 可空。先按上面的方式读取有时间的部分，再以 `created_at IS NULL` 和 `(creation_time, id)` 降序继续，游标记录所在分段。`COALESCE(created_at, creation_time)` 只用于展示，避免把缺时间的旧记录插进有时间的段落。分页稳定性针对不变数据，实时变更后仍须让客户端按 ID 合并或重新取首屏。

## 操作回执与回滚

[批量写入函数](../worker/lib/write-batch.ts) 接收后端已核验的身份和固定顺序的业务参数，在一个 D1 batch 内写入[操作回执](../migrations/0006_operation_receipts.sql)、[限流扣减](cloudflare-rate-limits.md)、业务记录、计数、通知与[待投递事件](cloudflare-outbox.md)。仅用在有稳定请求号、会创建资源的操作。参数必须包含影响语义的全部字段，包括目标、正文与附件顺序。业务层仍须校验历史请求与当前权限。所有者、动作和请求号相同的重试会中止重复事务，再从主库比对参数摘要。相同请求返回原 ID，改动参数则拒绝。

业务语句需自行保证前置条件。例如评论回复由父帖触发器在提交时检查，未命中任何行的 UPDATE 不会自动让 D1 回滚。构造批次期间不得请求外部服务。提交后才允许唤醒队列，崩溃时由后续扫描接管。存量导入不走此函数，避免产生新计费、通知或扣减。

`npm run migration:check` 用 workerd 执行至[私有附件迁移](cloudflare-attachments.md)，再以[隔离样例](../tests/fixtures/cloudflare-operation.ts)并发重试同一回复、模拟跨文章父引用和最后一条事件冲突，检查整批回滚及首次投递失败后的重试。此阶段没有公开写入入口。

## 离线验证

```sh
node --test tests/cloudflare-d1-model.test.mjs
```

测试在内存 SQLite 上对照源声明逐表检查列与可空性，实际恢复合成的已删父帖、历史回复和喜欢，检查所有权、唯一键、精度、分页边界和代表查询的 `EXPLAIN QUERY PLAN`。迁移还需在本地 workerd 上按实际顺序执行，切换前另以隔离快照验证容量、真实分布和恢复时长。
