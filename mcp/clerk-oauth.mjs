import { createClerkClient } from '@clerk/backend';
import { toClerkAuthInfo } from '@clerk/mcp-tools/hono';
import { createRemoteJWKSet, jwtVerify } from 'jose';

// An issuer is set by Worker configuration, never derived from a token.
const keySets = new Map();
const invalidTokenCodes = new Set([
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JOSE_NOT_SUPPORTED',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JWT_INVALID',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_EXPIRED',
  'ERR_JWKS_NO_MATCHING_KEY',
]);

async function verifyClaims(token, issuer, resourceUrl) {
  // This Clerk instance issues RFC 9068 JWTs. Never accept an opaque token
  // without resource-aware introspection.
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)) return undefined;
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL('/.well-known/jwks.json', issuer));
    keySets.set(issuer, keys);
  }

  try {
    const { payload } = await jwtVerify(token, keys, {
      issuer,
      audience: resourceUrl,
      algorithms: ['RS256'],
      typ: 'at+jwt',
      requiredClaims: ['exp', 'sub', 'client_id'],
    });
    // jose checks membership. This endpoint requires a single exact audience.
    if (Array.isArray(payload.aud) && payload.aud.length !== 1) return undefined;
    if (typeof payload.sub !== 'string' || !payload.sub
      || typeof payload.client_id !== 'string' || !payload.client_id) return undefined;

    return payload;
  } catch (error) {
    if (invalidTokenCodes.has(error.code)) return undefined;
    throw error;
  }
}

export async function verifyClerkOAuth(token, issuer, resourceUrl, env) {
  const claims = await verifyClaims(token, issuer, resourceUrl);
  if (!claims) return undefined;

  // Verify against the same Clerk instance that receives the events.
  const clerk = createClerkClient({
    secretKey: env.CLERK_SECRET_KEY,
    publishableKey: env.CLERK_PUBLISHABLE_KEY,
  });
  const state = await clerk.authenticateRequest(
    new Request(resourceUrl, { headers: { Authorization: `Bearer ${token}` } }),
    { acceptsToken: 'oauth_token', audience: resourceUrl },
  );
  if (!state.isAuthenticated) {
    if (['unexpected-error', 'secret-key-invalid', 'jwk-remote-failed-to-load'].includes(state.reason)
      || state.message?.startsWith('Error loading Clerk JWKS')) {
      throw new Error('Clerk OAuth verification unavailable.');
    }
    return undefined;
  }

  const auth = state.toAuth();
  if (auth.userId !== claims.sub || auth.clientId !== claims.client_id) return undefined;
  const info = toClerkAuthInfo(auth, state.token);
  if (!info) return undefined;

  // Preserve Clerk's object identity and the existing scope policy, even if
  // the token carries an additional scp claim with different permissions.
  const scopes = typeof claims.scope === 'string' ? claims.scope.trim().split(/\s+/u) : [];
  info.scopes = info.scopes.filter(scope => scopes.includes(scope));
  info.expiresAt = claims.exp;
  info.resource = new URL(resourceUrl);
  return info;
}
