import {parseFragment} from 'parse5';
import {getTimelinePresentation} from '../components/book/timeline-presentation.ts';

const colors = {
  pinned: '#0055bb',
  star: '#956110',
  x: '#1a56a8',
  like: '#c4324a',
  publish: '#0f6e8a',
  weekly: '#8d3d4a',
  repository: '#30745a',
  media: '#6b4c9a',
  image: '#6b4c9a',
  code: '#30745a',
  link: '#0055bb',
  note: '#6b7280',
};

const markers = new Map([
  ['⭐ Starred Github Repo', 'star'],
  ['🐦 Posted on X', 'x'],
  ['❤️ Liked on X', 'like'],
  ['📝 Published on site', 'publish'],
  ['📰 Weekly published', 'weekly'],
]);

const githubSections = new Set([
  'about', 'account', 'apps', 'codespaces', 'collections', 'contact', 'copilot',
  'customer-stories', 'discussions', 'education', 'enterprise', 'events', 'explore',
  'features', 'issues', 'join', 'login', 'logout', 'marketplace', 'new',
  'notifications', 'org', 'orgs', 'organizations', 'pricing', 'projects', 'pulls',
  'readme', 'search', 'security', 'settings', 'signup', 'site', 'solutions',
  'sponsors', 'support', 'team', 'teams', 'topics', 'trending',
]);

function text(node) {
  if (!node) return '';
  if (node.nodeName === '#text') return node.value || '';
  if (['pre', 'code', 'script', 'style'].includes(node.tagName)) return '';
  return (node.childNodes || []).map(text).join('');
}

function plain(node) {
  return text(node).replace(/\s+/g, ' ').trim();
}

function caption(node) {
  return plain(node).replace(/^#\s*/, '').replace(/\s*#$/, '');
}

function clip(value, max) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

function hrefOf(node) {
  return node?.attrs?.find((attr) => attr.name === 'href')?.value || '';
}

function httpUrl(value) {
  if (!value || !/^https?:\/\//i.test(value.trim())) return;
  try {
    const url = new URL(value.trim());
    if (url.hostname && (url.protocol === 'https:' || url.protocol === 'http:')) return url;
  } catch { /* Relative or malformed links are not calendar subjects. */ }
}

function githubRepo(value) {
  const url = httpUrl(value);
  if (!url || url.protocol !== 'https:' || url.hostname !== 'github.com') return;
  const [owner, repo] = url.pathname.split('/').filter(Boolean);
  if (!owner || !repo || githubSections.has(owner.toLowerCase())) return;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(owner)) return;
  if (!/^[a-z0-9_.-]+$/i.test(repo) || repo.endsWith('.git') || /^\.{1,2}$/.test(repo)) return;
  return `${owner}/${repo}`;
}

function xAuthor(value) {
  const url = httpUrl(value);
  if (!url || !['x.com', 'www.x.com'].includes(url.hostname)) return;
  const match = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/\d+/);
  if (!match || match[1] === 'i') return;
  return `@${match[1]}`;
}

function hostLabel(value) {
  const url = httpUrl(value);
  if (!url) return '';
  return url.hostname.replace(/^www\./, '');
}

