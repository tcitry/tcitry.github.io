import {clearAnnotationDraft, readAnnotationDraft, saveAnnotationDraft} from '../../scripts/annotation-draft.mjs';
import type {Session} from './worker-reader';

export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const key = 'blog-worker-reader-draft-v1';

function stored(tab: DraftStorage | null): {scope: string; value: string} | null {
  try {
    const record = JSON.parse(tab?.getItem(key) || 'null');
    if (typeof record?.scope === 'string' && typeof record.value === 'string') return record;
  } catch { /* Storage may be inaccessible in private windows. */ }
  return null;
}

function remove(tab: DraftStorage | null) {
  try { tab?.removeItem(key); } catch { /* Private windows. */ }
}

// This adapter holds one selection, matching annotation-draft.mjs. The
// anonymous redirect handoff and the signed-in selection have separate keys.
export async function bindReaderDrafts(session: Session | null, tab: DraftStorage | null, signal: AbortSignal) {
  const scope = session ? await session.readerDraftScope().catch(() => null) : null;
  if (signal.aborted || session?.signal.aborted) return null;
  const saved = stored(tab);
  if (!scope || saved?.scope !== scope) remove(tab);
  const handoff = tab && readAnnotationDraft(tab);
  let value = scope && saved?.scope === scope ? saved.value : null;

  function clear() {
    value = null;
    if (scope && stored(tab)?.scope === scope) remove(tab);
  }
  if (session) {
    const detach = session.onClose(clear);
    signal.addEventListener('abort', detach, {once: true});
  }
  const active = () => !signal.aborted && !session?.signal.aborted;
  const storage: DraftStorage = {
    getItem() { return active() ? value : null; },
    setItem(name, next) {
      if (!active()) return;
      value = next;
      if (!session) tab?.setItem(name, next);
      else if (scope) {
        try { tab?.setItem(key, JSON.stringify({scope, value})); }
        catch { remove(tab); } // Retain the in-memory copy on quota failure.
      }
    },
    removeItem(name) {
      if (!active()) return;
      clear();
      if (!session) tab?.removeItem(name);
    },
  };
  if (handoff?.fresh) {
    // Never replay a signed-in draft from the original unscoped key.
    if (session && tab && saveAnnotationDraft(storage, handoff)) clearAnnotationDraft(tab);
    if (!session) value = JSON.stringify(handoff);
  }
  return storage;
}
