import type { Principal } from './identity';
import { emailCanSend } from './email-config';
import { emailTokenDigest, newEmailToken, openEmailToken } from './email-token';
import { fields, valid } from './social-page';

const column = {
  enabled:'enabled', commentReply:'comment_reply', likes:'likes', newComment:'new_comment', newsletter:'newsletter',
} as const;
type Flag = keyof typeof column;
type Category = Exclude<Flag,'enabled'>;
type Receipt = Flag | 'all';
type Patch = Partial<Record<Flag,boolean>>;
const flags = Object.keys(column) as Flag[];
const clock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
type Profile = {
  mode:'active'|'frozen'; batch:number; owner:string|null; unsubscribe_token:string|null;
  enabled:number; comment_reply:number; likes:number; new_comment:number; newsletter:number;
  email_disabled_at:number|null; cached_email:string|null; pending:string|null;
};

function requireSession(user: Principal|null): asserts user is Principal {
  if (!user?.owner || !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now()) throw Error('UNAUTHENTICATED');
}
function verifiedEmail(user: Principal|null) {
  const value = user?.email?.trim().toLowerCase();
  return value && value.length<=320 && /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/.test(value)
    ? value : null;
}
function category(value: unknown): asserts value is Category {
  valid(typeof value==='string' && value!=='enabled' && Object.hasOwn(column,value));
}
function isAuthor(env: Env, owner: string|null, user: Principal|null) {
  const admin = (env as Env & {CONSULTATION_ADMIN_TOKEN_IDENTIFIER?:string}).CONSULTATION_ADMIN_TOKEN_IDENTIFIER?.trim();
  const prefix = env.CLERK_FRONTEND_API_URL+'|';
  return !!admin && (owner ?? user?.owner)===admin && admin.startsWith(prefix)
    && /^[a-zA-Z0-9_-]+$/.test(admin.slice(prefix.length)) && (!user || user.isAdmin);
}

function view(env: Env, data: Profile, user: Principal|null) {
  // Frozen readers see the effect of accepted receipts immediately, without
  // modifying either business snapshot. They cannot turn a channel back on.
  const pending = new Set(data.pending?.split(','));
  const on = (key:Flag) => !pending.has('all') && !pending.has(key) && data[column[key]]===1;
  return {
    enabled:on('enabled'), commentReply:on('commentReply'), likes:on('likes'),
    newComment:on('newComment'), newsletter:on('newsletter'),
    cachedEmail:data.owner ? data.cached_email : verifiedEmail(user),
    emailDisabled:data.email_disabled_at!==null,
    commentReplyDeliveryEnabled:data.mode==='active' && emailCanSend(env),
    isAdmin:isAuthor(env,data.owner,user),
  };
}

const byDigest = "substr(p.unsubscribe_token,1,3)='v1.' AND substr(p.unsubscribe_token,4,64)=?";
function selectProfile(db: Pick<D1Database,'prepare'>, byOwner: boolean, key:string, expiry=Number.MAX_SAFE_INTEGER) {
  return db.prepare(`SELECT r.mode,r.batch,p.owner,p.unsubscribe_token,p.cached_email,p.email_disabled_at,
      p.enabled,p.comment_reply,p.likes,p.new_comment,p.newsletter,
      CASE WHEN r.mode='frozen' THEN (SELECT group_concat(category) FROM email_unsubscribe_inbox
        WHERE batch=r.batch AND digest=substr(p.unsubscribe_token,4,64)) END AS pending
    FROM email_runtime r LEFT JOIN email_preferences p ON ` + (byOwner ? 'p.owner=?' : byDigest) +
    " WHERE r.id=1 AND r.mode IN ('active','frozen') AND ?>"+clock).bind(key,expiry);
}

async function profile(env: Env, user: Principal|null, token: string) {
  const key = user ? user.owner : await emailTokenDigest(env,token);
  const query = selectProfile(env.DB.withSession('first-primary'),!!user,key,user?.expiresAt);
  const row = await query.first<Profile>();
  if (!row) throw Error('UNAVAILABLE');
  if (user) requireSession(user);
  // Bind the stored token to its owner as well as looking up its HMAC.
  if (!user && row.owner && await openEmailToken(env,row.owner,row.unsubscribe_token!)!==token) {
    throw Error('INVALID_TOKEN');
  }
  return row;
}

