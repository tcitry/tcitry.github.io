import assert from 'node:assert/strict';
import test from 'node:test';
import { draftRoutes } from '../scripts/draft-routes.mjs';
import { routeLifecycle } from '../scripts/route-lifecycle.mjs';
import { routeRetirementResponse } from '../worker/route-redirects.mjs';
import { routeSignature } from '../scripts/legacy-content.mjs';

const article = { source: 'posts/2026/example.mdx', data: { draft: true, slug: 'example', aliases: ['/old/'] } };
const policy = { version: 1, redirects: {}, retired: {} };
const history = { version: 1, paths: ['/', '/old/', '/posts/example/'] };
const home = [{ url: '/' }];

test('an explicit draft withdraws only previously public paths and can be republished', () => {
  const fresh = { source: 'docs/new.md', data: { draft: true, aliases: ['/secret/'] } };
  const drafts = draftRoutes([article, fresh], []);
  const hidden = routeLifecycle(home, [], policy, history, drafts);
  assert.deepEqual(hidden.history, history);
  assert.deepEqual(Object.keys(hidden.retired).sort(), ['/old', '/old/', '/posts/example', '/posts/example/']);
  for (const url of Object.keys(hidden.retired)) {
    assert.equal(routeRetirementResponse(new Request('https://example.com' + url), hidden.retired).status, 404);
  }
  const restored = routeLifecycle([...home, { url: '/posts/example/' }], [['/old/', '/posts/example/']], policy,
    hidden.history, draftRoutes([{ ...article, data: { ...article.data, draft: false } }], []));
  assert.deepEqual(restored.retired, {});
  assert.deepEqual(restored.history, history);
  assert.throws(() => routeLifecycle(home, [], policy, hidden.history), /disappeared/);
});

test('missing pages, renamed sources, string flags and section drafts still fail', () => {
  for (const records of [[], [{ ...article, data: { ...article.data, draft: 'true' } }],
    [{ ...article, data: { ...article.data, slug: 'elsewhere' } }],
    [{ ...article, source: 'posts/_index.md' }],
    [article, { source: 'posts/other.md', data: { slug: 'example' } }]]) {
    assert.throws(() => routeLifecycle(home, [], policy, history, draftRoutes(records, [])), /disappeared/);
  }
});

test('legacy routes, encoded aliases and manual migrations retain their meaning', () => {
  const record = { source: 'docs/test-article.md', data: { draft: true, aliases: ['/旧/'] } };
  const legacy = [{ source: record.source, routeSignature: routeSignature(record), url: '/original/' }];
  const drafts = draftRoutes([record], legacy);
  assert.deepEqual([...drafts], ['/original/', '/%E6%97%A7/']);
  const rules = { ...policy, redirects: { '/original/': { to: '/', reason: 'Moved' } } };
  const result = routeLifecycle(home, [], rules, { version: 1, paths: ['/original/'] }, drafts);
  assert.deepEqual(result.retired, {});
  assert.deepEqual(result.migrations, [['/original/', '/']]);
});
