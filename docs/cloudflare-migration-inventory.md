# tcitry-blog 后端迁移清单

DEV-3124 · 源码基线 `27541f043`。下文区分现有行为与拟建接口。现网仍由 Convex 承接这些功能。只有在完成数据核对和逐项验收后才能切换。本文和测试均不需要连接任何环境。

本版共 19 张应用表、1 张切流控制表（`migrationBarrier`）和 19 张组件表，另查文件和调度。52 个公开函数中有 28 个查询、20 个事务写入和 4 个动作。另有 31 个内部函数、7 条 HTTP 路由、8 组限流配置。历史邮件、文章链接和写入冻结的具体验收见[停写清单](cloudflare-cutover-baseline.md)。

## 使用方法

在站点仓库运行 `node --test tests/cloudflare-inventory.test.mjs tests/cloudflare-source-audit.test.mjs`。测试从源码核对表、函数类型、参数名与可选性、HTTP 路由、调度入口、客户端调用和限流配置。测试通过只说明清单与源码一致。表中的验收项目仍需在目标后端执行。迁移途中新增来源时同时更新清单，正式退役时将这些检查替换为目标端契约测试，避免为清单保留旧依赖。

### 如何解读生产只读统计

仅在具备生产只读盘点授权的受控环境运行 `npm run migration:audit -- --production-read-only`。此步骤会发起真实查询。离线测试不执行该命令。结果只留在受限环境。

- `root`、`agent`、`rateLimiter` 分别核对 19、18、1 张声明表，每组另查 `_storage` 和 `_scheduled_functions`。只有完整读完且明确返回 `rows: 0` 才能记作本次扫描未见记录。未列出的声明表标为 `notListed` 和 `incomplete`，需要从部署版本与独立快照核实。
- 额外表仍然扫描，标为 `undeclared`。检查每张表的来源、归属及保留方式，不能丢弃历史记录。读取失败、分页不完整（含 `SplitRequired`）、游标异常或超出分页保护上限，整张表标为 `incomplete`，不计部分结果。
- 有额外表或不完整表时，脚本输出 `reviewRequired: true` 并以非零状态退出。保留已获得的统计，查明差异后复核。配置或列表读取失败也会非零退出，可能没有报告。不要把缺少报告或缺少表当作空库。
- 报告始终标注 `estimatesOnly: true`。跨页查询没有统一快照，JSON 字节估算不含目标索引开销。脚本不验证文件内容摘要、记录间引用、用户映射、活动流、IndexNow 租约、外部邮件投递凭证或高峰时延。退出码为零也不能替代停写后的 S1 快照对账和恢复演练。

## 数据清单

导入键包含来源环境、组件、表和原 `_id`，同时保留 `_creationTime` 原始精度。为旧 ID 保留稳定映射，尤其是邮件中的 `#comment-` 锚点、消息目标、父子评论和附件。区分可选字段未设置与显式空值。下列为对账重点，完整字段以 [schema.ts](../convex/schema.ts) 为准。每表都需记录源行数、目标行数、规范化摘要和差异原因。

| 应用表 | 目标记录与可验证条件 |
| --- | --- |
| bookmarks | 按 owner 和文章存储路径唯一，保留 title、updatedAt |
| readingMarks | 同一用户同一文章仅一个状态，按 status 分组核对 |
| readingProgress | 历史滚动比例完整保存，当前不再读写，不触发滚动恢复 |
| privateNotes | 历史整页笔记独立保存，不并入划词笔记 |
| textAnnotations | 每条保留选文、前后文、笔记、时间与类型，旧 underline 不展示 |
| comments | 保留原作者、头像、时间、父链、删除状态、来源字段和附件顺序。删除占位不能恢复正文 |
| articleLikes | 路径和 owner 唯一，保留导入来源及缺失时间的排序语义 |
| commentLikes | 评论和 owner 唯一。已删除评论的历史喜欢不计入可见数 |
| commentStats | 每路径重算可见评论数与文章喜欢数，与已有计数分开比对 |
| commentImages | 原 imageId 对应私有 R2 对象。核对用途、所有者、评论或咨询双向引用、过期时间 |
| consultationThreads | owner 和 requestId 去重，保留标题、状态、创建与更新时间 |
| consultationMessages | senderIdentity 和 requestId 去重，按会话核对消息顺序、发送角色和图片 |
| notifications | 保留 recipient、四类事件、目标及 readAt，原始数量和可访问未读数量分别比对 |
| emailPreferences | 按 owner 和旧退订凭据分别查重，保留总开关、四类偏好、禁用时间和已验证地址 |
| emailSendLog | 保留通知、投递状态、原因、供应商消息标识及幂等键，不因回填发信 |
| emailThreadThrottle | 按收件人和讨论串保留最近发送时间，延续 10 分钟节流 |
| assistantConversations | 保留 owner、标题、线程映射及最后活动时间，排空后无活跃运行 |
| assistantRuns | 按会话与 requestId 查重，校验提问标识和轮次，保留状态、引用、来源、完成时间、错误 |
| indexNow | 按 host 核对已提交快照、验证材料及结果。切换前结束原租约，保留基线 |

