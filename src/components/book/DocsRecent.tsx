import Cloud from '@gravity-ui/icons/Cloud';
import Code from '@gravity-ui/icons/Code';
import CodePullRequest from '@gravity-ui/icons/CodePullRequest';
import Cpu from '@gravity-ui/icons/Cpu';
import FileText from '@gravity-ui/icons/FileText';
import {Chip, Link} from '@heroui/react';
import {Timeline} from '@heroui-pro/react/timeline';
import './docs-insights.css';

const sectionIcons = new Map<string, typeof FileText>([
  ['AI', Cpu],
  ['Frontend', Code],
  ['Git', CodePullRequest],
  ['Cloudflare', Cloud],
]);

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
    {items.map((item) => {
      const Icon = sectionIcons.get(item.section) ?? FileText;
      return <Timeline.Item key={item.href} align="center">
        <Timeline.Marker aria-hidden="true">
          <Icon />
        </Timeline.Marker>
        <Timeline.Content className="flex flex-row flex-wrap items-center gap-1">
          <h3 className="text-foreground m-0 min-w-0 text-xs leading-tight font-medium">
            <Link className="max-w-full text-xs leading-tight whitespace-normal no-underline hover:underline decoration-muted/50 decoration-1 underline-offset-4" href={item.href}>{item.title}</Link>
          </h3>
          {item.section ? <Chip size="sm" variant="soft" data-docs-pill>
            <Chip.Label>{item.section}</Chip.Label>
          </Chip> : null}
          {item.words ? <p className="text-muted m-0 text-xs leading-snug" data-docs-words>{item.words} 字 · {item.minutes} 分钟</p> : null}
          {item.date ? <time className="text-muted shrink-0 text-xs leading-tight sm:ml-auto" dateTime={item.date}>{item.date}</time> : null}
        </Timeline.Content>
      </Timeline.Item>;
    })}
  </Timeline>;
}
