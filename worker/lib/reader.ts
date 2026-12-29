import type { Principal } from './identity';
import { readerPath, readerTitle } from './reader-path';

type Input = Record<string, unknown>;
type Position = [number, number, string];
type Row = { id: string; pathname: string; title: string; creation_time: number; updated_at: number };
type Mark = Row & { status: string };
type Annotation = Row & { type: string; quote: string; prefix: string; suffix: string; note: string | null };
type Result = { data: object; changed: boolean };
type Values = (string | number | null)[];
const pageLimit = 200;
const ordering = 'ORDER BY updated_at DESC, creation_time DESC, id DESC';
const markStatuses = ['later', 'skimmed', 'read', 'studied'];
const annotationTypes = ['highlight', 'note', 'underline'];
const annotationColumns = 'id,pathname,title,type,quote,prefix,suffix,note,updated_at,creation_time';

function valid(ok: unknown): asserts ok {
  if (!ok) throw Error('INVALID_INPUT');
}

function authenticated(user: Principal) {
  if (!user || typeof user.owner !== 'string' || !user.owner.trim()
    || !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now()) {
    throw Error('UNAUTHENTICATED');
  }
}

function fields(body: unknown, required: string[], optional: string[] = []): asserts body is Input {
  valid(body && typeof body === 'object' && !Array.isArray(body)
    && [null, Object.prototype].includes(Object.getPrototypeOf(body))
    && required.every(key => Object.hasOwn(body, key)));
  for (const key of Reflect.ownKeys(body)) {
    const property = Object.getOwnPropertyDescriptor(body, key);
    valid(typeof key === 'string' && (required.includes(key) || optional.includes(key))
      && property?.enumerable && 'value' in property && property.value !== undefined);
  }
}

async function digest(text: string) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
}

function annotationText(raw: unknown, kind: 'quote' | 'context' | 'note') {
  valid(typeof raw === 'string');
  const text = kind === 'context' ? raw : raw.trim();
  valid(text.length <= (kind === 'quote' ? 2000 : kind === 'note' ? 4000 : 80)
    && (kind !== 'quote' || text.length > 0)
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(text));
  return text;
}

function present({ id, pathname, title, type, quote, prefix, suffix, note, updated_at }: Annotation) {
  return { id, pathname, title, type, quote, prefix, suffix, note, updatedAt: updated_at };
}

async function getMark(db: D1Database, owner: string, pathname: string) {
  const row = await db.withSession('first-primary').prepare(
    'SELECT status FROM reading_marks WHERE owner=? AND pathname=?',
  ).bind(owner, pathname).first<{status: string}>();
  return { status: row?.status ?? null };
}

// Bind cursors to account, view and filter. SQL always checks owner separately.
async function encode(scope: Values, position: Position) {
  const tag = await digest(JSON.stringify([...scope, ...position]));
  return btoa(JSON.stringify([...position, tag])).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function decode(scope: Values, cursor: unknown): Promise<Position> {
  valid(typeof cursor === 'string' && /^[A-Za-z0-9_-]{1,560}$/.test(cursor));
  let parts: unknown;
  try {
    parts = JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/')));
  } catch {
    throw Error('INVALID_INPUT');
  }
  valid(Array.isArray(parts) && parts.length === 4);
  const [updated, created, id] = parts;
  valid(Number.isSafeInteger(updated) && Number.isFinite(created) && Math.abs(created) <= Number.MAX_SAFE_INTEGER
    && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id));
  const position: Position = [updated, created, id];
  valid(await encode(scope, position) === cursor);
  return position;
}

async function list(db: D1Database, user: Principal, action: string, body: unknown) {
  const marks = action === 'listReadingMarks';
  const field = marks ? 'status' : 'type';
  fields(body, ['limit'], ['cursor', field]);
  const { limit, cursor } = body;
  const filter = body[field];
  valid(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 50);
  valid(filter === undefined || (typeof filter === 'string' && (marks ? markStatuses : annotationTypes).includes(filter)));
  const scope = [user.owner, action, filter ?? null];
  const position = cursor == null ? [] : await decode(scope, cursor);
  const select = marks ? 'id,pathname,title,status,updated_at,creation_time FROM reading_marks'
    : annotationColumns + ' FROM text_annotations';
  const where = filter ? ' AND ' + field + '=?' : '';
  const boundary = position.length ? ' AND (updated_at,creation_time,id) < (?,?,?)' : '';
  authenticated(user);
  const { results } = await db.withSession('first-primary').prepare(
    `SELECT ${select} WHERE owner=?${where}${boundary} ${ordering} LIMIT ?`,
  ).bind(user.owner, ...(filter ? [filter] : []), ...position, limit + 1).all<Mark | Annotation>();
  const page = results.slice(0, limit);
  // Historical underlines count toward the old page boundary but are never
  // shown. A page containing only underlines can still have a next cursor.
  const items = page.filter(row => !('type' in row) || row.type !== 'underline')
    .map(row => 'type' in row ? present(row)
      : { pathname: row.pathname, title: row.title, status: row.status, updatedAt: row.updated_at });
  const last = page[limit - 1];
  const next = results.length > limit ? await encode(scope, [last.updated_at, last.creation_time, last.id]) : null;
  return { data: { items, cursor: next }, changed: false };
}

