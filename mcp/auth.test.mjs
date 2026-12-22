import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { siteOrigin } from '../src/lib/public-url.mjs';
import { authorizationServerMetadataUrl, protectedResourceMetadataUrl } from './discovery.mjs';
import app from './index.mjs';
import { discoverClerk, signIn } from './verify-login.mjs';

// Clerk reads the mocked fetch at request time in test mode.
process.env.NODE_ENV = 'test';

const production = JSON.parse(readFileSync(new URL('wrangler.jsonc', import.meta.url))).env.production;
const { CLERK_OAUTH_ISSUER: issuer, MCP_RESOURCE_URL: resource } = production.vars;
const firstUser = 'user_' + 'a'.repeat(27);
const secondUser = 'user_' + 'b'.repeat(27);
const metadataUrl = protectedResourceMetadataUrl(resource);

test('the resource and Clerk issuer have distinct public discovery URLs', async () => {
  assert.equal(metadataUrl.href, 'https://mcp.yindongliang.com/.well-known/oauth-protected-resource/mcp');
  assert.equal(authorizationServerMetadataUrl(issuer).href,
    'https://clerk.yindongliang.com/.well-known/oauth-authorization-server');
  const response = await app.fetch(new Request(metadataUrl), production.vars);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(await response.json(), {
    resource, authorization_servers: [issuer], scopes_supported: ['profile'], bearer_methods_supported: ['header'],
  });
  assert.equal((await app.fetch(new Request(metadataUrl, { method: 'OPTIONS' }), production.vars)).status, 200);
  assert.equal((await app.fetch(new Request(metadataUrl + '/other'), production.vars)).status, 404);
});

