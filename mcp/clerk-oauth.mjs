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

export async function verifyClerkOAuth(token, issuer, resourceUrl) {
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

    return {
      token,
      clientId: payload.client_id,
      scopes: typeof payload.scope === 'string' ? payload.scope.trim().split(/\s+/u) : [],
      expiresAt: payload.exp,
      resource: new URL(resourceUrl),
    };
  } catch (error) {
    if (invalidTokenCodes.has(error.code)) return undefined;
    throw error;
  }
}
