import {
  isClerkAuthInfo,
  mcpAuth,
  protectedResourceMetadataHandler,
  streamableHttpHandler,
} from '@clerk/mcp-tools/hono';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';

function createServer() {
  const server = new McpServer({ name: 'tcitry-blog', version: '0.1.0' });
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

app.get('/.well-known/oauth-protected-resource/mcp', (context) =>
  protectedResourceMetadataHandler(authOptions(context))(context));

app.all('/mcp', (context, next) => {
  const origin = context.req.header('Origin');
  if (origin && origin !== new URL(context.env.MCP_RESOURCE_URL).origin) {
    return context.text('Origin is not allowed.', 403);
  }
  return mcpAuth(authOptions(context))(context, next);
}, streamableHttpHandler(createServer, WebStandardStreamableHTTPServerTransport));

export default app;
