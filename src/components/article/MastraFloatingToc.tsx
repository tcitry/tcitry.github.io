import {useEffect, useRef, useState} from 'react';
import LayoutSideContentRight from '@gravity-ui/icons/LayoutSideContentRight';
import ListUl from '@gravity-ui/icons/ListUl';
import {flushSync} from 'react-dom';
import {FloatingToc} from '@heroui-pro/react';
import type {Heading} from '../../lib/types';
import './mastra-floating-toc.css';

const sidebarId = 'mastra-desktop-toc';
const wideViewport = '(width >= 90rem)';
const mediumViewport = '(width > 64rem) and (width < 90rem) and (height >= 28rem)';

export default function MastraFloatingToc({headings}: {headings: Heading[]}) {
  const [mode, setMode] = useState<'floating' | 'sidebar' | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const enabled = mode === 'floating';
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState('');
  const trigger = useRef<HTMLSpanElement>(null);
  const entryFocus = useRef(false);

  useEffect(() => {
    const sidebar = document.querySelector<HTMLElement>('main > .book-toc');
    if (!sidebar) return;
    sidebar.id = sidebarId;

    const originalSidebar = new URLSearchParams(location.search).get('toc') === 'sidebar';
    const medium = matchMedia(mediumViewport);
    const wide = matchMedia(wideViewport);
    const root = document.documentElement;
    const updateMode = () => {
      const assistantOpen = root.classList.contains('blog-chat-sidebar-open');
      if (!assistantOpen && medium.matches && !originalSidebar) {
        setMode('floating');
        return;
      }
      setOpen(false);
      setMode(!assistantOpen && wide.matches ? 'sidebar' : null);
    };
    const layout = new MutationObserver(updateMode);
    layout.observe(root, {attributes: true, attributeFilter: ['class']});
    medium.addEventListener('change', updateMode);
    wide.addEventListener('change', updateMode);
    updateMode();

    return () => {
      layout.disconnect();
      medium.removeEventListener('change', updateMode);
      wide.removeEventListener('change', updateMode);
      sidebar.removeAttribute('id');
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const sidebar = document.querySelector('.book-toc #TableOfContents');
    if (!sidebar) return;

    function syncHeading() {
      const href = sidebar?.querySelector('[aria-current="location"]')?.getAttribute('href');
      setActive(href ? decodeURIComponent(href.slice(1)) : '');
    }
    const observer = new MutationObserver(syncHeading);
    observer.observe(sidebar, {subtree: true, attributes: true, attributeFilter: ['aria-current']});
    syncHeading();
    return () => observer.disconnect();
  }, [enabled]);

  function toggleSidebar() {
    const article = document.querySelector('[data-article-reading]');
    const bounds = article?.getBoundingClientRect();
    const anchor = bounds && document.elementFromPoint(bounds.left + bounds.width / 3, Math.min(120, innerHeight / 3))
      ?.closest('h1,h2,h3,h4,h5,h6,p,li,pre,figure,table,blockquote');
    const readingBlock = anchor && article?.contains(anchor) ? anchor : null;
    const before = readingBlock?.getBoundingClientRect().top ?? 0;

    // Changing the column width reflows sections above the current paragraph.
    flushSync(() => setCollapsed(value => !value));
    if (readingBlock) {
      window.scrollBy({top: readingBlock.getBoundingClientRect().top - before, behavior: 'instant'});
    }
  }

  if (mode === 'sidebar') {
    const label = collapsed ? '展开目录' : '折叠目录';
    const Icon = collapsed ? ListUl : LayoutSideContentRight;
    return <button type="button" className="mastra-toc-toggle" data-mastra-toc-sidebar
      data-mastra-toc-collapsed={collapsed ? '' : undefined} data-pagefind-ignore
      aria-controls={sidebarId} aria-expanded={!collapsed} aria-label={label} title={label}
      onClick={toggleSidebar}>
      <Icon width={18} height={18} aria-hidden="true" focusable="false" />
    </button>;
  }

  if (!enabled || !headings.length) return null;

  const topLevel = Math.min(...headings.map(({depth}) => depth));
  const activeIndex = headings.findIndex(({slug}) => slug === active);
  const activeSection = headings.slice(0, activeIndex + 1).findLast(({depth}) => depth === topLevel)?.slug;

  function jumpTo(slug: string) {
    const heading = document.getElementById(slug);
    if (!heading) return;
    const hash = '#' + encodeURIComponent(slug);
    if (location.hash === hash) heading.scrollIntoView();
    else location.hash = hash;
    heading.tabIndex = -1;
    heading.focus({preventScroll: true});
    setOpen(false);
  }

  return <div className="mastra-floating-toc" data-mastra-floating-toc data-pagefind-ignore>
    <FloatingToc open={open} onOpenChange={setOpen} triggerMode="press" closeDelay={200}>
      <FloatingToc.Trigger ref={trigger} className="mastra-toc-trigger" aria-label="浮动目录" aria-expanded={open}
        onKeyDown={(event) => {
          if (!open && (event.key === 'Enter' || event.key === ' ')) entryFocus.current = true;
        }}>
        <span>目录</span>
        {headings.filter(({depth}) => depth === topLevel).map(({slug}) =>
          <FloatingToc.Bar key={slug} active={slug === activeSection} aria-hidden="true" />)}
      </FloatingToc.Trigger>
      <FloatingToc.Content className="mastra-toc-popover" placement="left top">
        <nav aria-label="Mastra 目录" ref={(node) => {
          if (!node || !entryFocus.current) return;
          entryFocus.current = false;
          const item = node.querySelector<HTMLElement>('[aria-current="location"]') ?? node.querySelector('button');
          item?.focus();
        }} onKeyDown={(event) => {
          if (event.key === 'Escape') trigger.current?.focus({preventScroll: true});
        }}>
          {headings.map(({slug, text, depth}) => <FloatingToc.Item key={slug} level={depth - topLevel + 1}
            aria-current={slug === active ? 'location' : undefined} active={slug === active} onClick={() => jumpTo(slug)}>
            {text}
          </FloatingToc.Item>)}
        </nav>
      </FloatingToc.Content>
    </FloatingToc>
  </div>;
}
