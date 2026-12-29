import { createHash } from 'node:crypto';

const hash = data => createHash('sha256').update(data).digest('hex');

// Only for an isolated staging bucket. No overwrites, no deletes. A missing
// or corrupt object blocks the D1 batch and cannot be healed in verify mode.
export async function stageObjects(bucket, batch, objects, { verifyOnly = false } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(batch)) throw Error('INVALID_BATCH');
  const prefix = 'snapshot/' + batch + '/';
  const expected = new Map();
  let bytes = 0;
  for (const object of objects) {
    const { key, digest, body } = object;
    const path = prefix + key;
    const data = Buffer.from(body, 'base64');
    if (!/^[a-f0-9]{64}$/.test(key) || expected.has(path)
        || data.toString('base64') !== body || hash(data) !== digest) throw Error('INVALID_OBJECT');
    expected.set(path, { data, digest });
    bytes += data.length;
  }
  const found = new Set();
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor });
    for (const { key } of page.objects) {
      if (!expected.has(key) || found.has(key)) throw Error('EXTRA_OBJECT');
      found.add(key);
    }
    if (page.truncated && (!page.cursor || page.cursor === cursor)) throw Error('INVALID_CURSOR');
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  for (const [key, { data, digest }] of expected) {
    if (!found.has(key)) {
      if (verifyOnly) throw Error('MISSING_OBJECT');
      await bucket.put(key, data, { onlyIf: { etagDoesNotMatch: '*' }, sha256: digest });
    }
    const stored = await bucket.get(key);
    if (!stored || stored.size !== data.length || hash(Buffer.from(await stored.arrayBuffer())) !== digest) {
      throw Error('OBJECT_MISMATCH');
    }
  }
  return { files: expected.size, bytes };
}
