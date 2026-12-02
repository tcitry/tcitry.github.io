import {Timeline} from '@heroui-pro/react/timeline';
import './docs-insights.css';

export interface DocsRecentItem {
  href: string;
  title: string;
  date: string;
  section: string;
  words?: number;
  minutes?: number;
}

/** Dated article list. Plain links stay in the server HTML. */
export default function DocsRecent({items, empty = '暂无已发布文档'}: {items: DocsRecentItem[]; empty?: string}) {
  if (items.length === 0) return <p className="docs-index__empty">{empty}</p>;
  return <Timeline className="docs-index__recent" aria-label="最近更新" data-docs-recent data-book-island density="compact" itemAlign="center" size="sm">
    {items.map((item) => <Timeline.Item key={item.href}>
      <Timeline.Marker />
      <Timeline.Content>
        <div className="docs-index__recent-row">
          {item.date ? <time dateTime={item.date}>{item.date}</time> : null}
          <a href={item.href}>{item.title}</a>
          {item.section ? <span className="docs-index__section" data-docs-pill>{item.section}</span> : null}
          {item.words ? <span className="docs-index__meta" data-docs-words>{item.words} 字 · {item.minutes} 分钟</span> : null}
        </div>
      </Timeline.Content>
    </Timeline.Item>)}
  </Timeline>;
}
