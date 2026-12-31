import { verifyToken } from '@clerk/backend';
import { coreWritesEnabled, matchesSiteOrigin, type RuntimeEnv } from './runtime-mode';

type AuthEnv = Pick<Env, 'APP_ENV' | 'CLERK_FRONTEND_API_URL' | 'DB'> & {
  SITE_ORIGIN?: string;
  CLERK_JWT_KEY?: string;
  CLERK_JWT_AUDIENCE?: string;
  CLERK_PRO_PLAN_SLUG?: string;
  CONSULTATION_ADMIN_TOKEN_IDENTIFIER?: string;
};

export class AccessError extends Error {
  constructor(code: 'UNAUTHENTICATED' | 'FORBIDDEN' | 'CLAIMS_UNAVAILABLE' | 'UNAVAILABLE' | 'NOT_FOUND') {
    super(code);
  }
  get status() {
    switch (this.message) {
      case 'UNAUTHENTICATED': return 401;
      case 'FORBIDDEN': return 403;
      case 'NOT_FOUND': return 404;
      default: return 503;
    }
  }
}

function deny(): never { throw new AccessError('UNAUTHENTICATED'); }
function isSecureOrigin(value: string | undefined): value is string {
  if (!value || !value.startsWith('https://')) return false;
  try { return new URL(value).origin === value; } catch { return false; }
}

export async function authenticate(request: Request, env: AuthEnv) {
  const issuer = env.CLERK_FRONTEND_API_URL;
  const origin = env.SITE_ORIGIN;
  const key = env.CLERK_JWT_KEY?.trim();
  if (!isSecureOrigin(issuer) || !isSecureOrigin(origin) || !key ||
      !['dev', 'preview', 'production'].includes(env.APP_ENV)) throw new AccessError('UNAVAILABLE');
  const url = new URL(request.url);
  const requestOrigin = url.origin;
  const sentOrigin = request.headers.get('origin');
  const read = ['GET', 'HEAD'].includes(request.method) && !request.headers.has('upgrade');
  if (!matchesSiteOrigin(env.APP_ENV, origin, requestOrigin) || url.search ||
      (sentOrigin !== requestOrigin && (sentOrigin !== null || !read)) ||
      request.headers.get('sec-fetch-site') === 'cross-site') throw new AccessError('FORBIDDEN');
  const header = request.headers.get('authorization');
  const bearer = header && header.length <= 16384 && /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header);
  if (!bearer) deny();
  const defaultAudience = 'blog-api-' + env.APP_ENV;
  const rawAudience = env.CLERK_JWT_AUDIENCE?.trim();
  const allowedAudiences = rawAudience
    ? rawAudience.split(',').map(item => item.trim()).filter(Boolean)
    : [defaultAudience];
  if (!allowedAudiences.length || allowedAudiences.some(item => !/^[a-z0-9-]+$/.test(item))) {
    throw new AccessError('UNAVAILABLE');
  }
  const skewSeconds = 5;
  const claims = await verifyToken(bearer[1], {
    jwtKey: key, issuer, audience: allowedAudiences, authorizedParties: [requestOrigin], clockSkewInMs: skewSeconds * 1000,
  }).catch(deny);
  const { iss, sub, sid, azp, aud, exp, iat, nbf, v, sts, pla } = claims;
  const now = Math.floor(Date.now() / 1000);
  const validAudience = typeof aud === 'string'
    ? allowedAudiences.includes(aud)
    : (Array.isArray(aud) && aud.length === 1 && typeof aud[0] === 'string' && allowedAudiences.includes(aud[0]));
  // A missing azp or aud must not silently bypass the configured constraints.
  if (iss !== issuer || azp !== requestOrigin || !validAudience ||
      !Number.isSafeInteger(exp) || exp <= now - skewSeconds ||
      !Number.isSafeInteger(iat) || iat > now + skewSeconds ||
      !Number.isSafeInteger(nbf) || nbf > now + skewSeconds || v !== 2 ||
      (sts !== undefined && sts !== 'active') || typeof sub !== 'string' ||
      !/^[A-Za-z0-9_-]+$/.test(sub) || typeof sid !== 'string' || !sid.trim()) deny();
  let row = await env.DB.prepare(
    'SELECT owner FROM identity_map WHERE issuer = ? AND subject = ?'
  ).bind(issuer, sub).first<{owner: string}>();
  if (!row && coreWritesEnabled(env as RuntimeEnv) && /^user_[A-Za-z0-9_-]+$/.test(sub)) {
    const candidate = issuer + '|' + sub;
    await env.DB.prepare(
      "INSERT INTO identity_map(issuer, subject, owner, source, created_at) " +
      "SELECT ?1, ?2, ?3, 'enrolment', ?4 WHERE NOT EXISTS (" +
      "SELECT 1 FROM identity_map WHERE owner = ?3) AND NOT EXISTS (" +
      "SELECT 1 FROM legacy_identities WHERE owner = ?3)"
    ).bind(issuer, sub, candidate, Date.now()).run();
    row = await env.DB.prepare(
      'SELECT owner FROM identity_map WHERE issuer = ? AND subject = ?'
    ).bind(issuer, sub).first<{owner: string}>();
  }
  if (!row || row.owner !== issuer + '|' + sub) throw new AccessError('FORBIDDEN');
  const author = env.CONSULTATION_ADMIN_TOKEN_IDENTIFIER?.trim();
  const ready = Boolean(author && author.startsWith(issuer + '|') && /^[A-Za-z0-9_-]+$/.test(author.slice(issuer.length + 1)));
  // Profile fields come only from the verified session, never from a form.
  const profile: { username?:string; imageUrl?:string; email?:string } = {};
  for (const name of [claims.preferred_username, claims.nickname]) {
    if (typeof name === 'string' && name.trim() && name.trim().length <= 80 && !/[\u0000-\u001f\u007f]/u.test(name)) {
      profile.username = name.trim();
      break;
    }
  }
  if (typeof claims.picture === 'string' && claims.picture.length <= 2048 && !/[\u0000-\u001f\u007f]/u.test(claims.picture)) {
    try {
      const image = new URL(claims.picture);
      if (image.protocol === 'https:' && !image.username && !image.password) profile.imageUrl = claims.picture.trim();
    } catch { /* Optional claim. */ }
  }
  if (claims.email_verified === true && typeof claims.email === 'string' && claims.email.length <= 320 &&
      /^[^@\s\u0000-\u001f\u007f]+@[^@\s\u0000-\u001f\u007f]+$/u.test(claims.email)) profile.email = claims.email;
  return { ...profile, owner: row.owner, sid, expiresAt: exp * 1000, plan: pla as unknown,
    ready, isAdmin: ready && author === row.owner };
}

