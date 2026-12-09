import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import app from './index.mjs';

test('MCP requires a Clerk access token for this resource and lists only article tools', async t => {
  const issuer = 'https://clerk.example.test';
  const resource = 'https://mcp.example.test/mcp';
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
    assert.equal(String(input), issuer + '/.well-known/jwks.json');
    jwksRequests++;
    return Response.json({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256' }] });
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

  function listTools(accessToken) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
      Accept: 'application/json, text/event-stream',
      'CF-Connecting-IP': '192.0.2.10',
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return app.fetch(new Request(resource, { method: 'POST', headers, body }), env);
  }

  const anonymous = await listTools();
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('Cache-Control'), 'no-store');
  assert.equal(jwksRequests, 0);
  const metadataUrl = new URL('/.well-known/oauth-protected-resource/mcp', resource);
  assert(anonymous.headers.get('WWW-Authenticate').includes(`resource_metadata="${metadataUrl}"`));
  const metadata = await (await app.fetch(new Request(metadataUrl), env)).json();
  assert.equal(metadata.resource, resource);
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  assert.deepEqual(metadata.scopes_supported, ['profile']);

  const wrongAudience = await listTools(await token('https://mcp.example.test/other'));
  assert.equal(wrongAudience.status, 401);
  assert.match(wrongAudience.headers.get('WWW-Authenticate'), /invalid_token/);

  const authorized = await listTools(await token(resource));
  assert.equal(authorized.status, 200);
  const { result } = await authorized.json();
  assert.deepEqual(result.tools.map(tool => tool.name).sort(), ['fetch', 'search']);

  overLimit = true;
  const keySetChecks = jwksRequests;
  const rateLimited = await listTools('intentionally-invalid');
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get('Retry-After'), '60');
  assert.equal(jwksRequests, keySetChecks);
});
