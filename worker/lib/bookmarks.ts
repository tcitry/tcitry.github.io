import type { Principal } from './identity';
import { readerPath, readerTitle } from './reader-path';

type Action = 'get' | 'set' | 'list';
type Bookmark = { pathname: string; title: string; updated_at: number; creation_time: number; id: string };
type Position = [number, number, string];
const operation = 'bookmark.set';

function valid(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_INPUT');
}

function authenticated(user: Principal) {
  if (!user || typeof user.owner !== 'string' || !user.owner.trim()
    || !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now()) {
    throw Error('UNAUTHENTICATED');
  }
}

function fields(action: Action, body: unknown): asserts body is Record<string, unknown> {
  const required = action === 'list' ? ['limit'] : action === 'get' ? ['pathname']
    : action === 'set' ? ['pathname', 'title', 'bookmarked', 'requestId'] : null;
  valid(required && body && typeof body === 'object' && !Array.isArray(body)
    && [null, Object.prototype].includes(Object.getPrototypeOf(body))
    && required.every(key => Object.hasOwn(body, key)));
  for (const key of Reflect.ownKeys(body)) {
    const property = Object.getOwnPropertyDescriptor(body, key);
    valid(typeof key === 'string' && (required.includes(key) || (action === 'list' && key === 'cursor'))
      && property?.enumerable && 'value' in property && property.value !== undefined);
  }
}

async function digest(values: (string | number | boolean)[]) {
  const bytes = new TextEncoder().encode(JSON.stringify(values));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
}

// The checksum rejects a cursor accidentally reused across accounts. All
// authorization stays in the SQL owner predicate, independent of the cursor.
async function cursorFor(owner: string, position: Position) {
  const tag = await digest(['bookmarks', owner, ...position]);
  return btoa(JSON.stringify([...position, tag])).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function positionFor(owner: string, cursor: unknown): Promise<Position> {
  valid(typeof cursor === 'string' && /^[a-zA-Z0-9_-]{1,560}$/.test(cursor));
  let values: unknown;
  try {
    values = JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/')));
  } catch {
    throw Error('INVALID_INPUT');
  }
  valid(Array.isArray(values) && values.length === 4);
  const [updated, created, id] = values;
  valid(Number.isSafeInteger(updated) && Number.isFinite(created) && Math.abs(created) <= Number.MAX_SAFE_INTEGER
    && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id));
  const position: Position = [updated, created, id];
  valid(await cursorFor(owner, position) === cursor);
  return position;
}

async function list(db: D1Database, user: Principal, body: Record<string, unknown>) {
  const { limit, cursor } = body;
  valid(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 50);
  const position = cursor == null ? [] : await positionFor(user.owner, cursor);
  const boundary = position.length ? 'AND (updated_at, creation_time, id) < (?, ?, ?)' : '';
  authenticated(user);
  const { results } = await db.withSession('first-primary').prepare(`
    SELECT pathname, title, updated_at, creation_time, id FROM bookmarks
    WHERE owner=? ${boundary}
    ORDER BY updated_at DESC, creation_time DESC, id DESC LIMIT ?`)
    .bind(user.owner, ...position, limit + 1).all<Bookmark>();
  const items = results.slice(0, limit).map(row => ({
    pathname: row.pathname, title: row.title, updatedAt: row.updated_at,
  }));
  const last = results[limit - 1];
  const next = results.length > limit ? await cursorFor(user.owner, [last.updated_at, last.creation_time, last.id]) : null;
  return { data: { items, cursor: next }, changed: false };
}

async function set(db: D1Database, user: Principal, pathname: string, body: Record<string, unknown>) {
  const { bookmarked, requestId } = body;
  valid(typeof bookmarked === 'boolean' && typeof requestId === 'string' && /^[a-zA-Z0-9_-]{16,100}$/.test(requestId));
  const title = readerTitle(body.title);
  const fingerprint = await digest([pathname, title, bookmarked]);
  const { owner } = user;
  const resultId = crypto.randomUUID();
  const now = Date.now();
  authenticated(user);

  // Even a no-op needs a receipt: a late retry after a subsequent toggle
  // must not undo it. The unconditional commitOperation helper would charge
  // no-ops. Evaluate the same condition for quota and outbox before mutating
  // the row, inside one transaction. No read-before-write race or changes().
  const condition = 'WHERE EXISTS (SELECT 1 FROM bookmarks WHERE owner=? AND pathname=?) = ?';
  const before = [owner, pathname, Number(!bookmarked)];
  const mutation = bookmarked
    ? db.prepare(`INSERT INTO bookmarks (id,creation_time,owner,pathname,title,updated_at)
        SELECT ?,?,?,?,?,? ${condition}`).bind(crypto.randomUUID(), now, owner, pathname, title, now, ...before)
    : db.prepare('DELETE FROM bookmarks WHERE owner=? AND pathname=?').bind(owner, pathname);
  try {
    const results = await db.batch([
      db.prepare(`INSERT INTO operation_receipts (owner,action,request_id,fingerprint,result_id,created_at)
        VALUES (?,?,?,?,?,?)`).bind(owner, operation, requestId, fingerprint, resultId, now),
      db.prepare(`INSERT INTO rate_limit_charges (name,owner,operation_id,ts)
        SELECT 'readerWrites',?,?,? ${condition}`).bind(owner, operation + ':' + requestId, now, ...before),
      db.prepare(`INSERT INTO outbox
        (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at)
        SELECT ?,?,'bookmark.changed',?,'1',0,?,?,? ${condition}`)
        .bind(crypto.randomUUID(), 'bookmark:' + resultId, resultId, now, now, now, ...before),
      mutation,
    ]);
    return { data: { bookmarked }, changed: results[3].meta.changes === 1 };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error.message.includes('RATE_LIMITED')) throw Error('RATE_LIMITED');
    if (!error.message.includes('OPERATION_REPLAY')) throw error;
    // Read the current state, not the old request's target. Never recreate
    // the bookmark after a later deletion or expose another account's receipt.
    const replay = await db.withSession('first-primary').prepare(`
      SELECT fingerprint, EXISTS (SELECT 1 FROM bookmarks WHERE owner=? AND pathname=?) AS present
      FROM operation_receipts WHERE owner=? AND action=? AND request_id=?`)
      .bind(owner, pathname, owner, operation, requestId).first<{ fingerprint: string; present: number }>();
    if (!replay || replay.fingerprint !== fingerprint) throw Error('REQUEST_CONFLICT');
    return { data: { bookmarked: replay.present === 1 }, changed: false };
  }
}

export async function bookmarkRequest(db: D1Database, user: Principal, action: Action, body: unknown):
  Promise<{ data: object; changed: boolean }> {
  authenticated(user);
  fields(action, body);
  let result;
  if (action === 'list') {
    result = await list(db, user, body);
  } else {
    const pathname = readerPath(body.pathname);
    if (action === 'set') {
      result = await set(db, user, pathname, body);
    } else {
      const row = await db.withSession('first-primary').prepare(
        'SELECT 1 FROM bookmarks WHERE owner=? AND pathname=?',
      ).bind(user.owner, pathname).first();
      result = { data: { bookmarked: row !== null }, changed: false };
    }
  }
  authenticated(user);
  return result;
}
