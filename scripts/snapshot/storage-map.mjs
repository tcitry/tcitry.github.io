import { createHash } from 'node:crypto';
import { verifyImage } from '../../worker/lib/image-format.ts';

function check(ok) {
  if (!ok) throw Error('INVALID_STORAGE_MAPPING');
}
const hash = value => createHash('sha256').update(value).digest('hex');
const qualified = (group, id) => hash(JSON.stringify([group, id]));
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(id);

// The Agent client stores blobs in the caller's storage, not in its own
// namespace. Never fall back to a similarly named component object. Preserve
// unknown blobs as evidence, with no application row for serving them.
export function storageMap(snapshot, objects) {
  const sources = new Map(), images = [], files = [], imageMap = new Map();
  const counts = { groups: { root: 0, agent: 0, rateLimiter: 0 },
    boundImages: 0, unboundImages: 0, agentFiles: 0, orphans: 0, shared: 0, repeatedReferences: 0 };
  for (const {key, body} of snapshot.entries) {
    const [group, table, id] = JSON.parse(key);
    if (table !== '_storage' && !(group === 'root' && table === 'commentImages')
        && !(group === 'agent' && table === 'files')) continue;
    const doc = JSON.parse(body);
    check(validId(id) && doc._id === id);
    if (table === 'commentImages') images.push(doc);
    else if (table === 'files') files.push(doc);
    else {
      const digest = qualified(group, id);
      check(Object.hasOwn(counts.groups, group) && !sources.has(digest)
        && Number.isSafeInteger(doc.size) && doc.size >= 0
        && (doc.contentType == null || (typeof doc.contentType === 'string' && !doc.contentType.includes('\0'))));
      counts.groups[group]++;
      sources.set(digest, { group, doc, image: null, agents: [] });
    }
  }
  for (const image of images) {
    const source = sources.get(qualified('root', image.storageId));
    check(source && !source.image && image.size === source.doc.size
      && image.size > 0 && image.size <= 5 * 1024 * 1024
      && (source.doc.contentType == null || source.doc.contentType === image.contentType));
    source.image = image;
    if (image.commentId || image.messageId) counts.boundImages++;
    else counts.unboundImages++;
  }
  for (const file of files) {
    const source = sources.get(qualified('root', file.storageId));
    check(source);
    source.agents.push(file);
    counts.agentFiles++;
  }
  const rows = [], media = new Map();
  for (const {key, digest, body} of objects) {
    const source = sources.get(key);
    check(source && typeof body === 'string' && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest));
    const { group, doc, image, agents } = source;
    const data = Buffer.from(body, 'base64');
    check(data.toString('base64') === body && data.length === doc.size && hash(data) === digest
      && Buffer.from(digest, 'hex').toString('base64') === doc.sha256);
    const object_key = 'snapshot/' + snapshot.batch + '/' + key;
    let type = doc.contentType ?? null;
    if (image) {
      check(verifyImage(data, image.contentType));
      type = image.contentType;
      imageMap.set(doc._id, { object_key, sha256: digest });
    }
    for (const file of agents) {
      // The installed SDK accepts both its own hex digest and a caller's
      // base64 storage digest. Retain the original value in staged JSON.
      check(file.hash === digest || file.hash === doc.sha256);
      for (const value of [file.mediaType, file.mimeType]) {
        if (!value) continue;
        check(typeof value === 'string' && !value.includes('\0') && (type === null || type === value));
        type = value;
      }
    }
    const references_count = Number(Boolean(image)) + agents.length;
    const kind = references_count > 1 ? 'shared' : image ? 'image' : agents.length ? 'agent' : 'orphan';
    if (kind === 'orphan') counts.orphans++;
    if (kind === 'shared') {
      counts.shared++;
      counts.repeatedReferences += references_count - 1;
    }
    rows.push({ source_group: group, storage_id: doc._id, object_key, sha256: digest, size: doc.size,
      content_type: type, kind, references_count });
    // Unknown and component files are private archival objects. Preserve
    // source metadata in D1 without copying arbitrary values to HTTP headers.
    media.set(key, image?.contentType ?? 'application/octet-stream');
    sources.delete(key);
  }
  check(!sources.size);
  rows.sort((a, b) => a.object_key < b.object_key ? -1 : a.object_key > b.object_key ? 1 : 0);
  return { imageMap, rows, media, counts };
}
