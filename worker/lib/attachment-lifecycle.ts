import type { Principal } from './identity';
import { imageByteLimit, imageTypes, verifyImage } from './image-format';
import { prepareRateLimit } from './rate-limits';

type Purpose = 'comment' | 'consultation';
type Upload = {
  id: string; owner: string; purpose: Purpose; object_key: string; sha256: string;
  size: number; content_type: string; created_at: number; state: string;
};
const lifetime = 86_400_000;
const unbound = 'comment_id IS NULL AND thread_id IS NULL AND message_id IS NULL';
const noReferences = (id: string) => `
  NOT EXISTS (SELECT 1 FROM comments c JOIN json_each(c.image_ids) j WHERE j.value=${id})
  AND NOT EXISTS (SELECT 1 FROM consultation_messages m JOIN json_each(m.image_ids) j WHERE j.value=${id})`;
const unused = `${noReferences('u.id')}
  AND NOT EXISTS (SELECT 1 FROM comment_images i WHERE i.id=u.id OR i.object_key=u.object_key)
  AND NOT EXISTS (SELECT 1 FROM attachment_sources s WHERE s.object_key=u.object_key)`;
const active = (user: Principal) => {
  if (!user.owner || !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now()) throw Error('UNAUTHENTICATED');
};
async function digest(bytes: Uint8Array) {
  const raw = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(raw), b => b.toString(16).padStart(2, '0')).join('');
}

async function payload(request: Request, type: string) {
  const declared = request.headers.get('content-length');
  if (declared !== null && !/^\d+$/.test(declared)) throw Error('INVALID_INPUT');
  if (Number(declared) > imageByteLimit) throw Error('FILE_TOO_LARGE');
  if (!imageTypes.includes(type) || !request.body || request.headers.has('content-encoding')) throw Error('INVALID_FILE');
  const stream = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      length += value.length;
      if (length > imageByteLimit) {
        await stream.cancel().catch(() => {});
        throw Error('FILE_TOO_LARGE');
      }
      if (value.length) chunks.push(value);
    }
  } finally { stream.releaseLock(); }
  if (declared !== null && length !== Number(declared)) throw Error('INVALID_FILE');
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
  if (!verifyImage(bytes, type)) throw Error('INVALID_FILE');
  return bytes;
}

async function verifyCopy(bucket: R2Bucket, row: Upload) {
  const object = await bucket.get(row.object_key);
  if (!object) return false;
  if (object.size !== row.size || object.httpMetadata?.contentType !== row.content_type) {
    await object.body.cancel();
    throw Error('OBJECT_MISMATCH');
  }
  const data = new Uint8Array(await object.arrayBuffer());
  if (data.length !== row.size || await digest(data) !== row.sha256) throw Error('OBJECT_MISMATCH');
  return true;
}

// Only preclaimed, immutable, unreferenced new object keys can be removed.
// A failed R2 delete or a lost D1 acknowledgement leaves a resumable claim.
async function finishRemoval(db: D1Database, bucket: R2Bucket, id: string, mode: 'claim' | 'late' | 'recheck' = 'claim') {
  const check = () => db.withSession('first-primary').prepare(`SELECT u.* FROM attachment_uploads u
    WHERE u.id=? AND (u.state IN ('purging','aborting') OR (?=1 AND u.state IN ('aborted','removed')))
    AND ${unused}`).bind(id, Number(mode !== 'claim')).first<Upload>();
  const row = await check();
  if (!row || row.object_key !== 'uploads/' + id) return false;
  if (await verifyCopy(bucket, row)) {
    const latest = await check();
    if (!latest || latest.object_key !== row.object_key || latest.sha256 !== row.sha256 || latest.state !== row.state) return false;
    await bucket.delete(row.object_key);
  }
  const terminal = row.state === 'aborted' || row.state === 'removed';
  const next = terminal ? row.state : row.state === 'purging' ? 'removed' : 'aborted';
  // Reconcile once after the upload window, even if a delayed put lost its
  // own acknowledgement and its caller could not register the retry.
  const result = await db.prepare(`UPDATE attachment_uploads AS u SET state=?,cleanup_at=?
    WHERE id=? AND state=? AND ${unused}`)
    .bind(next, terminal && mode === 'recheck' ? null : Date.now() + lifetime, id, row.state).run();
  return result.meta.changes === 1;
}

