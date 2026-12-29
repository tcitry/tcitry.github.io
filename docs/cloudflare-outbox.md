# D1 事务发件箱与投递恢复

DEV-3127。一次评论回复可能产生站内通知，还可能触发一封邮件。业务事务只负责保存回复、通知和待办记录。Cloudflare Queues 暂不可用时，定时扫描仍能找到待办记录。外部服务有可能已经受理邮件但未返回结果，这类记录必须先对账。

[迁移文件](../migrations/0004_outbox.sql)创建 `outbox` 和 `outbox_reviews`。[投递核心](../worker/lib/outbox.ts) 尚未连接生产 Cron、队列消费者、邮件服务或运维入口。扫描和消费都需要调用方显式传入 `enabled: true`。当前独立 Worker 仍然禁用业务读写和外部投递。

## 业务事务

在服务端确认身份、通知对象和发送开关后，把 `prepareOutbox` 返回的语句加入同一个 D1 批次。下面示意一条已准备好的通知语句和对应的邮件事件。输入来自受信业务层，示例尚未接入评论接口。

```ts
import { prepareOutbox } from './lib/outbox';

async function saveNotification(db: D1Database, insertNotice: D1PreparedStatement,
  noticeId: string, mailEnabled: boolean) {
  const writes = [insertNotice];
  if (mailEnabled) {
    writes.push(prepareOutbox(db, {
      key: 'comment-reply:' + noticeId,
      kind: 'comment-reply',
      resourceId: noticeId,
    }));
  }
  await db.batch(writes);
}
```

- `insertNotice` 必须成功建立通知，或确认它是同一请求已建立的通知。若不符合条件，业务 SQL 要触发约束失败。单条语句匹配零行不会自动中止后面的写入。发件箱不会替其他业务表去重。
- 同一业务键对应固定的 `kind`、`resourceId`、`revision` 和 `notBefore`。完全相同的重试保留原状态。任一值改变将触发 `OUTBOX_KEY_CONFLICT`，整个批次回滚。引用会变化的记录时，提供稳定版本标识，消费时核实版本。延迟任务使用固定的 UTC 毫秒时间，重试时不要按当前时间重新计算。
- 记录只保存不透明的业务引用。对外消息体只有 `id` 与 `generation`。禁止在键、引用、消息、日志或复核凭据中包含邮箱、退订令牌、私人正文或文件地址。历史导入只恢复原有状态，不从历史通知生成待投递任务。
- 邮件停发期间只创建站内通知。消费者执行前还须核实原评论、回复、收件人、订阅偏好、已验证邮箱、禁发记录及十分钟限频。邮件开关和资格不符合时跳过，不补发。

## 扫描、消费与超时

后续接线时由 Worker 统一校验环境、写入和外部副作用开关。Cron 调用 `dispatchOutbox(db, env.TASKS, options)`。每轮最多隔离 20 个过期投递，再认领最多 20 个到期任务。队列消费者将单条消息正文及受控适配器传入 `consumeOutbox(db, message.body, deliver, options)`。队列仅负责唤醒，D1 持有最终状态。

| 状态 | 行为 |
| --- | --- |
| `ready` | 等待首次扫描或已确认可重试的下一轮。到达 `next_at` 后原子认领 |
| `queued` | 已认领并尝试入队。消息丢失或生产者中断时，十分钟后可再次唤醒同一代任务。入队失败按退避时间恢复。最多尝试六次 |
| `inflight` | 消费者通过状态与代号的条件更新取得两分钟租约。重复消息不能取得同一租约。外部请求应设置更短的超时 |
| `accepted` | 外部服务已受理。邮件最终送达与退信状态仍归邮件日志记录 |
| `skipped` | 当前业务规则禁止投递。终态 |
| `unknown` | 服务商结果不确定、调用抛错或已过投递租期。禁止再调用服务商，等待人工核对 |
| `dead` | 队列尝试次数耗尽、服务商明确拒绝、可重试投递达到五次，或人工确认此前未受理。允许受控重放 |

只有适配器能确定外部服务**未受理**时才可返回 `retryable` 或 `rejected`。前者按 15、30、60、120 秒的最短间隔等待下一次扫描，后者直接转入 `dead`。实际等待还取决于 Cron 周期。服务商返回不明、网络超时及提交后失联一律视为 `unknown`。外部幂等键应沿用稳定的业务键，不能改用代号。

每次明确的业务重试与人工重放会增加 `generation`，旧代的消息和迟到结果均失效。入队故障与消费故障分开计数。消费者返回 `paused` 或数据库抛错时不确认该消息。已保存结果或已有其他消费者接手的合法重复消息可以确认。格式错误应交给队列有限重试和死信机制处理。平台死信队列与 D1 的 `dead` 状态分开核对，不能批量重新投递队列中的旧消息。

## 人工复核

只允许受信运维调用方在验证操作人权限与证据后使用 `reviewOutbox(db, review, operator)`。操作人身份、复核权限和到期时间由服务端提供，独立于事件参数。调用方须确认旧执行已经结束，再核实供应商最终受理情况。无法确认的任务保持隔离。

1. 按事件 ID 和当前代号核对发送日志与服务商记录。将核对依据保存在受限系统，`evidenceId` 只保存可追溯编号。
2. 对 `unknown` 提交 `confirm-accepted` 结束任务，或在确认未受理后提交 `confirm-rejected` 转为 `dead`。不能直接从 `unknown` 重放。
3. 排除故障并复查业务资格后，只对 `dead` 单独执行 `replay`。新一代从 `ready` 开始。审核记录和状态转移在同一批次提交，保留上代的投递次数、操作人和依据。返回 `false` 表示代号或状态已变化，须重新核对。

## 离线验证

在项目已安装依赖并支持 `node:sqlite` 的 Node.js 环境运行 `node --test tests/cloudflare-outbox.test.mjs`。测试用内存 SQLite 执行实际迁移与 SQL，模拟 D1 批次、队列和外部适配器。覆盖事务回滚、并发重复消费、生产者回执丢失、未知结果隔离、过期租约、死信与人工重放。真实队列的投递、权限及外部服务结果需在独立演练环境另行验证。
