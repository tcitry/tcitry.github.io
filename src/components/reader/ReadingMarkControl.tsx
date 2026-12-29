import {api, useReaderIdentity, useReaderAuth, useReaderQuery, useReaderMutation, useReaderRetry} from './reader-hooks';
import {useState} from 'react';
import {Button} from '@heroui/react';
import {convexAuthControlState, retryConvexAuth} from '../auth/convex-auth-control';
import ReadingStatusMenu, {type ReadingStatus} from './ReadingStatusMenu';
import styles from './ReaderPanel.module.css';

export default function ReadingMarkControl({pathname, title, container}: {pathname: string; title: string; container: HTMLElement | null}) {
  const {isLoaded, userId} = useReaderIdentity();
  const {isAuthenticated, isLoading} = useReaderAuth();
  const refreshToken = useReaderRetry();
  const authState = convexAuthControlState({userId, isLoaded, isAuthenticated, isLoading});
  const {data: mark, failed, retry} = useReaderQuery(api.reader.getReadingMark, isAuthenticated ? {pathname} : 'skip');
  const setMark = useReaderMutation(api.reader.setReadingMark);
  const clearMark = useReaderMutation(api.reader.clearReadingMark);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function save(status: ReadingStatus | null) {
    if (authState !== 'ready' || !mark || saving) return;
    setSaving(true);
    setError('');
    try {
      if (status === null) await clearMark({pathname});
      else await setMark({pathname, title, status});
    } catch {setError('阅读标记未能保存，请稍后重试。');}
    finally {setSaving(false);}
  }

  if (!isLoaded || !userId) return null;

  return <div className={styles.readingAction} data-reading-mark data-sentry-mask data-pagefind-ignore>
    {failed ? <Button size="sm" variant="outline" onPress={retry}>重试读取阅读标记</Button> : authState === 'unavailable'
      ? <Button size="sm" variant="outline" onPress={() => retryConvexAuth(refreshToken)}>重试同步阅读标记</Button>
      : <ReadingStatusMenu value={mark?.status ?? null} emptyLabel="未标记" label="阅读标记"
        disabled={authState === 'connecting' || !mark || saving} pending={saving} container={container}
        onChange={status => {void save(status);}} />}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </div>;
}