interface Mutation {
  action: string;
  requestId: string;
  pathname: string;
  args: Values;
  // Internal, parameterized SQL fragments. All decisions use the pre-write
  // state in a single D1 transaction, including the annotation match window.
  condition: string;
  bindings: Values;
  duplicateId?: { proposedId: string; sql: string; bindings: Values };
  mutate: (id: string, now: number) => D1PreparedStatement;
  result: (id: string) => object;
}

function requestId(body: Input) {
  valid(typeof body.requestId === 'string' && /^[A-Za-z0-9_-]{16,100}$/.test(body.requestId));
  return body.requestId;
}

function markMutation(db: D1Database, owner: string, action: string, body: unknown): Mutation {
  const set = action === 'setReadingMark';
  fields(body, set ? ['requestId', 'pathname', 'title', 'status'] : ['requestId', 'pathname']);
  const key = requestId(body);
  const pathname = readerPath(body.pathname);
  const base = { action, requestId: key, pathname };
  if (!set) {
    return {
      ...base, args: [pathname], result: () => ({ status: null }),
      condition: 'EXISTS (SELECT 1 FROM reading_marks WHERE owner=? AND pathname=?)',
      bindings: [owner, pathname],
      mutate: () => db.prepare('DELETE FROM reading_marks WHERE owner=? AND pathname=?').bind(owner, pathname),
    };
  }
  const { status } = body;
  valid(typeof status === 'string' && markStatuses.includes(status));
  const title = readerTitle(body.title);
  return {
    ...base, args: [pathname, title, status], result: () => ({ status }),
    condition: 'NOT EXISTS (SELECT 1 FROM reading_marks WHERE owner=? AND pathname=? AND title=? AND status=?)',
    bindings: [owner, pathname, title, status],
    mutate: (id, now) => db.prepare(`INSERT INTO reading_marks (id,creation_time,owner,pathname,title,status,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(owner,pathname) DO UPDATE SET
        title=excluded.title,status=excluded.status,updated_at=excluded.updated_at
      WHERE reading_marks.title<>excluded.title OR reading_marks.status<>excluded.status`)
      .bind(id, now, owner, pathname, title, status, now),
  };
}

function createMutation(db: D1Database, owner: string, body: unknown): Mutation {
  fields(body, ['requestId', 'pathname', 'title', 'type', 'quote', 'prefix', 'suffix'], ['note']);
  const key = requestId(body);
  const pathname = readerPath(body.pathname);
  const title = readerTitle(body.title);
  const { type } = body;
  valid(type === 'note' || type === 'highlight');
  const quote = annotationText(body.quote, 'quote');
  const prefix = annotationText(body.prefix, 'context');
  const suffix = annotationText(body.suffix, 'context');
  const note = body.note === undefined ? null : annotationText(body.note, 'note') || null;
  const args = [pathname, title, type, quote, prefix, suffix, note];
  const condition = `EXISTS (SELECT 1 FROM operation_receipts
    WHERE owner=? AND action='reader.createTextAnnotation' AND request_id=? AND result_id=?)`;
  const id = crypto.randomUUID();
  const bindings = [owner, key, id];
  return {
    action: 'createTextAnnotation', requestId: key, pathname, args, condition, bindings,
    // Record the actual matching ID for future retries, even if that row is
    // later removed. Prefix reused IDs to avoid matching a prior outbox UUID.
    duplicateId: {
      proposedId: id,
      sql: `SELECT 'existing:' || id FROM (
        SELECT id,type,quote,prefix,suffix,note,updated_at,creation_time FROM text_annotations
        WHERE owner=? AND pathname=? ${ordering} LIMIT ?
      ) WHERE type=? AND quote=? AND prefix=? AND suffix=?
        AND (type<>'note' OR coalesce(note,'')=?) ${ordering} LIMIT 1`,
      bindings: [owner, pathname, pageLimit, type, quote, prefix, suffix, note ?? ''],
    },
    mutate: (_, now) => db.prepare(`INSERT INTO text_annotations
      (id,creation_time,owner,pathname,title,type,quote,prefix,suffix,note,created_at,updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${condition}`)
      .bind(id, now, owner, ...args, now, now, ...bindings),
    result: stored => ({ id: stored.replace(/^existing:/, '') }),
  };
}

