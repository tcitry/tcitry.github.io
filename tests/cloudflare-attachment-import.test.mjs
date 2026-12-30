import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { storageMap } from '../scripts/snapshot/storage-map.mjs';
import { stageObjects } from '../scripts/snapshot/objects.mjs';

const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(bytes = gif) {
  const snapshot = { batch: 's0', entries: [] };
  const objects = [];
  function add(group, table, _id, fields) {
    snapshot.entries.push({ key: JSON.stringify([group, table, _id]), body: JSON.stringify({ _id, ...fields }) });
  }
  for (const group of ['root', 'agent', 'rateLimiter']) {
    const data = group === 'root' ? bytes : Buffer.from(group);
    const digest = hash(data);
    add(group, '_storage', 'source', { size: data.length, sha256: Buffer.from(digest, 'hex').toString('base64') });
    objects.push({ key: hash(JSON.stringify([group, 'source'])), digest, body: data.toString('base64') });
  }
  add('root', 'commentImages', 'pic', { storageId: 'source', contentType: 'image/gif', size: bytes.length });
  add('agent', 'files', 'component', { hash: hash(bytes), storageId: 'source', mediaType: 'image/gif' });
  return { snapshot, objects };
}

function bucket() {
  const values = new Map();
  return {
    values, writes: 0,
    async list({ prefix, cursor }) {
      const items = [...values.keys()].filter(k => k.startsWith(prefix));
      const i = Number(cursor ?? 0);
      return { objects: items.slice(i, i+1).map(key => ({ key })), cursor: String(i+1), truncated: i + 1 < items.length };
    },
    async put(key, data, options) {
      assert.deepEqual(options.onlyIf, { etagDoesNotMatch: '*' });
      assert.equal(options.sha256, hash(data));
      assert.equal(options.httpMetadata.cacheControl, 'private, no-store');
      assert.ok(!values.has(key));
      values.set(key, { data: Buffer.from(data), httpMetadata: options.httpMetadata });
      if (++this.writes === 2) throw Error('private path ' + key);
    },
    async get(key) {
      if (!values.has(key)) return null;
      const {data, httpMetadata} = values.get(key);
      return { size: data.byteLength, httpMetadata, etag: 'unchanged-multipart-etag-3', arrayBuffer: async () => data };
    },
  };
}

test('storage IDs are qualified by source and identical names are never fallback files', () => {
  const { snapshot, objects } = fixture();
  const { rows, imageMap, counts } = storageMap(snapshot, objects);
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(row => row.object_key)).size, 3);
  const root = rows.find(row => row.source_group === 'root');
  assert.equal(imageMap.get('source').object_key, root.object_key);
  assert.equal(root.kind, 'shared');
  assert.equal(root.content_type, 'image/gif');
  assert.equal(root.references_count, 2);
  assert.equal(counts.unboundImages, 1);
  assert.equal(counts.orphans, 2);
  assert.ok(rows.filter(row => row !== root).every(row => row.kind === 'orphan' && row.references_count === 0));
  snapshot.entries.shift();
  objects.shift();
  assert.throws(() => storageMap(snapshot, objects), /INVALID_STORAGE_MAPPING/);
});

test('rejects missing, extra, duplicate, mislabeled or internally corrupted files before mapping', () => {
  const { snapshot, objects } = fixture();
  for (const entries of [objects.slice(1), [...objects, objects[0]], [...objects, { ...objects[0], key: 'c'.repeat(64) }]]) {
    assert.throws(() => storageMap(snapshot, entries), /INVALID_STORAGE_MAPPING/);
  }
  const mislabeled = fixture(Buffer.alloc(32)); // Even its digest and declared size match.
  assert.throws(() => storageMap(mislabeled.snapshot, mislabeled.objects), /INVALID_STORAGE_MAPPING/);
  for (const [index, fields] of [[0, {size: 1}], [0, {sha256: 'fake'}], [0, {contentType: 'image/jpeg'}],
    [3, {size: 0}], [4, {hash: 'bad'}], [4, {mimeType: 'image/png'}]]) {
    const copy = structuredClone(snapshot);
    const entry = copy.entries[index];
    entry.body = JSON.stringify({...JSON.parse(entry.body), ...fields});
    assert.throws(() => storageMap(copy, objects), /INVALID_STORAGE_MAPPING/);
  }
});

test('R2 lost acknowledgement is resumable, read-only never heals an incomplete copy or trusts ETag', async () => {
  const { snapshot, objects } = fixture();
  const { media } = storageMap(snapshot, objects);
  const r2 = bucket();
  const copy = (verifyOnly = false) => stageObjects(r2, snapshot.batch, objects, { media, verifyOnly });
  await assert.rejects(copy(), error => error.message === 'STORAGE_UNAVAILABLE' && !error.cause);
  assert.equal(r2.writes, 2);
  await assert.rejects(copy(true), /MISSING_OBJECT/);
  assert.equal(r2.writes, 2);
  const restored = await copy();
  assert.equal(r2.writes, 3);
  assert.deepEqual(await copy(), restored);
  assert.deepEqual(await copy(true), restored);
  const first = r2.values.get('snapshot/s0/' + objects[0].key);
  first.data[0] ^= 1;
  await assert.rejects(copy(), /OBJECT_MISMATCH/);
  await assert.rejects(copy(true), /OBJECT_MISMATCH/);
  first.data[0] ^= 1;
  first.httpMetadata.contentType = 'image/jpeg';
  await assert.rejects(copy(), /OBJECT_MISMATCH/);
  r2.values.set('snapshot/s0/untracked', first);
  await assert.rejects(copy(), /EXTRA_OBJECT/);
  assert.equal(r2.writes, 3);
});
