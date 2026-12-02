import { getTimelinePresentation } from '../components/book/timeline-presentation.ts';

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

function linkTitle(html) {
  const match = String(html || '').match(/<a\b[^>]*>([^<]{1,48})<\/a>/i);
  const text = match?.[1]?.replace(/\s+/g, ' ').trim() || '';
  if (!text || text === '#' || /^https?:/i.test(text)) return '';
  return text;
}

/** Read-only calendar events for the public timeline. Undated blocks are skipped. */
export function buildTimelineAgenda(items) {
  const events = [];
  for (const item of Array.isArray(items) ? items : []) {
    const match = String(item?.label || '').match(/(\d{4})-(\d{2})-(\d{2})/);
    if (!match || !item?.id) continue;
    const presentation = getTimelinePresentation({ html: String(item.html || ''), label: String(item.label) });
    events.push({
      id: String(item.id),
      title: linkTitle(item.html) || presentation.label,
      date: `${match[1]}-${match[2]}-${match[3]}`,
      kind: presentation.kind,
      color: colors[presentation.kind] || colors.note,
    });
  }
  events.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title, 'zh-CN'));
  const latest = events[events.length - 1];
  return {
    events,
    focus: latest ? { year: Number(latest.date.slice(0, 4)), month: Number(latest.date.slice(5, 7)), day: Number(latest.date.slice(8, 10)) } : null,
  };
}