async function deleteMutation(db: D1Database, owner: string, body: unknown): Promise<Mutation> {
  fields(body, ['requestId', 'id']);
  const key = requestId(body);
  const { id } = body;
  valid(typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id));
  // Only obtain the pathname for the revision hash. Recheck owner, ID and
  // path in the batch, so a concurrent delete cannot charge a second time.
  const row = await db.withSession('first-primary').prepare(
    'SELECT pathname FROM text_annotations WHERE owner=? AND id=?',
  ).bind(owner, id).first<{pathname: string}>();
  const pathname = row?.pathname ?? '';
  const bindings = [owner, id, pathname];
  return {
    action: 'deleteTextAnnotation', requestId: key, pathname: row ? readerPath(pathname) : '', args: [id], bindings,
    condition: 'EXISTS (SELECT 1 FROM text_annotations WHERE owner=? AND id=? AND pathname=?)',
    mutate: () => db.prepare('DELETE FROM text_annotations WHERE owner=? AND id=? AND pathname=?').bind(...bindings),
    result: () => ({ deleted: true }),
  };
}

async function commit(db: D1Database, user: Principal, op: Mutation): Promise<Result> {
  const { owner } = user;
  const action = 'reader.' + op.action;
  const keys = [owner, action, op.requestId];
  const [fingerprint, revision] = await Promise.all([
    digest(JSON.stringify(op.args)), digest(op.pathname),
  ]);
  authenticated(user);
  const id = op.duplicateId?.proposedId ?? crypto.randomUUID();
  const now = Date.now();
  const duplicate = op.duplicateId;
  const resultExpr = duplicate ? `coalesce((${duplicate.sql}),?)` : '?';
  const deleting = op.action === 'deleteTextAnnotation';
  const receipt = db.prepare(`INSERT INTO operation_receipts (owner,action,request_id,fingerprint,result_id,created_at)
    SELECT ?,?,?,?,${resultExpr},? ${deleting ? 'WHERE ' + op.condition : ''} RETURNING result_id`)
    .bind(...keys, fingerprint, ...(duplicate?.bindings ?? []), id, now, ...(deleting ? op.bindings : []));
  try {
    const result = await db.batch<{result_id: string}>([
      receipt,
      db.prepare(`INSERT INTO rate_limit_charges (name,owner,operation_id,ts)
        SELECT 'readerWrites',?,?,? WHERE ${op.condition}`)
        .bind(owner, action + ':' + op.requestId, now, ...op.bindings),
      db.prepare(`INSERT INTO outbox
        (id,event_key,kind,resource_id,revision,not_before,created_at,updated_at,next_at)
        SELECT ?,?,'reader.changed',?,?,0,?,?,? WHERE ${op.condition}`)
        .bind(crypto.randomUUID(), 'reader:' + id, id, revision, now, now, now, ...op.bindings),
      op.mutate(id, now),
    ]);
    const stored = result[0].results[0];
    if (stored) return { data: op.result(stored.result_id), changed: result[3].meta.changes === 1 };
    // An absent or foreign delete target never creates a receipt. A successful
    // earlier request with the same ID and arguments may still be retried.
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error.message.includes('RATE_LIMITED')) throw Error('RATE_LIMITED');
    if (!error.message.includes('OPERATION_REPLAY')) throw error;
  }
  const saved = await db.withSession('first-primary').prepare(`
    SELECT fingerprint,result_id FROM operation_receipts WHERE owner=? AND action=? AND request_id=?`)
    .bind(...keys).first<{fingerprint: string; result_id: string}>();
  valid(saved);
  if (saved.fingerprint !== fingerprint) throw Error('REQUEST_CONFLICT');
  const data = op.action === 'setReadingMark' || op.action === 'clearReadingMark'
    ? await getMark(db, owner, op.pathname) : op.result(saved.result_id);
  return { data, changed: false };
}

export async function readerRequest(db: D1Database, user: Principal, action: string, body: unknown): Promise<Result> {
  authenticated(user);
  let result: Result;
  if (action === 'getReadingMark' || action === 'listPageTextAnnotations') {
    fields(body, ['pathname']);
    const pathname = readerPath(body.pathname);
    if (action === 'getReadingMark') {
      result = { data: await getMark(db, user.owner, pathname), changed: false };
    } else {
      const { results } = await db.withSession('first-primary').prepare(`SELECT ${annotationColumns}
        FROM text_annotations WHERE owner=? AND pathname=? ${ordering} LIMIT ?`)
        .bind(user.owner, pathname, pageLimit).all<Annotation>();
      const items = results.filter(row => row.type !== 'underline').reverse().map(present);
      result = { data: { items }, changed: false };
    }
  } else if (action === 'listReadingMarks' || action === 'listTextAnnotations') {
    result = await list(db, user, action, body);
  } else if (action === 'setReadingMark' || action === 'clearReadingMark') {
    result = await commit(db, user, markMutation(db, user.owner, action, body));
  } else if (action === 'createTextAnnotation') {
    result = await commit(db, user, createMutation(db, user.owner, body));
  } else if (action === 'deleteTextAnnotation') {
    result = await commit(db, user, await deleteMutation(db, user.owner, body));
  } else {
    throw Error('INVALID_INPUT');
  }
  authenticated(user);
  return result;
}
