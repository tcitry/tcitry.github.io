# D1 账户限流

本模块提供数据库迁移和两种预编译语句。接入业务接口、执行历史导入和切换流量分别验收。未接入的接口仍按旧逻辑运行。

## 扣减时机

按 `@convex-dev/rate-limiter` 0.3.2 的 `src/shared.ts`、`src/component/internal.ts` 和原站点下列配置核对。所有请求一次消耗一个令牌，无预借。每分钟补充量与桶容量分别对应 `rate` 和 `capacity`，周期均为 60,000 毫秒。

| 桶名 | 每分钟补充 | 容量 | 在旧实现中的扣减位置 |
| --- | ---: | ---: | --- |
| `readerWrites` | 60 | 30 | `convex/reader.ts` 收藏、阅读标记、批注的实际写入 |
| `commentWrites` | 6 | 3 | `convex/comments.ts` 发表、回复、删除评论 |
| `likes` | 30 | 10 | `convex/comments.ts` 文章和评论的点赞与取消点赞共享额度 |
| `commentAvatarSync` | 2 | 1 | `convex/comments.ts` 有头像时尝试同步。超限返回 `{updated: 0}` |
| `commentUploads` | 12 | 8 | `convex/commentImages.ts` 评论和咨询图片共用上传入口。在检查用途和类型后、读取请求体前受理 |
| `consultationWrites` | 30 | 10 | `convex/consultations.ts` 新建、发送、回复、关闭咨询。按操作者扣减 |
| `assistantQuestions` | 12 | 4 | `convex/assistant.ts` 受理新问题。跨对话共用额度 |
| `assistantThreads` | 6 | 3 | `convex/assistant.ts` 新建对话 |

`rate_limits` 按 `(name, owner)` 存余额和上次扣减的毫秒时间。首次使用从满桶开始。每次计算令 `t = max(ts, now)`，新余额为 `min(capacity, value + (t - ts) * (per_minute / 60000)) - 1`。小数余额保留为 REAL。新余额小于零时整批失败，余额和时间都不变。非递减时间与旧算法一致。跨 Worker 请求时间倒序时，额外限制时间戳不能回退，避免后续重复补充。

## 业务接口接入

```ts
import {prepareRateLimit} from './lib/rate-limits';

const charge = prepareRateLimit(env.DB, {
  name: 'assistantQuestions',
  owner: principal.owner,
  operationId: JSON.stringify(['ask', conversationId, requestId]),
});
await env.DB.batch([charge, insertMessage, insertRun, updateConversation, enqueueEvent]);
```

示例中业务语句由调用方准备。接入时按以下顺序处理。

1. 完成鉴权、归属和业务参数检查。用已验证的 `principal.owner` 对应原 `tokenIdentifier`。不接受客户端提供的账户、时间或桶名。会话更换、换设备和资源切换都不重置同一账户的额度。
2. 先核对历史请求和无需变更的状态。已存在的相同收藏、相同点赞状态、已删除的评论、已关闭的咨询等按原规则返回。旧请求已有业务记录时也要核对，历史限流表没有逐笔凭证。
3. 为一次实际变更构造稳定的操作标识。例如对话内的请求号要连同对话 ID 和动作编码。重试沿用同一标识，后续新操作要有新标识。只用经过格式和长度校验的标识。勿将正文、邮箱、会话密钥或请求体存进凭证。
4. 将扣减、业务写和相关 outbox 语句放在同一个 D1 batch。触发器串行检查重复和余额。业务层要用唯一约束或条件失败时主动报错的语句处理竞争。单纯的 `UPDATE ... WHERE` 命中零行不会触发回滚。上传扣减和上传受理记录应一起提交，后续读流、签名校验或对象写入失败仍保留本次受理的扣减。
5. `RATE_LIMIT_REPLAY` 表示同一 `(name, owner, operation_id)` 已成功扣减，本批回滚。重新核对业务记录、请求内容和访问权限，匹配才返回原结果。内容不同则报请求冲突。业务记录已删除或无法确认时拒绝重做，并且不返回已删除的内容。
6. `RATE_LIMITED` 对应额度不足。头像同步按表中规则静默跳过，图片上传返回 HTTP 429 和 `RATE_LIMITED`，评论保留原 `RateLimited` 提示。其他数据库错误按服务异常处理，不放行。拒绝后未留下扣减凭证，额度恢复后可用同一标识重试。

`rate_limit_charges` 只保留桶名、账户、操作标识和时间。无自动过期，不级联业务、会话、身份映射或队列清理。触发器拦截删除、更新和同键替换。按每次成功扣减新增一行估算增长，监测表和索引占用。将来若需清理，必须先明确可接受的重试期限，并保证旧标识在清理后无法再次通过业务校验。

## 导入和回滚

1. 停止旧端写入并等在途请求结束，取得同一截止点的业务数据和 `rateLimits` 快照。核对源表总数、八类分组数量、不同 `(name, key, shard)` 的数量。重复键、缺少账户、非零分片、未知桶名、非整数毫秒或不在容量范围内的余额均需核查，禁止自动合并、截断或清零。
2. 在隔离的目标库应用迁移，用 `prepareRateLimitSeed(db, {name, key, shard, value, ts})` 按页组装 batch。原 `key` 原样保留为 `owner`，不依赖身份映射的导入顺序。逐页重试同一值安全，冲突返回 `RATE_LIMIT_SEED_CONFLICT`，非法值返回 `RATE_LIMIT_SEED_INVALID`。任一批失败先停导，保留已核对页的检查点。
3. 启用写入前逐键比对 `value` 和 `ts`，确认总数及每个桶的行数一致，且导入没有生成扣减凭证。仅输出汇总，禁止记录明细。在副本中模拟原余额不足、刚好恢复和重复请求。导入既不主动补充停机期间的额度，也不重置时间。新请求按原时间自然补充。
4. 新端尚未受理写入时，可保持新端关闭并恢复旧端。已受理时先停新端、清点已提交的业务操作和扣减凭证、核对增量。恢复旧端前须将最新余额和时间按 `(name, key, shard=0)` 一并回放，并确认重试仍能识别新端已提交的操作。若旧端无法识别这些操作，保持停写直至具备保护。禁止直接覆盖已有新写入的库或只回滚业务数据。

## 本地验证

执行 `node --test tests/cloudflare-rate-limits.test.mjs`。测试只用内存 SQLite 和合成标识，覆盖八项容量与补充边界、账户隔离、业务批次回滚、凭证保留、旧状态导入冲突和乱序时间。执行 `npm run migration:check` 可结合本地 Worker 检查类型和 D1 迁移，不会导入历史数据。
