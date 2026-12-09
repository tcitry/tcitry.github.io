# tcitry-blog MCP PoC

独立的本地 Cloudflare Worker，通过 Clerk OAuth 授权。唯一的工具 `whoami` 返回授权用户的 Clerk ID。

## 本地启动

1. 在 Blog 的 Clerk development instance 保持 PKCE 开启，并在 OAuth applications → Settings 开启 Include Audience。创建一个只授予 `profile` 的公开 OAuth 客户端，回调地址为 `http://localhost:8794/callback`。
2. 在本目录将 `.env.example` 复制为 Git 忽略的 `.dev.vars`，填入同一开发实例的 Clerk publishable key 和 secret key。
3. 在本目录运行 `npm ci` 和 `npm run dev`。MCP URL 为 `http://localhost:8793/mcp`。

在另一个终端用刚才注册的 OAuth client ID 添加并登录：

```sh
claude mcp add --transport http --client-id "$MCP_POC_CLIENT_ID" --callback-port 8794 tcitry-blog-poc http://localhost:8793/mcp
claude mcp login tcitry-blog-poc
```

登录并同意授权后，调用 `whoami`，核对工具返回的 ID 与登录账户一致。验收 audience 时，用同一 Clerk 开发实例为不同的 `resource`（例如 `http://localhost:8793/other-mcp`）完成 OAuth 授权。将该令牌用在原 `/mcp` 的初始化请求上，应收到 HTTP `401` 和 `WWW-Authenticate` 中的 `invalid_token`。无令牌初始化应收到 HTTP `401`，响应头指向 `/.well-known/oauth-protected-resource/mcp`。
