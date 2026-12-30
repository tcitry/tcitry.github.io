import { listAttachmentImages, prepareAttachmentBindings } from './attachment-access';
import { membership, type Principal } from './identity';
import { notificationQuery, notificationView, type NotificationRow } from './notifications';
import { prepareRateLimit } from './rate-limits';
import { fields, socialPage, valid } from './social-page';
import { commitOperation } from './write-batch';

type Thread = {
  id: string; owner: string; title: string; status: 'waiting' | 'replied' | 'closed';
  created_at: number; updated_at: number; creation_time: number;
};
type Message = {
  id: string; sender: 'member' | 'author'; content: string; created_at: number;
  creation_time: number; image_ids: string | null;
};
type PriorMessage = Message & { thread_id: string; title: string; first_request: string; owner: string };
type Context = { env: Env; user: Principal; author: string | undefined };
const clock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";

function active(user: Principal) {
  if (!user || typeof user.owner !== 'string' || !user.owner.trim() ||
      !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now()) throw Error('UNAUTHENTICATED');
}

function id(value: unknown): string {
  valid(typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value));
  return value;
}

function text(value: unknown, max: number, empty = false) {
  valid(typeof value === 'string');
  const clean = value.trim();
  valid((clean || empty) && clean.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(clean));
  return clean;
}

function threadView(row: Thread) {
  return { _id:row.id, title:row.title, status:row.status, createdAt:row.created_at, updatedAt:row.updated_at };
}

async function accessible({ env, user }: Context, threadId: string) {
  const row = await env.DB.withSession('first-primary').prepare(`SELECT id,owner,title,status,created_at,updated_at,creation_time
    FROM consultation_threads WHERE id=? AND (owner=? OR ?=1)`)
    .bind(threadId, user.owner, Number(user.isAdmin)).first<Thread>();
  active(user);
  if (!row) throw Error('NOT_FOUND');
  return row;
}

async function listThreads({ env, user }: Context, action: string, options: unknown) {
  const inbox = action === 'consultations.listInbox';
  if (inbox && !user.isAdmin) throw Error('FORBIDDEN');
  const { limit, position, finish } = await socialPage(options, [user.owner,action]);
  const boundary = position.length ? 'AND (updated_at,creation_time,id)<(?,?,?)' : '';
  const { results } = await env.DB.withSession('first-primary').prepare(`
    SELECT id,title,status,created_at,updated_at,creation_time FROM consultation_threads
    WHERE ${inbox ? '1' : 'owner=?'} ${boundary}
    ORDER BY updated_at DESC,creation_time DESC,id DESC LIMIT ?`)
    .bind(...(inbox ? [] : [user.owner]), ...position, limit + 1).all<Thread>();
  const last = results[limit - 1];
  return finish(results.slice(0, limit).map(threadView),
    results.length > limit ? [last.updated_at, last.creation_time, last.id] : null);
}

async function listMessages(ctx: Context, threadId: string, options: unknown) {
  const { env, user } = ctx;
  await accessible(ctx, threadId);
  const { limit, position, finish } = await socialPage(options, [user.owner,'consultations.listMessages',threadId]);
  const boundary = position.length ? 'AND (created_at,creation_time,id)<(?,?,?)' : '';
  const { results } = await env.DB.withSession('first-primary').prepare(`
    SELECT id,sender,content,created_at,creation_time,image_ids FROM consultation_messages m
    WHERE thread_id=? AND EXISTS (SELECT 1 FROM consultation_threads t
      WHERE t.id=m.thread_id AND (t.owner=? OR ?=1) AND (m.sender='author' OR t.owner=m.sender_identity))
      ${boundary} ORDER BY created_at DESC,creation_time DESC,id DESC LIMIT ?`)
    .bind(threadId, user.owner, Number(user.isAdmin), ...position, limit + 1).all<Message>();
  const page = await Promise.all(results.slice(0, limit).map(async row => ({
    _id:row.id, sender:row.sender, content:row.content, createdAt:row.created_at,
    images: row.image_ids && row.image_ids !== '[]'
      ? await listAttachmentImages(env.DB, user, { purpose:'consultation', threadId, messageId:row.id }) : [],
  })));
  const last = results[limit - 1];
  return finish(page, results.length > limit ? [last.created_at, last.creation_time, last.id] : null);
}

// The operation ledger is empty immediately after restoring a snapshot. Match
// the original sender's accepted request before checking Pro or a later close.
async function previous({ env, user }: Context, requestId: string) {
  const row = await env.DB.withSession('first-primary').prepare(`
    SELECT m.id,m.thread_id,m.sender,m.content,m.image_ids,t.title,t.owner,t.request_id AS first_request
    FROM consultation_messages m JOIN consultation_threads t ON t.id=m.thread_id
    WHERE m.sender_identity=? AND m.request_id=? AND (t.owner=? OR ?=1)`)
    .bind(user.owner, requestId, user.owner, Number(user.isAdmin)).first<PriorMessage>();
  active(user);
  return row;
}