export async function uploadAttachment(db: D1Database, bucket: R2Bucket, user: Principal,
  purpose: Purpose, request: Request) {
  active(user);
  const requestId = request.headers.get('x-request-id');
  if (!requestId || !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)) throw Error('INVALID_INPUT');
  const type = request.headers.get('content-type')?.trim().toLowerCase() ?? '';
  const bytes = await payload(request, type);
  const sha256 = await digest(bytes);
  const find = () => db.withSession('first-primary').prepare(
    "SELECT * FROM attachment_uploads WHERE owner=? AND request_id=? AND state<>'aborted'")
    .bind(user.owner, requestId).first<Upload>();
  let row = await find();
  if (!row) {
    active(user);
    const id = crypto.randomUUID();
    const now = Date.now();
    try {
      await db.batch([
        db.prepare(`INSERT INTO attachment_uploads
          (id,owner,purpose,request_id,object_key,sha256,size,content_type,created_at,state)
          VALUES(?,?,?,?,?,?,?,?,?,'staging')`)
          .bind(id, user.owner, purpose, requestId, 'uploads/' + id, sha256, bytes.length, type, now),
        prepareRateLimit(db, { name: 'commentUploads', owner: user.owner, operationId: 'upload:' + id, now }),
      ]);
    } catch (error) {
      if (error instanceof Error && error.message.includes('RATE_LIMITED')) throw Error('RATE_LIMITED');
      // A concurrent request may have won, or the response may have been lost.
    }
    row = await find();
    if (!row) throw Error('UNAVAILABLE');
  }
  if (row.purpose !== purpose || row.sha256 !== sha256 || row.content_type !== type || row.size !== bytes.length ||
      row.object_key !== 'uploads/' + row.id || row.created_at + lifetime <= Date.now() ||
      !['staging', 'ready'].includes(row.state)) throw Error('REQUEST_CONFLICT');
  const { id } = row;
  const ready = () => db.withSession('first-primary').prepare(`SELECT i.id FROM comment_images i
    JOIN attachment_uploads u ON i.id=u.id AND i.owner=u.owner AND i.purpose=u.purpose AND i.object_key=u.object_key
    AND i.sha256=u.sha256 AND i.size=u.size AND i.content_type=u.content_type AND i.created_at=u.created_at
    WHERE u.id=? AND u.owner=? AND u.state='ready' AND i.storage_id IS NULL`).bind(id, user.owner).first();
  active(user);
  if (row.state === 'ready') {
    if (!await verifyCopy(bucket, row) || !await ready()) throw Error('UNAVAILABLE');
  } else {
    // Restore an interrupted upload by verifying an existing object, never
    // overwriting it. A digest mismatch is preserved for investigation.
    const written = await bucket.put(row.object_key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' }, sha256,
      httpMetadata: { contentType: type, cacheControl: 'private, no-store' },
    });
    if (!await verifyCopy(bucket, row)) throw Error('UNAVAILABLE');
    try {
      active(user);
      await db.batch([
        db.prepare(`INSERT INTO comment_images
          (id,creation_time,owner,object_key,sha256,size,content_type,purpose,created_at)
          SELECT id,created_at,owner,object_key,sha256,size,content_type,purpose,created_at FROM attachment_uploads
          WHERE id=? AND state='staging' AND created_at>? AND sha256=? AND owner=?`)
          .bind(id, Date.now() - lifetime, sha256, user.owner),
        db.prepare(`UPDATE attachment_uploads SET state='ready' WHERE id=? AND state='staging'
          AND EXISTS (SELECT 1 FROM comment_images WHERE id=? AND object_key=? AND sha256=?)`)
          .bind(id, id, row.object_key, sha256),
      ]);
      if (!await ready()) throw Error('UNAVAILABLE');
    } catch (error) {
      // A timeout does not imply rollback. Claim compensation only when D1
      // still owns an unpublished attempt and no one can bind it.
      const claim = await db.prepare(`UPDATE attachment_uploads AS u SET state='aborting'
        WHERE u.id=? AND u.state='staging' AND ${unused}`).bind(id).run();
      if (claim.meta.changes === 1) {
        await finishRemoval(db, bucket, id);
        throw error;
      }
      if (!await ready()) {
        // A concurrent retry can finish compensating while this put is in
        // flight. Record a retry without reclaiming the old request ID.
        if (written) {
          await db.prepare(`UPDATE attachment_uploads SET cleanup_at=0
            WHERE id=? AND state IN ('aborted','removed')`).bind(id).run();
          await finishRemoval(db, bucket, id, 'late');
        }
        throw error;
      }
    }
  }
  active(user);
  return { imageId: id };
}

