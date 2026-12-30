import {createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode} from 'react';
import type {createWorkerSession} from '../auth/worker-session';
import {createWorkerAttachments} from './worker-attachments';
import type {AttachmentPurpose} from './attachment-shared';
import type {CommentImage} from './CommentImages';

type Session = ReturnType<typeof createWorkerSession>;
type Binding = {session: Session; client: ReturnType<typeof createWorkerAttachments>};
const Context = createContext<Binding | null>(null);
const keys = new WeakMap<Session, number>();
let sequence = 0;

// A change of session destroys the entire upload draft and every object URL.
export function WorkerAttachmentProvider({session, children}: {session: Session; children: ReactNode}) {
  const closed = useSyncExternalStore(session.onClose, () => session.signal.aborted, () => true);
  const value = useMemo(() => ({session, client: createWorkerAttachments(session)}), [session]);
  if (closed) return null;
  if (!keys.has(session)) keys.set(session, ++sequence);
  return <Context.Provider key={keys.get(session)} value={value}>{children}</Context.Provider>;
}

function useBinding() {
  const binding = useContext(Context);
  if (!binding) throw Error('ATTACHMENT_PROVIDER_REQUIRED');
  return binding;
}

export function useAttachmentActions(purpose: AttachmentPurpose) {
  const {client} = useBinding();
  return {
    discard: ({imageId}: {imageId: string}) => client.discard(purpose, imageId),
    upload: (file: File, requestId: string, signal: AbortSignal) => client.upload(purpose, file, requestId, signal),
  };
}

export function useAttachmentImage(purpose: AttachmentPurpose, {id, contentType, size}: CommentImage) {
  const {client, session} = useBinding();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([purpose, id, contentType, size, attempt]);
  const [image, setImage] = useState<{key: string; source?: string; failed?: boolean}>({key});
  useEffect(() => {
    const controller = new AbortController();
    let source: string | undefined;
    const dispose = () => {
      controller.abort();
      if (source) URL.revokeObjectURL(source);
      source = undefined;
    };
    const unsubscribe = session.onClose(dispose);
    void client.download(purpose, id, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      if (blob.type !== contentType || blob.size !== size) throw Error('INVALID_RESPONSE');
      source = URL.createObjectURL(blob);
      setImage({key, source});
    }).catch(() => {
      if (!controller.signal.aborted) setImage({key, failed: true});
    });
    return () => {unsubscribe(); dispose();};
  }, [session, client, key, id, contentType, size, purpose]);
  return {...(image.key === key ? image : {}), retry: () => setAttempt(value => value + 1)};
}
