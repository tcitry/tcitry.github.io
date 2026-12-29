# 隔离验证队列重试与死信

DEV-3127。[演练 Worker](../worker/probes/queue.ts) 只向专用主队列投递合成消息，所有 HTTP 请求均返回 404。只有定时触发器和队列消费者可以工作。它与[业务发件箱](cloudflare-outbox.md)共用认领和消费逻辑，模拟的业务效果仅为专用 D1 库中的计数记录，不发送邮件、不调用外部模型。

## 隔离条件

- 单独创建临时 Worker、空 D1 库、主队列和死信队列。逐项核对资源标识，不能复用站点数据库、开发业务数据库或既有队列。只绑定 `DB`、`TASKS`、`DLQ`，不提供其他凭据或服务绑定。禁用公开路由、workers.dev、预览 URL 和请求日志。
- `APP_ENV` 设为 `dev`，`QUEUE_PROBE` 设为 `synthetic-v1`。将 `TASKS_NAME`、`DLQ_NAME` 分别设为主队列和死信队列的实际名称，同名时拒绝执行。部署侧须确认名称与生产者绑定一致。
- 同一演练 Worker 分别消费两个队列。主队列配置 `max_retries = 1` 并指定死信队列，死信队列不得指回主队列。建议批次不超过十条，等待不超过五秒。Cron 每分钟触发。尚未初始化时保持触发器和消费者关闭。
- 在专用空库只应用 [0001 环境标记](../migrations/0001_environment.sql) 和 [0004 发件箱](../migrations/0004_outbox.sql)，随后按顺序执行下列一次性 SQL。最后一行才允许任务启动，有效期为一小时。任一步失败均停止，核对专用库和资源归属后重新演练。

```sql
INSERT INTO backend_environment (id, stage) VALUES (1, 'dev');
CREATE TABLE queue_probe_log (event TEXT NOT NULL, attempt INTEGER NOT NULL) STRICT;
INSERT INTO outbox (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at) VALUES
  ('00000000-0000-4000-8000-000000000001','probe:duplicate','queue-probe','duplicate','1',0,0,0,0),
  ('00000000-0000-4000-8000-000000000002','probe:retry','queue-probe','retry','1',0,0,0,0),
  ('00000000-0000-4000-8000-000000000003','probe:poison','queue-probe','poison','1',0,0,0,0);
CREATE TABLE queue_probe (id INTEGER PRIMARY KEY, marker TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
INSERT INTO queue_probe VALUES (1,'synthetic-v1',(unixepoch()+3600)*1000);
```

## 从定时扫描到确认消息

启用专用 Worker 的两个消费者及 Cron。每轮扫描和消费前核对开发环境、标记、有效期、三条记录的固定 ID 与内容。新增额外记录、修改标记或环境错误都会阻止处理。只接收预定的合成消息，不把未知消息当成成功。

| 合成事件 | 如何触发 | 通过条件 |
| --- | --- | --- |
| duplicate | 同一事件在主队列发送两份相同消息 | 至少两条消息的投递次数为 1，业务效果和发件箱执行次数均为 1 |
| retry | 第一次到达时主动要求队列重试，第二次才认领发件箱 | 能查到首次到达和第二次以上到达，应用一次 |
| poison | 每次到达都重试，耗尽主队列预算后由平台转交死信队列 | 主队列确有重试，死信消费者记录到达，事件进入 `dead`，应用零次 |

演练 Worker 没有调用 `DLQ.send`。只有主队列已经记录重试后，死信消费者才接受对应的毒消息。只有真实队列提供的投递次数和实际死信记录，才能验证平台行为。

## 查看结果

```sql
SELECT event, count(*) AS n, max(attempt) AS max_attempt FROM queue_probe_log GROUP BY event ORDER BY event;
SELECT resource_id, status, delivery_attempts FROM outbox ORDER BY resource_id;
```

下列查询应返回 `passed = 1`。等下一次 Cron 触发后重复执行，确认没有新增业务执行。结果不符合预期时先核对两个队列名称、重试次数、死信关联、队列积压和演练时限，不得直接向死信队列补发消息。

```sql
SELECT (
  (SELECT count(*) FROM outbox) = 3
  AND (SELECT count(*) FROM outbox WHERE resource_id IN ('duplicate','retry') AND status='accepted' AND delivery_attempts=1) = 2
  AND EXISTS (SELECT 1 FROM outbox WHERE resource_id='poison' AND status='dead' AND delivery_attempts=0)
  AND (SELECT count(*) FROM queue_probe_log WHERE event='duplicate-arrived' AND attempt=1) >= 2
  AND (SELECT count(*) FROM queue_probe_log WHERE event='duplicate-applied') = 1
  AND EXISTS (SELECT 1 FROM queue_probe_log WHERE event='retry-arrived' AND attempt=1)
  AND EXISTS (SELECT 1 FROM queue_probe_log WHERE event='retry-arrived' AND attempt>=2)
  AND (SELECT count(*) FROM queue_probe_log WHERE event='retry-applied') = 1
  AND EXISTS (SELECT 1 FROM queue_probe_log WHERE event='retry-applied' AND attempt>=2)
  AND EXISTS (SELECT 1 FROM queue_probe_log WHERE event='poison-arrived' AND attempt=1)
  AND EXISTS (SELECT 1 FROM queue_probe_log WHERE event='poison-arrived' AND attempt>=2)
  AND EXISTS (SELECT 1 FROM queue_probe_log WHERE event='dlq-arrived')
  AND NOT EXISTS (SELECT 1 FROM queue_probe_log WHERE event='poison-applied')
) AS passed;
```

验证结束后停用专用 Cron，核对两个队列没有积压，再停用专用消费者。演练过期会拒绝消费，不会自动解绑或删除云端资源。只保留脱敏汇总、版本与时间，按临时资源处置流程清理专属资源。

## 离线测试

运行 `node --test tests/cloudflare-queue-probe.test.mjs`。测试直接使用上文 SQL、内存 SQLite 和模拟的队列回调，检查三条路径、环境隔离及无效消息处理。离线通过只能证明处理代码与验收 SQL 相符。