test('Clerk OAuth for stateless article tools', async t => {
  const article = {
    id: '/docs/example/',
    title: 'Example article',
    url: siteOrigin + '/docs/example/',
    text: '# Example article\n',
  };
  const hash = 'a'.repeat(64);
  const key = `tcitry-blog/articles/${hash}.md`;
  const fetchArticle = { name: 'fetch', arguments: { id: article.id } };
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  const reports = [];
  const pending = [];
  const ctx = { waitUntil: promise => pending.push(promise) };
  let overLimit = false;
  let articleCalls = 0;
  let jwksRequests = 0;
  let challenge;
  const env = {
    ...production.vars,
    CLERK_PUBLISHABLE_KEY: 'pk_test_' + btoa(new URL(issuer).host + '$'),
    // Disposable random input for the mocked reporting endpoint. No Clerk credentials.
    CLERK_SECRET_KEY: crypto.randomUUID(),
    MCP_REQUEST_LIMIT: { limit: async ({ key }) => {
      assert.equal(key, '192.0.2.10');
      return { success: !overLimit };
    } },
    MCP_ARTICLE_LIMIT: { limit: async () => {
      articleCalls++;
      return { success: true };
    } },
  };

  function token(claims = {}, typ = 'at+jwt', key = privateKey) {
    return new SignJWT({
      iss: issuer, aud: resource, sub: firstUser, client_id: 'test-client', jti: 'oat_' + 'c'.repeat(27),
      scope: 'profile', exp: Math.floor(Date.now() / 1000) + 120, ...claims,
    }).setProtectedHeader({ alg: 'RS256', typ, kid: 'test-key' }).setIssuedAt().sign(key);
  }

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const req = new Request(input, init);
    switch (req.url) {
      case issuer + '/.well-known/oauth-authorization-server':
        return Response.json({
          issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token',
          response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      case issuer + '/oauth/token': {
        const form = new URLSearchParams(await req.text());
        assert.equal(form.get('resource'), resource);
        assert.equal(form.get('client_id'), 'test-client');
        assert.equal(form.get('code'), 'granted-code');
        assert.equal(form.get('redirect_uri'), 'http://localhost:8794/callback');
        assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), challenge);
        return Response.json({ access_token: await token(), token_type: 'Bearer', expires_in: 120 });
      }
      case 'https://api.clerk.com/v1/jwks':
        assert.ok(req.headers.get('authorization') === 'Bearer ' + env.CLERK_SECRET_KEY);
        return Response.json({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256' }] });
      case issuer + '/.well-known/jwks.json':
        jwksRequests++;
        return Response.json({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256' }] });
      case 'https://api.clerk.com/v1/mcp_events': {
        assert.ok(req.headers.get('authorization') === 'Bearer ' + env.CLERK_SECRET_KEY);
        reports.push(...(await req.json()).events);
        return new Response(null, { status: 204 });
      }
      case env.AI_SEARCH_PUBLIC_URL + '/search':
        assert.equal(req.headers.has('authorization'), false);
        return Response.json({ chunks: [{
          score: 1, item: { key, metadata: { canonical_url: article.url, content_hash: hash } },
        }] });
      case siteOrigin + '/search/references.json':
        assert.equal(req.headers.has('authorization'), false);
        return Response.json({ documents: [{ key, hash, title: article.title, url: article.url }] });
      case siteOrigin + '/docs/example.md':
        return new Response(article.text, { headers: {
          'Content-Type': 'text/markdown', Link: `<${article.url}>; rel="canonical"`,
        } });
      default:
        assert.fail('Unexpected outbound request');
    }
  });

  function request(method, params, accessToken, options = {}) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const headers = {
      'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)),
      Accept: 'application/json, text/event-stream', 'CF-Connecting-IP': '192.0.2.10', ...options.headers,
    };
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return app.fetch(new Request(options.url ?? resource, { method: 'POST', headers, body }), env, ctx);
  }

  function checkChallenge(response, error) {
    assert.equal(response.status, error === 'insufficient_scope' ? 403 : 401);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const header = response.headers.get('WWW-Authenticate');
    assert.match(header, /^Bearer /);
    assert.ok(header.includes(`resource_metadata="${metadataUrl}"`));
    assert.ok(header.match(/scope="([^"]+)"/)?.[1].split(' ').includes('profile'));
    if (error) assert.ok(header.includes(`error="${error}"`));
  }

  await t.test('anonymous initialization and discovery stay public, calls require authorization', async () => {
    const initialized = await request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'blog-mcp-test', version: '1.0.0' },
    });
    assert.equal((await initialized.json()).result.serverInfo.name, 'tcitry-blog');
    const listed = await request('tools/list');
    const { result: { tools } } = await listed.json();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['fetch', 'search']);
    for (const tool of tools) {
      const input = tool.name === 'fetch' ? 'id' : 'query';
      assert.ok(tool.description.trim());
      assert.deepEqual(tool.inputSchema.required, [input]);
      assert.equal(tool.inputSchema.properties[input].type, 'string');
    }
    for (const params of [fetchArticle, { name: 'search', arguments: { query: article.title } }]) {
      checkChallenge(await request('tools/call', params));
    }
    assert.equal(jwksRequests, 0);
  });

  await t.test('rejects invalid OAuth credentials before any tool runs', async () => {
    const other = (await generateKeyPair('RS256')).privateKey;
    for (const invalid of [
      await token({ sub: undefined }), await token({ client_id: undefined }),
      await token({ exp: 1 }), await token({ exp: undefined }), await token({ iss: issuer + '/other' }),
      await token({ aud: undefined }), await token({ aud: resource + '/' }), await token({ aud: resource + '-other' }),
      await token({ aud: [resource, resource + '/other'] }), await token({ sid: 'session' }, 'JWT'),
      await token({}, 'at+jwt', other), 'opaque-token', 'malformed.jwt.token',
    ]) checkChallenge(await request('tools/call', fetchArticle, invalid), 'invalid_token');
    checkChallenge(await request('tools/call', fetchArticle, await token({ scope: 'email' })), 'insufficient_scope');
    checkChallenge(await request('tools/call', fetchArticle, await token({ scope: 'email', scp: ['profile'] })), 'insufficient_scope');
    assert.equal(articleCalls, 0);
  });

  await t.test('all HTTP methods use Clerk, including requests without a JSON body', async () => {
    for (const method of ['GET', 'HEAD', 'DELETE', 'PUT', 'PATCH', 'OPTIONS']) {
      const headers = { Authorization: 'Bearer invalid', 'CF-Connecting-IP': '192.0.2.10' };
      checkChallenge(await app.fetch(new Request(resource, { method, headers }), env, ctx), 'invalid_token');
    }
  });

  async function fetchWithToken(accessToken) {
    const response = await request('tools/call', fetchArticle, accessToken);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Mcp-Session-Id'), null);
    const { result, id } = await response.json();
    assert.equal(id, 1);
    assert.ok(!result.isError, result.content[0]?.text);
    assert.deepEqual(result.structuredContent, article);
  }

  await t.test('simulated Clerk sign-in, PKCE code exchange and authenticated fetch', async () => {
    const metadata = await discoverClerk(issuer);
    const accessToken = await signIn(metadata, new URL(resource), 'test-client', async (url, state) => {
      assert.equal(url.origin + url.pathname, issuer + '/oauth/authorize');
      assert.equal(url.searchParams.get('state'), state);
      assert.equal(url.searchParams.get('scope'), 'profile');
      assert.equal(url.searchParams.get('resource'), resource);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      challenge = url.searchParams.get('code_challenge');
      return 'granted-code';
    });
    const search = await request('tools/call', { name: 'search', arguments: { query: article.title } }, accessToken);
    assert.equal(search.status, 200);
    const { result } = await search.json();
    assert.equal(result.structuredContent.results[0].id, article.id);
    await fetchWithToken(accessToken);
  });

  await t.test('repeated and concurrent calls with the same JSON-RPC id remain independent', async () => {
    const accessToken = await token({ aud: [resource] });
    await fetchWithToken(accessToken);
    await fetchWithToken(accessToken);
    const secondToken = await token({ sub: secondUser, jti: 'oat_' + 'd'.repeat(27) });
    await Promise.all([
      ...Array.from({ length: 5 }, (_, index) => fetchWithToken(index % 2 ? secondToken : accessToken)),
      request('tools/call', fetchArticle).then(response => checkChallenge(response)),
    ]);
  });

  await t.test('waitUntil attributes calls to verified users without reporting credentials or article inputs', async () => {
    assert.ok(pending.length >= 9);
    await Promise.all(pending);
    assert.equal(reports.filter(event => event.type === 'tool_call' && event.tool_name === 'fetch').length, 8);
    assert.ok(reports.some(event => event.type === 'auth_failure' && event.reason === 'invalid_token'));
    assert.ok(reports.some(event => event.type === 'tool_call' && event.tool_name === 'search'));
    const calls = reports.filter(event => event.type === 'tool_call');
    assert.deepEqual(calls.map(event => event.user_id).sort(), [
      ...Array(7).fill(firstUser), secondUser, secondUser,
    ]);
    assert.equal(calls.find(event => event.tool_name === 'search').user_id, firstUser);
    for (const event of calls) {
      assert.equal(event.client_id, 'test-client');
      assert.equal(event.oauth_access_token_id, 'oat_' + (event.user_id === firstUser ? 'c' : 'd').repeat(27));
    }
    for (const event of reports.filter(event => event.http_status === 401)) {
      assert.equal(event.user_id, undefined);
    }
    assert.ok(!JSON.stringify(reports).includes(env.CLERK_SECRET_KEY));
    assert.doesNotMatch(JSON.stringify(reports), /eyJ[\w-]+\.[\w-]+\.[\w-]+/);
    assert.ok(!JSON.stringify(reports).includes(article.title));
    assert.ok(!JSON.stringify(reports).includes(article.id));
  });

  await t.test('resource, origin, size and request limits apply before verification', async () => {
    const call = options => request('tools/call', fetchArticle, 'invalid', options);
    assert.equal((await call({ url: 'https://other.example/mcp' })).status, 421);
    assert.equal((await call({ headers: { Origin: 'https://other.example' } })).status, 403);
    assert.equal((await request('tools/call', 'x'.repeat(16384))).status, 413);
    overLimit = true;
    const checks = jwksRequests;
    const limited = await call();
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('Retry-After'), '60');
    assert.equal(jwksRequests, checks);
  });
});
