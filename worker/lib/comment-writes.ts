import type { Principal } from './identity';
import { prepareAttachmentBindings, prepareCommentImageRetirement } from './attachment-access';
import { prepareRateLimit } from './rate-limits';
import { digest, fields, valid } from './social-page';
import { commitOperation } from './write-batch';
import { readerPath } from './reader-path';
import { emailCanSend } from './email-config';
import { newEmailToken } from './email-token';

type Predicate = { sql: string; args: (string | number)[] };

export function commentPath(input: unknown) {
  const path = readerPath(input);
  valid(path === '/about/' || /^\/(docs|posts|weekly|links)\/.+\/$/.test(path));
  return path;
}

function title(value: unknown) {
  if (value === undefined) return null;
  valid(typeof value === 'string');
  const trimmed = value.trim();
  valid(trimmed && trimmed.length <= 160 && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(trimmed));
  return trimmed;
}

function id(value: unknown): string {
  valid(typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value));
  return value;
}

function requestKey(value: unknown): asserts value is string {
  valid(typeof value === 'string' && /^[A-Za-z0-9_-]{16,100}$/.test(value));
}

export function picture(value: unknown) {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!url || url.length > 2048 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password ? url : null;
  } catch { return null; }
}

// Use the original aggregate if available. Missing rows are counted only
// up to the source's limit. A negative sentinel aborts the write via CHECK,
// so neither an incomplete count nor a partial transaction can be published.
const countComments = `(SELECT CASE WHEN count(*)>500 THEN -1 ELSE count(*) FILTER (WHERE deleted_at IS NULL) END
  FROM (SELECT deleted_at FROM comments WHERE pathname=? LIMIT 501))`;
const countLikes = `(SELECT CASE WHEN count(*)>500 THEN -1 ELSE count(*) END
  FROM (SELECT 1 FROM article_likes WHERE pathname=? LIMIT 501))`;

export async function summary(db: D1Database, pathname: string) {
  const row = await db.withSession('first-primary').prepare(`
    SELECT comment_count AS commentCount,like_count AS likeCount FROM comment_stats WHERE pathname=?
    UNION ALL SELECT ${countComments},${countLikes} WHERE NOT EXISTS (SELECT 1 FROM comment_stats WHERE pathname=?)
    LIMIT 1`).bind(pathname, pathname, pathname, pathname).first<{commentCount:number; likeCount:number}>();
  if (!row || row.commentCount < 0 || row.likeCount < 0) throw Error('COUNTS_NOT_READY');
  return { commentCount: row.commentCount, likeCount: row.likeCount };
}

function initStats(db: D1Database, pathname: string, now: number, when: Predicate = {sql:'1', args:[]}) {
  return db.prepare(`INSERT INTO comment_stats (id,creation_time,pathname,comment_count,like_count)
    SELECT ?,?,?,${countComments},${countLikes}
    WHERE NOT EXISTS (SELECT 1 FROM comment_stats WHERE pathname=?) AND ${when.sql}`)
    .bind(crypto.randomUUID(), now, pathname, pathname, pathname, pathname, ...when.args);
}

// The session could expire while the request waits behind another writer.
// A STRICT null key aborts the whole batch, including receipts and debits.
function sessionGuard(db: D1Database, actor: Principal) {
  return db.prepare(`INSERT INTO comments(id) SELECT NULL WHERE ?<=(
    CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))`)
    .bind(actor.expiresAt);
}