**组件和文件另算。** [组件注册](../convex/convex.config.ts) 对应以下依赖声明。声明表可能为空，必须以实际导出清单和独立计数核实。未知非空表、缺组件或缺文件时暂停切换。

- `@convex-dev/agent` 0.7.2 的 `threads`、`messages` 关联会话 threadId、运行 promptMessageId。逐线程按 order、stepOrder 和原 ID 排序，遇到顺序冲突停止。原始结构和工具步骤单独封存，前端只读可见字段。导入前验证线程 userId 与会话 owner 一致，导入时禁止调用模型或重新执行工具。见[会话清单和独立恢复](cloudflare-snapshot.md#对话历史)。
- `streamingMessages`、`streamDeltas` 记录流状态、格式、片段区间和文件引用，完结后会清理。排空并核对剩余记录，不能用临时片段替代持久消息。异步删除中的孤立线程先隔离，禁止恢复成可读会话。
- `memories`、`files` 及 `embeddings_128`、`embeddings_256`、`embeddings_512`、`embeddings_768`、`embeddings_1024`、`embeddings_1408`、`embeddings_1536`、`embeddings_2048`、`embeddings_2560`、`embeddings_3072`、`embeddings_4096` 按非空表验证归属、文件引用、模型与维数，私有数据不得进入公开搜索。`apiKeys` 只盘点用途和数量，停用或轮换，不充当业务记录导入。
- `@convex-dev/rate-limiter` 0.3.2 的 `rateLimits` 按 name、key、shard 核对 value、ts 和补充规则。切流不重置用户额度。
- `_storage` 对账对象数、字节、类型和逐文件摘要，覆盖评论、咨询、Agent 文件及尚未绑定的上传。保留原始创建时间，核对下载结果和匿名拒绝结果。`_scheduled_functions` 只作待办盘点，按任务语义重建到期清理，不复制调度 ID。系统凭据、完整快照、摘要清单和个人信息留在受控环境。

## 调用约定

[评论、咨询与通知演练](cloudflare-social.md)使用同源 `POST /api/v1/social/<来源函数名>`，以[操作清单](../src/lib/social-operations.ts)为准。下表保留原函数参数与初始接口提案。创建评论和两类喜欢另带客户端请求号 `requestId`。匿名仅轮询文章聚合数，登录后才可订阅失效事件。

- Q 为查询订阅，M 为事务写入，A 为一次性动作。客户端列给出 `src/components` 下当前入口，标为“无”表示源函数存在但当前 UI 没有挂钩。所有目标路径均为提案，独立后端的 `GET /api/v1/health` 只返回非敏感健康状态。旧 `/api/chat`、`/chat/`、`/me/` 不恢复。
- 读取公开计数和健康状态无需登录。OPTIONS 只检查预检策略，IndexNow 发布验签、验证接口只核对候选值。退订入口校验退订凭据。其余用户接口由 Worker 先验证 Clerk 会话，按环境校验发行方和受众，再映射到与原 tokenIdentifier 一致的主体。不可让用户提交 owner、角色或权益。历史 GitHub 导入的合成身份与登录用户分开，不按同名合并。保留 Google、One Tap、邮箱、密码、用户名和 Billing，GitHub 登录仍关闭。
- 参数列保留原名，`?` 表示可选，`—` 表示空对象。新业务 GET 不传凭据参数，退订管理 API 通过受保护的请求体传递令牌。历史邮件正文链接和一键退订头地址可能含查询凭据，仅在兼容入口解析。接入前先在平台日志、追踪、分析和错误上报中落实查询串脱敏，验证外链 Referrer 不携带令牌。禁止记录认证头、退订链接、正文或私有参数。个人数据均使用 `private, no-store`。切换用户或会话时撤销订阅、请求、草稿与缓存，迟到响应不可写回新会话。
- `paginationOpts` 常规每页 1–50 条，最多读 100 行和 1,000,000 字节，评论正文列表为 1–30 条、最多读 60 行。保留页数据、结束标志与续页游标。游标绑定主体、过滤条件和排序，遇到旧游标重新定位，时间相同时按原创建顺序和稳定 ID 排序。下文 ↓ 表示降序。
- 旧错误保留可辨识 code。建议映射 UNAUTHENTICATED 到 401，FORBIDDEN、PRO_REQUIRED 到 403，NOT_FOUND 到 404，INVALID_ARGUMENT、USERNAME_UNAVAILABLE 到 400，BUSY、THREAD_CLOSED、REQUEST_CONFLICT 到 409，限流到 429，COUNTS_NOT_READY、CLAIMS_UNAVAILABLE、CONSULTATION_UNAVAILABLE 到 503。界面区分未登录、鉴权失败与空结果。权限不足时沿用现有隐藏资源存在性的行为。
- 页面路径先逐段解码、校验并重新编码，统一尾斜杠，限制 1,024 字符。复用 [旧路径映射](../convex/articleStoragePath.ts)。评论仅适用于 about 和 docs、posts、weekly、links 的独立内容页。正文、回复、附件与个人状态不可暴露给匿名访问者。
- 写入成功后通知对应用户或文章的订阅端重新取数。私有事件只传必要标识，按主体、线程重新鉴权。验收双页同步、断线重连补读、分页不重不漏、退出后旧连接失效。匿名文章事件只携带聚合变更。

## 客户端入口与验收

### 阅读与收藏

| 类型 | 来源 | 参数 | 拟建接口 | 客户端 | 结果、变更与验收 |
| --- | --- | --- | --- | --- | --- |
| Q | reader.getPage | pathname | GET /api/v1/reader/bookmarks/status | ArticleReader,BookmarkButton | 仅本人 bookmarked，旧路径与新路径一致 |
| M | reader.setBookmark | pathname,title,bookmarked | PUT /api/v1/reader/bookmarks | BookmarkButton | 标题 1–240 字，设置或取消，重复提交保留时间，返回目标布尔值 |
| Q | reader.listLibrary | paginationOpts | GET /api/v1/reader/bookmarks | ReaderLibrary | 本人收藏按 updatedAt ↓，删除后列表同步 |
| Q | reader.getReadingMark | pathname | GET /api/v1/reader/marks/status | ReadingMarkControl | 本人 status 或 null |
| M | reader.setReadingMark | pathname,title,status | PUT /api/v1/reader/marks | ReadingMarkControl | later、skimmed、read、studied 四态，标题和状态相同不更新 |
| M | reader.clearReadingMark | pathname | DELETE /api/v1/reader/marks | ReadingMarkControl | 不存在仍成功，不清除笔记 |
| Q | reader.listReadingMarks | paginationOpts,status? | GET /api/v1/reader/marks | ReadingMarksPanel | 本人按状态筛选，updatedAt ↓ |
| Q | reader.listPageTextAnnotations | pathname | GET /api/v1/reader/annotations/page | ReaderAnnotations | 取本人本页最近 200 条，过滤 underline 后反转绘制 |
| Q | reader.listTextAnnotations | paginationOpts,type? | GET /api/v1/reader/annotations | TextAnnotationsPanel | 本人按类型筛选，updatedAt ↓，分页后隐藏 underline，空页可续查 |
| M | reader.createTextAnnotation | pathname,title,type,quote,prefix,suffix,note? | POST /api/v1/reader/annotations | ReaderAnnotations,TextAnnotationsPanel | 仅 highlight、note。引用 1–2000 字，上下文各 ≤80，笔记 ≤4000，最近 200 条内同选区同类去重，note 还须内容相同 |
| M | reader.deleteTextAnnotation | id | DELETE /api/v1/reader/annotations/:id | ReaderAnnotations,TextAnnotationsPanel | 缺失或跨账户均 INVALID_ARGUMENT，删除后列表与正文同步 |

### 评论、喜欢和图片

| 类型 | 来源 | 参数 | 拟建接口 | 客户端 | 结果、变更与验收 |
| --- | --- | --- | --- | --- | --- |
| Q | comments.getSummary | pathname | GET /api/v1/articles/summary | CommentsRoot | 公开 commentCount、likeCount。旧库缺统计且任一来源超 500 条时报 COUNTS_NOT_READY，不截断总数 |
| Q | comments.getMyLike | pathname | GET /api/v1/articles/like | CommentsRoot | 仅本人喜欢状态 |
| M | comments.setLike | pathname,liked,title? | PUT /api/v1/articles/like | CommentsRoot | 标题 1–160 字，明细与文章计数同事务，重复请求不累加 |
| Q | comments.listLikedArticles | paginationOpts | GET /api/v1/me/likes | LikedArticlesPanel | 本人 createdAt ↓，空缺的标题和时间回退到路径与原创建时间 |
| Q | comments.listMine | paginationOpts | GET /api/v1/me/comments | MyCommentsPanel | 本人未删除评论 createdAt ↓，返回父 ID 与图片数量 |
| Q | comments.listAdmin | paginationOpts | GET /api/v1/admin/comments | AdminPanel | 仅博主，未删除评论 createdAt ↓，摘要最多 280 字 |
| Q | articleLikes.listAdmin | paginationOpts | GET /api/v1/admin/likes | AdminPanel | 仅博主，createdAt ↓，标题、路径和时间，不含用户标识 |
| M | comments.setCommentLike | pathname,commentId,liked | PUT /api/v1/comments/:commentId/like | CommentThread | 同页未删除评论，按用户去重，明细与评论计数一起更新 |
| Q | comments.list | pathname,paginationOpts | GET /api/v1/comments | CommentThread | 登录可读，createdAt ↓，返回回复关系、删除权限、本人喜欢和图片，删除占位无原文 |
| M | comments.syncMyAuthorImage | — | POST /api/v1/me/comments/avatar | CommentThread | 从已验证身份取 HTTPS 头像，每次最多检查 100 条本人未删除评论，缺头像或限流返回 updated 0 |
| M | comments.add | pathname,body,parentId?,imageIds?,articleTitle? | POST /api/v1/comments | CommentThread | 用户名取已验身份，正文 ≤4000 字或有图。父评论须同页有效。绑定图片、计数、偏好、站内通知和待发邮件原子提交，失败无残留 |
| M | comments.remove | id | DELETE /api/v1/comments/:id | AdminPanel,CommentThread | 本人或博主。清正文、姓名、头像和图片，可见数减一，重复删除不减计数 |
| Q | commentImages.getUrl | imageId | GET /api/v1/attachments/comment/:imageId/url | 无 | 只允许评论用途，返回受保护下载路径或 null，临时图限本人 |
| M | commentImages.discard | imageId | DELETE /api/v1/attachments/:purpose/:imageId | attachment-hooks | 仅本人未绑定图片，已绑定拒绝，重复放弃保持失效，失败补偿清理 |

### 会员与咨询

| 类型 | 来源 | 参数 | 拟建接口 | 客户端 | 结果、变更与验收 |
| --- | --- | --- | --- | --- | --- |
| A | membership.getMyMembership | — | GET /api/v1/me/membership | useMembership | 区分已配置、个人 Pro、管理员、咨询开放。validUntil 为 null，失效凭据不冒充免费用户 |
| Q | membership.getConsultationRole | — | GET /api/v1/me/consultation-role | AssistantWorkspace,ConsultationsPanel | isAdmin 和 ready 由服务端配置判定，未开放和未付费分开显示 |
| Q | consultations.listThreads | paginationOpts | GET /api/v1/consultations | ConsultationsPanel | 本人 updatedAt ↓，会员失效仍能读历史 |
| Q | consultations.listInbox | paginationOpts | GET /api/v1/admin/consultations | ConsultationsPanel | 仅博主全量收件箱 updatedAt ↓ |
| Q | consultations.getThread | threadId | GET /api/v1/consultations/:threadId | ConsultationsPanel | 当事人与博主可读，其他用户 NOT_FOUND |
| Q | consultations.listMessages | threadId,paginationOpts | GET /api/v1/consultations/:threadId/messages | ConsultationsPanel | 双方可读，createdAt ↓，核对每张图片归属 |
| A | consultations.start | title,content,requestId,imageIds? | POST /api/v1/consultations | ConsultationsPanel | 个人 Pro，标题 1–160 字。建 waiting 会话和首条消息、关联图片、通知博主，返回会话 ID |
| A | consultations.send | threadId,content,requestId,imageIds? | POST /api/v1/consultations/:threadId/messages | ConsultationsPanel | 本人且个人 Pro，转 waiting，更新时间递增并通知博主 |
| A | consultations.reply | threadId,content,requestId,imageIds? | POST /api/v1/admin/consultations/:threadId/replies | ConsultationsPanel | 仅博主，转 replied，更新并通知本人，已关闭拒绝 |
| M | consultations.close | threadId | POST /api/v1/consultations/:threadId/close | ConsultationsPanel | 双方均可关闭，重复调用成功，之后只读 |

会话权益沿用 [membership.ts](../convex/membership.ts) 的 Clerk v2 会话规则。检查 sid、有效状态、个人范围 u、ou 或 uo 与精确计划标识。纯组织权益不授予个人 Pro。咨询正文 ≤10,000 字，允许纯图片。每条咨询或评论最多四张不同图片。咨询和 AI 的 requestId 为 16–100 个字母、数字、下划线或短横线。同一发送者重试咨询先查既有消息，目标、角色、内容、图片顺序或建会话标题不一致报 REQUEST_CONFLICT，一致则返回原 ID。

### 站内通知与邮件

| 类型 | 来源 | 参数 | 拟建接口 | 客户端 | 结果、变更与验收 |
| --- | --- | --- | --- | --- | --- |
| Q | notifications.list | paginationOpts | GET /api/v1/notifications | NotificationsPanel | 收件人 createdAt ↓，重验目标权限，失效目标返回 null |
| Q | notifications.hasUnread | — | GET /api/v1/notifications/has-unread | 无 | 仅可访问未读目标才返回 true |
| Q | notifications.unreadCount | — | GET /api/v1/notifications/unread-count | AssistantWorkspace,LauncherUnread | 从本人最早 100 条未读筛可访问数，超过 99 展示 99+ |
| M | notifications.markRead | id | PUT /api/v1/notifications/:id/read | NotificationsPanel | 仅收件人，保留首次已读时间，越权 NOT_FOUND |
| Q | emailPreferences.getMine | — | POST /api/v1/email/getMine | EmailSettingsPanel | 无记录时各开关默认关闭，显示邮箱验证与投递可用状态 |
| M | emailPreferences.updateMine | enabled?,commentReply?,likes?,newComment?,newsletter? | POST /api/v1/email/updateMine | EmailSettingsPanel | 仅本人，更新已验证邮箱，只有博主能开启 newComment，显式启用清除禁用标志 |
| Q | emailPreferences.getByToken | token | POST /api/v1/email/getByToken | EmailUnsubscribe | 无需登录，凭据 ≤128 字，失效返回 null，不写偏好 |
| M | emailPreferences.unsubscribeByToken | token,category?,all? | POST /api/v1/email/unsubscribeByToken | EmailUnsubscribe | 全退优先，缺分类默认退评论回复，重复提交幂等 |
| M | emailPreferences.updateByToken | token,enabled?,commentReply?,likes?,newComment?,newsletter? | POST /api/v1/email/updateByToken | EmailUnsubscribe | 仅凭据所属偏好，开启博主通知须校验所属人，失效报 INVALID_ARGUMENT |

### AI 对话

| 类型 | 来源 | 参数 | 拟建接口 | 客户端 | 结果、变更与验收 |
| --- | --- | --- | --- | --- | --- |
| M | assistant.createConversation | — | POST /api/v1/assistant/createConversation | AgentChat | Worker 另收 requestId 幂等创建，D1 验证后才调用 Agent，见[会话切换](cloudflare-chat.md) |
| Q | assistant.listConversations | paginationOpts | POST /api/v1/assistant/listConversations | AgentChat | 本人 updatedAt ↓，仅 ID、标题、更新时间 |
| Q | assistant.getConversation | conversationId | POST /api/v1/assistant/getConversation | AgentChat | 本人读取线程和活动状态，跨账户 NOT_FOUND |
| M | assistant.sendMessage | conversationId,prompt,requestId,quote? | POST /api/v1/assistant/sendMessage | AgentChat | 问题和引文各 ≤2000 字，不可同时为空。同会话同请求返回原运行 ID，内容不符冲突，已有其他运行报 BUSY |
| Q | assistant.listThreadMessages | threadId,paginationOpts,streamArgs | POST /api/v1/assistant/listThreadMessages | AgentChat | Worker 按 conversationId、limit 和 cursor 读取可见轮次，按 order、stepOrder 恢复显示顺序，最多 50 轮 |
| Q | assistant.getRunStates | conversationId,orders | POST /api/v1/assistant/listThreadMessages#run-state | AgentChat | 同页返回阶段、引文、出处、终态与完成时间，片段标记指响应字段，无独立网络请求 |
| M | assistant.cancel | conversationId | POST /api/v1/assistant/cancel | AgentChat | 本人停止生成，终止流、释放活动标记，迟到完成不得覆盖取消 |
| M | assistant.deleteConversation | conversationId | POST /api/v1/assistant/deleteConversation | AgentChat | 本人先停止运行，再删除会话、运行、线程及相关流，验证重连不复现 |

拟用按会话隔离的 Durable Object 承接 AI 实时流，历史读取和流恢复共用权限检查。问题、运行与待生成任务一起落盘后才确认，断线仍生成，重连按游标续取，120 秒到期结算。保留 [现有检索预算和出处规则](ai-search.md)。只取同一用户、同一会话最近 32 轮中至多 4 个已完成候选，按轮次选择成功的最终非工具文本并附原引文。失败、取消和内部工具轨迹不进入后续上下文。匿名搜索继续使用 Pagefind。

## 原 HTTP 路由

| 方法 | 原路径 | 拟建入口 | 验收 |
| --- | --- | --- | --- |
| POST | /indexnow/release | POST /api/v1/indexnow/release | 校验时间、签名、线上 marker 和 pages 摘要，重放过期请求返回 403 |
| POST | /indexnow/verify | POST /api/v1/indexnow/verify | 仅验证候选，204 或 404。公网根路径证明文件行为不变 |
| POST | /comment-images/upload | POST /api/v1/attachments/:purpose | 校验来源和用户、用途、JPEG/PNG/WebP/GIF 结构与实际流大小 ≤5 MiB，成功 201 返回 imageId，超限 413，登记失败撤回对象 |
| OPTIONS | /comment-images/upload | OPTIONS /api/v1/attachments/:purpose | 允许来源 204，其余 403，按 Origin 区分 |
| GET | /comment-images/file | GET /api/v1/attachments/:purpose/:imageId | 登录校验和双向引用，咨询仅双方，未绑定仅本人，禁共享缓存和 MIME 嗅探 |
| OPTIONS | /comment-images/file | OPTIONS /api/v1/attachments/:purpose/:imageId | 与上传同一来源策略，不返回对象 |
| POST | /email/unsubscribe | POST /api/v1/email/one-click | 兼容一键退订，缺分类全退，未知分类拒绝，成功 204，失效 404，错误请求体 400 |

新邮件先改用站点控制的退订地址。保留站点 `/email/unsubscribe/` 页面和旧令牌。历史 List-Unsubscribe 请求可能直达供应商域名，站点 Worker 不能接管该域名。盘点旧邮件影响，在切换前验证过渡转发与退订抑制同步，记录无法永久兼容旧头的范围和处理决定。禁止把临时桥当作完全退役。任何环境均不得记录退订参数。

## 内部函数与副作用

IQ、IM、IA 分别为内部查询、事务、动作。以下入口仅在后端或受控运维任务中使用。队列处理按业务键幂等，不能把外部投递视为数据库事务的一部分。

| 类型 | 来源 | 参数 | 目标职责与验收 |
| --- | --- | --- | --- |
| IM | assistant.start | runId | 会话协调器原子领取 queued，核对活动 ID 和截止时间 |
| IM | assistant.expire | runId | 到期闹钟只结算活动运行，重复无效 |
| IM | assistant.setPhase | runId,phase,toolCalls? | 校验状态，推送思考、检索、写作进度 |
| IQ | assistant.isActive | runId | 检查运行与当前会话一致，停止后返回否 |
| IQ | assistant.completedContext | runId | 取成功上下文，验证多工具轮次和取消隔离 |
| IM | assistant.setSources | runId,sources | 仅活动轮次保存已校验来源 |
| IM | assistant.finish | runId,failed,noSources? | 单次终态，核对无来源提示和活动标记释放 |
| IA | assistant.generate | runId | 后台执行检索、模型调用、流持久化和终态通知 |
| IM | commentImages.beginUpload | — | 验证身份、扣上传额度，超限拒绝 |
| IM | commentImages.register | storageId,contentType,purpose | 验证文件信息并登记用途和到期时间 |
| IM | commentImages.expireUpload | imageId | 定时清理 24 小时未绑定对象，先复核绑定避免竞态 |
| IQ | commentImages.resolveFile | imageId | 核对访问范围并在后端解析对象键和类型 |
| IM | consultations.createPaid | title,content,requestId,imageIds? | 建咨询、首条消息、附件关系和通知一次提交 |
| IM | consultations.insertMessage | threadId,content,requestId,imageIds? | 个人 Pro 追问，拒绝已关闭线程，防重 |
| IM | consultations.insertReply | threadId,content,requestId,imageIds? | 作者回复，同一事务写通知和状态 |
| IM | emailPreferences.unsubscribeByTokenInternal | token,category?,all? | 一键退订复用偏好写入，重试安全 |
| IM | emailPreferences.replayFrozenOptOut | token,category | 仅限回退，转交开启且停发时将冻结收件表的退订写回原库，回读成功才确认 |
| IM | emailNotifications.prepareCommentReplyEmail | notificationId,now | 检查收件人、偏好、验证地址、线程节流和幂等，记 pending 或 skipped |
| IA | emailNotifications.sendCommentReplyEmail | notificationId | 回复通知按配置入队，调用邮件服务，状态未知先对账 |
| IM | emailNotifications.finishEmailSend | logId,threadKey,status,reason?,providerMessageId? | 仅更新 pending，写发送结果、禁用或节流状态 |
| IM | giscusImport.importBatch | rows,importSource | 受控导入，按原时间与外部 ID 恢复父链，不触发新通知 |
| IM | giscusImport.rollback | importSource | 按来源回撤导入评论并核计数，不能误删站内新数据 |
| IM | giscusImport.importReactions | articleLikes,commentLikes,importSource | 两类喜欢去重，重算受影响的评论与路径 |
| IM | giscusImport.rollbackReactions | importSource | 按来源回撤喜欢，保留站内喜欢 |
| IQ | indexNow.matches | key | 只返回候选匹配结果 |
| IQ | indexNow.status | — | 仅运维可查状态、条数、页数和时间 |
| IM | indexNow.claim | lease,key,snapshot | 120 秒互斥租约，保留原快照 |
| IM | indexNow.finish | lease,snapshot,status,count | 拒绝过期或被替换租约，失败保留旧快照 |
| IA | indexNow.publish | marker,pages | 仅生产发布，核对线上版本，提交变化 URL，首次只建基线 |
| IQ | writeBarrier.status | — | 仅运维只读查看源端写屏障状态、在途 AI/邮件/租约计数与读开关 |
| IM | writeBarrier.setMode | mode,reason? | 仅运维在事务内切换 `open`→`draining`→`sealed` 或安全恢复 `open`，封存前校验零在途任务 |

直接调度的入口为 `assistant.generate`、`assistant.expire`、`commentImages.expireUpload`、`emailNotifications.sendCommentReplyEmail`。评论回复通知父作者，自回复不通知，作者收件箱避免重复。咨询双方按消息角色各收一次通知。只有已启用的评论回复邮件可投递，禁用时仍保留站内通知。旧 GitHub Discussions 不因迁移更改。

## 限流

按已验证用户隔离，数字分别为每分钟补充量和最大容量。文章与评论喜欢共享额度。验证最后一个可用额度、超限及补充后重试，保留不产生变更时的原有扣减额度规则。

| 令牌桶 | 每分钟 | 容量 |
| --- | --- | --- |
| readerWrites | 60 | 30 |
| commentWrites | 6 | 3 |
| likes | 30 | 10 |
| commentAvatarSync | 2 | 1 |
| commentUploads | 12 | 8 |
| consultationWrites | 30 | 10 |
| assistantQuestions | 12 | 4 |
| assistantThreads | 6 | 3 |

## 演练与生产基线

| 验收组 | 现有用例入口 | 目标端必须补测 |
| --- | --- | --- |
| 会话与鉴权 | tests/browser/convex-client-lifecycle.mjs、tests/browser/service-boundary.mjs | 旧客户端、匿名、用户甲乙切换、过期令牌、跨环境拒绝 |
| 阅读 | convex/reader.test.ts、tests/browser/reader-ui.mjs | 路径改名、200 条边界、同时间分页、重复收藏和双页同步 |
| 评论与图片 | convex/comments.test.ts、convex/commentImages.test.ts、convex/giscusImport.test.ts | 父帖删除竞态、非法跨页回复、图片换用途、过期清理、旧锚点和回填无邮件 |
| 咨询 | convex/consultations.test.ts、tests/browser/consultations-membership.mjs | 会员到期、非本人、博主回复、关闭后重试、附件越权 |
| 通知与邮件 | convex/notifications.test.ts、convex/emailNotifications.test.ts、tests/browser/email-settings.mjs | 禁用投递、已读同步、重复消费、旧链接、供应商超时及防重发 |
| AI | convex/assistant.test.ts、tests/browser/agent-chat-followups.mjs | 历史引文和出处逐轮对照、取消、重连、跨线程游标、超时与删会话 |
| 发布 | convex/indexNow.test.ts、tests/deploy-preview.test.mjs | 预览隔离、生产租约过期、旧快照与回滚后增量提交 |

**下列数值均待采集。** 在受控记录中按环境、时间、部署版本和快照标识填报。仓库不接收实际快照、用户标识、访问凭据或原始日志。

| 待采集基线 | 切换验收条件 |
| --- | --- |
| 各表行数、字节、最大行、主键重复、缺失字段、孤立引用 | 每张声明表均有结论，所有差异有可复核去向，无未解释丢失或越权 |
| 文件数、字节、摘要、绑定用途、孤立与临期对象 | 全量比对并抽测受保护读取，过期任务只在一端执行 |
| 用户映射、读写峰值、错误率、延迟分位、并发订阅、AI 首字时间 | 按现有负载回放实测并记录可接受阈值，验收权限与实时性 |
| 运行中对话、未决邮件、旧退订入口、删除任务、IndexNow 租约 | 逐项排空或有明确接管记录，外部副作用不重放 |
| 全量快照耗时、最终差量、冻结时长、恢复耗时和恢复后差异 | 演练恢复并核对成功后才放行。超出已商定窗口则停止切换 |

先在隔离环境恢复含文件与组件的快照，验证重复导入。切换时在来源端冻结客户端、HTTP、导入脚本和发布写入，处理完已承诺的异步任务，单独保障退订受理。对比最终快照与预拷贝的记录键和内容，覆盖硬删除，不能仅按 updatedAt 追增量。新端开放写入前可解冻旧端。开放后优先回退兼容新库的应用版本，若要回旧端须先冻结新写、逆向同步并完成对账。
