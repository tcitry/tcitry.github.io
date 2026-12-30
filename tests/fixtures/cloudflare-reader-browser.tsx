import {useEffect, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import Provider from '../../src/components/auth/BlogClerkProvider';
import {createClerkWorkerSession} from '../../src/components/auth/worker-session';
import {createWorkerBookmarks} from '../../src/components/reader/worker-bookmarks';
import {createWorkerAttachments} from '../../src/components/comments/worker-attachments';
import {WorkerReaderProvider} from '../../src/components/reader/worker-reader-hooks';
import ReadingMarkControl from '../../src/components/reader/ReadingMarkControl';
import ReadingMarksPanel from '../../src/components/reader/ReadingMarksPanel';
import BookmarkButton from '../../src/components/reader/BookmarkButton';
import ReaderLibrary from '../../src/components/reader/ReaderLibrary';
import ReaderAnnotations from '../../src/components/reader/ReaderAnnotations';
import TextAnnotationsPanel from '../../src/components/reader/TextAnnotationsPanel';
import {mountSelectionTools} from '../../src/scripts/selection-tools.mjs';

declare global {
  interface Window {
    Clerk: Parameters<typeof createClerkWorkerSession>[0];
    fixture: ReturnType<typeof createClerkWorkerSession>;
    makeSession: () => Window['fixture'];
    makeBookmarks: typeof createWorkerBookmarks;
    makeAttachments: typeof createWorkerAttachments;
    showReader: (title: string | null) => void;
  }
}

const pathname = '/docs/Linux/Golang/00-overview/';

function ReaderFixture() {
  const [title, setTitle] = useState<string | null>(null);
  const widget = useRef<HTMLDivElement>(null);
  useEffect(() => {
    window.showReader = setTitle;
    const controller = new AbortController();
    const tools = mountSelectionTools({
      widget: widget.current!, signal: controller.signal,
      onAction: detail => document.dispatchEvent(new CustomEvent('blog:text-annotation', {detail})),
    });
    return () => { controller.abort(); tools.destroy(); };
  }, []);
  return <>
    <main><div className="book-page"><article className="markdown">
      <p>高亮示例文本</p><p>笔记示例文本</p>
    </article></div></main>
    <div ref={widget} data-blog-chat-widget data-reader-pathname={pathname} data-reader-title={title}>
      <div data-selection-tools hidden>
        <button data-selection-action="highlight">高亮</button>
        <button data-selection-action="note">写笔记</button>
      </div>
      <button data-chat-launcher>助手</button>
    </div>
    {title && widget.current && <WorkerReaderProvider session={window.fixture}>
      <BookmarkButton pathname={pathname} title={title} tooltipContainer={null} />
      <ReaderLibrary />
      <ReadingMarkControl pathname={pathname} title={title} container={null} />
      <ReadingMarksPanel />
      <ReaderAnnotations launcher={widget.current} />
      <TextAnnotationsPanel pathname={pathname} />
    </WorkerReaderProvider>}
  </>;
}

window.makeSession = () => createClerkWorkerSession(window.Clerk);
window.makeBookmarks = createWorkerBookmarks;
window.makeAttachments = createWorkerAttachments;
createRoot(document.getElementById('app')!).render(<Provider><ReaderFixture /></Provider>);