function preferences(db: D1Database, actor: Principal, now: number, token: string) {
  // The caller supplies only a verified Clerk email. Missing claims must
  // never erase an existing address or reset any consent or opt-out flag.
  const email = actor.email?.trim().toLowerCase();
  const verified = email && email.length <= 320 && /^[^\s@\u0000-\u001f\u007f]+@[^\s@]+\.[^\s@]+$/.test(email)
    && !/[\u0000-\u001f\u007f]/u.test(email) ? email : null;
  return db.prepare(`INSERT INTO email_preferences
    (id,creation_time,owner,enabled,comment_reply,likes,new_comment,newsletter,unsubscribe_token,cached_email,updated_at)
    VALUES(?,?,?,0,0,0,0,0,?,?,?)
    ON CONFLICT(owner) DO UPDATE SET cached_email=excluded.cached_email,updated_at=max(email_preferences.updated_at+1,excluded.updated_at)
    WHERE excluded.cached_email IS NOT NULL AND email_preferences.cached_email IS NOT excluded.cached_email`)
    .bind(crypto.randomUUID(), now, actor.owner, token, verified, now);
}

function notifications(env: Env, actor: Principal, commentId: string, reply: boolean, now: number) {
  const db = env.DB;
  const admin = actor.ready && (env as Env & {CONSULTATION_ADMIN_TOKEN_IDENTIFIER?:string})
    .CONSULTATION_ADMIN_TOKEN_IDENTIFIER?.trim();
  const writes: D1PreparedStatement[] = [];
  if (reply) {
    const notice = crypto.randomUUID();
    writes.push(db.prepare(`INSERT INTO notifications (id,creation_time,recipient,kind,created_at,comment_id)
      SELECT ?,?,p.owner,'comment_reply',c.created_at,c.id FROM comments c
      JOIN comments p ON p.id=c.parent_id AND p.pathname=c.pathname
      WHERE c.id=? AND p.owner<>c.owner AND p.deleted_at IS NULL`).bind(notice, now, commentId));
    // A self-reply has no notification. The job contains only a reference.
    // The consumer must recheck target visibility, preferences and throttling.
    if (emailCanSend(env)) {
      writes.push(db.prepare(`INSERT INTO outbox
        (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at)
        SELECT ?,?,'comment-reply',n.id,'reply-v1:' || coalesce(v.revision,1),0,?,?,? FROM notifications n
        JOIN email_preferences p ON p.owner=n.recipient
        LEFT JOIN email_reply_versions v ON v.owner=p.owner
        WHERE n.id=? AND n.kind='comment_reply' AND n.comment_id=?
          AND p.enabled=1 AND p.comment_reply=1 AND p.email_disabled_at IS NULL AND length(p.cached_email)>0
          AND EXISTS (SELECT 1 FROM backend_environment WHERE id=1 AND stage='production')
          AND EXISTS (SELECT 1 FROM email_runtime WHERE id=1 AND mode='active')`)
        .bind(crypto.randomUUID(), 'comment-reply:' + notice, now, now, now, notice, commentId));
    }
  }
  if (admin) {
    writes.push(db.prepare(`INSERT INTO notifications (id,creation_time,recipient,kind,created_at,comment_id)
      SELECT ?,?,?,'new_comment',c.created_at,c.id FROM comments c
      WHERE c.id=? AND c.owner<>? AND NOT EXISTS (
        SELECT 1 FROM comments p WHERE p.id=c.parent_id AND p.owner=?)`)
      .bind(crypto.randomUUID(), now, admin, commentId, admin, admin));
  }
  return writes;
}

