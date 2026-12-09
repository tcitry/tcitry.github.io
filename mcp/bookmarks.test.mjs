import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import app from './index.mjs';

test('MCP limits requests and authorizes bookmark reads by scope and verified account', async t => {
  const issuer = 'https://clerk.example.test';
  const resource = 'https://mcp.example.test/mcp';
  const bridge = 'https://example.convex.site/mcp/bookmarks';
  const secret = 'a'.repeat(64);
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  const signedSubjects = [];
  const accounts = new Set();
  const ips = [];
  let overLimit = false;
  let jwksRequests = 0;
  const env = {
    CLERK_OAUTH_ISSUER: issuer,
    MCP_RESOURCE_URL: resource,
    MCP_ENABLE_WHOAMI: 'false',
    MCP_BOOKMARKS_CONVEX_SITE_URL: 'https://example.convex.site',
    MCP_BOOKMARKS_BRIDGE_SECRET: secret,
    MCP_REQUEST_LIMIT: { limit: async ({ key }) => {
      ips.push(key);
      return { success: !overLimit };
    } },
    MCP_BOOKMARK_LIMIT: { limit: async ({ key }) => {
      const success = !accounts.has(key);
      accounts.add(key);
      return { success };
    } },
  };

  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = String(input);
    if (url === issuer + '/.well-known/jwks.json') {
      jwksRequests++;
      return Response.json({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256' }] });
    }
    assert.equal(url, bridge);
    assert.equal(options.redirect, 'manual');
    const assertion = options.headers.Authorization.replace(/^Bearer /, '');
    const { payload } = await jwtVerify(assertion, new TextEncoder().encode(secret), {
      issuer: 'tcitry-blog-mcp', audience: bridge, algorithms: ['HS256'],
    });
    signedSubjects.push(payload.sub);
    return Response.json({ bookmarks: [], nextCursor: null });
  });

  async function token(subject, scope) {
    return new SignJWT({ client_id: 'test-client', scope })
      .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'test-key' })
      .setIssuer(issuer)
      .setAudience(resource)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime('2m')
      .sign(privateKey);
  }

  function call(accessToken, args = {}) {
    const body = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'list_my_bookmarks', arguments: args },
    });
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
      'Accept': 'application/json, text/event-stream',
      'CF-Connecting-IP': '192.0.2.10',
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return app.fetch(new Request(resource, { method: 'POST', headers, body }), env);
  }

  const anonymous = await call();
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('Cache-Control'), 'no-store');
  assert.equal(jwksRequests, 0);

  const unscoped = await call(await token('user_a', 'profile'));
  assert.equal(unscoped.status, 403);
  assert.match(unscoped.headers.get('WWW-Authenticate'), /scope="profile bookmarks:read"/);
  assert.deepEqual(signedSubjects, []);

  const authorizedA = await token('user_a', 'profile bookmarks:read');
  const authorizedB = await token('user_b', 'profile bookmarks:read');
  const forged = await (await call(authorizedA, { userId: 'user_b' })).json();
  assert.equal(forged.result.isError, true);
  assert.deepEqual(signedSubjects, []);

  const a = await call(authorizedA);
  assert.deepEqual((await a.json()).result.structuredContent, { bookmarks: [], nextCursor: null });
  assert.equal(a.headers.get('Cache-Control'), 'no-store');
  const throttled = await (await call(authorizedA)).json();
  assert.equal(throttled.result.isError, true);
  assert.match(throttled.result.content[0].text, /request limit/);
  const b = await (await call(authorizedB)).json();
  assert.deepEqual(b.result.structuredContent, { bookmarks: [], nextCursor: null });
  assert.deepEqual(signedSubjects, ['user_a', 'user_b']);

  overLimit = true;
  const rateLimited = await call('intentionally-invalid');
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get('Retry-After'), '60');
  assert(ips.every(ip => ip === '192.0.2.10'));
  assert.deepEqual(signedSubjects, ['user_a', 'user_b']);
});
