import {useEffect, useRef, useState} from 'react';
import {FloatingToc} from '@heroui-pro/react';
import type {Heading} from '../../lib/types';
import './mastra-floating-toc.css';

const mediumViewport = '(width > 64rem) and (width < 90rem) and (height >= 28rem)';

export default function MastraFloatingToc({headings}: {headings: Heading[]}) {
  const [enabled, setEnabled] = useState(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState('');
  const trigger = useRef<HTMLSpanElement>(null);
  const entryFocus = useRef(false);

  useEffect(() => {
    if (new URLSearchParams(location.search).get('toc') === 'sidebar') return;

    const media = matchMedia(mediumViewport);
    const root = document.documentElement;
    const updateEnabled = () => {
      const visible = media.matches && !root.classList.contains('blog-chat-sidebar-open');
      setEnabled(visible);
      if (!visible) setOpen(false);
    };
    const layout = new MutationObserver(updateEnabled);
    layout.observe(root, {attributes: true, attributeFilter: ['class']});
    media.addEventListener('change', updateEnabled);
    updateEnabled();

    return () => {
      layout.disconnect();
      media.removeEventListener('change', updateEnabled);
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
