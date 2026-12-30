# 私有附件的恢复、读写和清理

DEV-3130。评论与咨询继续使用原生产服务。以下接口由隔离开发环境验证，生产没有打开路由。评论和咨询的正式写入分别由 DEV-3131 和 DEV-3132 接入。切换前仍需执行[停写与对账](cloudflare-cutover-baseline.md)。

## 从快照恢复

按[快照流程](cloudflare-snapshot.md)在空的隔离目标应用到 [0007](../migrations/0007_attachment_lifecycle.sql)。保持桶私有，关闭公共开发 URL、公开域名、共享缓存和自动过期规则。历史数据只进入获准的加密环境。开发桶只用合成样例。

- [来源映射](../scripts/snapshot/storage-map.mjs)按 root、agent、rateLimiter 分别核对 `_storage`。以来源与原 storageId 作为 D1 联合主键，将二者的摘要放在该批次的 `snapshot/` 前缀下。同名 ID 不跨组件查找。Agent 客户端的 files 引用调用方 root 存储，其组件下的独立对象仍逐个归档。
- `attachment_sources` 保存对象键、大小、类型、摘要、用途分类和引用数。图片行保留原 ID、创建时间、owner 和父记录，按父记录的 `image_ids` 顺序展示。重复的组件引用记入清单。相互矛盾的图片登记、缺文件、额外文件、错误类型或摘要不符会中止该批次。历史未绑定图片、共享文件和无主文件都保留，未知文件不提供下载。
- [复制程序](../scripts/snapshot/objects.mjs)通过 [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) 条件写入。每个对象都从 R2 重新读出，逐个比较长度、MIME 和 SHA-256。ETag 不参与内容核验。所有文件通过后才导入 D1。在报告封存前再次复读。中断后继续同一批次，已封存批次缺文件时停止，在新目标从加密原包恢复。
- 在最终切换时再次清点来源，核对所有可见附件。来源与目标双向缺失、摘要和字节差异必须均为零。基线中没有文件时也必须演练非空、共享和无主样例。

## 访问与绑定

[Worker](../worker/backend.ts) 要求开发配置及 D1 环境标记同时为 dev，读写开关开启，邮件与外部副作用关闭，BOOKMARK_PILOT 和 ATTACHMENT_PILOT 均为 `isolated-v1`。只在隔离测试中提供这些条件。所有请求使用同源路径，身份从本站会话取得。用途只接受 `comment` 和 `consultation`。

| 方法与路径 | 约束 |
| --- | --- |
| POST `/api/v1/attachments/:purpose` | 原始文件和唯一 X-Request-Id，校验 MIME、容器结构和实际字节数。JPEG、PNG、WebP、GIF，单张最多 5 MiB。成功返回 imageId |
| GET `/api/v1/attachments/:purpose/:id` | 未绑定仅上传人可读 24 小时。可见评论限已登录读者。私信限线程本人和博主，关闭的线程仍可阅读。R2 复读后再次查主库权限 |
| GET `/api/v1/attachments/comment/:id/url` | 按图片 ID 生成受保护的相对路径，失效或不可见时返回空值 |
| DELETE `/api/v1/attachments/:purpose/:id` | 仅所有者可放弃未绑定草稿，立即失效。归档对象保留 |
| OPTIONS 同一路径 | 只允许同源预检，不读取对象 |

[批量写入](../worker/lib/write-batch.ts)调用前核验父资源权限和会员资格。把页面或线程、正文和有序图片 ID 一同纳入请求摘要，重试沿用原请求号。将父行插入放入业务语句，最后一个参数传入用生成的 ID 调用 [prepareAttachmentBindings](../worker/lib/attachment-access.ts) 的函数。预检前按回执处理重试，绑定时在同一个 D1 事务再次核对父记录、身份、用途、时效、对象和顺序。每条至多四个不同的 ID。任一项不符整批回滚。没有独立的客户端绑定接口。软删除评论时清空正文和 image_ids，在同一事务追加 prepareCommentImageRetirement。

隔离构建用[别名](../tests/fixtures/attachment-client-build.mjs)选择 [Worker 适配器](../src/components/comments/worker-attachment-hooks.tsx)，在会话范围内使用 WorkerAttachmentProvider。客户端刷新后按 ID 重新下载，忽略原存储 URL。浏览器使用短期 Blob URL，退出、换号或卸载时撤销。生产切换须与父资源接口一同发布，禁止单独替换上传端。

## 故障与维护

[预上传](../worker/lib/attachment-lifecycle.ts)先在 D1 用所有者和请求号登记 staging，再写入唯一的 uploads 对象并复读校验，最后在事务中登记图片、改为 ready。相同内容重试可复用已验证结果。提交应答丢失时回查主库。只有仍未发布且无任何引用的尝试可以进入 aborting 并补偿，补偿完成保留 aborted 记录。重试可以使用新的对象键。

搬迁和演练期间没有定时任务，collectAttachments 在这两个阶段直接返回。维护阶段每批最多检查 25 条新上传。放弃的 retired 记录和满 24 小时仍未绑定的上传可进入 purging。首次清理发现已验证图片缺失或损坏时保留证据并报错。删除前再查父记录数组、图片绑定、归档映射和对象摘要。删除完成保留 removed 记录，延迟写入可重试清除，窗口结束后复核一次。失败项轮到其他候选之后再次尝试。收到 ATTACHMENT_CLEANUP_INCOMPLETE 时核对受限账本与备份，禁止按前缀批量删除。

## 复验

```sh
npm run migration:test
npm run migration:snapshot -- --encrypted-rehearsal
node tests/fixtures/attachment-client-browser.mjs
npm run test:browser:consultations
SERVICES_TEST_SCOPE=images npm run test:browser:services
SERVICES_TEST_SCOPE=comments npm run test:browser:services
```

加密演练需要 age 和 age-keygen。仅在已配置独立 Clerk 测试实例时运行 `node scripts/check-clerk-development.mjs --isolated`。检查换号后旧草稿不可读、提交响应丢失时不重复创建、过期或已删除文件不能下载。不得把私有内容、令牌、对象键或实际归档路径写入公开日志。