export async function addComment(env: Env, actor: Principal, input: unknown) {
  fields(input, ['requestId','pathname','body'], ['articleTitle','imageIds','parentId']);
  const {requestId, imageIds = []} = input;
  requestKey(requestId);
  const parentId = input.parentId === undefined ? null : id(input.parentId);
  const pathname = commentPath(input.pathname);
  const articleTitle = title(input.articleTitle);
  valid(Array.isArray(imageIds) && imageIds.length <= 4 && new Set(imageIds).size === imageIds.length);
  const images = Array.from(imageIds, id);
  valid(typeof input.body === 'string');
  const body = input.body.trim();
  valid((body || imageIds.length) && body.length <= 4000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(body));
  const name = actor.username?.trim();
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(name)) throw Error('USERNAME_UNAVAILABLE');
  const db = env.DB;
  const token = await newEmailToken(env,actor.owner);
  const result = await commitOperation(db, actor, {
    action:'comments.add', requestId, limiter:'commentWrites', args:[pathname,body,articleTitle,parentId,...images],
  }, (commentId, now) => ({
    statements: [
      sessionGuard(db, actor),
      initStats(db, pathname, now),
      preferences(db, actor, now, token),
      // The reply trigger enforces a live same-article parent at commit.
      db.prepare(`INSERT INTO comments
        (id,creation_time,owner,pathname,author_name,body,created_at,article_title,parent_id,like_count,image_ids,author_image_url)
        VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`)
        .bind(commentId, now, actor.owner, pathname, name, body, now, articleTitle, parentId,
          JSON.stringify(images), picture(actor.imageUrl)),
      db.prepare('UPDATE comment_stats SET comment_count=comment_count+1 WHERE pathname=?').bind(pathname),
      ...notifications(env, actor, commentId, parentId !== null, now),
    ], events: [],
  }), images.length ? commentId => prepareAttachmentBindings(db, env.ATTACHMENTS, actor,
    {purpose:'comment', commentId}, images) : undefined);
  return result.id;
}

export async function removeComment(db: D1Database, actor: Principal, input: unknown) {
  fields(input, ['id']);
  const commentId = id(input.id);
  const row = await db.withSession('first-primary').prepare('SELECT pathname,owner,deleted_at FROM comments WHERE id=?')
    .bind(commentId).first<{pathname:string; owner:string; deleted_at:number|null}>();
  if (!row) return null;
  if (actor.owner !== row.owner && !(actor.ready && actor.isAdmin)) throw Error('FORBIDDEN');
  if (row.deleted_at !== null) return null;
  if (actor.expiresAt <= Date.now()) throw Error('UNAUTHENTICATED');
  const now = Date.now();
  // Repeat the immutable identity and visibility check in each conditional
  // write so two concurrent deletes can charge and decrement only once.
  const args = [commentId, row.owner, row.pathname];
  const live = 'id=? AND owner=? AND pathname=? AND deleted_at IS NULL';
  const sql = 'EXISTS (SELECT 1 FROM comments WHERE ' + live + ')';
  await db.batch([
    sessionGuard(db, actor),
    db.prepare(`INSERT INTO rate_limit_charges (name,owner,operation_id,ts)
      SELECT 'commentWrites',?,?,? WHERE ${sql}`).bind(actor.owner, 'comments.remove:' + commentId, now, ...args),
    initStats(db, row.pathname, now, {sql,args}),
    db.prepare(`UPDATE comment_stats SET comment_count=comment_count-1 WHERE pathname=? AND ${sql}`)
      .bind(row.pathname, ...args),
    db.prepare(`UPDATE comments SET deleted_at=?,body='',author_name='',author_image_url=NULL,
      image_ids='[]',like_count=0 WHERE ${live}`).bind(now, ...args),
    ...prepareCommentImageRetirement(db, commentId),
  ]);
  return null;
}

export async function syncAvatar(db: D1Database, actor: Principal, input: unknown) {
  fields(input, []);
  const url = picture(actor.imageUrl);
  if (!url) return {updated: 0};
  try {
    const [,, result] = await db.batch([
      sessionGuard(db, actor),
      prepareRateLimit(db, {name:'commentAvatarSync',owner:actor.owner,operationId:crypto.randomUUID()}),
      db.prepare(`UPDATE comments SET author_image_url=? WHERE author_image_url IS NOT ? AND id IN (
        SELECT id FROM comments WHERE owner=? AND deleted_at IS NULL
          ORDER BY created_at,creation_time,id LIMIT 100)`).bind(url, url, actor.owner),
    ]);
    return {updated: result.meta.changes};
  } catch (error) {
    if (error instanceof Error && error.message.includes('RATE_LIMITED')) return {updated:0};
    throw error;
  }
}