// Invalidate before touching bytes. Imported files are kept in the source
// ledger and the encrypted archive even when an old pending draft is dropped.
export async function discardAttachment(db: D1Database, user: Principal, purpose: Purpose, id: string) {
  active(user);
  const [retired, removed] = await db.batch([
    db.prepare(`UPDATE attachment_uploads AS u SET state='retired'
      WHERE u.id=? AND u.owner=? AND u.purpose=? AND state='ready' AND ${noReferences('u.id')}
      AND EXISTS (SELECT 1 FROM comment_images i WHERE i.id=u.id AND i.owner=u.owner AND i.purpose=u.purpose
        AND i.object_key=u.object_key AND i.storage_id IS NULL AND ${unbound})`).bind(id, user.owner, purpose),
    db.prepare(`DELETE FROM comment_images WHERE id=? AND owner=? AND purpose=? AND ${unbound}
      AND ${noReferences('comment_images.id')} AND (storage_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM attachment_uploads u WHERE u.id=comment_images.id AND state='retired'))`).bind(id, user.owner, purpose),
  ]);
  if (!retired.meta.changes && !removed.meta.changes) {
    const prior = await db.withSession('first-primary').prepare(`SELECT 1 FROM attachment_uploads
      WHERE id=? AND owner=? AND purpose=? AND state IN ('retired','purging','removed')`)
      .bind(id, user.owner, purpose).first();
    if (!prior) throw Error('NOT_FOUND');
  }
  return { discarded: true };
}

// Intentionally NOT scheduled during migration. The only current caller is a
// maintenance test. No public request can choose the phase, clock or bucket.
export async function collectAttachments(db: D1Database, bucket: R2Bucket,
  phase: 'migration' | 'rehearsal' | 'maintenance') {
  if (phase !== 'maintenance') return 0;
  const cutoff = Date.now() - lifetime;
  const { results } = await db.withSession('first-primary').prepare(`SELECT u.* FROM attachment_uploads u
    WHERE (u.state IN ('retired','purging','aborting') OR
      (u.state IN ('removed','aborted') AND u.cleanup_at<=?) OR
      (u.state IN ('ready','staging') AND u.created_at<=?)) AND ${noReferences('u.id')}
    AND (u.state<>'ready' OR EXISTS (SELECT 1 FROM comment_images i WHERE i.id=u.id
      AND i.owner=u.owner AND i.object_key=u.object_key AND i.storage_id IS NULL AND ${unbound}))
    ORDER BY coalesce(u.cleanup_at,0),u.created_at,u.id LIMIT 25`).bind(Date.now(), cutoff).all<Upload>();
  let count = 0, failures = 0;
  for (const row of results) {
    const { id } = row;
    try {
      // A previously verified upload must still exist before its first
      // cleanup claim. Preserve its image row on unexplained loss.
      if ((row.state === 'ready' || row.state === 'retired') && !await verifyCopy(bucket, row)) {
        throw Error('OBJECT_MISSING');
      }
      await db.batch([
        db.prepare(`UPDATE attachment_uploads AS u SET state='purging'
          WHERE u.id=? AND u.state=? AND ${noReferences('u.id')}
          AND (u.state='retired' OR (u.created_at<=? AND u.state IN ('ready','staging')))
          AND NOT EXISTS (SELECT 1 FROM comment_images i WHERE (i.id=u.id OR i.object_key=u.object_key)
            AND NOT (i.id=u.id AND i.object_key=u.object_key AND i.storage_id IS NULL AND
              i.owner=u.owner AND i.purpose=u.purpose AND i.sha256=u.sha256 AND i.size=u.size
              AND i.content_type=u.content_type AND i.created_at=u.created_at AND ${unbound}))`).bind(id, row.state, cutoff),
        db.prepare(`DELETE FROM comment_images WHERE id=? AND storage_id IS NULL AND ${unbound}
          AND ${noReferences('comment_images.id')} AND EXISTS (SELECT 1 FROM attachment_uploads u
            WHERE u.id=comment_images.id AND u.state='purging' AND u.object_key=comment_images.object_key)`).bind(id),
      ]);
      const recheck = row.state === 'aborted' || row.state === 'removed';
      if (await finishRemoval(db, bucket, id, recheck ? 'recheck' : 'claim')) count++;
      else throw Error('CLAIM_CHANGED');
    } catch {
      // Rotate permanently damaged objects behind untouched candidates.
      await db.prepare('UPDATE attachment_uploads SET cleanup_at=? WHERE id=?')
        .bind(Date.now(), id).run();
      failures++;
    }
  }
  if (failures) throw Error('ATTACHMENT_CLEANUP_INCOMPLETE');
  return count;
}
