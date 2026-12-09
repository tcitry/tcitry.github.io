# tcitry-blog MCP

生产端点为 `https://mcp.yindongliang.com/mcp`。客户端使用 Streamable HTTP，通过 Blog 的 Clerk 账号登录后，即可使用公开文章工具，免费账号也可以使用。授权 `bookmarks:read` 后还能读取自己的收藏。

- `search(query)` 查询站点现有的 Cloudflare AI Search。结果经过公开文章索引校验，包含文章 ID、标题和 canonical URL。检索只命中旧内容哈希时，按当前公开文章标题补查。
- `fetch(id)` 根据搜索结果中的 ID 读取同一篇文章的公开 Markdown 镜像。响应包含完整 Markdown 和可引用的 canonical URL。

生产 Worker 在 OAuth 校验前按 IP 每分钟接受 60 次 MCP 请求。文章搜索和正文读取按 IP 每分钟合计 20 次，个人收藏按 Clerk 账号每分钟 10 次。三项限制分别按 Cloudflare 节点计数。搜索与站点共用同一个 AI Search 实例。Clerk 生产实例为该 MCP URL 签发 OAuth JWT，Worker 通过公开 JWKS 校验签名、有效期和 audience。

## Codex 登录

如果尚未添加 Blog MCP，运行 `codex mcp add blog --url https://mcp.yindongliang.com/mcp`。然后运行 `codex mcp login blog`，在 Clerk 页面登录并同意授权。桌面版可在 **Settings → MCP servers** 为 `blog` 选择 **Authenticate**。

## 读取个人收藏

`list_my_bookmarks` 只接受获授 `bookmarks:read` 的访问令牌。Codex 可以用 `codex mcp login blog --scopes profile,bookmarks:read` 重新授权。传入 `{}` 会读取最近的 20 条收藏，`limit` 支持 1 至 50。下一页将上一页的 `nextCursor` 用作 `cursor`。

Worker 从已验证的 Clerk 访问令牌取用户 ID，再为 Convex 收藏路由签发短期服务凭证。Convex 在现有用户归属索引内查询，收藏响应禁止缓存。

## 本地复验生产授权形态

在本目录运行：

```sh
npm ci
npm run dev -- --env production --port 8795 --var MCP_RESOURCE_URL:http://localhost:8795/mcp --var CLERK_OAUTH_ISSUER:"$CLERK_DEV_OAUTH_ISSUER"
```

令 `CLERK_DEV_OAUTH_ISSUER` 指向 Clerk 开发实例的 OAuth issuer。使用该实例为本机 MCP URL 完成 OAuth 授权。将访问令牌通过进程环境传给 `MCP_ACCESS_TOKEN` 后运行 `node verify.mjs`。脚本先检查匿名调用会收到 `401`，再通过 MCP 客户端搜索 Durable Objects 文档，将结果与公开 Markdown 逐字比较。验证生产时，将脚本的地址和令牌 audience 都改为生产 MCP URL。

## Clerk 开发 PoC

1. 使用 Blog 的 Clerk development instance，保持 PKCE 开启，并在 OAuth applications → Settings 开启 Include Audience。使用只授予 `profile` 的公开 OAuth 客户端，回调地址为 `http://localhost:8794/callback`。
2. 将 `.env.example` 复制为 Git 忽略的 `.dev.vars`，填入该开发实例的 Clerk publishable key 和 secret key。
3. 运行 `npm ci` 和 `npm run dev`。端点为 `http://localhost:8793/mcp`，包括需登录的 `whoami`。

```sh
claude mcp add --transport http --client-id "$MCP_POC_CLIENT_ID" --callback-port 8794 tcitry-blog-poc http://localhost:8793/mcp
claude mcp login tcitry-blog-poc
```

调用 `whoami`，核对工具返回的 ID 与登录账户一致。验收 audience 时，用同一开发实例为另一个 `resource`（如 `http://localhost:8793/other-mcp`）完成 OAuth 授权。将该令牌用于原 `/mcp` 的初始化请求，应收到 `401 invalid_token`。

## 独立 Worker 发布

通过获得该域的 Workers Routes 写权限的 Cloudflare 账号，在本目录运行 `npm run deploy`。它只发布 `tcitry-blog-mcp`，使用 `mcp.yindongliang.com` 子域。

### 开发环境读取自己的收藏

在上述 Clerk development instance 注册一个专用于读取收藏的公开 OAuth 客户端，使用相同的本机回调 `http://localhost:8794/callback` 和 PKCE。将客户端 ID 写入 `.dev.vars` 的 `MCP_BOOKMARKS_CLIENT_ID`。工具只接受由此客户端授权的令牌，即使其他客户端的令牌来自同一 Clerk 实例并面向相同的 MCP 端点。

把 `MCP_BOOKMARKS_CONVEX_SITE_URL` 指向该站点的个人 Convex 开发部署。生成一个随机的 32 字节十六进制密钥，将同一值写入本地 `.dev.vars` 和该开发部署的 `MCP_BOOKMARKS_BRIDGE_SECRET`。MCP Worker 在 OAuth 校验后签发仅用于该 Convex 收藏路由的短期凭证。Convex 按账号原有的收藏归属索引查找，OAuth 访问令牌只交给 MCP Worker。

在本机使用以下命令启动，避免与基础 PoC 端口冲突：

```sh
npm run dev -- --port 8796 --var MCP_RESOURCE_URL:http://localhost:8796/mcp
```

连接 `http://localhost:8796/mcp` 并选用收藏专用的 OAuth 客户端。向 `list_my_bookmarks` 传入 `{}` 可读取最近的 20 条收藏。可用 `limit` 指定 1 至 50 条，将上一页的 `nextCursor` 作为下一页的 `cursor`。请求参数里没有账号 ID。开发端点使用本机专用 OAuth 客户端，生产端点校验显式的 `bookmarks:read` scope。
