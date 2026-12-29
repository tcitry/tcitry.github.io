# 迁移前检查 Cloudflare 只读访问

在 `tcitry-blog` 根目录，使用已安装的依赖和已获授权的 Wrangler OAuth 登录运行以下命令。

```sh
npm run migration:access -- --read-only
```

需要脚本只输出一行 JSON 时，使用 `npm run --silent migration:access -- --read-only`。缺少参数或传入额外参数时，脚本在任何平台请求前退出，退出码为 2。全部通过返回 0，其他失败返回 1。

## 检查内容

1. 从站点根目录的 `wrangler.jsonc` 读取 `account_id` 和 `name`。检查 `package.json`、`package-lock.json` 和本地安装的 Wrangler 版本一致。当前根配置可用 JSON 解析，添加 JSONC 注释或尾随逗号会导致检查提前失败。
2. 在独立临时目录执行锁定版 Wrangler。传入显式的空 `--env-file`，并设置最小的临时项目配置，避免自动加载站点的环境文件或资源绑定。每个子进程的 `CLOUDFLARE_ACCOUNT_ID` 都来自站点配置。保留系统路径、用户配置目录、代理和 CA 设置，去除 API Token、全局密钥、端点覆盖和业务凭据。这样站点 AI Search 的专用 Token 不会被用作访问凭据。Wrangler 日志放在临时目录，正常退出和捕获失败后清理。
3. 用 `whoami --json` 检查登录状态、`OAuth Token` 类型和账号列表中的完整 ID。随后用 `deployments list --name <站点 Worker 名称> --json` 确认目标站点存在部署记录。任一步失败都停止后续查询。
4. 分别运行 `queues list`、`d1 list --json`、`r2 bucket list`。这三个检查互相独立。命令成功且 D1 输出为数组即通过，空资源列表也可通过。检查不读取数据库内容、消息正文或对象内容。

使用临时目录生效的 Wrangler 登录。仅在站点目录绑定的命名 profile 可能不会在此处生效。`cf` 登录与 Wrangler 登录分开。脚本无登录、配置切换或上传步骤，Wrangler 本身可能正常刷新既有 OAuth 会话。这里的只读指不变更平台业务资源。

## 结果判读

```json
{"ok":true,"oauth":true,"account":true,"deployments":true,"queues":true,"d1":true,"r2":true,"failures":[]}
```

以上是成功格式示例。布尔值为 `false` 也可能表示前置条件未满足而跳过。根据 `failures` 判断原因。禁止把命令原始输出、用户信息、凭据、账号 ID 或资源清单粘贴到工单或公开日志。

| 错误码 | 排查方法 |
| --- | --- |
| `READ_ONLY_REQUIRED` | 只传入 `--read-only`。 |
| `SITE_CONFIG_INVALID` | 核对站点根配置中的名称、账户格式和 JSON 语法。 |
| `WRANGLER_NOT_PINNED` | 核对仓库锁定版本与已安装依赖。 |
| `ISOLATION_FAILED`、`CLEANUP_FAILED` | 检查本机临时目录权限和可用空间。清理失败时按私有日志处理遗留目录。 |
| `WHOAMI_FAILED`、`OAUTH_REQUIRED` | 核对独立目录中的 Wrangler 登录、网络和代理设置。不要把 AI Search Token 提升为发布凭据。 |
| `ACCOUNT_MISMATCH` | 核对当前授权登录是否属于站点账户。不要改配置去匹配其他账户。 |
| `SITE_DEPLOYMENTS_UNCONFIRMED` | 检查目标 Worker 名称、读取权限和部署历史。 |
| `QUEUES_LIST_FAILED`、`D1_LIST_FAILED`、`R2_LIST_FAILED` | 分别核对该服务的列表访问权限、网络与 CLI 响应。 |

只读检查不会创建资源、投递任务、应用数据库迁移或发布 Worker。成功结果只能证明本次列表访问通过，写入权限、数据完整性和切流条件需单独验证。此脚本不会改变生产发布链路。

运行 `node --test tests/cloudflare-access.test.mjs` 可离线复测。测试使用隔离的模拟仓库、合成账号及假 CLI，不读取实际登录，也不连接 Cloudflare。
