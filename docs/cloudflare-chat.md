# AI 对话的切换与核验

## 新会话

隔离后端沿用 SQLite 类 `ChatSession` 和 `CHAT` 绑定，使用 `agents@0.35.0`、`@cloudflare/ai-chat@0.12.4` 和 `ai@7.0.94`。按提交中的锁文件安装并跑真实 workerd 打包。配对升级时必须验证运行时导出，不能只看 peer 范围。实现见 [ChatSession](../worker/chat/session.ts) 和 [Cloudflare Chat agents](https://developers.cloudflare.com/agents/communication-channels/chat/chat-agents/)。

- `AgentChat` 和 `AssistantWorkspace` 共用原组件。隔离构建只替换数据适配器。个人会话经 Clerk 令牌请求同源 `POST /api/v1/assistant/<操作名>`。目录、会话和历史按原函数名调用。每页轮次携带原 `getRunStates` 需要的状态与来源，客户端按序增量刷新当前页。停用旧服务后也不回读原后端。匿名 Pagefind 继续使用原有公开索引。
- Worker 校验发行方、受众、会话、环境、D1 归属和删除标志，按会话 ID 取得 Agent。Agent 再核验名称、所有者、线程及清单。只允许应用定义的操作。禁止对外开放通用 Agent 路由、套接字、消息替换或客户端工具。反复提交同一标识只返回原轮次，内容冲突或另一请求正在生成时拒绝。
- 受理前先登记 [SDK 持久调度](https://developers.cloudflare.com/agents/runtime/execution/schedule-tasks/)，再在 [SQLite 事务](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) 中保存问题、引文、截止时间和版本。流式文本持续写入当前轮。定时任务可以启动尚未执行的轮次，已经开始而失去执行状态的轮次保留残文并失败，避免重复付费。45 秒无进度或总计 120 秒后终止。读者可重新生成。目录版本由调度任务补投，删除先在 D1 撤销访问。迟到的模型文本和目录更新不能撤销终态。
- 只从最近 32 轮取最多 4 个同账户已完成候选。有效问答才进入上下文。自动工具仅限 `search_blog`，最多两次，每次最多 10 秒，共享 18 秒和 14,000 字符。受信清单校验地址、摘要和来源，最多五个文档，只显示引用过的来源。检索无依据时按原提示结束。

## 历史和删除

历史会话从[快照的隔离导入流程](cloudflare-snapshot.md#对话历史)进入同一份 SQLite 轮次表。每个会话保留原来的 ID 和线程 ID，按原问题顺序翻页。界面显示合并后的文字，模型上下文只取最后合格的纯文本步骤。没有回答正文的失败记录仍可显示原有来源。工具调用、原始结果和检索片段只留在受限归档。

删除先在 D1 写入不可逆的删除时间，同一事务清空标题和历史运行记录。此后任何设备都不能再读取。Agent 停止生成并清空轮次后，Worker 记录清理完成时间。RPC 或确认操作失败时，定时任务按尝试次数从低到高补做。核对 `chat_directory` 中已删除且 `purged_at IS NULL` 的数量，重试后应归零。恢复时不能把较早快照覆盖到已继续对话或已有删除标记的目标上。

## 环境边界

开发隔离开关为 `CHAT_TARGET=isolated-v1`，仅在 dev 开放读写且副作用关闭时可用。测试入口替换所有模型请求，仅给合成数据。部署前为对应环境的私有 `CHAT_REFERENCES` 存储桶提供同一发布版本的公开 `.generated/ai-search/references.json`，对象键为 `references.json`。不要将历史、用户输入、原始归档或工具结果放入该桶或公共搜索索引。检索使用同一 `AI_SEARCH_PUBLIC_URL`。Workers AI 通过 Gateway，模型与网关只读服务端配置，授权凭据只放后端密钥。

目标生产还有 `CHAT_TARGET=cloudflare`、生产站点来源、读写和副作用开关。切换前完成受控演练，再同时发布 Worker 数据适配器与同源服务绑定。当前站点部署保持原生产入口。不要同时接收两端写入。回退遵循[停写清单](cloudflare-cutover-baseline.md)。

```sh
npm run setup
npm run migration:check
npm run migration:chat
node --test tests/cloudflare-chat-*.test.mjs
npm run migration:clerk -- --isolated
```

最后一项需要独立的 Clerk 开发实例和两名测试用户。检查原界面新建、来源、划词、停止、刷新、追问、删除和账号切换，同时检查客户端及后端依赖图和请求目标。
