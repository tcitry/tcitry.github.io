import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
function moduleUrl(input) {
  const { outputText } = ts.transpileModule(input, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  return 'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64');
}
const shared = moduleUrl(source('src/lib/article-storage-path.ts'));
const { readerPath, readerTitle } = await import(moduleUrl(
  source('worker/lib/reader-path.ts').replace('../../src/lib/article-storage-path', shared),
));
const invalid = (fn, value) => assert.throws(() => fn(value), error =>
  error.constructor === Error && error.message === 'INVALID_INPUT' && error.cause === undefined);

test('reader keys use one encoding pass, preserve case and cover pages outside the comments area', () => {
  for (const [input, expected] of [
    ['/', '/'],
    ['/tags/中文', '/tags/%E4%B8%AD%E6%96%87/'],
    ['/tags/%e4%b8%ad%e6%96%87/', '/tags/%E4%B8%AD%E6%96%87/'],
    ['/docs/%65xample', '/docs/example/'],
    ['/posts/a%20b+%25', '/posts/a%20b%2B%25/'],
    ['/weekly/🌿', '/weekly/%F0%9F%8C%BF/'],
    ['/book/%252F', '/book/%252F/'],
    ['/Aa', '/Aa/'],
  ]) {
    assert.equal(readerPath(input), expected);
    assert.equal(readerPath(expected), expected);
  }
});

test('new and historical links select the same original storage key after decoding each segment', () => {
  for (const [modern, historical] of [
    ['/docs/Frontend/Flutter/00-overview/', '/docs/Flutter/00-overview/'],
    ['/docs/Linux/Golang/%63ode-style', '/docs/Golang/代码规范/'],
    ['/docs/Linux/Python/language-basics/async-await/', '/docs/Python/语言基础/async-和-await/'],
    ['/docs/Linux/Rust/command-line', '/docs/Rust/命令行/'],
    ['/docs/Linux/c-cpp/c-standard-library/', '/docs/C-C++/C-标准库/'],
  ]) {
    const key = historical.split('/').map(encodeURIComponent).join('/');
    assert.equal(readerPath(modern), key);
    assert.equal(readerPath(historical), key);
    assert.equal(readerPath(key), key);
  }
});

test('absolute, ambiguous, malformed and unexpectedly typed paths fail with a fixed error', () => {
  for (const raw of [null, false, 0, {}, [], undefined, '', 'relative', 'https://example.invalid/',
    '//example.invalid/', '/a//', '/a\\b', '/a b', '/a?secret-fixture', '/a#frag', '/./a/', '/a/..',
    '/a/.%2E/', '/%2e/', '/%2Fetc/', '/a%5cb', '/a%3Fb', '/a%23b', '/a%00b', '/%1F/',
    '/a\u0000b', '/a\u007fb', '/a%7Fb', '/a\tb', '/bad%', '/%C0%AF', '/%ED%A0%80', '/\ud800']) {
    invalid(readerPath, raw);
  }
});

test('both raw and normalized paths must fit 1024 UTF-16 units', () => {
  const limit = '/' + 'a'.repeat(1_022) + '/';
  assert.equal(readerPath(limit), limit);
  invalid(readerPath, '/' + 'a'.repeat(1_023));
  invalid(readerPath, '/' + '%61'.repeat(342));
  assert.equal(readerPath('/' + '书'.repeat(113) + 'a'.repeat(5)).length, 1_024);
  invalid(readerPath, '/' + '书'.repeat(114));
});

test('titles are trimmed plain text capped at 240 UTF-16 units', () => {
  assert.equal(readerTitle('\t　中文 标题 \n'), '中文 标题');
  assert.equal(readerTitle(' <script>plain text</script> '), '<script>plain text</script>');
  for (const title of ['书'.repeat(240), '🌿'.repeat(120)]) {
    assert.equal(readerTitle(' ' + title + ' '), title);
  }
  for (const raw of [null, undefined, true, 0, {}, [], '', ' \t\n ', '\u3000', 'x'.repeat(241),
    '🌿'.repeat(120) + 'a', 'x\0y', 'a\nb', 'a\u007fb', '\udc00']) {
    invalid(readerTitle, raw);
  }
});