function patchFor(input: Record<string,unknown>, unsubscribe: boolean, admin: boolean): Patch {
  if (unsubscribe) {
    if (input.category!==undefined) category(input.category);
    if (input.all!==undefined) valid(typeof input.all==='boolean');
    if (input.all) return {enabled:false,commentReply:false,likes:false,newComment:false,newsletter:false};
    return {[input.category ?? 'commentReply']:false};
  }
  const patch: Patch = {};
  for (const key of flags) {
    const value = input[key];
    if (value===undefined) continue;
    valid(typeof value==='boolean');
    if (key==='newComment' && value && !admin) continue;
    patch[key] = value;
  }
  return patch;
}

const sameWindow = `EXISTS (SELECT 1 FROM email_runtime WHERE id=1 AND batch=? AND mode=?)`;
async function save(env: Env, row: Profile, user: Principal|null, patch: Patch) {
  const db = env.DB;
  const owner = row.owner ?? user!.owner;
  const expiry = user?.expiresAt ?? Number.MAX_SAFE_INTEGER;
  const now = Date.now();
  const changes = flags.filter(key => patch[key]!==undefined);
  const writes: D1PreparedStatement[] = [];
  const guard = [row.batch,row.mode,expiry];
  if (row.mode==='frozen') {
    if (!row.unsubscribe_token || !changes.length || changes.some(key => patch[key])) throw Error('UNAVAILABLE');
    // Link requests were authenticated on lookup. For personal requests,
    // ensure an unusable legacy envelope cannot become an accepted receipt.
    if (user) await openEmailToken(env,owner,row.unsubscribe_token);
    const receipts = changes.length===flags.length ? ['all'] : changes;
    for (const kind of receipts) {
      writes.push(db.prepare(`INSERT INTO email_unsubscribe_inbox(batch,digest,category,created_at)
        SELECT ?,substr(unsubscribe_token,4,64),?,? FROM email_preferences
        WHERE owner=? AND unsubscribe_token=? AND ${sameWindow} AND ?>${clock}
        ON CONFLICT(batch,digest,category) DO NOTHING`)
        .bind(row.batch,kind,now,owner,row.unsubscribe_token,...guard));
    }
  } else {
    // SQL only updates explicitly supplied flags, so concurrent independent
    // edits cannot overwrite each other. Retrying an opt-out is a true no-op.
    const updates = changes.map(key => column[key]+'='+Number(patch[key]));
    const changed = changes.map(key => column[key]+'<>'+Number(patch[key]));
    if (patch.enabled) {
      updates.push('email_disabled_at=NULL');
      changed.push('email_disabled_at IS NOT NULL');
    }
    if (user) {
      const envelope = row.unsubscribe_token ?? await newEmailToken(env,owner);
      updates.push('cached_email=coalesce(excluded.cached_email,email_preferences.cached_email)');
      changed.push('(excluded.cached_email IS NOT NULL AND excluded.cached_email IS NOT email_preferences.cached_email)');
      writes.push(db.prepare(`INSERT INTO email_preferences
        (id,creation_time,owner,enabled,comment_reply,likes,new_comment,newsletter,unsubscribe_token,cached_email,updated_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ${sameWindow} AND ?>${clock}
        ON CONFLICT(owner) DO UPDATE SET ${updates.join(',')},updated_at=max(email_preferences.updated_at+1,excluded.updated_at)
        WHERE ${changed.join(' OR ')}`)
        .bind(crypto.randomUUID(),now,owner,...flags.map(k=>Number(!!patch[k])),envelope,verifiedEmail(user),now,...guard));
    } else if (changes.length) {
      writes.push(db.prepare(`UPDATE email_preferences SET ${updates.join(',')},updated_at=max(updated_at+1,?)
        WHERE owner=? AND unsubscribe_token=? AND ${sameWindow} AND ?>${clock} AND (${changed.join(' OR ')})`)
        .bind(now,owner,row.unsubscribe_token,...guard));
    }
  }
  if (user) requireSession(user);
  // Batch with the readback so a concurrent freeze, token replacement or
  // late session expiry cannot yield a successful but unrecorded receipt.
  const result = await db.batch<Profile>([...writes,selectProfile(db,true,owner,expiry)]);
  if (user) requireSession(user);
  const saved = result.at(-1)?.results[0];
  if (!saved?.owner || saved.mode!==row.mode || saved.batch!==row.batch ||
      ((!user || row.mode==='frozen') && saved.unsubscribe_token!==row.unsubscribe_token)) throw Error('UNAVAILABLE');
  const output = view(env,saved,user);
  if (changes.some(k => output[k]!==patch[k])) throw Error('UNAVAILABLE');
  return output;
}

