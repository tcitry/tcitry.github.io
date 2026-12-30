# 邮件通知与退订

站内通知正常工作。邮件外发默认关闭，读者仍可在助手的「我的 → 邮件通知」保存偏好，或通过已有邮件中的链接退订。本站不会把订阅名单同步到第三方。登录和账户验证由 Clerk 管理。

| 场景 | 当前行为 |
| --- | --- |
| 他人回复评论 | 为被回复者创建站内通知。保留邮件模板和发送流程，未启用发送服务时不创建邮件任务 |
| 文章新评论、咨询消息和回复 | 站内通知。只有站长可设置新评论邮件偏好 |
| 点赞、Newsletter | 仅保存邮件偏好。发布文章不会触发群发 |

## 原后端仍负责写入时

1. `convex/notifications.ts` 按父评论的所有者创建通知。自己回复自己不通知。`getEmailProvider()` 在开关关闭或配置缺失时返回 `null`，调度前和任务执行前都会检查，停用期间不会积压待发邮件。
2. 启用后，`convex/emailNotifications.ts` 重新检查回复、父评论、收件人、总开关、分类开关、已验证的缓存邮箱和停用状态。默认全部关闭。标题取自站点文章索引或路径，正文为纯文本和 HTML 两份。
3. `prepareCommentReplyEmail` 在一个事务内检查通知 ID 并写入日志。跳过的任务记为 `skipped`。准备发送的任务先写 `pending`，同一通知不会再次提交。若外部调用后任务中断，先向服务商核对结果，禁止盲目重放。
4. `convex/emailProvider.ts` 中的 `EmailProvider.send` 只接收单封邮件。适配器管理发件人和凭据，返回标准状态、可选的消息 ID 和受限的失败原因。日志不保存服务商原始报错。成功和排队分别记作 `sent` 和 `queued`，同一收件人同一评论串随后限频十分钟。排队不代表送达。失败记为 `failed`，永久退信、投诉或被抑制时仅暂停仍匹配该地址的账户。

