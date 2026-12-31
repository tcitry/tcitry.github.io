import { subscribe } from './bookmark-room';
import { expectedSocialMode, socialReadsEnabled, socialWritesEnabled } from './runtime-mode';
import { readerPath } from './reader-path';
import { digest, fields } from './social-page';
import type { Principal } from './identity';

export function socialEnabled(env: Env & { SOCIAL_PILOT?: string; ATTACHMENT_PILOT?: string }) {
  return socialReadsEnabled(env);
}

export { socialWritesEnabled };

export async function socialReady(env: Env) {
  const mode = expectedSocialMode(env);
  if (!mode) return false;
  return !!await env.DB.withSession('first-primary').prepare(
    'SELECT 1 FROM backend_environment e JOIN social_runtime s ON e.id=s.id ' +
    'WHERE e.id=1 AND e.stage=? AND s.mode=?').bind(env.APP_ENV, mode).first();
}

// Only the backend can address a private room. A client can choose a public
// article, never a different subscriber's identity or an arbitrary room.
export async function socialSubscription(env: Env, user: Principal, body?: unknown) {
  if (body === undefined) return subscribe(env, user.owner, user.expiresAt, 'social');
  fields(body, ['pathname']);
  const article = await digest([readerPath(body.pathname)]);
  return subscribe(env, article, user.expiresAt, 'social-article');
}

type Pending = { scope: 'article' | 'admin' | 'account'; target:string; token:string };
async function invalidate(env: Env, change: Pending) {
  let name: string;
  if (change.scope === 'article') {
    name = 'social-article:' + await digest([readerPath(change.target)]);
  } else {
    const admin = (env as Env & { CONSULTATION_ADMIN_TOKEN_IDENTIFIER?:string })
      .CONSULTATION_ADMIN_TOKEN_IDENTIFIER?.trim();
    const owner = change.scope === 'admin' ? admin : change.target;
    const prefix = env.CLERK_FRONTEND_API_URL + '|';
    // A disabled inbox, imported GitHub identity or foreign issuer cannot
    // have a current session. A future subscription always refetches.
    if (!owner?.startsWith(prefix) || !/^[a-zA-Z0-9_-]+$/.test(owner.slice(prefix.length))) return true;
    name = 'social:' + owner;
  }
  const response = await env.REALTIME.getByName(name)
    .fetch('https://internal.invalid/invalidate', { method:'POST' });
  return response.status === 204;
}

// Rows are coalesced in the same transaction as the source change. Never
// acknowledge a newer change when another transaction wins during delivery.
export async function flushSocial(env: Env) {
  if (!await socialReady(env)) return;
  const {results} = await env.DB.withSession('first-primary').prepare(
    'SELECT scope,target,token FROM social_pending WHERE due<=? ORDER BY due,scope,target LIMIT 24'
  ).bind(Date.now()).all<Pending>();
  for (const row of results) {
    let ok = false;
    try { ok = await invalidate(env,row); } catch { /* Retry independently. */ }
    const key = [row.scope, row.target, row.token];
    const condition = ' WHERE scope=? AND target=? AND token=?';
    if (ok) await env.DB.prepare('DELETE FROM social_pending' + condition).bind(...key).run();
    else await env.DB.prepare('UPDATE social_pending SET due=?' + condition).bind(Date.now()+15000,...key).run();
  }
}
