import type { Principal } from './identity';
import { imageByteLimit, verifyImage } from './image-format';

type Target = { purpose: 'comment'; commentId: string }
  | { purpose: 'consultation'; threadId: string; messageId: string };
type Purpose = Target['purpose'];
type Image = {
  id: string; object_key: string; sha256: string; content_type: string; size: number; created_at: number;
};
type Values = (string | number)[];
const lifetime = 24 * 60 * 60 * 1000;
const privateHeaders = {
  'cache-control': 'private, no-store',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};

const validId = (id: string) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id);
const validPurpose = (purpose: Purpose) => purpose === 'comment' || purpose === 'consultation';
const validTarget = (target: Target) => target && (target.purpose === 'comment' ? validId(target.commentId) :
  target.purpose === 'consultation' && validId(target.messageId) && validId(target.threadId));
const active = (user: Principal) => user && typeof user.owner === 'string' && user.owner.trim() &&
  Number.isSafeInteger(user.expiresAt) && user.expiresAt > Date.now();
const author = (user: Principal) => user.ready === true && user.isAdmin === true ? 1 : 0;

export function attachmentUrl(purpose: Purpose, id: string) {
  if (!validPurpose(purpose) || !validId(id)) throw Error('INVALID_INPUT');
  return '/api/v1/attachments/' + purpose + '/' + id;
}

// Unrecognized source files, other components, and incomplete or discarded
// uploads never authorize a read, even if a comment_images row still exists.
const verified = `(
  (i.storage_id IS NULL AND i.object_key = 'uploads/' || i.id AND EXISTS (
    SELECT 1 FROM attachment_uploads u WHERE u.id=i.id AND u.state='ready'
      AND u.owner=i.owner AND u.purpose=i.purpose AND u.created_at=i.created_at
      AND u.object_key=i.object_key AND u.sha256=i.sha256 AND u.size=i.size AND u.content_type=i.content_type))
  OR (i.storage_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM attachment_sources s WHERE s.source_group='root' AND s.storage_id=i.storage_id
      AND s.kind IN ('image','shared') AND s.references_count>0 AND s.object_key=i.object_key AND s.sha256=i.sha256
      AND s.size=i.size AND (s.content_type IS NULL OR s.content_type=i.content_type)))
)`;
const pending = 'i.comment_id IS NULL AND i.thread_id IS NULL AND i.message_id IS NULL';
const columns = 'i.id,i.object_key,i.sha256,i.content_type,i.size,i.created_at';

// A closed consultation remains readable. Never use the uploader alone as
// evidence that a caller can read a bound attachment.
function linked(user: Principal, purpose: Purpose) {
  const comment = purpose === 'comment';
  const join = comment
    ? 'JOIN comments p ON p.id=i.comment_id AND p.owner=i.owner AND p.deleted_at IS NULL'
    : `JOIN consultation_messages p ON p.id=i.message_id AND p.thread_id=i.thread_id AND p.sender_identity=i.owner
       JOIN consultation_threads t ON t.id=p.thread_id AND (p.sender='author' OR t.owner=p.sender_identity)
         AND (t.owner=? OR ?=1)`;
  const args: Values = comment ? [] : [user.owner, author(user)];
  return {
    sql: `SELECT ${columns}, item.key AS position FROM comment_images i ${join}
      JOIN json_each(p.image_ids) item ON item.type='text' AND item.value=i.id
      WHERE i.purpose=? AND ${verified} AND
        (SELECT count(*) FROM json_each(p.image_ids) x WHERE x.value=i.id)=1`,
    args: [...args, purpose],
  };
}

