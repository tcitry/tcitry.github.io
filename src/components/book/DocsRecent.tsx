import FileText from '@gravity-ui/icons/FileText';
import {Chip, Link} from '@heroui/react';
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
  return <Timeline aria-label="最近更新" data-docs-recent data-book-island density="compact" size="sm">
    {items.map((item) => <Timeline.Item key={item.href} align="center">
      <Timeline.Marker aria-hidden="true">
        <FileText />
      </Timeline.Marker>
      <Timeline.Content>
        <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="text-foreground m-0 min-w-0 text-xs leading-5 font-medium">
                <Link className="max-w-full text-xs whitespace-normal" href={item.href}>{item.title}</Link>
              </h3>
              {item.section ? <Chip size="sm" variant="soft" data-docs-pill>
                <Chip.Label>{item.section}</Chip.Label>
              </Chip> : null}
            </div>
            {item.words ? <p className="text-muted m-0 mt-1 text-xs leading-5" data-docs-words>{item.words} 字 · {item.minutes} 分钟</p> : null}
          </div>
          {item.date ? <time className="text-muted shrink-0 text-xs leading-5" dateTime={item.date}>{item.date}</time> : null}
        </div>
      </Timeline.Content>
    </Timeline.Item>)}
  </Timeline>;
}