export type Principal = Awaited<ReturnType<typeof authenticate>>;

export function membership(user: Principal, env: AuthEnv) {
  const base = { isAdmin: user.isAdmin, consultationsReady: user.ready, validUntil: null };
  const slug = env.CLERK_PRO_PLAN_SLUG?.trim();
  if (!slug || !/^[a-zA-Z0-9_-]+$/.test(slug)) return { ...base, configured: false, isPro: false };
  if (typeof user.plan !== 'string') throw new AccessError('CLAIMS_UNAVAILABLE');
  const plans = user.plan.split(',').map(plan => plan.trim());
  if (plans.some(plan => !/^(u|o|ou|uo):[a-zA-Z0-9_-]+$/.test(plan))) {
    throw new AccessError('CLAIMS_UNAVAILABLE');
  }
  const isPro = plans.some(plan => ['u', 'ou', 'uo'].some(scope => plan === scope + ':' + slug));
  return { ...base, configured: true, isPro };
}

export function requireOwner(user: Principal, owner: string) {
  if (user.expiresAt <= Date.now()) deny();
  if (!owner || user.owner !== owner) throw new AccessError('NOT_FOUND');
}

export function requireConsultationReader(user: Principal, owner: string) {
  if (user.expiresAt <= Date.now()) deny();
  if (!user.isAdmin) requireOwner(user, owner);
}
