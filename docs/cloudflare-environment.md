# 后端迁移的环境隔离与预检

DEV-3125。站点继续按根目录 `wrangler.jsonc` 发布。[配置生成器](../scripts/cloudflare-environment.mjs) 分别生成在线后端和离线归档的本地演练文件，不创建资源、不分流生产请求。即便选择 `production`，也只检查配置。

## 本地演练

在已安装项目依赖的站点仓库运行。三个环境均可使用 `--local`，生成器会使用虚构的数据库 ID 和 `.invalid` 域名，不读取本地凭据。

```sh
npm run migration:env -- dev --local
npm run migration:env -- dev --local --check
npm run migration:test
```

首条命令写入 Git 忽略的 `.generated/wrangler-backend.dev.json`。第二条按相同输入重算，严格比较已生成的 JSON，发现增删或变更就退出并返回非零状态。只验证现有文件时务必先运行 `--check`，重新生成会替换同环境文件。单元测试还会用项目安装的 Wrangler 解析临时配置。

第三条命令运行清单和安全检查，再用 Wrangler 生成后端类型、检查 TypeScript，打包三个独立 Worker 并启动本机 workerd。演练会重复运行 D1 迁移，在 D1、R2 和两个 SQLite Durable Object 写入不同的合成标记，然后模拟错误配置、升级和回退。每一步都检查跨环境读取和已有数据。临时升级包还用模拟消息验证暂停消费时只请求重试。真实队列投递、退避、死信和远程发布另行验收。单独复测运行时可用 `npm run migration:check`。

仅记录随机请求 ID、响应状态、固定错误码、耗时或暂停批次大小。合成令牌同时放入查询串、认证头、请求 ID 和请求体，校验日志采集确实生效且不含令牌。该后端不接入分析或 Sentry。站点端的敏感地址须在启用对应入口前另外验证。

| 功能 | 资源名或约束 |
| --- | --- |
| Worker | 每个环境使用独立名称，末尾分别为 `-dev`、`-preview`、`-production`。不绑定域名、公开路由、workers.dev 或预览网址 |
| D1 | `DB` 使用 Worker 名加 `-db`，三组数据库 ID 必须不同，迁移目录为仓库根目录下的 `migrations/` |
| R2 | 在线 Worker 只绑定 `ATTACHMENTS`，桶名由 Worker 名加 `-attachments` 组成，不复用公开图片桶 |
| Queues | `TASKS` 生产者与消费者共用当前 Worker 名加 `-tasks` 的队列，最多重试三次，死信队列后缀为 `-dlq` |
| Durable Objects | `REALTIME`、`CHAT` 在当前 Worker 内分别绑定 `RealtimeRoom`、`ChatSession`。首个迁移标签 `v1` 同时创建两个 SQLite 类 |
| 读写和投递 | `BACKEND_READS_ENABLED`、`BACKEND_WRITES_ENABLED`、`SIDE_EFFECTS_ENABLED`、`CLOUDFLARE_EMAIL_ENABLED` 均为字符串 `false`。业务读、写、外部副作用和发信全部关闭，不配置外发凭据 |
| 调度与隐私 | 配置声明每五分钟一次的 Cron。关闭请求日志和追踪，显式隐藏查询串 |

## 离线归档

归档演练必须显式指定 `--local --archive`，只使用合成清单。以下命令单独生成和检查 `.generated/wrangler-archive.dev.json`，不会覆盖在线配置，也不会上传、下载或读取归档内容。

```sh
npm run migration:env -- dev --local --archive
npm run migration:env -- dev --local --archive --check
```

`buildArchiveConfig` 使用独立的 `-offline` 名称，只绑定 `ARCHIVES` 桶，桶名由环境对应的 Worker 名加 `-archives` 组成。它没有 Worker 入口、业务变量、附件桶、D1、队列、Durable Objects 或定时器。在线配置和离线配置不能互换。预检会拒绝给在线服务添加归档绑定、将附件桶指向归档桶、在离线配置里引入业务资源或启用远程绑定。

