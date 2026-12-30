// Browser-only synthetic responses. The Worker integration suite separately
// checks the same contract against real local D1 / R2 bindings.
import {createRoot} from 'react-dom/client';
import {useState, type ComponentProps} from 'react';
import {createWorkerSession} from '../../src/components/auth/worker-session';
import {WorkerSocialProvider} from '../../src/components/social/worker-social-session';
import CommentsRoot from '../../src/components/comments/CommentsRoot';
import ConsultationsPanel from '../../src/components/consultations/ConsultationsPanel';
import NotificationsPanel from '../../src/components/chat/NotificationsPanel';
import LauncherUnread from '../../src/components/chat/LauncherUnread';
import MyCommentsPanel from '../../src/components/reader/MyCommentsPanel';
import LikedArticlesPanel from '../../src/components/reader/LikedArticlesPanel';
import AdminPanel from '../../src/components/chat/AdminPanel';

const pathname = '/docs/Linux/Golang/00-overview/';
const app = createRoot(document.getElementById('app')!);
const launcher = document.getElementById('launcher')!;
let session: ReturnType<typeof createWorkerSession> | null = null;

function Panels({view}: {view: string}) {
  const [thread, setThread] = useState<ComponentProps<typeof ConsultationsPanel>['initialThreadId']>();
  if (view === 'comments') return <CommentsRoot pathname={pathname} title="合成样例" />;
  if (view === 'personal') return <><MyCommentsPanel /><LikedArticlesPanel /></>;
  if (view === 'admin') return <AdminPanel />;
  if (view === 'consult') return <ConsultationsPanel />;
  return <>
    <LauncherUnread launcher={launcher} />
    {thread ? <ConsultationsPanel initialThreadId={thread} /> :
      <NotificationsPanel onOpenConsultation={setThread} />}
  </>;
}
function show(userId: string | null, view: string) {
  session?.close();
  const sessionId = crypto.randomUUID();
  window.__readerAuth.switchSession(userId, userId && sessionId);
  session = userId ? createWorkerSession({
    current: () => ({userId, sessionId}),
    getToken: async () => 'fixture-' + userId,
  }, async (url, init) => {
    if (url === '/api/v1/social/events') {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: invalidate\ndata: {"version":1}\n\n'));
          init?.signal?.addEventListener('abort', () => {
            try {controller.close();} catch { /* reader already cancelled */ }
          }, {once:true});
        },
      }), {headers:{'content-type':'text/event-stream'}});
    }
    return fetch(url,init);
  }) : null;
  app.render(<WorkerSocialProvider session={session}><Panels view={view} /></WorkerSocialProvider>);
}
Object.assign(window,{show});
show(null,'comments');
