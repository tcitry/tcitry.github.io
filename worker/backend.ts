export { ChatSession } from './chat/session';
export { RealtimeRoom } from './lib/bookmark-room';
import { handleBackendFetch, handleBackendQueue, handleBackendScheduled } from './lib/backend-handler';

export default {
  fetch: handleBackendFetch,
  queue: handleBackendQueue,
  scheduled: handleBackendScheduled,
} satisfies ExportedHandler<Env>;
