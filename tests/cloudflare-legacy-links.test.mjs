import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import {assetPathname} from '../src/lib/public-url.mjs';
import {routeRedirectResponse, routeRetirementResponse} from '../worker/route-redirects.mjs';

function moduleUrl(source) {
  const {outputText} = ts.transpileModule(source, {
    compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext},
  });
  return 'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64');
}
const shared = moduleUrl(await readFile(new URL('../src/lib/article-storage-path.ts', import.meta.url), 'utf8'));
const {articleStoragePath} = await import(shared);

test('the original backend delegates to the shared storage-key function', async () => {
  const source = await readFile(new URL('../convex/articleStoragePath.ts', import.meta.url), 'utf8');
  const adapter = await import(moduleUrl(source.replace('../src/lib/article-storage-path', shared)));
  assert.equal(adapter.articleStoragePath, articleStoragePath);
});

const moves = [
  ['Frontend/Flutter', 'Flutter', ['00-overview']],
  ['Linux/Golang', 'Golang', [
    '00-overview', ['code-style', '代码规范'], ['command-line', '命令行'],
    ['language-basics', '语言基础'], 'make', ['standard-library', '标准库'],
  ]],
  ['Linux/Python', 'Python', [
    '00-overview', 'mypy', ['numpy', 'Numpy'], ['pandas', 'Pandas'], ['poetry', 'Poetry-使用'],
    ['pypi-versioning', 'PyPI-Package-版本号规范'], 'python-black-magic', 'python-code-style',
    'python-concurrency-and-parallelism', 'python-ml-toolkits', ['twine-packaging', 'twine-打包'],
    ['visualization-tools', '可视化工具'],
  ]],
  ['Linux/Python/language-basics', 'Python/语言基础', [
    'abc', ['async-await', 'async-和-await'], 'asyncio', ['call-method', '__call__'], 'typing', 'yield',
  ]],
  ['Linux/Rust', 'Rust', ['00-overview', ['command-line', '命令行'], ['language-basics', '语言基础']]],
  ['Linux/c-cpp', 'C-C++', [
    '00-overview', ['c-standard-library', 'C-标准库'], ['c', 'C'],
    'cpp-basics', 'cpp-standard-library', ['system-calls', '系统调用'],
  ]],
];

test('both generations of article links resolve to the same 34 distinct historical storage keys', () => {
  const ids = new Set();
  for (const [section, oldSection, pages] of moves) {
    for (const pair of pages) {
      const [slug, oldSlug] = Array.isArray(pair) ? pair : [pair, pair];
      const current = assetPathname('/docs/' + section + '/' + slug + '/');
      const original = assetPathname('/docs/' + oldSection + '/' + oldSlug + '/');
      assert.equal(articleStoragePath(current), original, current);
      assert.equal(articleStoragePath(original), original);
      ids.add(original);
    }
  }
  assert.equal(ids.size, 34);
  assert.equal(articleStoragePath('/posts/unrelated/'), '/posts/unrelated/');
});

test('legacy one-click POSTs bypass public redirect and retirement handlers in both slash forms', () => {
  for (const path of ['/email/unsubscribe/', '/email/unsubscribe']) {
    for (const category of ['', '&category=commentReply']) {
      const req = new Request('https://example.test' + path + '?token=fixture' + category, {
        method: 'POST', body: 'List-Unsubscribe=One-Click',
      });
      // Even a stale redirect or retirement map must not consume the POST.
      assert.equal(routeRedirectResponse(req, {[path]: '/other/'}), null);
      assert.equal(routeRetirementResponse(req, {[path]: 410}), null);
      assert.equal(req.bodyUsed, false);
    }
  }
});
