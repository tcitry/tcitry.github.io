# tcitry-blog MCP

生产端点为 `https://mcp.yindongliang.com/mcp`。客户端使用 Streamable HTTP，无需登录即可连接并查看工具名称、描述和输入 schema。调用工具需要通过 Blog 的 Clerk 账号授权，免费账号也可以使用。

- `search(query)` 查询站点现有的 Cloudflare AI Search。结果经过公开文章索引校验，包含文章 ID、标题和 canonical URL。检索只命中旧内容哈希时，按当前公开文章标题补查。
- `fetch(id)` 根据搜索结果中的 ID 读取同一篇文章的公开 Markdown 镜像。响应包含完整 Markdown 和可引用的 canonical URL。

生产 Worker 在 OAuth 校验前按 IP 每分钟接受 60 次 MCP 请求。文章搜索和正文读取按 IP 每分钟合计 20 次。两项限制分别按 Cloudflare 节点计数。搜索与站点共用同一个 AI Search 实例。Clerk 生产实例为该 MCP URL 签发 OAuth JWT，Worker 通过该实例的公开 JWKS 验证 RS256 签名，并检查 `at+jwt` 类型、签发者、过期时间、唯一的资源受众和 `profile` 权限。会话 JWT 和不透明令牌均不接受。

## OAuth 发现与活动上报

- [资源元数据](https://mcp.yindongliang.com/.well-known/oauth-protected-resource/mcp) 公开提供资源地址、授权服务器和所需权限。客户端从 [Clerk 授权服务器元数据](https://clerk.yindongliang.com/.well-known/oauth-authorization-server) 取得授权与令牌端点。授权和换取令牌时都要传完整的 `resource`，包括 `/mcp` 路径。
- 缺少令牌或令牌无效时，工具调用返回 `401`，`WWW-Authenticate` 会指向资源元数据。已授权但缺少 `profile` 时返回 `403 insufficient_scope`。
- [Clerk 的 Hono 适配器](https://clerk.com/docs/hono/guides/ai/mcp/build-mcp-server) 通过 Worker 的 `waitUntil` 上报工具调用和鉴权失败。Worker 先按上述规则校验 JWT，再用同一实例的 `authenticateRequest` 验证 OAuth 令牌和资源受众。将 `toClerkAuthInfo` 的原始返回对象传给 MCP SDK，Clerk 才能把调用关联到授权用户和客户端。需要停用上报时，在该路由将 `reporting` 改为 `false`。

## Codex 登录

如果尚未添加 Blog MCP，运行 `codex mcp add blog --url https://mcp.yindongliang.com/mcp`。然后运行 `codex mcp login blog`，在 Clerk 页面登录并同意授权。桌面版可在 **Settings → MCP servers** 为 `blog` 选择 **Authenticate**。

## 自动测试与登录验收

在本目录运行 `npm ci` 和 `npm test`。自动测试使用临时签名密钥，模拟 Clerk 的授权回调、令牌交换、JWKS、活动上报和文章服务。测试覆盖重复和并发调用，不需要真实账号。

按下节启动开发 Worker 后，在另一个终端将 `CLERK_OAUTH_ISSUER` 和 `MCP_POC_CLIENT_ID` 设置为同一开发实例的 issuer 和公开客户端 ID，运行以下命令。

```sh
npm run verify -- http://localhost:8793/mcp
```

脚本先匿名连接并列出工具，检查调用的 `401` 挑战和两份发现文档。按终端提示打开本机地址，在 Clerk 登录并同意授权。脚本通过 PKCE 换取令牌，调用 `search` 和 `fetch`，将 Durable Objects 文章与公开 Markdown 逐字比较，再检查未知 ID 被拒绝。若进程环境已有 `MCP_ACCESS_TOKEN`，脚本会直接使用它并跳过浏览器登录。

生产验收使用对应的生产客户端和 `npm run verify -- https://mcp.yindongliang.com/mcp`。清除开发实例的环境变量，在 Clerk Dashboard 的 **Agents → MCP Analytics → Recent events** 检查新产生的两条 Tool call 记录。它们的 User ID 应与授权账号一致，未携带令牌的 `401` 记录应没有 User ID。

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

在 Cloudflare 的 `tcitry-blog-mcp` Worker 上配置同一生产实例的 `CLERK_SECRET_KEY` 和 `CLERK_PUBLISHABLE_KEY` 两个加密绑定。后者复用主站的 `PUBLIC_CLERK_PUBLISHABLE_KEY`。前者只供 Worker 端使用，不写入 Wrangler 明文变量、客户端或 Git。

通过获得该域的 Workers Routes 写权限的 Cloudflare 账号，在本目录运行 `npm run deploy`。它只发布 `tcitry-blog-mcp`，使用 `mcp.yindongliang.com` 子域。
