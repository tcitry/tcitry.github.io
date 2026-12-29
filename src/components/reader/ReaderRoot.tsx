import {ReaderSession, ReaderSignIn} from './reader-hooks-panels';
import {useReaderIdentity, useReaderAuth} from './reader-hooks';
import {Component, useEffect, useState, type ReactNode} from 'react';
import {AuthLoading} from '../auth/SignInPanel';
import AuthSyncRetry from '../auth/AuthSyncRetry';
import {AUTH_BOOKMARK_UNAVAILABLE} from '../auth/convex-auth-control';
import ArticleReader from './ArticleReader';
import ReaderLibrary from './ReaderLibrary';
import surfaceStyles from '../demos/DemoSurface.module.css';
import './reader.css';
import './reader-shell.css';

interface ReaderProps {pathname?: string; title?: string; library?: boolean}

class ReaderBoundary extends Component<{children: ReactNode}, {failed: boolean}> {
  state = {failed: false};
  static getDerivedStateFromError() { return {failed: true}; }
  render() {
    return this.state.failed
      ? <p role="alert">收藏暂时无法加载，请稍后刷新页面重试。</p>
      : this.props.children;
  }
}

function ReaderAccount(props: ReaderProps) {
  const {isLoaded, userId, sessionId} = useReaderIdentity();
  const {isAuthenticated, isLoading} = useReaderAuth();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!isLoading) return;
    const timeout = window.setTimeout(() => setSlow(true), 15000);
    return () => window.clearTimeout(timeout);
  }, [isLoading, sessionId]);

  if (!isLoaded) return <AuthLoading label="正在加载登录…" />;

  return <>
    {!userId
      ? <ReaderSignIn
        title="登录后收藏"
        description="登录后收藏文章，并查看你的收藏。"
        action
      />
      : isLoading
        ? <AuthLoading label={slow ? '连接仍在进行中，请检查网络或稍后刷新。' : '正在加载收藏…'} />
        : isAuthenticated
          ? <ReaderBoundary key={`${userId}:${sessionId}`}>
            {props.pathname && <ArticleReader pathname={props.pathname} title={props.title!} />}
            {props.library && <ReaderLibrary />}
          </ReaderBoundary>
          : <AuthSyncRetry message={AUTH_BOOKMARK_UNAVAILABLE} onRetry={() => window.location.reload()} />}
  </>;
}

export default function ReaderRoot(props: ReaderProps) {
  return <section className={`${surfaceStyles.surface} reader-shell`} aria-label={props.library ? '收藏' : '文章收藏工具'}
    data-book-island data-reader-root data-pagefind-ignore data-sentry-mask>
    <ReaderBoundary>
      <ReaderSession fallback={<p className="reader-account-hint">收藏功能尚未开放。</p>}>
        <ReaderAccount {...props} />
      </ReaderSession>
    </ReaderBoundary>
  </section>;
}