// A competing close or expired session must roll back the whole transaction,
// including the operation receipt and quota. The STRICT primary key cannot be
// null. This statement inserts nothing in a valid transaction.
function openGuard(db: D1Database, user: Principal, thread: Thread) {
  return db.prepare(`INSERT INTO consultation_messages(id) SELECT NULL
    WHERE ?<=${clock} OR NOT EXISTS (
      SELECT 1 FROM consultation_threads WHERE id=? AND owner=? AND status<>'closed'
    )`).bind(user.expiresAt, thread.id, thread.owner);
}

async function close(ctx: Context, threadId: string) {
  const { env:{ DB: db }, user } = ctx;
  const thread = await accessible(ctx, threadId);
  if (thread.status === 'closed') return null;
  const now = Date.now();
  try {
    await db.batch([
      openGuard(db, user, thread),
      prepareRateLimit(db, { name:'consultationWrites', owner:user.owner, operationId:'close:' + threadId, now }),
      db.prepare("UPDATE consultation_threads SET status='closed', updated_at=max(?,updated_at+1) WHERE id=?")
        .bind(now, threadId),
    ]);
  } catch (error) {
    if ((await accessible(ctx, threadId)).status !== 'closed') throw error;
  }
  return null;
}

function notify(db: D1Database, author: string, messageId: string) {
  // Both recipients and timestamps come from the actual message and thread,
  // including when a paying author uses the member composer.
  return db.prepare(`INSERT INTO notifications(id,creation_time,recipient,kind,created_at,thread_id,message_id)
    SELECT ?,m.creation_time,CASE WHEN m.sender='author' THEN t.owner ELSE ? END,
      CASE WHEN m.sender='author' THEN 'consultation_reply' ELSE 'consultation_message' END,
      m.created_at,t.id,m.id
    FROM consultation_messages m JOIN consultation_threads t ON t.id=m.thread_id
    WHERE m.id=? AND ((m.sender='author' AND m.sender_identity=? AND m.sender_identity<>t.owner)
      OR (m.sender='member' AND m.sender_identity=t.owner AND m.sender_identity<>?))`)
    .bind(crypto.randomUUID(), author, messageId, author, author);
}

async function write(ctx: Context, action: string, input: unknown) {
  const { env, user, author } = ctx;
  const start = action === 'consultations.start';
  const sender = action === 'consultations.reply' ? 'author' : 'member';
  fields(input, [start ? 'title' : 'threadId','content','requestId'], ['imageIds']);
  const thread = start ? null : await accessible(ctx, id(input.threadId));
  if (sender === 'author' && !user.isAdmin) throw Error('FORBIDDEN');
  if (thread && sender === 'member' && thread.owner !== user.owner) throw Error('NOT_FOUND');
  const { requestId, imageIds = [] } = input;
  valid(typeof requestId === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(requestId));
  valid(Array.isArray(imageIds) && imageIds.length <= 4 && new Set(imageIds).size === imageIds.length);
  const images = Array.from(imageIds, id);
  const content = text(input.content, 10_000, images.length > 0);
  const title = start ? text(input.title, 160) : null;
  const prior = await previous(ctx, requestId);
  if (prior) {
    const initial = prior.sender === 'member' && prior.owner === user.owner && prior.first_request === requestId;
    if (prior.sender !== sender || prior.content !== content || initial !== start ||
        (start ? prior.title !== title : prior.thread_id !== thread?.id) ||
        JSON.stringify(JSON.parse(prior.image_ids ?? '[]')) !== JSON.stringify(images)) {
      throw Error('REQUEST_CONFLICT');
    }
    return start ? prior.thread_id : prior.id;
  }
  if (thread?.status === 'closed') throw Error('THREAD_CLOSED');
  if (!author) throw Error('CONSULTATION_UNAVAILABLE');
  if (sender === 'member' && !membership(user, env).isPro) throw Error('PRO_REQUIRED');

  const db = env.DB;
  const firstMessage = crypto.randomUUID();
  const target = (result: string) => ({
    purpose:'consultation' as const, threadId:thread?.id ?? result, messageId:thread ? result : firstMessage,
  });
  // Use a single receipt namespace per sender, just like the unique key on
  // historical messages. Cross-action collisions cannot commit concurrently.
  try {
    const saved = await commitOperation(db, user, {
      action:'consultation.message', requestId, limiter:'consultationWrites',
      args:[action, sender, thread?.id ?? null, title, content, ...images],
    }, (result, now) => {
      const { threadId, messageId } = target(result);
      // Compute the new time from the locked thread, never the preflight copy.
      // Concurrent devices may share a millisecond or arrive in reverse order.
      const statements = thread ? [
        openGuard(db, user, thread),
        db.prepare('UPDATE consultation_threads SET status=?,updated_at=max(?,updated_at+1) WHERE id=?')
          .bind(sender === 'author' ? 'replied' : 'waiting', now, threadId),
      ] : [
        db.prepare(`INSERT INTO consultation_threads(id,creation_time,owner,title,status,created_at,updated_at,request_id)
          VALUES(?,?,?,?,'waiting',?,?,?)`).bind(threadId, now, user.owner, title, now, now, requestId),
      ];
      statements.push(
        db.prepare(`INSERT INTO consultation_messages(id,creation_time,thread_id,sender,content,created_at,request_id,sender_identity,image_ids)
          SELECT ?,updated_at,CASE WHEN ?>${clock} THEN id END,?,?,updated_at,?,?,?
          FROM consultation_threads WHERE id=?`)
          .bind(messageId, user.expiresAt, sender, content, requestId, user.owner, JSON.stringify(images), threadId),
        notify(db, author, messageId),
      );
      return { statements, events:[] };
    }, result => prepareAttachmentBindings(db, env.ATTACHMENTS, user, target(result), images));
    return saved.id;
  } catch (error) {
    active(user);
    if (error instanceof Error && error.message.includes('UNIQUE constraint failed: consultation_')) {
      throw Error('REQUEST_CONFLICT');
    }
    if (thread && (await accessible(ctx, thread.id)).status === 'closed') throw Error('THREAD_CLOSED');
    throw error;
  }
}

