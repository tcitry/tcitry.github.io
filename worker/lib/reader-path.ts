import { articleStoragePath } from '../../src/lib/article-storage-path';

function invalid(): never {
  throw new Error('INVALID_INPUT');
}

// Reader state uses an encoded pathname as its key, including a trailing slash.
// Decode exactly once per segment, before applying any historical path alias.
export function readerPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 1_024 || !raw.startsWith('/')
      || raw.includes('//') || /[\\?#\u0000-\u0020\u007f]/u.test(raw)) invalid();

  const segments = raw.split('/').filter(Boolean).map(segment => {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return invalid();
    }
    if (decoded === '.' || decoded === '..' || /[/\\?#\u0000-\u001f\u007f\ud800-\udfff]/u.test(decoded)) invalid();
    return encodeURIComponent(decoded);
  });
  const pathname = segments.length ? '/' + segments.join('/') + '/' : '/';
  if (pathname.length > 1_024) invalid();
  return articleStoragePath(pathname);
}

export function readerTitle(raw: unknown): string {
  if (typeof raw !== 'string') invalid();
  const title = raw.trim();
  if (!title || title.length > 240 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(title)) invalid();
  return title;
}
