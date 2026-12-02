/**
 * ByAI editorial disclosures are reader notes, not the article's claim.
 * Detection is shared by meta descriptions and the render-time move that
 * places a leading disclaimer after the body.
 */

const disclosure = /^(?:AI\s*(?:参与|辅助|生成|使用)说明|AI[- ]assisted (?:editing|content) disclosure|This article is extracted from the chat log with AI|说明[:：]\s*本文由\s*(?:Codex|ChatGPT|AI)\b.*(?:辅助生成|AI\s*生成|整理内容|非作者原创)|\d{4}-\d{2}-\d{2}\s*修订[（(]Agent[:：])/iu;

export function isEditorialDisclosure(text) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > 0 && disclosure.test(line);
}

function fenceMarker(line) {
  const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
  return match ? match[1] : '';
}

function isImportLine(line) {
  return /^\s*(?:import|export)\s/.test(line);
}

function stripLeadMarkup(line) {
  return line
    .replace(/^\s{0,3}>\s?/, '')
    .replace(/^\s{0,3}<\/?(?:p|blockquote)\b[^>]*>/gi, '')
    .replace(/^[*_]{1,3}/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function readBlock(lines, start) {
  const line = lines[start] ?? '';
  const fence = fenceMarker(line);
  if (fence) {
    let index = start + 1;
    const mark = fence[0];
    while (index < lines.length) {
      const closing = new RegExp(`^\\s{0,3}${mark}{${fence.length},}\\s*$`).test(lines[index]);
      index += 1;
      if (closing) break;
    }
    return { text: lines.slice(start, index).join('\n'), next: index, skip: true };
  }
  const html = /^\s{0,3}<(p|blockquote)\b/i.exec(line);
  if (html) {
    const tag = html[1];
    const close = new RegExp(`</${tag}>`, 'i');
    let index = start + 1;
    if (close.test(line)) return { text: line, next: index, skip: false };
    while (index < lines.length && !close.test(lines[index - 1]) && lines[index].trim() !== '') index += 1;
    if (index < lines.length && close.test(lines[index])) index += 1;
    return { text: lines.slice(start, index).join('\n'), next: index, skip: false };
  }
  if (/^\s{0,3}>/.test(line)) {
    let index = start + 1;
    while (index < lines.length && /^\s{0,3}>/.test(lines[index])) index += 1;
    return { text: lines.slice(start, index).join('\n'), next: index, skip: false };
  }
  const structural = /^\s{0,3}#{1,6}\s/.test(line)
    || /^\s{0,3}(?:[-*+]|\d+[.)])\s/.test(line)
    || /^\s*\|/.test(line);
  let index = start + 1;
  while (index < lines.length && lines[index].trim() !== '') index += 1;
  return { text: lines.slice(start, index).join('\n'), next: index, skip: structural };
}

function blockDiscloses(block) {
  if (!block || block.skip) return false;
  const lead = block.text.split('\n').map(stripLeadMarkup).find(Boolean) ?? '';
  return isEditorialDisclosure(lead);
}

/**
 * Move a leading run of disclaimer paragraphs or blockquotes to the end.
 * A disclaimer that is already after the body stays put. Fenced code,
 * headings and the ByAI tag line are not disclaimers.
 *
 * @param {string} markdown
 * @returns {string}
 */
export function relocateLeadingDisclaimers(markdown) {
  const original = String(markdown ?? '');
  if (!original.trim()) return original;
  const lines = original.replace(/\r\n/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length && lines[index].trim() === '') index += 1;
  while (index < lines.length && isImportLine(lines[index])) {
    while (index < lines.length && lines[index].trim() !== '') index += 1;
    while (index < lines.length && lines[index].trim() === '') index += 1;
  }
  const contentStart = index;
  const blocks = [];
  while (blocks.length < 3 && index < lines.length) {
    const block = readBlock(lines, index);
    if (!blockDiscloses(block)) break;
    blocks.push(block);
    index = block.next;
    while (index < lines.length && lines[index].trim() === '') index += 1;
  }
  if (!blocks.length) return original;
  const rest = lines.slice(blocks.at(-1).next).join('\n').replace(/^\n+/, '');
  if (!rest.trim()) return original;
  const preamble = lines.slice(0, contentStart).join('\n').replace(/\s+$/, '');
  const moved = blocks.map((block) => block.text.replace(/\s+$/, '')).join('\n\n');
  const body = [preamble, rest.replace(/\s+$/, ''), moved].filter((part) => part !== '').join('\n\n');
  return body + (original.endsWith('\n') || original.endsWith('\r\n') ? '\n' : '');
}
