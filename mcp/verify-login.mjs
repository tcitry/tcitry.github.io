// Node-only smoke test. The browser sees Clerk's sign-in page, never the access token.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { exchangeAuthorization, startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { authorizationServerMetadataUrl } from './discovery.mjs';

export async function discoverClerk(issuer) {
  const url = authorizationServerMetadataUrl(issuer);
  assert.equal(url.protocol, 'https:');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  assert.equal(response.status, 200);
  const metadata = await response.json();
  assert.equal(metadata.issuer, issuer);
  for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint]) {
    assert.equal(new URL(endpoint).origin, url.origin);
  }
  return metadata;
}

const redirectUrl = 'http://localhost:8794/callback';

async function browserSignIn(authorizationUrl, state) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const server = createServer((req, res) => {
    const url = new URL(req.url, redirectUrl);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.headers.host !== 'localhost:8794' || req.method !== 'GET') {
      return res.writeHead(400).end();
    }
    if (url.pathname === '/') return res.writeHead(302, { Location: authorizationUrl.href }).end();
    if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
      return res.writeHead(400).end();
    }
    const code = url.searchParams.get('code');
    if (!code) {
      reject(new Error('Clerk authorization was not granted.'));
      return res.writeHead(400).end('Authorization was not granted.');
    }
    res.end('Authorization received. Return to the terminal for the tool result.');
    resolve(code);
  });
  server.listen(8794, 'localhost');
  await once(server, 'listening');
  const timeout = setTimeout(() => reject(new Error('Clerk sign-in timed out.')), 180_000);
  try {
    console.log('Open http://localhost:8794/ to sign in with Clerk and grant profile access.');
    return await promise;
  } finally {
    clearTimeout(timeout);
    server.close();
  }
}

export async function signIn(metadata, resource, clientId, authorize = browserSignIn) {
  assert.ok(clientId, 'Set MCP_POC_CLIENT_ID to the registered public OAuth client ID.');
  const clientInformation = { client_id: clientId, token_endpoint_auth_method: 'none' };
  const state = crypto.randomUUID();
  const { authorizationUrl, codeVerifier } = await startAuthorization(metadata.issuer, {
    metadata, clientInformation, redirectUrl, scope: 'profile', state, resource,
  });
  const authorizationCode = await authorize(authorizationUrl, state);
  const tokens = await exchangeAuthorization(metadata.issuer, {
    metadata, clientInformation, authorizationCode, codeVerifier, redirectUri: redirectUrl, resource,
    fetchFn: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) }),
  });
  return tokens.access_token;
}