在线与离线配置分别使用无效的 `local-dry-run-only` 和 `local-archive-only` 账号，避免默认使用登录账号。这只防止命令误用，不能证明平台权限隔离。不要在这一步使用部署或远程开发命令，不要把生成文件接入现有发布流程。独立 Worker 的日志策略不会改变主站策略，旧邮件等敏感入口切换前还需检查主站。

## 核对实际绑定

[首个 D1 迁移](../migrations/0001_environment.sql)只创建环境标记表和保护触发器。表初始为空，应用发布不会自动写入环境。管理员核对目标资源后才能登记一次。发现环境错误时应纠正绑定，不能改写标记。

[独立 Worker](../worker/backend.ts) 默认只接受不带查询串的 `GET` 或 `HEAD /api/v1/health`。数据库标记与 `APP_ENV` 相同且开关符合预期时返回 200，缺少标记、环境不符或开关异常均返回 503。仅非生产测试能额外打开[两项账户只读接口](cloudflare-identity.md)。另有[收藏演练](cloudflare-bookmarks.md)只允许在独立开发库显式启用。默认业务入口返回 404，队列不确认未执行的任务，定时器不执行后台操作。健康检查通过只证明环境标记与开关匹配。

## 用资源清单对照

将三个环境的资源声明放在本机受限的 `.generated/cloudflare-environments.json`。顶层对象只能有 `dev`、`preview`、`production` 三个键。每个环境包含下列五项。可运行以下命令，将合成样例另存为本地模板。命令不会覆盖已有文件。

```sh
node --input-type=module <<'NODE'
import { createLocalRegistry } from './scripts/cloudflare-environment.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('.generated', { recursive: true });
writeFileSync('.generated/cloudflare-environments.json',
  JSON.stringify(createLocalRegistry(), null, 2), { mode: 0o600, flag: 'wx' });
NODE
```

- `worker` 为独立后端名称，最多 50 个字符。
- `databaseId` 为对应 D1 数据库的 UUID。
- `clerkIssuer` 为规范的小写 HTTPS 源，不带路径、查询串或末尾斜杠。
- `clerkPublishableKey` 只用于核对发行方和模式。开发和预览允许共用 Clerk 测试实例，生产必须使用独立的正式实例。清单不接受私钥、服务令牌或其他字段。
- `privateBuckets` 必须在核验两个桶均为私有后填写 `true`。本地测试使用合成声明。

填写后运行 `npm run migration:env -- preview`，再用 `npm run migration:env -- preview --check` 复核。生成任一环境前都会检查全部三组。清单和生成文件均不得上传为公开构建产物。

## 上线前另做只读核验

本地检查只能发现声明之间的冲突。正式接入时，用限定账户的只读权限核对平台实际状态，将每项缺失、授权不足或不一致列为阻断项。

1. 核对 Worker 名称、版本、路由和实际绑定。逐一核对 D1 名称、UUID、已应用的迁移版本。确认预览不能访问生产数据，两个 SQLite 类均属于当前 Worker 的命名空间。
2. 核对两个 R2 桶的托管公开域名与自定义域名均已禁用，无对外代理或公开资源绑定。在线身份只能访问本环境附件桶，离线归档身份只能访问本环境归档桶，二者不得共享凭据。通过各自受限身份验证无法列出或读取另一桶的合成样本。
3. 核对队列、实际消费者、死信去向和定时触发器。确认旧任务已经停写或排空，预览没有生产发送、索引提交或同步权限。接入队列前先验证失败任务不会被静默确认。
4. 比对站点公开配置、Worker 发行方和对应 Clerk 实例。用同一测试用户在开发和预览写入不同合成记录，确认无法跨库读取。生产拒绝测试会话。用合成查询串核对日志、追踪和错误平台均已遮盖敏感参数。
5. 仅记录环境、版本、核验时间、差异数和结果。不得在报告中附上原始配置、用户数据、邮件链接或认证信息。其余停写与回滚条件见[切换基线](cloudflare-cutover-baseline.md)。

开发环境先运行[只读权限检查](cloudflare-migration-access.md)，按[队列演练](cloudflare-queue-probe.md)验证投递和死信，再按[独立 Clerk 验收](cloudflare-identity.md)复核登录和账单。完成后解除临时消费者、生产者和 Cron 绑定，检查两条队列已空闲。测试资源不能用于生产或存放历史数据。