export async function emailRequest(
  env: Env, user: Principal|null, action: string, input: unknown, options?: { frozenOnly?: boolean },
) {
  const mine = action==='getMine' || action==='updateMine';
  const unsubscribe = action==='unsubscribeByToken';
  const read = action==='getMine' || action==='getByToken';
  valid(mine || unsubscribe || action==='getByToken' || action==='updateByToken');
  if (mine) requireSession(user);
  else user = null; // A link only authorizes its own preference document.
  fields(input,mine?[]:['token'],read?[]:unsubscribe?['category','all']:flags);
  if (!mine) valid(typeof input.token==='string');
  const token = mine?'':(input.token as string).trim();
  if (!mine && (!token || token.length>128 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(token))) {
    if (read) return null;
    throw Error('INVALID_TOKEN');
  }
  const row = await profile(env,user,token);
  if (!mine && !row.owner) {
    if (read) return null;
    throw Error('INVALID_TOKEN');
  }
  if (read) return view(env,row,user);
  if (options?.frozenOnly && row.mode!=='frozen') throw Error('UNAVAILABLE');
  const patch = patchFor(input,unsubscribe,isAuthor(env,row.owner,user));
  return save(env,row,user,patch);
}

// The oldest header omitted its category and meant "all". The interactive
// mutation without a category historically meant "commentReply".
export async function oneClick(env: Env, token: string, value: string|null, options?: { frozenOnly?: boolean }): Promise<void> {
  if (value!==null) category(value);
  await emailRequest(env,null,'unsubscribeByToken',value===null ? {token,all:true} : {token,category:value},options);
}

// Operator-only. No public route can start a freeze, choose a destination
// or acknowledge an inbox record. A repeated freeze cannot forget receipts.
export async function freezeEmail(env: Env) {
  // An unactivated restore deliberately has no singleton. Never invent a
  // generation if receipts from a missing runtime still exist.
  await env.DB.prepare(`INSERT INTO email_runtime(id,mode,batch)
    SELECT 1,'frozen',1 WHERE NOT EXISTS(SELECT 1 FROM email_runtime)
      AND NOT EXISTS(SELECT 1 FROM email_unsubscribe_inbox)
      AND NOT EXISTS(SELECT 1 FROM email_unsubscribe_progress)`).bind().run();
  const row = await env.DB.prepare(`UPDATE email_runtime SET mode='frozen',
    batch=CASE WHEN mode='frozen' THEN batch ELSE 1+max(batch,
      coalesce((SELECT max(batch) FROM email_unsubscribe_inbox),0),
      coalesce((SELECT max(batch) FROM email_unsubscribe_progress),0)) END
    WHERE id=1 RETURNING batch`).first<{batch:number}>();
  if (!row) throw Error('UNAVAILABLE');
  return row.batch;
}

type Destination = 'source'|'target';
type Forward = (token:string,category:Flag|null) => Promise<boolean>;
type Entry = {
  seq:number; digest:string; category:Receipt; owner:string|null; unsubscribe_token:string|null;
};
const frozen = "EXISTS (SELECT 1 FROM email_runtime WHERE id=1 AND mode='frozen' AND batch=?)";
const noRollback = "NOT EXISTS (SELECT 1 FROM email_unsubscribe_progress WHERE batch=? AND destination='source')";