function visibleLabel(node) {
  const visible = plain(node);
  if (visible && visible !== '#' && !/^https?:\/\//i.test(visible)) return visible;
  return '';
}

function subject(node) {
  const href = hrefOf(node);
  return visibleLabel(node) || githubRepo(href) || xAuthor(href) || hostLabel(href);
}

function firstAnchor(node) {
  if (!node) return;
  if (node.tagName === 'a' && hrefOf(node)) return node;
  for (const child of node.childNodes || []) {
    const found = firstAnchor(child);
    if (found) return found;
  }
}

function mention(value) {
  const match = value.match(/^@([A-Za-z0-9_]{1,15})(?:（[^）]{1,40}）)?\s*[：:]\s*(.+)$/);
  if (!match) return;
  return {author: `@${match[1]}`, topic: match[2].trim()};
}

function usefulProse(value) {
  if (!value || markers.has(value) || value === '关联阅读') return '';
  if (/^https?:\/\//i.test(value) || value.startsWith('原描述')) return '';
  return value;
}

function blocks(nodes) {
  const list = [];
  for (const node of nodes || []) {
    if (node.nodeName === '#text' && !node.value.trim()) continue;
    if (node.nodeName === '#comment') continue;
    list.push(node);
  }
  return list;
}

function sections(html) {
  const fragment = parseFragment(String(html || ''));
  const groups = [];
  let current = {kind: '', nodes: []};
  for (const node of blocks(fragment.childNodes)) {
    const kind = markers.get(caption(node)) || '';
    if (kind && ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(node.tagName)) {
      if (current.kind || current.nodes.length) groups.push(current);
      current = {kind, nodes: []};
      continue;
    }
    current.nodes.push(node);
  }
  if (current.kind || current.nodes.length) groups.push(current);
  return groups;
}

function proseLines(nodes) {
  const lines = [];
  for (const node of blocks(nodes)) {
    if (!['p', 'li'].includes(node.tagName)) continue;
    const value = usefulProse(plain(node));
    if (value && !firstAnchor(node)) lines.push(value);
  }
  return lines;
}

function starEntries(nodes) {
  const repos = [];
  const names = [];
  function visit(node) {
    if (node.tagName === 'a') {
      const repo = githubRepo(hrefOf(node));
      const label = subject(node);
      if (repo) repos.push(repo);
      else if (label) names.push(label);
      return;
    }
    for (const child of node.childNodes || []) visit(child);
  }
  nodes.forEach(visit);
  const blurb = proseLines(nodes)[0] || '';
  const titles = [...new Set(repos.length ? repos : names)];
  return titles.map((title) => ({title, short: title, detail: blurb ? `${title} — ${clip(blurb, 72)}` : title}));
}

function statusEntries(nodes) {
  const entries = [];
  const rows = [];
  function visit(node) {
    if (['p', 'li'].includes(node.tagName)) rows.push(node);
    else for (const child of node.childNodes || []) visit(child);
  }
  nodes.forEach(visit);
  for (let index = 0; index < rows.length; index += 1) {
    const anchor = firstAnchor(rows[index]);
    const author = xAuthor(hrefOf(anchor));
    if (!author) continue;
    const note = usefulProse(plain(rows[index + 1]));
    const parsed = note ? mention(note) : undefined;
    const who = parsed?.author || author;
    const topic = parsed?.topic || '';
    entries.push({
      short: who,
      title: topic ? `${who} · ${clip(topic, 24)}` : who,
      detail: topic ? `${who}：${clip(topic, 80)}` : who,
    });
    if (parsed) index += 1;
  }
  return entries;
}

function publishEntries(nodes) {
  const entries = [];
  let related = false;
  const prose = [];
  for (const node of blocks(nodes)) {
    if (caption(node) === '关联阅读') {
      related = true;
      continue;
    }
    if (related && ['ul', 'ol'].includes(node.tagName)) continue;
    const anchor = firstAnchor(node);
    const label = anchor && !related ? subject(anchor) : '';
    if (label && !xAuthor(hrefOf(anchor))) {
      entries.push({title: label, short: clip(label, 18), detail: label});
      continue;
    }
    const line = usefulProse(plain(node));
    if (line && !anchor) prose.push(line);
  }
  const blurb = prose[0] || '';
  if (entries.length === 0 && blurb) return [{title: clip(blurb, 36), short: clip(blurb, 18), detail: clip(blurb, 80)}];
  return entries.map((entry) => ({...entry, detail: blurb ? `${entry.title} — ${clip(blurb, 72)}` : entry.detail}));
}

function linkEntries(nodes) {
  const entries = [];
  const rows = blocks(nodes);
  for (let index = 0; index < rows.length; index += 1) {
    const node = rows[index];
    if (caption(node) === '关联阅读') continue;
    const anchor = firstAnchor(node);
    const next = usefulProse(plain(rows[index + 1]));
    if (anchor && /^https?:\/\//i.test(plain(node)) && next && !firstAnchor(rows[index + 1])) {
      const host = hostLabel(hrefOf(anchor)) || subject(anchor);
      entries.push({title: clip(next, 36), short: clip(next, 18), detail: host ? `${host} — ${clip(next, 80)}` : clip(next, 80)});
      index += 1;
      continue;
    }
    if (anchor) {
      const label = subject(anchor);
      if (label) entries.push({title: label, short: clip(label, 18), detail: label});
    } else {
      const line = usefulProse(plain(node));
      if (line) entries.push({title: clip(line, 36), short: clip(line, 18), detail: clip(line, 80)});
    }
  }
  const seen = new Set();
  return entries.filter((entry) => {
    if (seen.has(entry.title)) return false;
    seen.add(entry.title);
    return true;
  });
}

function entriesFor(section) {
  if (section.kind === 'star' || section.kind === 'repository') return starEntries(section.nodes);
  if (section.kind === 'x' || section.kind === 'like') return statusEntries(section.nodes);
  if (section.kind === 'publish' || section.kind === 'weekly') return publishEntries(section.nodes);
  return linkEntries(section.nodes);
}

function eventShort(entry) {
  return entry.short || entry.title;
}

function summarize(entries, fallback) {
  const items = entries.filter((entry) => entry.title);
  if (items.length === 0) return {title: fallback, detail: fallback};
  const shorts = items.map((entry) => clip(eventShort(entry), 22));
  let title = clip(items[0].title, 36);
  if (items.length === 2 && `${shorts[0]} · ${shorts[1]}`.length <= 40) title = `${shorts[0]} · ${shorts[1]}`;
  else if (items.length > 1) title = `${shorts[0]} 等 ${items.length} 项`;
  const shown = items.slice(0, 8).map((entry) => entry.detail || entry.title);
  const hidden = items.length - shown.length;
  const detail = hidden > 0 ? `${shown.join('\n')}\n其余 ${hidden} 项` : shown.join('\n');
  return {title, detail};
}

/** Read-only calendar events for the public timeline. Undated blocks are skipped. */
export function buildTimelineAgenda(items) {
  const events = [];
  for (const item of Array.isArray(items) ? items : []) {
    const match = String(item?.label || '').match(/(\d{4})-(\d{2})-(\d{2})/);
    if (!match || !item?.id) continue;
    const presentation = getTimelinePresentation({html: String(item.html || ''), label: String(item.label)});
    const summary = summarize(sections(item.html).flatMap(entriesFor), presentation.label);
    events.push({
      id: String(item.id),
      title: summary.title,
      detail: summary.detail,
      date: `${match[1]}-${match[2]}-${match[3]}`,
      kind: presentation.kind,
      color: colors[presentation.kind] || colors.note,
    });
  }
  events.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title, 'zh-CN'));
  const latest = events[events.length - 1];
  return {
    events,
    focus: latest ? {year: Number(latest.date.slice(0, 4)), month: Number(latest.date.slice(5, 7)), day: Number(latest.date.slice(8, 10))} : null,
  };
}

