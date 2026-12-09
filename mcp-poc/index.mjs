import {
  isClerkAuthInfo,
  mcpAuth,
  protectedResourceMetadataHandler,
  streamableHttpHandler,
} from '@clerk/mcp-tools/hono';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { registerArticleTools } from './articles.mjs';
import { registerBookmarkTool } from './bookmarks.mjs';

class JsonResponseTransport extends WebStandardStreamableHTTPServerTransport {
  constructor(options) {
    // Await the tool result before returning the Worker response.
    super({ ...options, enableJsonResponse: true });
  }
}

function createServer(context, enableWhoami) {
  const server = new McpServer({ name: 'tcitry-blog', version: '0.2.0' });
  registerArticleTools(server, context);
  if (!enableWhoami) return server;
  registerBookmarkTool(server, context.env);

  server.registerTool('whoami', {
    description: 'Return the Clerk user ID that authorized this connection.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async (_args, { authInfo }) => {
    if (!isClerkAuthInfo(authInfo)) {
      return { isError: true, content: [{ type: 'text', text: 'Clerk OAuth authorization is required.' }] };
    }
    return { content: [{ type: 'text', text: authInfo.extra.userId }] };
  });
  return server;
}

function authOptions(context) {
  return {
    resourceUrl: context.env.MCP_RESOURCE_URL,
    requiredScopes: ['profile'],
    discoverable: false,
  };
}

const app = new Hono();

app.get('/.well-known/oauth-protected-resource/mcp', (context) => {
  if (context.env.MCP_ENABLE_WHOAMI !== 'true') return context.notFound();
  return protectedResourceMetadataHandler(authOptions(context))(context);
});

app.all('/mcp', bodyLimit({ maxSize: 16 * 1024 }), (context, next) => {
  const origin = context.req.header('Origin');
  if (origin && origin !== new URL(context.env.MCP_RESOURCE_URL).origin) {
    return context.text('Origin is not allowed.', 403);
  }
  if (context.env.MCP_ENABLE_WHOAMI === 'true') return mcpAuth(authOptions(context))(context, next);
  return next();
}, (context) => {
  const enableWhoami = context.env.MCP_ENABLE_WHOAMI === 'true';
  return streamableHttpHandler(
    () => createServer(context, enableWhoami),
    JsonResponseTransport,
  )(context);
});

export default app;
