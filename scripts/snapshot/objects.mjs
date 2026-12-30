import { createHash } from 'node:crypto';

const hash = data => createHash('sha256').update(data).digest('hex');
class ObjectError extends Error {}

// Only for an isolated staging bucket. No overwrites, no deletes. A missing
// or corrupt object blocks the D1 batch and cannot be healed in verify mode.
export async function stageObjects(bucket, batch, objects, options) {
  try {
    return await copy(bucket, batch, objects, options);
  } catch (error) {
    // SDK failures can contain private object paths and request details.
    throw Error(error instanceof ObjectError ? error.message : 'STORAGE_UNAVAILABLE');
  }
}

async function copy(bucket, batch, objects, { verifyOnly = false, media } = {}) {
  if (typeof batch !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(batch)
      || typeof verifyOnly !== 'boolean') throw new ObjectError('INVALID_BATCH');
  const prefix = 'snapshot/' + batch + '/';
  const expected = new Map();
  let bytes = 0;
  for (const object of objects) {
    const { key, digest, body } = object;
    const path = prefix + key;
    const data = Buffer.from(body, 'base64');
    if (!/^[a-f0-9]{64}$/.test(key) || expected.has(path)
        || data.toString('base64') !== body || hash(data) !== digest) throw new ObjectError('INVALID_OBJECT');
    if (media && !media.has(key)) throw new ObjectError('MISSING_METADATA');
    expected.set(path, { data, digest, contentType: media?.get(key) });
    bytes += data.length;
  }
  const found = new Set();
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor });
    for (const { key } of page.objects) {
      if (!expected.has(key) || found.has(key)) throw new ObjectError('EXTRA_OBJECT');
      found.add(key);
    }
    if (page.truncated && (!page.cursor || page.cursor === cursor)) throw new ObjectError('INVALID_CURSOR');
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  for (const [key, { data, digest, contentType }] of expected) {
    if (!found.has(key)) {
      if (verifyOnly) throw new ObjectError('MISSING_OBJECT');
      await bucket.put(key, data, { onlyIf: { etagDoesNotMatch: '*' }, sha256: digest,
        ...(contentType && { httpMetadata: { contentType, cacheControl: 'private, no-store' } }) });
    }
    const stored = await bucket.get(key);
    if (!stored || stored.size !== data.length || (contentType && stored.httpMetadata?.contentType !== contentType)) {
      await stored?.body?.cancel();
      throw new ObjectError('OBJECT_MISMATCH');
    }
    const bytes = Buffer.from(await stored.arrayBuffer());
    if (bytes.length !== data.length || hash(bytes) !== digest) throw new ObjectError('OBJECT_MISMATCH');
  }
  return { files: expected.size, bytes };
}
