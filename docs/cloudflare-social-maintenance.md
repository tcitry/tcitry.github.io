# 在隔离 D1 副本维护历史评论与喜欢

[完整恢复](cloudflare-snapshot.md)已经保留旧评论和两类喜欢。已有记录随快照搬一次。只有确认存在待补的原始批次时，才用[离线命令](../scripts/social-maintenance.mjs)核对和补录。命令不访问 GitHub，不修改 Discussions，不查询昵称对应的账号，不连接线上 Worker 或数据库。

## 准备

先运行内置合成样本。它在临时 workerd 中分别演练评论、文章喜欢和评论喜欢的模拟、应用、重复执行及按相反顺序回撤，退出时释放临时环境。

```sh
npm run --silent migration:social-maintenance -- --self-test
node --test tests/cloudflare-social-maintenance.test.mjs
```

维护副本与封存的恢复目录分开。先确认恢复报告通过，关闭原目录的 workerd。在同一受控加密卷里新建仅当前用户可访问的独立目录，权限设为 0700，完整复制恢复目录下的 `state` 子目录。仅使用真实副本，不使用硬链接、符号链接或原目录。整个操作期间独占该副本。不可把副本作为新的可信归档或替代正式切换快照。

工具只使用[原恢复程序](../scripts/snapshot/local.mjs)的本地 APP 绑定。要求环境为 dev，表结构与当前迁移一致，social_runtime、social_pending、outbox 和 operation_receipts 均为空。带有 generation 或 report.json.age 的归档目录、Git 工作区、预览和生产库均拒绝。没有网络凭据或远程目标参数。

## 输入

通过受限的本地程序从标准输入传入单个 JSON 对象。输入不超过 1,000,000 字节，批次名由 1 至 64 个英文字母、数字、短横线或下划线组成，以字母或数字开头。每批 1 至 30 条。不要把真实内容、路径或摘要写入命令行、Git、CI、issue 或公开日志。以下均为虚构示例。

```json
{
  "directory": "/private/example/copy",
  "batch": "comments-01",
  "payload": {
    "importSource": "github_discussion",
    "rows": [{
      "pathname": "/posts/example/",
      "externalId": "101",
      "parentExternalId": null,
      "owner": "github:user:42",
      "authorName": "Example",
      "body": "示例评论",
      "createdAt": 1700000000000,
      "sourceDiscussionNumber": 7
    }]
  }
}
```

喜欢批次更换 batch 名，并将 payload 改为以下结构。

```json
{
  "importSource": "giscus",
  "articleLikes": [{"pathname": "/posts/example/", "owner": "github:user:43", "createdAt": 1700000000100}],
  "commentLikes": [{"externalId": "101", "owner": "github:user:43"}]
}
```

来源只接受 github_discussion 或 giscus。使用原数字 ID，外部评论 ID 用十进制字符串，作者使用 `github:user:<数字 ID>`。可选字段 githubUserId 必须与 owner 一致，githubLogin 和 sourceUrl 仅为来源资料。文章喜欢可带 title。时间采用原始整数毫秒。按父子依赖写入，同批次允许先列回复。跨批次先写父评论，最后写喜欢。路径使用站点现有历史映射。

## 执行与核验

1. 将不含 fingerprint 的对象传入 `npm run --silent migration:social-maintenance -- --dry-run`。核对预计 inserted 和 skipped。未选中的策略、未解析的讨论和额外字段不能直接传入。
2. 在原对象顶层增加模拟返回的 fingerprint，保持 batch、payload 和数组顺序，传入 `npm run --silent migration:social-maintenance -- --apply`。返回计数与摘要。相同输入重复执行应返回 replay，新增为零。新批次遇到既有记录时跳过，保留其原 ID、导入标记和删除状态。
3. 需要撤销时，将相同的完整输入和 fingerprint 传入 `npm run --silent migration:social-maintenance -- --rollback`。先撤回引用批次。工具仅删除该批实际新增且字段未变的记录。外部回复、图片、通知和其他喜欢仍在引用时整体拒绝。已撤销批次只允许重复撤销。批次账本与独立的历史身份标记继续保留，不能用于登录。
4. 任何计数差异、父链冲突、归属变化、额外触发器或运行状态异常都应停止核对。读出的六张表每张有序 JSON 投影上限为 1,500,000 字节。写入时重新比对原投影、环境和依赖，超限或冲突整批回滚。不能通过删历史、覆盖计数或切换生产凭据重试。模拟摘要只核对内容与预计变更，无法代替来源审批。
5. 完成后在独立副本核对每页有效评论、两类喜欢、父子关系和原始来源，确认无新通知、邮件、发件箱或实时事件。保留受限报告并按归档流程卸载加密卷。
