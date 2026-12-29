import {api, useReaderAuth, useReaderQuery} from './reader-hooks';
import {useId, useState} from 'react';
import surface from '../demos/DemoSurface.module.css';
import styles from './ReaderPanel.module.css';
import BookmarkButton from './BookmarkButton';
import ReadingProgress from './ReadingProgress';
import './reader.css';

interface ArticleReaderProps {
  pathname: string;
  title: string;
}

export default function ArticleReader({pathname, title}: ArticleReaderProps) {
  const {isAuthenticated} = useReaderAuth();
  const {data: page} = useReaderQuery(api.reader.getPage, isAuthenticated ? {pathname} : 'skip');
  const [tooltipContainer, setTooltipContainer] = useState<HTMLElement | null>(null);
  const titleId = useId();

  return <section ref={setTooltipContainer} className={`${surface.surface} ${styles.panel} ${styles.currentArticle}`} aria-label="文章阅读与收藏" data-reader-article data-book-island data-sentry-mask data-pagefind-ignore>
    <ReadingProgress />
    <div className={styles.currentRow}>
      <div className={styles.currentText}>
        <div className={styles.currentLabel}>当前文章{page?.bookmarked && <span> · 已收藏</span>}</div>
        <p id={titleId} className={styles.currentTitle}>{title}</p>
      </div>
      <BookmarkButton pathname={pathname} title={title} tooltipContainer={tooltipContainer} describedBy={titleId} />
    </div>
  </section>;
}