// Source recovery is only legal before enabling target business writes.
// Once a source replay starts we cannot release the target, even if a call
// times out. The same idempotent unsubscribe can be safely replayed there.
export async function mergeUnsubscribes(env: Env, batch: number, destination: Destination, forward?: Forward) {
  valid(Number.isSafeInteger(batch) && batch>0 && (destination==='source' || destination==='target'));
  const source = destination==='source';
  if (source) valid(typeof forward==='function');
  const db = env.DB;
  const selected = frozen + (source ? '' : ' AND '+noRollback);
  const guard = source ? [batch] : [batch,batch];
  const nextMode = source?'source':'active';
  const progress = await db.prepare(`INSERT INTO email_unsubscribe_progress(batch,destination)
    SELECT ?,? WHERE ${selected}
    ON CONFLICT(batch,destination) DO UPDATE SET watermark=watermark RETURNING watermark`)
    .bind(batch,destination,...guard).first<{watermark:number}>();
  if (!progress) {
    // Recover a lost final acknowledgement, never reopen an older window.
    const finished = await db.withSession('first-primary').prepare(`SELECT watermark
      FROM email_unsubscribe_progress JOIN email_runtime USING(batch)
      WHERE batch=? AND destination=? AND mode=?`).bind(batch,destination,nextMode).first<{watermark:number}>();
    if (!finished) throw Error('UNAVAILABLE');
    return {done:true,watermark:finished.watermark};
  }

  let watermark = progress.watermark;
  const {results} = await db.withSession('first-primary').prepare(`SELECT i.seq,i.digest,i.category,p.owner,p.unsubscribe_token
    FROM email_unsubscribe_inbox i LEFT JOIN email_preferences p
    ON substr(p.unsubscribe_token,1,3)='v1.' AND substr(p.unsubscribe_token,4,64)=i.digest
    WHERE i.batch=? AND i.seq>? ORDER BY i.seq LIMIT 16`).bind(batch,watermark).all<Entry>();
  for (const {seq,digest,category:kind,owner,unsubscribe_token:envelope} of results) {
    if (!owner || !envelope) throw Error('INVALID_TOKEN');
    const token = await openEmailToken(env,owner,envelope);
    if (await emailTokenDigest(env,token)!==digest) throw Error('INVALID_TOKEN');
    const writes: D1PreparedStatement[] = [];
    const off = (kind==='all' ? flags : [kind]).map(k=>column[k]+'=0');
    const confirmed = off.join(' AND ');
    if (source) {
      // Never expose a token in an exception or advance on an ambiguous result.
      try {
        if (await forward!(token,kind==='all'?null:kind)!==true) throw Error();
      } catch { throw Error('UNAVAILABLE'); }
    } else {
      writes.push(db.prepare(`UPDATE email_preferences SET ${off.join(',')},updated_at=max(updated_at+1,?)
        WHERE owner=? AND unsubscribe_token=? AND NOT (${confirmed}) AND ${selected}`)
        .bind(Date.now(),owner,envelope,...guard));
    }
    writes.push(db.prepare(`UPDATE email_unsubscribe_progress SET watermark=?
      WHERE batch=? AND destination=? AND watermark=? AND ${selected}
        AND EXISTS (SELECT 1 FROM email_preferences WHERE owner=? AND unsubscribe_token=?${source?'':' AND '+confirmed})`)
      .bind(seq,batch,destination,watermark,...guard,owner,envelope));
    if (!(await db.batch(writes)).at(-1)?.meta.changes) throw Error('UNAVAILABLE');
    watermark = seq;
  }
  // The mode transition and high-watermark test must be one D1 operation.
  // A POST arriving while we awaited a source acknowledgement stays pending.
  const release = await db.prepare(`UPDATE email_runtime SET mode=?
    WHERE id=1 AND batch=? AND mode='frozen' AND ${selected}
      AND NOT EXISTS (SELECT 1 FROM email_unsubscribe_inbox WHERE batch=? AND seq>?)`)
    .bind(nextMode,batch,...guard,batch,watermark).run();
  return {done:release.meta.changes===1,watermark};
}
