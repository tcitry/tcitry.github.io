import { createHash } from 'node:crypto';

const chunkBytes = 48 * 1024;
const pageSize = 16;
const tables = {
  snapshot_batches: `CREATE TABLE snapshot_batches (
    batch TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version = 1),
    source_hash TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    entry_count INTEGER NOT NULL CHECK (entry_count >= 0),
    byte_count INTEGER NOT NULL CHECK (byte_count >= 0),
    sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1))
  ) STRICT`,
  snapshot_chunks: `CREATE TABLE snapshot_chunks (
    batch TEXT NOT NULL REFERENCES snapshot_batches(batch),
    seq INTEGER NOT NULL CHECK (seq >= 0),
    entry_key TEXT NOT NULL,
    part INTEGER NOT NULL CHECK (part >= 0),
    body TEXT NOT NULL CHECK (length(CAST(body AS BLOB)) <= ${chunkBytes}),
    PRIMARY KEY (batch, seq),
    UNIQUE (batch, entry_key, part)
  ) STRICT`,
};

class StageError extends Error {}
function requireStage(condition, code) {
  if (!condition) throw new StageError('SNAPSHOT_STAGE_' + code);
}

function plan(snapshot) {
  const { batch, version, sourceHash, entries } = snapshot ?? {};
  requireStage(version === 1 && typeof batch === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(batch)
    && typeof sourceHash === 'string' && /^[a-f0-9]{64}$/.test(sourceHash) && Array.isArray(entries), 'INVALID');
  const rows = new Map();
  let bytes = 0;
  for (const item of entries) {
    const { key, body } = item ?? {};
    requireStage(typeof key === 'string' && Buffer.byteLength(key) <= 4096
      && typeof body === 'string' && body.isWellFormed() && !body.includes('\0'), 'INVALID');
    let parts;
    try { parts = JSON.parse(key); } catch { throw new StageError('SNAPSHOT_STAGE_INVALID'); }
    requireStage(Array.isArray(parts) && parts.length === 3 && JSON.stringify(parts) === key
      && parts.every(p => typeof p === 'string' && p.length && p.isWellFormed()), 'INVALID');
    requireStage(!rows.has(key), 'DUPLICATE_KEY');
    rows.set(key, body);
    bytes += Buffer.byteLength(body);
  }

  // Freeze order and contents before the first await. Bind even an unfinished
  // batch to all input bytes, independently of the source archive digest.
  const ordered = [...rows].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const hash = createHash('sha256');
  for (const [key, body] of ordered) {
    hash.update(JSON.stringify([key, Buffer.byteLength(body)])).update(body);
  }
  return { batch, version, sourceHash, manifest: hash.digest('hex'), ordered, bytes };
}

async function checkSchema(db, verifyOnly) {
  // D1 creates _cf_METADATA on first use. Never skip user tables or triggers.
  const schema = await db.prepare(`SELECT type, name, sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_*' AND NOT (type='table' AND name IN ('_cf_KV','_cf_METADATA')) LIMIT 3`).all();
  if (schema.results.length === 0) {
    requireStage(!verifyOnly, 'MISSING');
    await db.batch(Object.values(tables).map(sql => db.prepare(sql)));
    return;
  }
  // Reject impostor tables, extra indexes, triggers, views and application DBs.
  requireStage(schema.results.length === Object.keys(tables).length &&
    schema.results.every(row => row.type === 'table' && Object.hasOwn(tables, row.name)
      && row.sql === tables[row.name]), 'NOT_ISOLATED');
}

function* chunks(ordered) {
  let seq = 0;
  for (const [key, body] of ordered) {
    if (Buffer.byteLength(body) <= chunkBytes) {
      yield { seq: seq++, key, part: 0, body };
      continue;
    }
    const bytes = Buffer.from(body);
    for (let start = 0, part = 0; start < bytes.length; part++) {
      let end = Math.min(start + chunkBytes, bytes.length);
      // Avoid starting the next TEXT value inside a UTF-8 character.
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
      yield { seq: seq++, key, part, body: bytes.toString('utf8', start, end) };
      start = end;
    }
  }
}

