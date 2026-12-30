import assert from 'node:assert/strict';
import test from 'node:test';
import { digest, difference, image, replay, sourceReplica } from '../scripts/snapshot/cutover.mjs';

const mismatch = /CUTOVER_MISMATCH/;
const row = (id, body, table = 'comments') => ({ key: JSON.stringify(['root', table, id]), body });
function file(id, bytes) {
  const data = Buffer.from(bytes);
  return { key: digest(JSON.stringify(['root', id])), body: data.toString('base64'), digest: digest(data) };
}

function generations() {
  const retained = row('keep', '{"number":9223372036854775807,"score":1.0,"text":"合成🌐"}');
  const stable = file('keep', [0, 255, 128]);
  const first = image([row('edit', '{"text":"before"}'), retained, row('delete', '{}')],
    [file('edit', [1]), stable, file('delete', [])]);
  const last = image([row('new', '{}'), retained, row('edit', '{"text":"after"}')],
    [file('edit', [2]), stable, file('new', [0, 10])]);
  return { first, last, patch: difference(first, last) };
}

function replica(t, initial) {
  const source = sourceReplica(initial);
  t.after(() => source.close());
  return source;
}

test('images are order independent and forward, reverse and empty deltas preserve exact rows and bytes', () => {
  const { first, last, patch } = generations();
  const original = structuredClone(first);
  assert.deepEqual(image([...first.entries].reverse(), [...first.objects].reverse()), first);
  assert.equal(patch.base, first.revision);
  assert.equal(patch.revision, last.revision);
  for (const name of ['entries', 'objects']) {
    const { added, changed, removed } = patch[name];
    assert.deepEqual(added, last[name].filter(x => !first[name].some(y => y.key === x.key)));
    assert.deepEqual(changed, last[name].filter(x => first[name].some(y => y.key === x.key && y.body !== x.body)));
    assert.deepEqual(removed, first[name].filter(x => !last[name].some(y => y.key === x.key)).map(x => x.key));
  }
  const rebuilt = replay(first, JSON.parse(JSON.stringify(patch)));
  assert.deepEqual(rebuilt, last);
  assert.deepEqual(replay(rebuilt, difference(last, first)), original);
  assert.deepEqual(replay(first, difference(first, first)), original);
  assert.deepEqual(first, original);
});

test('images reject duplicate identities, malformed keys and damaged or noncanonical files', () => {
  const entry = row('one', '{}');
  const blob = file('one', [255]);
  assert.throws(() => image([entry, { ...entry, body: '[]' }], []), mismatch);
  assert.throws(() => image([], [blob, file('one', [1])]), mismatch);
  assert.throws(() => image([{ ...entry, key: '["root","one"]' }], []), mismatch);
  for (const change of [
    { key: 'invalid' }, { body: 'AA==' }, { body: blob.body + '\n' }, { digest: digest('wrong') },
  ]) assert.throws(() => image([], [{ ...blob, ...change }]), mismatch);
});

test('replay checks the actual base contents and the resulting revision', () => {
  const { first, patch } = generations();
  const corrupt = structuredClone(first);
  corrupt.entries[0].body = '{} ';
  assert.throws(() => replay(corrupt, patch), mismatch);
  assert.throws(() => replay(first, { ...patch, base: digest('another generation') }), mismatch);
  assert.throws(() => replay(first, { ...patch, revision: first.revision }), mismatch);
  assert.throws(() => replay(replay(first, patch), patch), mismatch);
});

for (const name of ['entries', 'objects']) {
  test(`replay rejects omitted ${name} deletions, corruption, repeated and conflicting operations`, () => {
    const { first, patch, last } = generations();
    const reject = change => {
      const broken = structuredClone(patch);
      change(broken[name]);
      assert.throws(() => replay(first, broken), mismatch);
    };
    reject(part => part.removed.pop());
    reject(part => { part.changed[0].body = name === 'entries' ? '{"text":"corrupt"}' : 'AA=='; });
    for (const kind of ['added', 'changed', 'removed']) {
      reject(part => part[kind].push(structuredClone(part[kind][0])));
    }
    reject(part => part.added.push(part.changed.pop()));
    reject(part => part.changed.push(part.added.pop()));
    reject(part => {
      const update = part.changed.pop();
      part.removed.push(update.key);
      part.added.push(update);
    });
    assert.deepEqual(replay(first, patch), last);
  });
}

test('freeze rejects late admissions and sealing waits for every in-flight write exactly once', t => {
  const { first } = generations();
  const source = replica(t, first);
  const edit = row('edit', '{"text":"settled"}');
  const extra = row('extra', '{}');
  assert.throws(() => source.seal(), mismatch);
  source.admit('one');
  source.admit('two');
  assert.throws(() => source.admit('one'), /UNIQUE/);
  source.freeze();
  assert.throws(() => source.admit('late'), /FROZEN/);
  assert.throws(() => source.settle('late', [extra]), mismatch);
  assert.throws(() => source.seal(), mismatch);
  source.settle('one', [edit]);
  assert.throws(() => source.settle('one', [extra]), mismatch);
  assert.throws(() => source.seal(), mismatch);
  source.settle('two', [row('delete', null)]);
  const expected = image([...first.entries.filter(x => x.key === row('keep', '').key), edit], first.objects);
  assert.throws(() => source.resume(expected.revision), mismatch);
  source.seal();
  assert.throws(() => source.admit('late'), /FROZEN/);
  assert.throws(() => source.settle('late', [extra]), mismatch);
  assert.deepEqual(source.read(), expected);
});

test('a failed write rolls back the entire batch and keeps the admission pending for retry', t => {
  const { first } = generations();
  const source = replica(t, first);
  source.admit('pending');
  source.freeze();
  const extra = row('new', '{"text":"retry"}');
  assert.throws(() => source.settle('pending', [extra, row('delete', null), row('missing', null)]), mismatch);
  assert.deepEqual(source.read(), first);
  assert.throws(() => source.seal(), mismatch);
  source.settle('pending', [extra]);
  source.seal();
  assert.deepEqual(source.read(), image([...first.entries, extra], first.objects));
});

test('rollback cannot reopen the source at a stale revision after a frozen opt-out', t => {
  const prefs = enabled => row('prefs', JSON.stringify({
    unsubscribeToken: 'fixture-only', commentReply: enabled, likes: true,
  }), 'emailPreferences');
  const initial = image([prefs(true)], []);
  const expected = image([prefs(false)], []);
  const source = replica(t, initial);
  const key = prefs(true).key;
  assert.throws(() => source.optOut(key, 'fixture-only', 'commentReply'), mismatch);
  source.freeze();
  source.seal();
  assert.throws(() => source.optOut(key, 'wrong', 'commentReply'), mismatch);
  assert.throws(() => source.optOut(key, 'fixture-only', 'likes'), mismatch);
  assert.deepEqual(source.read(), initial);
  source.optOut(key, 'fixture-only', 'commentReply');
  source.optOut(key, 'fixture-only', 'commentReply');
  assert.deepEqual(source.read(), expected);
  assert.throws(() => source.resume(initial.revision), mismatch);
  assert.throws(() => source.admit('old-tab'), /FROZEN/);
  assert.deepEqual(source.read(), expected);
  source.resume(expected.revision);
  source.admit('reopened');
  source.settle('reopened', [row('new', '{}')]);
  assert.deepEqual(source.read(), image([...expected.entries, row('new', '{}')], []));
});
