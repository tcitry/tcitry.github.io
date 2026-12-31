import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {auditTables, declared, optionalControl, scan, summarizePage} from '../scripts/cloudflare-source-audit.mjs';

// No deployment, SDK, credentials or row-returning database API. A request for
// the wrong namespace/table, a cursor skip, or an extra read fails the test.
function fixture(name, pages) {
  let index = 0;
  const source = {
    query(table) {
      assert.equal(table, name);
      return {
        async paginate(options) {
          assert.ok(index < pages.length);
          assert.equal(options.cursor, index === 0 ? null : 'private-continuation-' + index);
          assert.ok(options.numItems > 0 && options.numItems <= 400);
          assert.ok(options.maximumBytesRead > 0 && options.maximumBytesRead <= 1_500_000);
          const page = pages[index++];
          return {page, isDone: index === pages.length, continueCursor: 'private-continuation-' + index};
        },
      };
    },
  };
  const system = ['_storage', '_scheduled_functions'].includes(name);
  return {ctx: {db: system ? {system: source} : source}, reads: () => index};
}

async function report(name, pages) {
  const {ctx, reads} = fixture(name, pages);
  const result = await scan(name, (table, cursor) => summarizePage(ctx, table, cursor));
  assert.equal(reads(), pages.length);
  const bytes = pages.flat().map(row => Buffer.byteLength(JSON.stringify(row,
    (_, value) => typeof value === 'bigint' ? value.toString() : value)));
  assert.equal(result.rows, bytes.length);
  assert.equal(result.jsonBytes ?? 0, bytes.reduce((total, n) => total + n, 0));
  assert.equal(result.largestRow ?? 0, Math.max(0, ...bytes));
  assert.ok(Object.values(result).every(Number.isSafeInteger));
  assert.doesNotMatch(JSON.stringify(result), /private-|fixture@/);
  const {jsonBytes, largestRow, ...rest} = result;
  return rest;
}

test('empty tables are explicit and intermediate empty pages do not terminate scans', async () => {
  assert.deepEqual(await report('privateNotes', [[]]), {rows: 0});
  const rows = [
    [{body: '中文 private-comment', owner: 'private-owner', deletedAt: 0, importSource: 'giscus'}],
    [],
    [{externalId: 999999999999999999n, importSource: 'github_discussion'}, {body: '短'}],
  ];
  assert.deepEqual(await report('comments', rows), {rows: 3, deleted: 1, imported: 2});
});

test('page summary has no row data and suppresses the terminal cursor', async () => {
  const {ctx} = fixture('emailPreferences', [[{
    unsubscribeToken: 'private-token', cachedEmail: 'fixture@example.test', owner: 'private-owner',
  }]]);
  const page = await summarizePage(ctx, 'emailPreferences', null);
  assert.deepEqual(Object.keys(page).sort(), ['counts', 'next']);
  assert.equal(page.next, null);
  assert.equal(page.counts.rows, 1);
  assert.ok(Object.values(page.counts).every(Number.isSafeInteger));
  assert.doesNotMatch(JSON.stringify(page), /private-|fixture@|unsubscribeToken|cachedEmail|owner/);
});

test('system file totals are independent of JSON size and retain the largest file across pages', async () => {
  const files = [[{size: 1024, name: 'private-file'}], [{size: 17}, {size: 0}]];
  assert.deepEqual(await report('_storage', files), {rows: 3, fileBytes: 1041, largestFile: 1024});
  await assert.rejects(report('_storage', [[{size: -1}]]), /invalid aggregate/);
});

test('mail accepted into a queue is separate from sent, skipped and unresolved delivery', async () => {
  const events = ['sent', 'queued', 'pending', 'skipped', 'failed', 'unknown', 'sent']
    .map(status => ({status, recipient: 'private-recipient', reason: 'private-provider-text'}));
  assert.deepEqual(await report('emailSendLog', [events.slice(0, 3), events.slice(3)]),
    {rows: 7, sent: 2, queued: 1, unknownDelivery: 3});
});

test('system tasks and assistant runs use different active states', async () => {
  const scheduled = ['pending', 'inProgress', 'success', 'failed', 'canceled', 'pending']
    .map(kind => ({state: {kind}, args: ['private-task-data']}));
  assert.deepEqual(await report('_scheduled_functions', [scheduled]), {rows: 6, pending: 2, running: 1});
  const runs = ['queued', 'running', 'completed', 'failed', 'canceled'].map(status => ({status}));
  assert.deepEqual(await report('assistantRuns', [runs]), {rows: 5, pending: 1, running: 1});
  assert.deepEqual(await report('messages', [runs]), {rows: 5});
});

test('invalid counters, invalid cursors and interrupted scans never produce a partial result', async () => {
  const {ctx} = fixture('comments', [[]]);
  const {counts} = await summarizePage(ctx, 'comments', null);
  for (const rows of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1', undefined, NaN]) {
    await assert.rejects(scan('comments', async () => ({counts: {...counts, rows}, next: null})), /invalid aggregate/);
  }
  for (const next of ['', {}, 0, undefined]) {
    await assert.rejects(scan('comments', async () => ({counts, next})), /invalid cursor/);
  }
  await assert.rejects(scan('comments', async (_name, cursor) => {
    if (cursor) throw new Error('interrupted');
    return {counts, next: 'another'};
  }), /interrupted/);
});