async function readBack(db, data, allowPrefix) {
  const expected = chunks(data.ordered);
  let count = 0;
  for (;;) {
    // hex() compares the stored bytes, including any invalid UTF-8 inserted
    // outside this tool. Never decode and re-serialize the source JSON.
    const page = await db.prepare(`SELECT seq, hex(entry_key) AS k, part, hex(body) AS b
      FROM snapshot_chunks WHERE batch=? AND seq>=? ORDER BY seq LIMIT ?`)
      .bind(data.batch, count, pageSize).all();
    for (const row of page.results) {
      const chunk = expected.next().value;
      requireStage(chunk && row.seq === count && row.part === chunk.part
        && row.k === Buffer.from(chunk.key).toString('hex').toUpperCase()
        && row.b === Buffer.from(chunk.body).toString('hex').toUpperCase(), 'MISMATCH');
      count++;
    }
    if (page.results.length < pageSize) break;
  }
  requireStage(allowPrefix || expected.next().done, 'MISMATCH');
  return count;
}

async function append(db, data, prefix) {
  // Each D1 batch commits a complete consecutive prefix. Plain INSERT rejects
  // any race or conflict, including another uploader advancing the same batch.
  let pending = [];
  let bytes = 0;
  for (const chunk of chunks(data.ordered)) {
    if (chunk.seq < prefix) continue;
    pending.push(db.prepare(`INSERT INTO snapshot_chunks (batch, seq, entry_key, part, body)
      VALUES (?, ?, ?, ?, ?)`).bind(data.batch, chunk.seq, chunk.key, chunk.part, chunk.body));
    bytes += Buffer.byteLength(chunk.body) + Buffer.byteLength(chunk.key);
    if (pending.length >= 50 || bytes >= 256 * 1024) {
      await db.batch(pending);
      pending = [];
      bytes = 0;
    }
  }
  if (pending.length) await db.batch(pending);
}

async function stage(db, data, verifyOnly) {
  await checkSchema(db, verifyOnly);
  const { batch, version, sourceHash, manifest, ordered, bytes } = data;
  const saved = await db.prepare('SELECT * FROM snapshot_batches WHERE batch=?').bind(batch).first();
  if (!saved) {
    requireStage(!verifyOnly, 'MISSING');
    const orphan = await db.prepare('SELECT 1 FROM snapshot_chunks WHERE batch=? LIMIT 1').bind(batch).first();
    requireStage(!orphan, 'CONFLICT');
    await db.prepare(`INSERT INTO snapshot_batches
      (batch, version, source_hash, manifest_hash, entry_count, byte_count) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(batch, version, sourceHash, manifest, ordered.length, bytes).run();
  } else {
    requireStage(saved.version === version && saved.source_hash === sourceHash && saved.manifest_hash === manifest
      && saved.entry_count === ordered.length && saved.byte_count === bytes, 'CONFLICT');
  }
  if (saved?.sealed === 1) {
    await readBack(db, data, false);
  } else {
    requireStage(!verifyOnly, 'UNSEALED');
    const prefix = saved ? await readBack(db, data, true) : 0;
    await append(db, data, prefix);
    const count = await readBack(db, data, false);
    const sealed = await db.prepare(`UPDATE snapshot_batches SET sealed=1
      WHERE batch=? AND sealed=0 AND manifest_hash=?
      AND (SELECT count(*) FROM snapshot_chunks WHERE batch=?)=?`)
      .bind(batch, manifest, batch, count).run();
    requireStage(sealed.meta.changes === 1, 'MISMATCH');
  }
  return { entries: ordered.length, bytes };
}

export async function stageSnapshot(db, snapshot, options = {}) {
  try {
    requireStage(options && typeof options === 'object' && !Array.isArray(options)
      && Object.keys(options).every(key => key === 'verifyOnly')
      && (options.verifyOnly === undefined || typeof options.verifyOnly === 'boolean'), 'INVALID');
    return await stage(db, plan(snapshot), options.verifyOnly === true);
  } catch (error) {
    // D1 exceptions can carry SQL or input. Never expose the original cause.
    throw new Error(error instanceof StageError ? error.message : 'SNAPSHOT_STAGE_DATABASE');
  }
}
