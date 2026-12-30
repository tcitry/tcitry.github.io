import type {createWorkerSession} from '../auth/worker-session';
import {commentImageLimit, commentImageTypes, ImageUploadError, type AttachmentPurpose} from './attachment-shared';

type Session = ReturnType<typeof createWorkerSession>;

// Enforce the cap even when the response is chunked or its length is wrong.
async function imageBytes(response: Response) {
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const length = response.headers.get('content-length');
  if (!mime || !commentImageTypes.includes(mime) || !response.body ||
      (length !== null && (!/^[1-9]\d*$/.test(length) || Number(length) > commentImageLimit))) {
    void response.body?.cancel().catch(() => {});
    throw Error('INVALID_RESPONSE');
  }
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let total = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > commentImageLimit) throw Error('INVALID_RESPONSE');
      chunks.push(value.slice());
    }
    if (!total || (length !== null && total !== Number(length))) throw Error('INVALID_RESPONSE');
    return new Blob(chunks, {type: mime});
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function payload(response: Response) {
  const data: unknown = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('INVALID_RESPONSE');
  return data;
}

export function createWorkerAttachments(session: Session) {
  // Bound the entire operation including Clerk token renewal. The underlying
  // transport rechecks the signal before dispatch if a token resolves late.
  async function run<T>(caller: AbortSignal | undefined, send: (signal: AbortSignal) => Promise<T>) {
    const signal = AbortSignal.any([session.signal, AbortSignal.timeout(30_000), ...(caller ? [caller] : [])]);
    let abort = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(Error('ABORTED'));
      signal.addEventListener('abort', abort, {once: true});
    });
    try {
      signal.throwIfAborted();
      return await Promise.race([send(signal), cancelled]);
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (signal.aborted) throw new ImageUploadError(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED');
      switch (code) {
        case 'UNAUTHENTICATED': case 'FORBIDDEN': case 'INVALID_RESPONSE':
        case 'FILE_TOO_LARGE': case 'RATE_LIMITED': throw new ImageUploadError(code);
        case 'INVALID_INPUT': throw new ImageUploadError('INVALID_FILE');
        case 'UNAVAILABLE': throw new ImageUploadError('NETWORK');
        default: throw new ImageUploadError('UPLOAD_FAILED');
      }
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async function upload(purpose: AttachmentPurpose, file: File, requestId: string, caller?: AbortSignal) {
    if (file.size > commentImageLimit) throw new ImageUploadError('FILE_TOO_LARGE');
    if (!commentImageTypes.includes(file.type) || file.size === 0) throw new ImageUploadError('INVALID_FILE');
    return run(caller, signal => session.attachment(purpose, {method: 'POST', file, requestId}, signal, async response => {
      const result = await payload(response);
      if (!('imageId' in result) || typeof result.imageId !== 'string' ||
          !/^[a-zA-Z0-9_-]{1,256}$/.test(result.imageId)) throw Error('INVALID_RESPONSE');
      return result.imageId;
    }));
  }

  function download(purpose: AttachmentPurpose, imageId: string, caller?: AbortSignal) {
    return run(caller, signal => session.attachment(purpose, {method: 'GET', imageId}, signal, imageBytes));
  }

  function discard(purpose: AttachmentPurpose, imageId: string, caller?: AbortSignal) {
    return run(caller, signal => session.attachment(purpose, {method: 'DELETE', imageId}, signal, async response => {
      const result = await payload(response);
      if (!('discarded' in result) || result.discarded !== true) throw Error('INVALID_RESPONSE');
      return null;
    }));
  }
  return {upload, download, discard};
}