async function dispatch(ctx: Context, action: string, input: unknown) {
  const { user, env:{ DB: db } } = ctx;
  switch (action) {
    case 'consultations.listInbox':
    case 'consultations.listThreads':
      fields(input, ['paginationOpts']);
      return listThreads(ctx, action, input.paginationOpts);
    case 'consultations.getThread':
      fields(input, ['threadId']);
      return threadView(await accessible(ctx, id(input.threadId)));
    case 'consultations.listMessages':
      fields(input, ['threadId','paginationOpts']);
      return listMessages(ctx, id(input.threadId), input.paginationOpts);
    case 'consultations.start':
    case 'consultations.send':
    case 'consultations.reply':
      return write(ctx, action, input);
    case 'consultations.close':
      fields(input, ['threadId']);
      return close(ctx, id(input.threadId));
    case 'notifications.list': {
      fields(input, ['paginationOpts']);
      const { limit, position, finish } = await socialPage(input.paginationOpts, [user.owner,action]);
      const { results } = await db.withSession('first-primary').prepare(notificationQuery('list', position.length > 0))
        .bind(user.owner, Number(user.isAdmin), ...position, limit + 1).all<NotificationRow>();
      const last = results[limit - 1];
      return finish(results.slice(0, limit).map(notificationView),
        results.length > limit ? [last.created_at, last.creation_time, last.id] : null);
    }
    case 'notifications.unreadCount':
    case 'notifications.hasUnread': {
      fields(input, []);
      const row = await db.withSession('first-primary').prepare(notificationQuery('unread'))
        .bind(user.owner, Number(user.isAdmin)).first<{ count:number }>();
      if (!row) throw Error('UNAVAILABLE');
      return action === 'notifications.hasUnread' ? row.count > 0 : row.count;
    }
    case 'notifications.markRead': {
      fields(input, ['id']);
      const key = id(input.id);
      const result = await db.prepare(`UPDATE notifications SET read_at=?
        WHERE id=? AND recipient=? AND read_at IS NULL AND ?>${clock}`)
        .bind(Date.now(), key, user.owner, user.expiresAt).run();
      if (!result.meta.changes) {
        const current = await db.withSession('first-primary').prepare(
          'SELECT read_at FROM notifications WHERE id=? AND recipient=?')
          .bind(key, user.owner).first<{ read_at:number | null }>();
        if (!current) throw Error('NOT_FOUND');
        // The primary may have evaluated the write after JWT expiry, even
        // while the request's Worker clock still shows an active session.
        if (current.read_at === null) throw Error('UNAUTHENTICATED');
      }
      return null;
    }
    default: throw Error('INVALID_INPUT');
  }
}

export async function consultationRequest(env: Env, principal: Principal, action: string, input: unknown) {
  active(principal);
  const author = principal.ready
    ? (env as Env & { CONSULTATION_ADMIN_TOKEN_IDENTIFIER?:string }).CONSULTATION_ADMIN_TOKEN_IDENTIFIER?.trim()
    : undefined;
  const user = { ...principal, isAdmin:principal.isAdmin && author === principal.owner };
  try {
    const result = await dispatch({ env, user, author }, action, input);
    active(user);
    return result;
  } catch (error) {
    if (error instanceof Error && error.message.includes('RATE_LIMITED')) throw Error('RATE_LIMITED');
    throw error;
  }
}