export async function listAttachmentImages(db: D1Database, user: Principal, target: Target) {
  if (!active(user) || !validTarget(target)) return [];
  const { purpose } = target;
  const { sql, args } = linked(user, purpose);
  const query = target.purpose === 'comment' ? ' AND p.id=?' : ' AND p.id=? AND p.thread_id=?';
  const ids = target.purpose === 'comment' ? [target.commentId] : [target.messageId, target.threadId];
  const { results } = await db.withSession('first-primary').prepare(sql + query + ' ORDER BY position LIMIT 4')
    .bind(...args, ...ids).all<Image>();
  if (!active(user)) return [];
  return results.map(({ id, content_type, size }) => ({ id, url: attachmentUrl(purpose, id), contentType: content_type, size }));
}

async function accessible(db: D1Database, user: Principal, purpose: Purpose, id: string) {
  const { sql, args } = linked(user, purpose);
  const image = await db.withSession('first-primary').prepare(sql + ` AND i.id=?
    UNION ALL SELECT ${columns},NULL AS position FROM comment_images i
    WHERE i.id=? AND i.purpose=? AND i.owner=? AND ${pending} AND i.created_at>? AND ${verified}`)
    .bind(...args, id, id, purpose, user.owner, Date.now() - lifetime).first<Image & { position: number | null }>();
  if (!active(user) || (image && image.position === null && image.created_at + lifetime <= Date.now())) return null;
  return image;
}

// Buffer at most one image at a time. Never stream unverified bytes or forward
// provider metadata, signed URLs, ETags or diagnostic messages to the client.
async function verifiedBytes(bucket: R2Bucket, image: Image) {
  try {
    if (!Number.isInteger(image.size) || image.size < 1 || image.size > imageByteLimit) throw Error();
    const object = await bucket.get(image.object_key);
    if (!object) throw Error();
    const mime = object.httpMetadata?.contentType;
    if (object.size !== image.size || (mime !== undefined && mime !== image.content_type)) {
      await object.body.cancel();
      throw Error();
    }
    const bytes = await object.arrayBuffer();
    if (bytes.byteLength !== image.size || !verifyImage(new Uint8Array(bytes), image.content_type)) throw Error();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== image.sha256) throw Error();
    return bytes;
  } catch {
    throw Error('UNAVAILABLE');
  }
}

export async function readAttachment(db: D1Database, bucket: R2Bucket, user: Principal, purpose: Purpose, id: string) {
  const denied = () => new Response(null, { status: 404, headers: privateHeaders });
  if (!active(user) || !validId(id) || !validPurpose(purpose)) return denied();
  const image = await accessible(db, user, purpose, id);
  if (!image) return denied();
  const bytes = await verifiedBytes(bucket, image);
  // Resolve from the primary again after I/O in case a deletion, expiry,
  // or discard made the original authorization stale.
  const current = await accessible(db, user, purpose, id);
  if (!current || current.object_key !== image.object_key ||
      current.sha256 !== image.sha256 || current.content_type !== image.content_type ||
      current.size !== image.size) return denied();
  return new Response(bytes, { headers: {
    ...privateHeaders, 'content-type': image.content_type, 'content-length': String(image.size),
  } });
}

// SQLite evaluates 'now' at statement execution. A prepared batch may have
// waited behind another transaction since the preflight against R2.
const clock = "(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";

