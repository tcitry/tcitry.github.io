# tcitry-blog MCP

生产端点为 `https://mcp.yindongliang.com/mcp`。客户端使用 Streamable HTTP，无需登录即可连接并查看工具名称、描述和输入 schema。调用工具需要通过 Blog 的 Clerk 账号授权，免费账号也可以使用。

- `search(query)` 查询站点现有的 Cloudflare AI Search。结果经过公开文章索引校验，包含文章 ID、标题和 canonical URL。检索只命中旧内容哈希时，按当前公开文章标题补查。
- `fetch(id)` 根据搜索结果中的 ID 读取同一篇文章的公开 Markdown 镜像。响应包含完整 Markdown 和可引用的 canonical URL。

生产 Worker 在 OAuth 校验前按 IP 每分钟接受 60 次 MCP 请求。文章搜索和正文读取按 IP 每分钟合计 20 次。两项限制分别按 Cloudflare 节点计数。搜索与站点共用同一个 AI Search 实例。Clerk 生产实例为该 MCP URL 签发 OAuth JWT，Worker 通过公开 JWKS 校验签名、有效期和 audience。

## Codex 登录

如果尚未添加 Blog MCP，运行 `codex mcp add blog --url https://mcp.yindongliang.com/mcp`。然后运行 `codex mcp login blog`，在 Clerk 页面登录并同意授权。桌面版可在 **Settings → MCP servers** 为 `blog` 选择 **Authenticate**。

## 本地复验生产授权形态

在本目录运行：

```sh
npm ci
npm run dev -- --env production --port 8795 --var MCP_RESOURCE_URL:http://localhost:8795/mcp --var CLERK_OAUTH_ISSUER:"$CLERK_DEV_OAUTH_ISSUER"
```

令 `CLERK_DEV_OAUTH_ISSUER` 指向 Clerk 开发实例的 OAuth issuer。使用该实例为本机 MCP URL 完成 OAuth 授权。将访问令牌通过进程环境传给 `MCP_ACCESS_TOKEN` 后运行 `node verify.mjs`。脚本先匿名连接并列出工具，再确认匿名 `tools/call` 返回带 OAuth 资源元数据地址的 `401`。使用令牌连接后，脚本搜索 Durable Objects 文档，将结果与公开 Markdown 逐字比较。验证生产时，将脚本的地址和令牌 audience 都改为生产 MCP URL。

## Clerk 开发环境

1. 使用 Blog 的 Clerk development instance，保持 PKCE 开启，并在 OAuth applications → Settings 开启 Include Audience。使用只授予 `profile` 的公开 OAuth 客户端，回调地址为 `http://localhost:8794/callback`。
2. 将 `.env.example` 复制为 Git 忽略的 `.dev.vars`，填入该开发实例的 Clerk publishable key 和 secret key。
3. 运行 `npm ci` 和 `npm run dev`。端点为 `http://localhost:8793/mcp`。

```sh
claude mcp add --transport http --client-id "$MCP_POC_CLIENT_ID" --callback-port 8794 tcitry-blog-dev http://localhost:8793/mcp
claude mcp login tcitry-blog-dev
```

登录前，用 MCP 客户端运行 `tools/list`，确认能看到 `search` 和 `fetch`。验收 audience 时，用同一开发实例为另一个 `resource`（如 `http://localhost:8793/other-mcp`）完成 OAuth 授权。将该令牌用于原 `/mcp` 的工具调用，应收到 `401 invalid_token`。

## 独立 Worker 发布

通过获得该域的 Workers Routes 写权限的 Cloudflare 账号，在本目录运行 `npm run deploy`。它只发布 `tcitry-blog-mcp`，使用 `mcp.yindongliang.com` 子域。