const graphemes = new Intl.Segmenter('zh', {granularity: 'grapheme'});

function compactTopic(value) {
  const topic = value.replace(/\s+/g, ' ').trim();
  const chars = [];
  for (const {segment} of graphemes.segment(topic)) {
    chars.push(segment);
    if (chars.length > 10) break;
  }
  if (chars.length <= 10) return topic;
  const phrase = topic.split(/[：:，。！？、｜]| [—·-] /, 1)[0];
  if (phrase.length >= 3 && phrase.length <= 10) return phrase;
  return chars.slice(0, 9).join('').trimEnd() + '…';
}

/** One subject per date. Authored summaries can disambiguate long or mixed entries. */
export function timelineTocSummary({title, html}, summaries) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(title)) return '';
  const authored = summaries?.[title];
  if (typeof authored === 'string' && authored.trim()) return compactTopic(authored);

  for (const {nodes} of sections(html)) {
    for (const node of nodes) {
      if (caption(node) === '关联阅读') break;
      if (['blockquote', 'pre', 'script', 'style'].includes(node.tagName)) continue;
      const anchor = firstAnchor(node);
      const href = hrefOf(anchor);
      const line = usefulProse(caption(node))
        .split(/https?:\/\//i)[0]
        .replace(/^@\w+(?:（[^）]*）)?[：:\s]*/, '').trim();
      if (line && !/^\d{1,2}:\d{2}$/.test(line)) return compactTopic(line);
      if (xAuthor(href)) continue; // The following paragraph describes the post.
      const repo = githubRepo(href);
      const subject = repo ? repo.split('/')[1] : hostLabel(href);
      if (subject) return compactTopic(subject);
    }
  }
  return compactTopic(getTimelinePresentation({label: title, html}).label);
}
