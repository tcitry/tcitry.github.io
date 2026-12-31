# 历史快照与隔离恢复

DEV-3128。工具把完整的 ZIP 原包作为恢复依据。保留组件、表名、原始 ID、小数毫秒、类型说明、附件和表号。暂存数据不连接站点。生产停写、排空、最终对账和回退另见[切换验收](cloudflare-cutover-baseline.md)。

## 从合成数据开始

在按站点约定安装依赖后，使用 Python 3.9 以上版本及当前项目的 Node 运行。第二条命令另需在 PATH 中安装 [age 和 age-keygen](https://github.com/FiloSottile/age)。演练所用版本为 1.3.1。

```sh
npm run migration:snapshot -- --synthetic
npm run migration:snapshot -- --encrypted-rehearsal
```

两个入口都只接受内置样本。第二个入口临时生成独立密钥，在受限目录保存密文，验证原包完全一致，并破坏副本确认无法解密。程序在两套仅本地的 workerd 绑定中完成以下检查。

1. 完整读取根应用及两个组件。核对表清单、空表、类型说明、文件大小和内容摘要。目录穿越、重复路径、压缩流截断、重复 JSON 键、未知表、缺文件和悬空硬引用均阻断导入。文件与数据只在内存中解析，不按 ZIP 中的名字落盘。
2. 独立比较两份完整输入。按组件、表和原 ID 建键，将规范化字段的 SHA-256 摘要与双向键集合结合，识别时间戳未变的修改、硬删除与软删除。两代副本独立封存。只把最终快照仍有的记录写入新副本。不得向在线数据库提交反向删除。
3. 文件以批次和分组后的 ID 摘要定位，按字节复读。D1 暂存分成不超过 48 KiB 的 UTF-8 块，按已核验的连续前缀恢复。批次与原包、转换版本、条目摘要绑定。冲突、缺块和额外文件均失败，禁止覆盖。
4. 在新建的开发数据库应用到[私有附件迁移](cloudflare-attachments.md)后，按[应用模型](cloudflare-d1-model.md)写入业务表，检查父子回复、删帖占位、图片、咨询和会话指针。逐条反向还原并核对字段，确认外键检查通过。恢复身份映射和历史限流余额，业务回执、限流扣费和发件箱均无新行。五张阅读表均含非空样本，包括旧下划线、中文选区和跨段引文。
5. 从第二份完整快照独立还原，不依赖首批库或源服务。破坏已写入的文件，验证重跑和只读核验都会拒绝该副本。检查结束后销毁演练环境。

## 受控备份和只读检查

在授权的隔离环境核对来源、部署凭据目标、锁定的 CLI 版本和包含组件的表清单。使用项目安装的 [Convex CLI 导出命令](https://docs.convex.dev/cli/overview)并显式指定部署配置、`--include-file-storage` 和 `--path`。将输出目录设在临时加密卷中。导出目录模式得到的纳秒时间戳全程作为字符串保存。先用专用公钥封存原 ZIP，另存两层摘要与结构清单，再从受控密钥库恢复并与原包逐字节比较。核验失败时保留受限密文，停止放行。卸载临时卷，确保没有明文副本留在项目、日志或普通预览中。

在获得对应阶段的导出授权后，受控启动程序调用 `python3 -IB scripts/snapshot/capture.py --production-read-only`。通过标准输入第一行提供 JSON 对象，含空的加密卷工作目录 `directory`、卷外独立私有归档目录 `vault`、阶段 `phase` 和可信来源摘要 `deployment`。下一行由密钥库直接传入单个原生 age 身份。程序校验站点固定的生产 URL、部署密钥、锁文件和实际 CLI，再向加密卷导出 ZIP。加密原包和 JSONL 都复读成功后才生成可用的清单。JSONL 逐行保留表号、原始结构说明、记录和附件字节。将回执中的清单摘要另外保存在可信位置，不能仅靠同目录回执判定来源可信。无论结果如何，启动程序都要卸载临时卷。

快照不包含[部署配置和调度任务](https://docs.convex.dev/database/backup-restore)。另外运行 `npm run --silent migration:audit -- --production-read-only`，只在受限环境核对三组文件与调度状态。一次清点不能代替最终排空。旧系统继续写入期间的基线仅用于验证工具。正式 S0 和停写后的 S1 都需要重新导出。

离线程序 `python3 -IB scripts/snapshot/verify.py` 支持 `inventory`、`plan`、`apply`、`verify`、`restore`。由本机受控启动程序通过标准输入管道提供第一行 JSON 数组，每项指定清单的绝对 `path` 和通过独立可信记录取得的 `sha256`，后续行从安全存储传入单个原生 age 身份。不要在参数、终端、Git、CI 或 issue 中放置私钥或真实路径。输出仅含数量。清单和密文置于代码库外，仅所有者可访问，目录 0700、文件 0600。

- 清单与密文分别为 `<phase>-<watermark>.json` 和同名的 `.zip.age`。清单含 `phase`、`watermark`、`deployment`（来源标识摘要）、`version`（1.51.2）、`includeStorage`（true）、`source`（原包摘要）和 `ciphertext`（密文摘要）。摘要均用小写 SHA-256 十六进制格式。
- `inventory` 对一份归档检查清单、原包、结构和关联，按表输出计数。`plan` 只接受同一来源、时间递增的 S0 和 S1，分别标为 `s0` 和 `s1`。禁止把 `baseline` 用作停写快照。
- `verify` 在进程内存中临时还原两套 SQLite 数据库。检查暂存字节和应用表双向投影。该命令不连接 Cloudflare，不产生在线副作用。

## 在空环境恢复和续跑

带目标的命令使用 macOS，预装项目锁定的依赖、Node、Python、age 和 age-keygen。先创建独立的加密磁盘映像，以当前用户挂载，挂载点和其下的空工作目录均设为 0700。工具通过系统的挂载清单核验加密状态。独占此目录，禁止放进 Git，禁止嵌套挂载或链接。每一代都用单独的目录。按数据量预留暂存、业务库、文件及日志空间。

首行改用对象。以下为结构示意，所有占位值均无效。启动程序从可信配置独立取得原部署 URL 的 SHA-256 和原 Clerk issuer，不从导入记录反推。

```json
{"archives":[{"path":"<绝对路径>","sha256":"<清单摘要>"}],"target":{"directory":"<加密卷内的工作目录>","issuer":"<原签发方>","deployment":"<来源摘要>"}}
```

1. `restore` 从单份完整归档写入空目录。`apply` 可以启动空批次，或继续完全相同的未完成批次。正式两代演练先用 `plan` 比较 S0 和 S1，再向独立目标应用 S1。旧代只读保留，按新快照的全量键集排除硬删除。
2. [本地绑定](../scripts/snapshot/local.mjs)使用 Wrangler 的 getPlatformProxy，关闭远端绑定、预览和环境文件。只创建两个本地 D1 数据库和私有 R2 模拟存储。所需业务表、索引、触发器与迁移逐项核对。恢复程序不加载业务 Worker，没有队列、发信、通知、搜索或模型服务。真实数据不得导入普通 preview。
3. 逐字节核对文件及暂存块后，从封存的暂存库重组数据。应用库每批把检查点和业务写入一起提交。中断后用同一输入执行 `apply`。即使已提交的响应丢失，也要按检查点逐字段复核已提交部分。冲突时隔离整代，保留失败现场，不自动覆盖或跳过。
4. 校验 Clerk 主体、历史作者、组件会话与消息归属及每个限流余额。通过后原子写入并解密复核 `report.json.age`。报告含每表源与目标数量、双向缺项、字段变化、字段摘要、对象总字节和摘要、关联与隔离计数。失败整批停止，不能把失败结果当成零差异。
5. 带目标的 `verify` 和封存后的 `apply` 只核验数据和报告。完整封存前不能通过 `verify`。若数据损坏，在另一空目录执行 `restore`。验收后将加密报告随归档受限保存，再卸载加密卷。密钥单独离线交接。

## 评论、咨询与通知

[业务核验](../scripts/snapshot/social.mjs)在原始逐字段校验之外，按路径重算有效评论、文章喜欢、逐评论喜欢，核对来源和跨页父子关系，再按线程比对最后一条消息，按接收者分别比对普通和管理视图的目标、已读时间与未读数。缺少统计行或可见评论计数会单列。已有喜欢但缺少计数、计数不符、目标或关系不一致均中止，不自动补写。旧版报告保留原字段，新版增加 social 汇总。恢复期间实时标记、待推送记录和补录批次必须为空。详见[隔离验收](cloudflare-social.md)。

## 当前边界

仅接受当前 [ZIP 导出布局](https://github.com/get-convex/convex-backend/blob/4a4efc084a6d42b75f43127bdf138a03dc7bb323/crates/exports/src/lib.rs)及 `uniform` 类型说明。保留类型覆盖行原文。内存检查限制为压缩包 128 MiB、展开 256 MiB、单成员 64 MiB、单行 4 MiB、1 万成员和 25 万条记录。大记录分块暂存，每个事务最多 96 条业务写，按约 1,000,000 字节划分。更大的单行单独提交，绑定参数超过 1,900,000 字节时拒绝。超过边界必须停止并调整恢复策略，不允许部分验收。

### 退订凭证的恢复

新恢复库按第 9 次迁移建立索引。每一代隔离演练都独立生成 32 字节密钥，使用现有恢复公钥加密为卷内的 `email-key.age`。解封值只经私有管道交给本地导入程序。旧版密封库允许按原结构只读校验，不能作为新端直接使用。每次恢复都按原所有者和凭证摘要回查，还要解密比对原值。随机数不参与断点指纹，恢复时复用已校验的密文。密钥丢失、串代或任一记录不匹配都要停止。

正式导入和目标 Worker 必须使用同一代专用 `EMAIL_TOKEN_KEY`，与演练隔离。保留对应密钥的加密副本，离线交接时同时验证密文和恢复密钥，分开保管。不得把旧令牌、解封结果或地址放进日志、测试夹具、命令行或仓库。冻结和回退步骤见[邮件通知](email-notifications.md#切换与回退)。

## 对话历史

新目标应用第 10 次迁移。普通应用表恢复完时，目录仍为空。只有[离线加载器](../scripts/snapshot/chat-loader.ts)可以分批导入历史。站点和业务 Worker 不打包该入口。用 `npm run migration:chat` 在临时环境验证合成会话，测试模型只处理合成问题。

1. 在停写后等待所有活动运行和流结束。按原会话、线程、问题和运行 ID 核对归属、顺序、终态、引用、来源及文件。终态运行下的空中间步骤不触发续写。重建已落库的可见消息，核对流片段，未落库的残片留在原始归档。没有应用会话的线程不能重建目录。缺失必要记录、重复请求或归属冲突必须停止，保留原始密文排查。
2. 检查报告中的 `apiKeys`、`extraTables`、`extraRows`、`orphan*` 和 `streamTextDifferences`。非零项须逐项确认。旧 API 凭据单独撤换，不得放入业务内容、会话包或检索索引。原始工具步骤、向量、记忆、流及文件仍由完整加密快照保存。
3. 每批最多写 12 轮，写入目标 Agent 自有的 SQLite 表。没有浏览器连接、外部请求或消息广播，不调用 SDK 的 `saveMessages` 或 `persistMessages`。中断后在同一代运行 `apply`。逐一核对对象集合、物理键、运行标识、幂等键、行数、原文和完整会话摘要，全部通过后用一笔 D1 事务开放目录。已开放的目标只读核验。旧版封存库保持原结构。
4. 将卷内的 `chat-history.json.age` 与 `report.json.age` 按同一代保管。前者包含逐会话清单、可见轮次、追问上下文及恢复所需的两张应用表记录。受信报告的 `target.chat.ciphertext` 是会话包密文摘要，需与独立保管的备份记录核对。会话包只适用于该快照时点，不包含后续新增和删除。
5. 在全新的加密卷私有空目录中运行 `python3 -IB scripts/snapshot/verify.py restore-chat`。仍用私有管道传入首行 JSON，字段为目标 `directory`、独立会话包绝对路径 `archive` 和受信摘要 `sha256`，后续行传入 age 身份。检查 `objects` 与 `verifiedTurns` 是否等于对应报告。独立恢复会重建会话所有者映射，保留原发行方，旧身份不获得登录权限。它只用于隔离核验，不能直接替代完整站点恢复或切换时的增量对账。

Agent 组件的历史消息与原始记录在暂存库逐条核对。恢复为在线对话由会话迁移任务负责。历史通知、邮件日志和已清理的临时流可以引用已不存在的条目，按原文保留。生产导入前仍要核对历史可见性、附件读取授权、调度状态、来源身份、恢复密钥离线交接和目标资源隔离。

## Cloudflare 原生加密快照与双卷恢复（DEV-3179）

迁移至 Cloudflare 后的业务写入均直接落在 D1、SQLite Durable Objects（`ChatSession` / `RealtimeRoom`）与私有 R2。以下流程**只读采样当前生产状态**，仅向隔离的本机 AES-256 加密镜像执行恢复验证，**严禁将任何备份回灌生产**。

- **只读采样与水位夹紧**：`scripts/snapshot/cloudflare-backup.mjs --live-read-only --output-stdout` 在导出前/后分别读取 D1 Time Travel bookmark、40 张表计数、`chat_directory` 汇总（活跃 / 待清理 / 已清理 / `max(version)`）、`outbox`、`email_unsubscribe_progress`、`index_now`、`operation_receipts`、`rate_limit_charges`、两个 R2 桶清单、DO 命名空间对象清单及 Queue/DLQ 元数据。前后水位不一致时最多重试收敛；仍未收敛返回 `UNCONVERGED_WATERMARK` 并阻断放行，禁止自行停写。
- **受控 DO 检查器**：`scripts/snapshot/cf-do-inspector.ts` 仅用于离线/隔离恢复，**禁止**被 `worker/index.ts`、`worker/backend.ts` 或 `worker/unified.ts` 引用。`exportSession()` 先只读检查 `blog_meta` 是否存在，避免猜测 ID 创建空对象。
- **加密封存与双卷独立恢复**：`scripts/snapshot/cloudflare-snapshot.py` 沿用匿名管道协议（首行 JSON 参数，后续字节直接由 macOS 登录钥匙串传入既有原生 `age` 私钥，不回显、不入参数或环境变量），输出 `0600` 密文 `<batch>.cf-snapshot.json.age` 与脱敏清单 `<batch>.manifest.json` 到仓库外的 `0700` 私有目录。`dual-restore` 校验两份不同 `st_dev` 的 AES-256 加密卷，在内存中解封并在两套完全隔离的本地 `workerd` 中独立恢复全量 40 张表（按 FK 顺序写入、恢复后重装全部 trigger 并执行 `PRAGMA foreign_key_check`）、R2 字节摘要及 DO 对象，复核驱逐重读、附件鉴权、`ChatSession` 读写与删除拒访及 `RealtimeRoom` 失联重同步，最后分别写入加密 `report.json.age`。完成后务必卸载两卷并核对 `hdiutil info`。
- **增量对账与阻断反例**：`reconcileCloudflareSnapshots` 验证表级摘要、R2 字节、归属一致性、删除墓碑不复活、通知与 `outbox` 不重复投递（`accepted`/`unknown`/`inflight` 禁止重放）及 `expectedDeltas` 零丢失。配套合成测试与 6 类故障注入见 `tests/cloudflare-native-snapshot.test.mjs`。
- **离线密钥交接提醒**：既有 macOS 登录钥匙串 `age` 恢复私钥必须与密文归档分开离线备份，严禁重新生成覆盖旧钥匙串项，也严禁写入 Git、CI、Linear 或日志。