export async function setLike(db: D1Database, actor: Principal, action: string, input: unknown) {
  const comment = action === 'comments.setCommentLike';
  fields(input, ['pathname','liked','requestId',...(comment ? ['commentId'] : [])], comment ? [] : ['title']);
  const pathname = commentPath(input.pathname);
  const {owner} = actor;
  const {requestId, liked} = input;
  requestKey(requestId);
  valid(typeof liked === 'boolean');
  const target = comment ? id(input.commentId) : null;
  const articleTitle = title(input.title);
  const fingerprint = await digest([pathname, target, liked, articleTitle]);
  if (actor.expiresAt <= Date.now()) throw Error('UNAUTHENTICATED');
  const now = Date.now();
  const keys = [owner,action,requestId];
  const live = comment ? 'EXISTS (SELECT 1 FROM comments WHERE id=? AND pathname=? AND deleted_at IS NULL)' : '1';
  const liveArgs = target ? [target, pathname] : [];
  const table = comment ? 'comment_likes' : 'article_likes';
  const filter = (comment ? 'comment_id' : 'pathname') + '=? AND owner=?';
  const row = [target ?? pathname, owner];
  // No-op receipts protect against a late retry undoing a subsequent toggle.
  // Only a real transition can consume quota or change the materialized count.
  const sql = `${live} AND EXISTS (SELECT 1 FROM ${table} WHERE ${filter})=?`;
  const args = [...liveArgs,...row,Number(!liked)];
  const change = liked
    ? comment
      ? db.prepare(`INSERT INTO comment_likes(id,creation_time,comment_id,owner)
          SELECT ?,?,?,? WHERE ${sql}`).bind(crypto.randomUUID(), now, target, owner, ...args)
      : db.prepare(`INSERT INTO article_likes(id,creation_time,pathname,owner,title,created_at)
          SELECT ?,?,?,?,?,? WHERE ${sql}`).bind(crypto.randomUUID(), now, pathname, owner, articleTitle, now, ...args)
    : db.prepare(`DELETE FROM ${table} WHERE ${filter} AND ${live}`).bind(...row, ...liveArgs);
  const delta = liked ? 1 : -1;
  try {
    const [, receipt] = await db.batch([
      sessionGuard(db, actor),
      db.prepare(`INSERT INTO operation_receipts (owner,action,request_id,fingerprint,result_id,created_at)
        SELECT ?,?,?,?,?,? WHERE ${live}`).bind(...keys, fingerprint, crypto.randomUUID(), now, ...liveArgs),
      db.prepare(`INSERT INTO rate_limit_charges(name,owner,operation_id,ts)
        SELECT 'likes',?,?,? WHERE ${sql}`).bind(owner, action + ':' + requestId, now, ...args),
      ...(comment ? [] : [initStats(db, pathname, now, {sql,args})]),
      comment
        ? db.prepare(`UPDATE comments SET like_count=coalesce(like_count,0)+? WHERE id=? AND ${sql}`)
          .bind(delta, target, ...args)
        : db.prepare(`UPDATE comment_stats SET like_count=like_count+? WHERE pathname=? AND ${sql}`)
          .bind(delta, pathname, ...args),
      change,
    ]);
    if (!receipt.meta.changes) throw Error('NOT_FOUND');
    return liked;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('OPERATION_REPLAY')) throw error;
    const prior = await db.withSession('first-primary').prepare(`
      SELECT fingerprint, EXISTS (SELECT 1 FROM ${table} WHERE ${filter}) AS liked
      FROM operation_receipts WHERE owner=? AND action=? AND request_id=? AND ${live}`)
      .bind(...row, ...keys, ...liveArgs).first<{fingerprint:string; liked:number}>();
    if (!prior || prior.fingerprint !== fingerprint) throw Error('REQUEST_CONFLICT');
    return prior.liked === 1;
  }
}
