# 邮件通知与退订

站内通知正常工作。邮件外发已暂停，读者仍可在助手的「我的 → 邮件通知」保存偏好，或通过已有邮件中的链接退订。本站不会把订阅名单同步到第三方。登录和账户验证由 Clerk 管理。

| 场景 | 当前行为 |
| --- | --- |
| 他人回复评论 | 为被回复者创建站内通知。保留邮件模板和发送流程，未安装发送服务时不创建邮件任务 |
| 文章新评论、咨询消息和回复 | 站内通知。只有站长可设置新评论邮件偏好 |
| 点赞、Newsletter | 仅保存邮件偏好。发布文章不会触发群发 |

## 从评论到邮件

1. `convex/notifications.ts` 按父评论的所有者创建通知。自己回复自己不通知。`getEmailProvider()` 当前返回 `null`，调度前和任务执行前都会检查，停用期间不会积压待发邮件。
2. 接入发送服务后，`convex/emailNotifications.ts` 重新检查回复、父评论、收件人、总开关、分类开关、已验证的缓存邮箱和停用状态。默认全部关闭。标题取自站点文章索引或路径，正文为纯文本和 HTML 两份。
3. `prepareCommentReplyEmail` 在一个事务内检查通知 ID 并写入日志。跳过的任务记为 `skipped`。准备发送的任务先写 `pending`，同一通知不会再次提交。若外部调用后任务中断，先向服务商核对结果，禁止盲目重放。
4. `convex/emailProvider.ts` 中的 `EmailProvider.send` 只接收单封邮件。适配器管理发件人和凭据，返回标准状态、可选的消息 ID 和受限的失败原因。日志不保存服务商原始报错。成功和排队分别记作 `sent` 和 `queued`，同一收件人同一评论串随后限频十分钟。排队不代表送达。失败记为 `failed`，永久退信、投诉或被抑制时仅暂停仍匹配该地址的账户。

邮件正文链接指向 `SITE_URL` 下的 `/email/unsubscribe/` 偏好页。邮箱客户端的一键退订使用 `CONVEX_SITE_URL` 下的 `POST /email/unsubscribe`，参数包含退订令牌和 `category=commentReply`，只关闭回复邮件。令牌可用于管理偏好，不要记录完整链接。

## 后续接入 Cloudflare Email Service

以下方案于 2026-12-23 核对，尚未启用。优先让 Convex 内部 action 调用 [Email Sending REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/)。收件人和模板已在 Convex 确定，无需在站点 Worker 新增公开发信接口。

1. 在 Cloudflare [启用发信域名](https://developers.cloudflare.com/email-service/configuration/domains/)，完成 DNS 验证。先使用已验证的自有收件地址测试。按[套餐限制](https://developers.cloudflare.com/email-service/platform/limits/)，向任意读者发送需要 Workers Paid 和已启用的发信域名。
2. 在 Convex 的开发和生产部署分别配置专用发信令牌、账户 ID、发件地址及显式开关。发信令牌与搜索、部署凭据分开。配置不全时继续返回 `null`。实现单独的适配器，向 `POST /client/v4/accounts/{account_id}/email/sending/send` 传入 `from`、`to`、`subject`、`text`、`html`、`headers`。保留[允许的一键退订邮件头](https://developers.cloudflare.com/email-service/reference/headers/)，应用内去重键留在本地。
3. 校验 HTTP 状态和响应的 `success`，按收件人检查 `result`。将 `message_id` 写入 `providerMessageId`，把 `delivered`、`queued` 分别映射到 `sent`、`queued`。处理 `permanent_bounces` 和 `suppressed_recipients`，也要覆盖抑制名单导致整个请求失败的情况。无法判定时记录失败，不能仅凭 HTTP 200 判定送达。
4. 对排队后的投递结果，按发信域名设置[事件订阅](https://developers.cloudflare.com/email-service/reference/event-subscriptions/)，经 Queue 消费并鉴权回写。按事件 ID 去重，用消息 ID 与原收件地址关联。区分永久退信和临时重试耗尽。只接入评论回复等事务邮件，Newsletter 另行评估。
5. 在开发环境验证真实收件、回复链接、客户端一键退订、重复任务、同串限频和异常返回。确认关闭开关后没有新的发信任务，再考虑生产启用。咨询提醒如需接入，应仅提示有新消息，引导登录后查看，避免把私人咨询正文带入邮件。

本地运行 `npm run test:reader -- convex/emailNotifications.test.ts` 和 `node tests/browser/email-settings.mjs`。测试使用模拟适配器和本地账户数据，不会发送真实邮件。