// Append the returned statements immediately AFTER the parent INSERT, with
// image_ids set to the same ordered IDs, in the same D1 batch. Authorization
// for the parent operation (including paid access) remains with its handler.
export async function prepareAttachmentBindings(db: D1Database, bucket: R2Bucket, user: Principal,
  target: Target, ids: readonly string[]): Promise<D1PreparedStatement[]> {
  if (!active(user)) throw Error('UNAUTHENTICATED');
  if (!validTarget(target) || !Array.isArray(ids) || ids.length > 4) throw Error('INVALID_INPUT');
  if (!ids.length) return [];
  const selected = Array.from(ids);
  if (!selected.every(validId) || new Set(selected).size !== selected.length) throw Error('INVALID_INPUT');
  const { purpose } = target;
  const { owner, expiresAt } = user;
  const ordered = JSON.stringify(selected);
  const comment = target.purpose === 'comment';
  const parent = comment
    ? 'SELECT 1 FROM comments WHERE id=? AND owner=? AND deleted_at IS NULL AND json(image_ids)=?'
    : `SELECT 1 FROM consultation_messages m JOIN consultation_threads t ON t.id=m.thread_id
       WHERE m.id=? AND m.thread_id=? AND m.sender_identity=? AND t.status<>'closed' AND json(m.image_ids)=?
         AND ((m.sender='member' AND t.owner=m.sender_identity) OR (m.sender='author' AND ?=1))`;
  const parentArgs: Values = comment ? [target.commentId, owner, ordered]
    : [target.messageId, target.threadId, owner, ordered, author(user)];
  const set = comment ? 'comment_id=?' : 'thread_id=?,message_id=?';
  const links = comment ? [target.commentId] : [target.threadId, target.messageId];
  const eligible = `i.owner=? AND i.purpose=? AND ${pending} AND ${verified}`;
  const { results } = await db.withSession('first-primary').prepare(`SELECT ${columns} FROM comment_images i
    WHERE ${eligible} AND i.created_at>? AND i.id IN (SELECT value FROM json_each(?))`)
    .bind(owner, purpose, Date.now() - lifetime, ordered).all<Image>();
  if (results.length !== selected.length) throw Error('INVALID_ATTACHMENT');
  for (const image of results) await verifiedBytes(bucket, image);
  if (!active(user)) throw Error('UNAUTHENTICATED');

  // A stale, discarded or already bound row must abort the entire write.
  // A failed condition attempts a NULL primary key on a STRICT table, which
  // rolls back even a parent INSERT earlier in this batch.
  const expected = results.map(() => '(?,?,?,?,?,?)').join(',');
  const values = results.flatMap(i => [i.id, i.object_key, i.sha256, i.content_type, i.size, i.created_at]);
  const guard = db.prepare(`INSERT INTO comment_images(id) SELECT NULL
    WHERE ?<=${clock} OR NOT EXISTS (${parent}) OR
      (SELECT count(*) FROM comment_images i WHERE ${eligible} AND i.created_at>${clock}-?
       AND (${columns}) IN (VALUES ${expected}))<>?`)
    .bind(expiresAt, ...parentArgs, owner, purpose, lifetime, ...values, results.length);
  const update = db.prepare(`UPDATE comment_images SET ${set} WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(...links, ordered);
  return [guard, update];
}

// Append after soft deletion and redaction in the same batch. This never
// deletes objects. The collector rechecks references before touching R2.
// Historical mappings and their original image rows remain as evidence.
export function prepareCommentImageRetirement(db: D1Database, commentId: string): D1PreparedStatement[] {
  if (!validId(commentId)) throw Error('INVALID_INPUT');
  const unused = `SELECT i.id FROM comment_images i
    JOIN comments p ON p.id=i.comment_id AND p.owner=i.owner
    JOIN attachment_uploads u ON u.id=i.id AND u.owner=i.owner AND u.purpose=i.purpose
      AND u.object_key=i.object_key AND u.sha256=i.sha256 AND u.content_type=i.content_type
      AND u.size=i.size AND u.created_at=i.created_at
    WHERE p.id=? AND p.deleted_at IS NOT NULL AND coalesce(json_array_length(p.image_ids),0)=0
      AND i.storage_id IS NULL AND i.purpose='comment' AND u.state=?
      AND NOT EXISTS (SELECT 1 FROM comments c JOIN json_each(c.image_ids) j WHERE j.value=i.id)
      AND NOT EXISTS (SELECT 1 FROM consultation_messages m JOIN json_each(m.image_ids) j WHERE j.value=i.id)`;
  return [
    db.prepare(`UPDATE attachment_uploads SET state='retired' WHERE id IN (${unused})`).bind(commentId, 'ready'),
    db.prepare(`DELETE FROM comment_images WHERE id IN (${unused})`).bind(commentId, 'retired'),
  ];
}