新邮件正文仍使用站点的 `/email/unsubscribe/` 和原文章的 `#comment-<原 ID>`。邮箱客户端按 [RFC 8058](https://www.rfc-editor.org/rfc/rfc8058.html) 向站点 `/email/unsubscribe` 提交 `List-Unsubscribe=One-Click`。带斜杠和不带斜杠都不跳转。带 `category=commentReply` 只关闭回复邮件，历史无分类的 POST 退订全部，未知或重复字段拒绝。正文 GET 和 HEAD 不写入。打开分类链接后须显式确认。管理页移除地址栏凭证，禁止缓存、外发 Referrer、第三方脚本和错误追踪。站点日志遮盖查询串，向唯一写入方转交时仅传请求体。

## Cloudflare Email Service

`convex/emailCloudflare.ts` 实现了 `EmailProvider`。Convex 内部 action 直接调用 [Email Sending REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/)，站点 Worker 没有公开发信接口。设置页和退订页只从服务端读取 `commentReplyDeliveryEnabled` 判断是否显示暂停提示。这个值表示本地配置就绪，无法证明域名验证通过或邮件已送达。

### 配置与停发

仅在负责外发的生产后端配置。开发和预览保持停发，不复用搜索或部署凭据，不把令牌放在客户端、构建变量或 Git 中。

| 变量 | 用途 |
| --- | --- |
| `CLOUDFLARE_EMAIL_ENABLED` | 仅精确等于 `true` 才允许发送。缺省或设为 `false` 即停发 |
| `CLOUDFLARE_EMAIL_ACCOUNT_ID` | 发信账户的 32 位十六进制 ID |
| `CLOUDFLARE_EMAIL_API_TOKEN` | 限定对应账户、仅授予 `Email Sending Write` 的专用令牌 |
| `CLOUDFLARE_EMAIL_FROM` | 已启用域名下的单个发件地址，不带显示名 |

先在 Cloudflare [验证发信域名](https://developers.cloudflare.com/email-service/configuration/domains/)，在受控生产环境配置后三项，确认切换验收和试投范围后才可打开开关。按[套餐限制](https://developers.cloudflare.com/email-service/platform/limits/)，向任意读者发送需要 Workers Paid 和已启用的发信域名。先用自有测试账号验证收件、回复链接、[一键退订邮件头](https://developers.cloudflare.com/email-service/reference/headers/)和重复任务。生产启用后，已有订阅偏好会对新回复生效。停发时关闭开关即可，不改读者偏好。已经提交给服务商的邮件可能继续投递。

### 投递结果

服务端只提交一个收件人，保留纯文本、HTML 和两个退订头。去重键留在负责写入的数据库。适配器要求 HTTP 请求成功、`success` 为真、存在 `message_id`，且只有一个结果与收件地址匹配。按 [API 返回值](https://developers.cloudflare.com/api/resources/email_sending/methods/send/) 处理以下情况。

- `delivered` 和 `queued` 分别记录为 `sent`、`queued`。排队后的最终投递状态尚未回写，后续可接入[域名事件订阅](https://developers.cloudflare.com/email-service/reference/event-subscriptions/)。
- `permanent_bounces` 和 `suppressed_recipients` 分别记录为永久退信和抑制。整个请求返回 400、错误码 10205 时，可能是发件人受限，只记拒绝，不停用读者邮箱。
- 原后端将超时、限流、服务不可用或结果不明确记为失败。超时可能发生在服务商接受邮件之后，不能自动重发。

## Cloudflare 端如何投递

[偏好接口](../worker/lib/email-preferences.ts)用已验证的 Clerk 身份查询本人，凭证入口只访问相应的偏好。导入时保留原 ID、分类、禁用时间、已验证地址、去重键、服务商结果及评论串时间。原凭证按 HMAC 摘要查找，原值用绑定所有者的 AES-GCM 密文保存。密钥恢复见[快照说明](cloudflare-snapshot.md#退订凭证的恢复)。

[评论事务](../worker/lib/comment-writes.ts)同批写入回复、通知和待发引用。只接收生产环境的新回复。未配置外发时不建任务。导入旧通知和恢复历史日志不会补发。[队列可能重复投递](https://developers.cloudflare.com/queues/reference/delivery-guarantees/)，消费时按通知 ID 查重，核验真实回复、父评论、账户、邮箱、回复许可版本及十分钟频控。退订再订阅不会激活旧任务，修改无关分类不会取消待发回复。调用服务商前再查一次。

[发送适配器](../worker/lib/email-provider.ts)只对明确拒收且可重试的响应返回可重试状态。单一收件人明确排队时标为 `queued`。超时、响应矛盾或不完整时，投递记录保留 `pending`，待发任务隔离为 `unknown`，先向服务商核对。永久退信和抑制只影响仍匹配的地址。停发后运行 `dispatchEmail` 将未提交的回复任务标为跳过，核对在途记录后才可恢复。

## 切换与回退

1. 当前保留原后端作为唯一写入方。站点未绑定 `EMAIL_BACKEND` 时固定向原端转交，只有持久写入成功才返回 204。失败或超时不尝试第二个写入方。生产切换前需用合成请求核验两种路径、日志和追踪脱敏。原平台邮件头的判定依据见[停写清单](cloudflare-cutover-baseline.md#历史影响与关停条件)。
2. 停发并结清在途请求，冻结普通写入。恢复目标偏好，逐项比对旧凭证，用专用 `EMAIL_TOKEN_KEY` 绑定本代密钥。调用 `freezeEmail(env)` 初始化冻结批次。此时只受理关闭请求，按批次、摘要和分类持久去重，读取会立即反映已受理的退订。
3. 设置站点 `EMAIL_BACKEND` 绑定并同时设置 `EMAIL_RELAY_ONLY=true`，仅开放冻结收件入口。准备好同源 `/api/v1/email/one-click` 后才能让旧平台仅转交退订。使用生产 `EMAIL_TARGET=cloudflare`、本站 `SITE_ORIGIN` 和后端读写开关，保持业务入口及外发关闭。先让旧端设置 `EMAIL_UNSUBSCRIBE_TARGET=cloudflare`，确认源端停止写入并核清最终差异。上线使用 Worker 接口的前端时同步移除 `EMAIL_RELAY_ONLY`。切换窗口若目标还未就绪，返回失败并留待重试，禁止虚假确认。对两类旧入口各提交一个合成请求并验证落入同一收件表。
4. 保持发信关闭，反复运行 `mergeUnsubscribes(env, batch, 'target')`，每轮最多 16 条。只有最后水位覆盖全部记录才会原子地进入 `active`。核对分类、停用、节流及新增写入后放行业务。还需生产副作用开关 `SIDE_EFFECTS_ENABLED=true` 和独立的发信配置才允许外发。
5. 若尚未开放新业务写入且需要退回，在冻结期保持两端停发及旧平台转交。仅在受控维护进程用 [sourceReplayer](../scripts/email-source-replay.mjs) 加载原部署的管理配置，作为第四个参数传给 `mergeUnsubscribes(env, batch, 'source', replay)`。内部事务只允许关闭，区分关闭总开关和全退，回读确认后推进独立水位。禁止调用会转回收件表的公开旧链接。出现超时，继续同一批次向原端合并。确认 `done`、模式为 `source` 并完成核对后，清除旧端转交设置，恢复原站点前端与唯一写入方。若新端已接收业务写入，执行[演练 B](cloudflare-cutover-baseline.md)，禁止直接开回原库。
6. 未补齐历史平台域名投递证据或未明确接受兼容损失前，保留旧域退订服务。验证站点正文链接和登录后评论定位。

## 本地验收

```sh
npm run test:reader -- convex/emailCloudflare.test.ts convex/emailNotifications.test.ts
npm run migration:test
node tests/browser/email-settings.mjs
node tests/fixtures/email-client-browser.mjs
```

测试使用合成身份、隔离 D1 和模拟服务商。开发和预览均不向读者发信。