test('cycles and unbounded streams stop at the pagination guard', async () => {
  const {ctx} = fixture('comments', [[]]);
  const {counts} = await summarizePage(ctx, 'comments', null);
  let calls = 0;
  await assert.rejects(scan('comments', async () => ({counts, next: String(++calls % 2)})), /pagination did not finish/);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(scan('comments', async () => ({counts, next: String(++calls)})), /pagination did not finish/);
  assert.equal(calls, 500);
});

test('an ambiguous end-of-page signal cannot silently truncate inventory', async () => {
  for (const [isDone, continueCursor] of [
    [false, null], [false, undefined], [false, ''], [false, 42],
    ['false', 'next'], [1, 'next'], [undefined, 'next'],
  ]) {
    const response = {page: [], isDone, continueCursor};
    const ctx = {db: {query: () => ({paginate: async () => response})}};
    await assert.rejects(summarizePage(ctx, 'comments', null), /invalid pagination/);
  }
});

test('individually valid page sizes cannot overflow a safe aggregate', async () => {
  const files = [[{size: Number.MAX_SAFE_INTEGER}], [{size: 1}]];
  await assert.rejects(report('_storage', files), /aggregate overflow/);
});

test('SplitRequired cannot be treated as a complete page even with a valid cursor or isDone', async () => {
  for (const isDone of [true, false]) {
    const response = {page: [{body: 'short'}], isDone, continueCursor: 'end', splitCursor: 'split'};
    const ctx = {db: {query: () => ({paginate: async () => response})}};
    for (const pageStatus of ['SplitRequired', 'other']) {
      response.pageStatus = pageStatus;
      await assert.rejects(summarizePage(ctx, 'comments', null), /incomplete page/);
    }
    response.pageStatus = 'SplitRecommended';
    const page = await summarizePage(ctx, 'comments', null);
    assert.equal(page.counts.rows, 1);
    assert.equal(page.next, isDone ? null : 'end');
  }
});

test('Convex source only: pinned manifest covers all application and mounted component schema declarations', () => {
  const source = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const tables = file => [...source(file).matchAll(/\b(\w+):\s*defineTable\(/g)].map(m => m[1]);
  const base = 'node_modules/@convex-dev/';
  const vectors = source(base + 'agent/src/component/vector/tables.ts')
    .match(/const VectorDimensions = \[([^\]]+)\]/)[1].match(/\d+/g).map(n => 'embeddings_' + n);
  assert.deepEqual(Object.keys(declared).sort(), ['agent', 'rateLimiter', 'root']);
  assert.deepEqual([...declared.root, ...optionalControl.root].sort(), tables('convex/schema.ts').sort());
  assert.deepEqual([...declared.agent].sort(), [...tables(base + 'agent/src/component/schema.ts'), ...vectors].sort());
  assert.deepEqual([...declared.rateLimiter].sort(), tables(base + 'rate-limiter/src/component/schema.ts').sort());
});

// Simulate the CLI boundary using only local aggregate fixtures without executing query text.
async function simulate(listing, failed = '') {
  const {ctx} = fixture('comments', [[]]);
  const empty = await summarizePage(ctx, 'comments', null);
  return auditTables(async (group, [command, flag, query]) => {
    if (command === 'data') return listing[group].join('\n');
    assert.equal(command, 'run');
    assert.equal(flag, '--inline-query');
    const [, name] = query.match(/\(ctx, "(\w+)", null\);$/);
    if (group + '.' + name === failed) throw Error('private-failure');
    const rows = name === 'legacy' ? 3 : 0;
    return JSON.stringify({counts: {...empty.counts, rows, jsonBytes: 2 * rows, largestRow: rows ? 2 : 0}, next: null});
  });
}

test('all declared and system tables have successful estimates, including empty tables', async () => {
  const {reviewRequired, estimatesOnly, tables} = await simulate(declared);
  assert.equal(estimatesOnly, true);
  assert.equal(reviewRequired, false);
  assert.equal(Object.keys(tables).length, 44);
  for (const [group, names] of Object.entries(declared)) {
    for (const name of [...names, '_storage', '_scheduled_functions']) {
      assert.deepEqual(tables[group + '.' + name], {rows: 0});
    }
  }
});

test('missing tables, legacy rows and failed reads remain distinct and require review', async () => {
  const listing = structuredClone(declared);
  listing.agent = listing.agent.filter(name => name !== 'messages');
  listing.root.push('legacy', 'messages');
  listing.rateLimiter = [];
  const result = await simulate(listing, 'agent._storage');
  assert.equal(result.reviewRequired, true);
  assert.deepEqual(result.tables['agent.messages'], {incomplete: true, notListed: true});
  assert.deepEqual(result.tables['rateLimiter.rateLimits'], {incomplete: true, notListed: true});
  assert.deepEqual(result.tables['agent._storage'], {incomplete: true});
  assert.deepEqual(result.tables['root.legacy'], {rows: 3, jsonBytes: 6, largestRow: 2, undeclared: true});
  assert.deepEqual(result.tables['root.messages'], {rows: 0, undeclared: true});
  assert.deepEqual(result.tables['root.comments'], {rows: 0});
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test('legacy-only and missing-only inventories each require review, duplicate listing fails closed', async () => {
  for (const root of [declared.root.slice(1), [...declared.root, 'legacy']]) {
    assert.equal((await simulate({...declared, root})).reviewRequired, true);
  }
  await assert.rejects(simulate({...declared, root: [...declared.root, 'comments']}), /invalid table inventory/);
});
