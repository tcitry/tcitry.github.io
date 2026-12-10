import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { siteOrigin } from '../src/lib/public-url.mjs';
import app from './index.mjs';

test('MCP exposes the article tool list and requires a Clerk access token for calls', async t => {
  const issuer = 'https://clerk.example.test';
  const resource = 'https://mcp.example.test/mcp';
  const article = {
    id: '/docs/example/',
    title: 'Example article',
    url: siteOrigin + '/docs/example/',
    text: '# Example article\n',
  };
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  let overLimit = false;
  let jwksRequests = 0;
  const env = {
    CLERK_OAUTH_ISSUER: issuer,
    MCP_RESOURCE_URL: resource,
    MCP_REQUEST_LIMIT: { limit: async ({ key }) => {
      assert.equal(key, '192.0.2.10');
      return { success: !overLimit };
    } },
  };

  t.mock.method(globalThis, 'fetch', async input => {
    switch (String(input)) {
      case issuer + '/.well-known/jwks.json':
        jwksRequests++;
        return Response.json({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256' }] });
      case siteOrigin + '/search/references.json': {
        const hash = 'a'.repeat(64);
        return Response.json({ documents: [{
          key: `tcitry-blog/articles/${hash}.md`,
          hash,
          title: article.title,
          url: article.url,
        }] });
      }
      case siteOrigin + '/docs/example.md':
        return new Response(article.text, { headers: {
          'Content-Type': 'text/markdown',
          Link: `<${article.url}>; rel="canonical"`,
        } });
      default:
        assert.fail(`Unexpected fetch: ${input}`);
    }
  });

  function token(audience) {
    return new SignJWT({ client_id: 'test-client', scope: 'profile' })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'test-key' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('user_test')
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(privateKey);
  }

  function request(method, params, accessToken) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
      Accept: 'application/json, text/event-stream',
      'CF-Connecting-IP': '192.0.2.10',
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return app.fetch(new Request(resource, { method: 'POST', headers, body }), env);
  }

  const initialized = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'blog-mcp-test', version: '1.0.0' },
  });
  assert.equal(initialized.status, 200);
  const { result: initialization } = await initialized.json();
  assert.equal(initialization.serverInfo.name, 'tcitry-blog');

  const listed = await request('tools/list');
  assert.equal(listed.status, 200);
  const { result: { tools } } = await listed.json();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['fetch', 'search']);
  for (const tool of tools) {
    const input = tool.name === 'fetch' ? 'id' : 'query';
    assert.ok(tool.description.trim());
    assert.deepEqual(tool.inputSchema.required, [input]);
    assert.equal(tool.inputSchema.properties[input].type, 'string');
  }

  const fetchArticle = { name: 'fetch', arguments: { id: article.id } };
  const metadataUrl = new URL('/.well-known/oauth-protected-resource/mcp', resource);
  for (const params of [fetchArticle, { name: 'search', arguments: { query: article.title } }]) {
    const anonymous = await request('tools/call', params);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers.get('Cache-Control'), 'no-store');
    assert.ok(anonymous.headers.get('WWW-Authenticate')?.includes(`resource_metadata="${metadataUrl}"`));
  }
  assert.equal(jwksRequests, 0);
  const metadata = await (await app.fetch(new Request(metadataUrl), env)).json();
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  assert.deepEqual(metadata.scopes_supported, ['profile']);

  const wrongAudience = await request('tools/call', fetchArticle, await token('https://mcp.example.test/other'));
  assert.equal(wrongAudience.status, 401);
  assert.match(wrongAudience.headers.get('WWW-Authenticate'), /invalid_token/);

  const authorized = await request('tools/call', fetchArticle, await token(resource));
  assert.equal(authorized.status, 200);
  const { result } = await authorized.json();
  assert.ok(!result.isError, result.content[0]?.text);
  assert.deepEqual(result.structuredContent, article);

  overLimit = true;
  const keySetChecks = jwksRequests;
  const rateLimited = await request('tools/list', undefined, 'intentionally-invalid');
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get('Retry-After'), '60');
  assert.equal(jwksRequests, keySetChecks);
});
