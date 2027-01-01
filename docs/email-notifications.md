# 邮件通知与退订

站内通知正常工作。邮件外发默认关闭，读者仍可在助手的「我的 → 邮件通知」保存偏好，或通过已有邮件中的链接退订。本站不会把订阅名单同步到第三方。登录和账户验证由 Clerk 管理。

| 场景 | 当前行为 |
| --- | --- |
| 他人回复评论 | 为被回复者创建站内通知。保留邮件模板和发送流程，未启用发送服务时不创建邮件任务 |
| 文章新评论、咨询消息和回复 | 站内通知。只有站长可设置新评论邮件偏好 |
| 点赞、Newsletter | 仅保存邮件偏好。发布文章不会触发群发 |

## 从评论到邮件

1. `convex/notifications.ts` 按父评论的所有者创建通知。自己回复自己不通知。`getEmailProvider()` 在开关关闭或配置缺失时返回 `null`，调度前和任务执行前都会检查，停用期间不会积压待发邮件。
2. 启用后，`convex/emailNotifications.ts` 重新检查回复、父评论、收件人、总开关、分类开关、已验证的缓存邮箱和停用状态。默认全部关闭。标题取自站点文章索引或路径，正文为纯文本和 HTML 两份。
3. `prepareCommentReplyEmail` 在一个事务内检查通知 ID 并写入日志。跳过的任务记为 `skipped`。准备发送的任务先写 `pending`，同一通知不会再次提交。若外部调用后任务中断，先向服务商核对结果，禁止盲目重放。
4. `convex/emailProvider.ts` 中的 `EmailProvider.send` 只接收单封邮件。适配器管理发件人和凭据，返回标准状态、可选的消息 ID 和受限的失败原因。日志不保存服务商原始报错。成功和排队分别记作 `sent` 和 `queued`，同一收件人同一评论串随后限频十分钟。排队不代表送达。失败记为 `failed`，永久退信、投诉或被抑制时仅暂停仍匹配该地址的账户。

邮件正文链接指向 `SITE_URL` 下的 `/email/unsubscribe/` 偏好页。邮箱客户端的一键退订使用 `CONVEX_SITE_URL` 下的 `POST /email/unsubscribe`，参数包含退订令牌和 `category=commentReply`，只关闭回复邮件。令牌可用于管理偏好，不要记录完整链接。

## Cloudflare Email Service

`convex/emailCloudflare.ts` 实现了 `EmailProvider`。Convex 内部 action 直接调用 [Email Sending REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/)，站点 Worker 没有公开发信接口。设置页和退订页只从服务端读取 `commentReplyDeliveryEnabled` 判断是否显示暂停提示。这个值表示本地配置就绪，无法证明域名验证通过或邮件已送达。

### 配置与停发

开发和生产分别使用各自的 Convex 环境变量。预览部署保持空白，不复用搜索或部署凭据，不把令牌放在客户端、构建变量或 Git 中。

| 变量 | 用途 |
| --- | --- |
| `CLOUDFLARE_EMAIL_ENABLED` | 仅精确等于 `true` 才允许发送。缺省或设为 `false` 即停发 |
| `CLOUDFLARE_EMAIL_ACCOUNT_ID` | 发信账户的 32 位十六进制 ID |
| `CLOUDFLARE_EMAIL_API_TOKEN` | 限定对应账户、仅授予 `Email Sending Write` 的专用令牌 |
| `CLOUDFLARE_EMAIL_FROM` | 已启用域名下的单个发件地址，不带显示名 |

先在 Cloudflare [验证发信域名](https://developers.cloudflare.com/email-service/configuration/domains/)，再在开发部署配置后三项，最后打开开关。按[套餐限制](https://developers.cloudflare.com/email-service/platform/limits/)，向任意读者发送需要 Workers Paid 和已启用的发信域名。先用自有测试账号验证收件、回复链接、[一键退订邮件头](https://developers.cloudflare.com/email-service/reference/headers/)和重复任务。生产启用后，已有订阅偏好会对新回复生效。停发时关闭开关即可，不改读者偏好。已经提交给服务商的邮件可能继续投递。

### 投递结果

服务端只提交一个收件人，保留纯文本、HTML 和两个退订头。去重键留在 Convex。适配器要求 HTTP 请求成功、`success` 为真、存在 `message_id`，且只有一个结果与收件地址匹配。按 [API 返回值](https://developers.cloudflare.com/api/resources/email_sending/methods/send/) 处理以下情况。

- `delivered` 和 `queued` 分别记录为 `sent`、`queued`。排队后的最终投递状态尚未回写，后续可接入[域名事件订阅](https://developers.cloudflare.com/email-service/reference/event-subscriptions/)。
- `permanent_bounces` 和 `suppressed_recipients` 分别记录为永久退信和抑制。整个请求返回 400、错误码 10205 时，可能是发件人受限，只记拒绝，不停用读者邮箱。
- 超时、限流、服务不可用或结果不明确时记为失败。超时可能发生在服务商接受邮件之后，不能自动重发。

本地运行 `npm run test:reader -- convex/emailCloudflare.test.ts convex/emailNotifications.test.ts` 和 `node tests/browser/email-settings.mjs`。测试使用模拟 HTTP 响应和本地账户数据，不会发送真实邮件。
