import test from 'node:test';
import assert from 'node:assert/strict';
import { isEditorialDisclosure, relocateLeadingDisclaimers } from '../src/lib/editorial-disclaimer.mjs';

const disclaimer = 'AI 参与说明：Codex 协助更新本文，正文内容保持原有表述。';
const revision = '2026-09-07 修订（Agent：Codex）：补充迁移后的架构说明。';
const body = '这篇笔记说明如何跳过文首说明，改用读者能直接使用的结论。';

test('a leading disclaimer paragraph moves behind the article', () => {
  const moved = relocateLeadingDisclaimers(`${disclaimer}\n\n${body}\n`);
  assert.equal(moved, `${body}\n\n${disclaimer}\n`);
  assert.equal(moved.startsWith(disclaimer), false);
});

test('a leading disclaimer blockquote moves as one block', () => {
  const quote = `> ${disclaimer}\n>\n> ${revision}`;
  const moved = relocateLeadingDisclaimers(`${quote}\n\n${body}`);
  assert.equal(moved, `${body}\n\n${quote}`);
});

test('an already trailing disclaimer stays where the author put it', () => {
  const source = `${body}\n\n${disclaimer}\n`;
  assert.equal(relocateLeadingDisclaimers(source), source);
});

test('ByAI tag text and fenced examples stay in place', () => {
  const tagged = `${body}\n\n相关标签：ByAI\n`;
  assert.equal(relocateLeadingDisclaimers(tagged), tagged);
  const fenced = '```md\nAI 参与说明：这是示例，不是文首声明。\n```\n\n' + body + '\n';
  assert.equal(relocateLeadingDisclaimers(fenced), fenced);
  assert.equal(isEditorialDisclosure('本文使用 ChatGPT 生成一个简单的示例。'), false);
});

test('MDX imports stay above a relocated disclaimer', () => {
  const source = `import Chart from '@/components/Chart.astro'\n\n${disclaimer}\n\n${body}\n`;
  assert.equal(relocateLeadingDisclaimers(source), `import Chart from '@/components/Chart.astro'\n\n${body}\n\n${disclaimer}\n`);
});

test('a document that is only a disclaimer is left unchanged', () => {
  assert.equal(relocateLeadingDisclaimers(`${disclaimer}\n`), `${disclaimer}\n`);
});

test('consecutive leading disclaimer paragraphs move together', () => {
  const source = `${disclaimer}\n\n${revision}\n\n${body}\n`;
  assert.equal(relocateLeadingDisclaimers(source), `${body}\n\n${disclaimer}\n\n${revision}\n`);
});
