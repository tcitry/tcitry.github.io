import ListUl from '@gravity-ui/icons/ListUl';
import {useEffect, useRef, useState} from 'react';
import {FloatingToc} from '@heroui-pro/react';
import type {Heading} from '../../lib/types';
import './article-floating-toc.css';

const narrowViewport = '(width <= 64rem)';
const mediumViewport = '(width > 64rem) and (width < 90rem) and (height >= 28rem)';
export const floatingTocViewport = `${narrowViewport}, ${mediumViewport}`;

export default function ArticleFloatingToc({headings}: {headings: Heading[]}) {
  const [mode, setMode] = useState<'narrow' | 'medium' | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState('');
  const trigger = useRef<HTMLSpanElement>(null);
  const entryFocus = useRef(false);

  useEffect(() => {
    if (new URLSearchParams(location.search).get('toc') === 'sidebar') return;

    const media = matchMedia(floatingTocViewport);
    const narrow = matchMedia(narrowViewport);
    const root = document.documentElement;
    const updateMode = () => {
      const visible = media.matches && !root.classList.contains('blog-chat-sidebar-open');
      setMode(visible ? (narrow.matches ? 'narrow' : 'medium') : null);
      if (!visible) setOpen(false);
    };
    const updateViewport = () => {
      setOpen(false);
      updateMode();
    };
    const layout = new MutationObserver(updateMode);
    layout.observe(root, {attributes: true, attributeFilter: ['class']});
    media.addEventListener('change', updateViewport);
    narrow.addEventListener('change', updateViewport);
    updateMode();

    return () => {
      layout.disconnect();
      media.removeEventListener('change', updateViewport);
      narrow.removeEventListener('change', updateViewport);
    };
  }, []);

  const enabled = mode !== null;
  useEffect(() => {
    if (!enabled) return;
    const sidebar = document.querySelector('.book-toc #TableOfContents');
    if (!sidebar) return;

    function syncHeading() {
      const link = sidebar?.querySelector<HTMLAnchorElement>('[aria-current="location"]');
      setActive(link ? decodeURIComponent(link.hash.slice(1)) : '');
    }
    const observer = new MutationObserver(syncHeading);
    observer.observe(sidebar, {subtree: true, attributes: true, attributeFilter: ['aria-current']});
    syncHeading();
    return () => observer.disconnect();
  }, [enabled]);

  if (!mode || !headings.length) return null;

  const narrow = mode === 'narrow';
  const topLevel = Math.min(...headings.map(({depth}) => depth));
  const sections = headings.filter(({depth}) => depth === topLevel);
  const activeIndex = headings.findIndex(({slug}) => slug === active);
  const activeSection = headings.slice(0, activeIndex + 1).findLast(({depth}) => depth === topLevel)?.slug;
  const sectionIndex = sections.findIndex(({slug}) => slug === activeSection);
  const barCount = Math.min(sections.length, 9);
  const activeBar = Math.floor(sectionIndex * barCount / sections.length);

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

  return <div className="article-floating-toc" data-article-floating-toc={mode} data-pagefind-ignore>
    <FloatingToc open={open} onOpenChange={setOpen} triggerMode="press" closeDelay={200}>
      <FloatingToc.Trigger ref={trigger} className="article-toc-trigger" aria-label="浮动目录" aria-expanded={open}
        onKeyDown={(event) => {
          if (!open && (event.key === 'Enter' || event.key === ' ')) entryFocus.current = true;
        }}>
        {narrow ? <ListUl width={20} height={20} aria-hidden="true" focusable="false" /> : <>
          <span>目录</span>
          {Array.from({length: barCount}, (_, index) =>
            <FloatingToc.Bar key={index} active={index === activeBar} aria-hidden="true" />)}
        </>}
      </FloatingToc.Trigger>
      <FloatingToc.Content className="article-toc-popover" placement={narrow ? 'bottom right' : 'left top'}>
        <nav aria-label="文章目录" ref={(node) => {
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
