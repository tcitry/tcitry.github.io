/**
 * Meta descriptions for public pages. Auto-generated text skips ByAI
 * disclaimers wherever they sit and keeps one or two sentences of the
 * article's conclusion or opening reader value.
 */

import { parseFragment } from 'parse5';
import { isEditorialDisclosure } from './editorial-disclaimer.mjs';

const MAX = 160;
const MIN = 24;

/** Written copy for listings and the section hubs called out for this site. */
export const namedDescriptions = {
  '/': '尹东亮的博客：算法、编程、Apple 与 Cloudflare 笔记，以及每周摘记。',
  '/docs/': '技术文档目录，按前端、Apple、Cloudflare、Git 与 AI 等专题整理。',
  '/timeline/': '按时间线浏览站点上的发布、周刊和公开记录。',
  '/weekly/': '每周技术与阅读摘记，可按期浏览，也可通过 RSS 订阅。',
  '/portfolio/': '尹东亮做过的应用、网站和开源项目。',
  '/docs/Frontend/': '前端专题：界面、框架与工程实践的笔记和选型记录。',
  '/docs/AI/': 'AI 专题：模型、Agent、检索与在本站落地的实践笔记。',
  '/docs/AI/Agents/': 'AI Agent 专题：代理架构、工具调用与记忆系统的笔记。',
  '/docs/Cloudflare/': 'Cloudflare 专题：Workers、Pages 与边缘部署笔记。',
  '/docs/Apple/': 'Apple 专题：Swift、SwiftUI 与平台 API 的使用笔记。',
  '/docs/Apple/SwiftUI/': 'SwiftUI 专题：视图、布局与界面实现笔记。',
  '/docs/Git/': 'Git 专题：版本管理、协作流程与仓库实践笔记。',
};

const siteFallback = '算法、编程、技术笔记与个人记录。';
const excluded = new Set(['pre', 'script', 'style', 'svg', 'math', 'table', 'figure', 'figcaption', 'nav', 'aside', 'button', 'summary']);
const conclusionHeading = /^(?:总结|结论|小结|写在最后|读者收获)/u;

function clean(text) {
  return String(text ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function characters(text) {
  return [...text];
}

function limit(text) {
  const value = clean(text);
  const chars = characters(value);
  if (chars.length <= MAX) return value;
  const sliced = chars.slice(0, MAX - 1).join('').replace(/[，,、；;：:\s]+$/u, '').trimEnd();
  return `${sliced}…`;
}

function splitSentences(text) {
  return (clean(text).match(/[^。！？!?…]+[。！？!?…]?/gu) || []).map((sentence) => sentence.trim()).filter(Boolean);
}

function takeSentences(text) {
  const sentences = splitSentences(text).filter((sentence) => !isEditorialDisclosure(sentence));
  if (!sentences.length) return '';
  let chosen = sentences.slice(0, 2).join('');
  if (characters(chosen).length > MAX) chosen = characters(sentences[0]).length <= MAX ? sentences[0] : limit(sentences[0]);
  return characters(chosen).length >= MIN ? chosen : '';
}

function omitted(node) {
  if (!node || !('tagName' in node)) return false;
  const attrs = new Map(node.attrs.map(({ name, value }) => [name, value]));
  return excluded.has(node.tagName) || attrs.has('hidden') || attrs.get('aria-hidden') === 'true'
    || attrs.has('data-footnotes') || attrs.has('data-pagefind-ignore')
    || /(?:^|\s)(?:mermaid|katex)(?:\s|$)/.test(attrs.get('class') || '');
}

function textOf(node) {
  if (!node || omitted(node)) return '';
  if ('value' in node) return node.value;
  if ('tagName' in node && node.tagName === 'br') return ' ';
  return 'childNodes' in node ? node.childNodes.map(textOf).join('') : '';
}

function firstParagraphText(node) {
  if (!node || omitted(node)) return '';
  if ('tagName' in node && node.tagName === 'p') return clean(textOf(node));
  if (!('childNodes' in node)) return '';
  for (const child of node.childNodes) {
    const text = firstParagraphText(child);
    if (text) return text;
  }
  return '';
}

function disclosureNote(node) {
  if (!('tagName' in node)) return false;
  const quote = node.tagName === 'blockquote'
    || node.attrs.some(({ name, value }) => name === 'class' && /(?:^|\s)book-hint(?:\s|$)/.test(value));
  return quote && isEditorialDisclosure(firstParagraphText(node));
}

function collectBlocks(node, blocks) {
  if (!node || omitted(node) || disclosureNote(node)) return;
  if ('tagName' in node && /^h[1-6]$/.test(node.tagName)) {
    const text = clean(textOf(node));
    if (text) blocks.push({ type: 'heading', text });
    return;
  }
  if ('tagName' in node && node.tagName === 'p') {
    const text = clean(textOf(node));
    if (text && !isEditorialDisclosure(text)) blocks.push({ type: 'paragraph', text });
    return;
  }
  if ('childNodes' in node) for (const child of node.childNodes) collectBlocks(child, blocks);
}

function readerSentences(html, title) {
  const blocks = [];
  collectBlocks(parseFragment(String(html || '')), blocks);
  const normalizedTitle = clean(title).normalize('NFKC').toLowerCase();
  const usable = (block) => block.type === 'paragraph' && clean(block.text).normalize('NFKC').toLowerCase() !== normalizedTitle;
  const conclusionAt = blocks.findIndex((block) => block.type === 'heading' && conclusionHeading.test(block.text));
  if (conclusionAt >= 0) {
    const following = [];
    for (const block of blocks.slice(conclusionAt + 1)) {
      if (block.type === 'heading') break;
      if (usable(block)) following.push(block.text);
    }
    const conclusion = takeSentences(following.join(''));
    if (conclusion) return conclusion;
  }
  return takeSentences(blocks.filter(usable).map((block) => block.text).join(''));
}

function sectionHubDescription(page) {
  if (page?.kind !== 'section' || page.section !== 'docs') return '';
  const url = page.url || '';
  if (!url.startsWith('/docs/') || url === '/docs/') return '';
  const title = clean(page.title) || '这一目录';
  return `${title}专题：这一目录下的笔记与教程。`;
}

/**
 * @param {import('./types').ContentPage | { url?: string, title?: string, description?: string, summary?: string, html?: string, kind?: string, section?: string }} page
 * @returns {string}
 */
export function metaDescription(page) {
  const authored = clean(page?.description);
  if (authored && !isEditorialDisclosure(authored)) return limit(takeSentences(authored) || authored);
  const fromBody = readerSentences(page?.html, page?.title);
  if (fromBody && characters(fromBody).length >= 40) return fromBody;
  if (page?.url && namedDescriptions[page.url]) return namedDescriptions[page.url];
  const hub = sectionHubDescription(page);
  if (hub) return limit(hub);
  if (fromBody) return fromBody;
  const fromSummary = takeSentences(page?.summary);
  if (fromSummary) return fromSummary;
  return siteFallback;
}
