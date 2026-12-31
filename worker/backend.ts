import { chatRequest, purgeDeletedChats } from './chat/directory';
import { chatEnabled, chatReadsEnabled } from './chat/enabled';
import { indexNowRequest } from './lib/index-now';
export { ChatSession } from './chat/session';
import { AccessError, authenticate, membership } from './lib/identity';
import { bookmarkRequest } from './lib/bookmarks';
import { readerRequest } from './lib/reader';
import { readerPath } from './lib/reader-path';
import { commentRequest } from './lib/comments';
import { consultationRequest } from './lib/consultations';
import { flushSocial, socialEnabled, socialReady, socialSubscription, socialWritesEnabled } from './lib/social-events';
import { socialOperations, socialStatus } from '../src/lib/social-operations';
import { emailRequest, oneClick } from './lib/email-preferences';
import { consumeEmail, dispatchEmail } from './lib/email-queue';
import { optOut } from '../src/lib/email-one-click';
import { attachmentUrl, readAttachment } from './lib/attachment-access';
import { discardAttachment, uploadAttachment } from './lib/attachment-lifecycle';
import { admitReaderWrite, flushBookmarks, subscribe } from './lib/bookmark-room';
import {
  attachmentsReadsEnabled, attachmentsWritesEnabled, coreReadsEnabled, coreWritesEnabled,
  emailFrozenRelayEnabled, emailReadsEnabled, emailWritesEnabled, healthConfigValid,
} from './lib/runtime-mode';
export { RealtimeRoom } from './lib/bookmark-room';

// Unrouted. Only isolated development harnesses opt into writes.
function reply(status: number, code: string, head = false, data?: unknown) {
  return new Response(head ? null : JSON.stringify(data === undefined ? { code } : data), { status, headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  } });
}

async function jsonInput(request: Request, maxBytes = 8192) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '')
      || !request.body || Number(request.headers.get('content-length')) > maxBytes) throw Error('INVALID_INPUT');
  const body = request.body.getReader();
  const data = new Uint8Array(maxBytes);
  let length = 0;
  for (;;) {
    const { done, value } = await body.read();
    if (done) break;
    if (length + value.length > data.length) {
      await body.cancel();
      throw Error('INVALID_INPUT');
    }
    data.set(value, length);
    length += value.length;
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, length))) as unknown; }
  catch { throw Error('INVALID_INPUT'); }
}

export default {
  async fetch(request, env, ctx) {
    const head = request.method === 'HEAD';
    const start = Date.now();
    const respond = (status: number, code: string, data?: unknown) => {
      // Never derive a request ID from an external header or log a URL.
      const requestId = crypto.randomUUID();
      const response = reply(status, code, head, data);
      response.headers.set('x-request-id', requestId);
      console.info({ requestId, status, code, elapsedMs: Date.now() - start });
      return response;
    };
    const url = new URL(request.url);
    if (url.pathname==='/indexnow/release' || url.pathname.startsWith('/indexnow-'))
      return indexNowRequest(request,env);
    const health = url.pathname === '/api/v1/health';
    const chat = /^\/api\/v1\/assistant\/(createConversation|listConversations|getConversation|sendMessage|listThreadMessages|cancel|deleteConversation)$/.exec(url.pathname)?.[1];
    if (chat) {
      const chatRead = chat==='listConversations' || chat==='getConversation' || chat==='listThreadMessages';
      if (!(chatRead ? chatReadsEnabled(env) : chatEnabled(env)) || request.method!=='POST' || url.search || request.headers.has('upgrade'))
        return respond(404,'NOT_FOUND');
      try {
        const user = await authenticate(request,env);
        if (!await env.DB.withSession('first-primary').prepare(
          'SELECT 1 FROM backend_environment WHERE id=1 AND stage=?').bind(env.APP_ENV).first())
          return respond(503,'UNAVAILABLE');
        return respond(200,'OK',await chatRequest(env,user,chat,await jsonInput(request,24576)));
      } catch (error) {
        if (error instanceof AccessError) return respond(error.status,error.message);
        const code = error instanceof Error ? error.message : '';
        const errors = {INVALID_INPUT:400,INVALID_ARGUMENT:400,UNAUTHENTICATED:401,NOT_FOUND:404,
          BUSY:409,REQUEST_CONFLICT:409,RATE_LIMITED:429};
        return Object.hasOwn(errors,code) ? respond(errors[code as keyof typeof errors],code) : respond(503,'UNAVAILABLE');
      }
    }
    const member = url.pathname === '/api/v1/me/membership';
    const role = url.pathname === '/api/v1/me/consultation-role';
    const email = /^\/api\/v1\/email\/(getMine|updateMine|getByToken|updateByToken|unsubscribeByToken|one-click)$/.exec(url.pathname)?.[1];
    if (email) {
      const config = env as Env & { EMAIL_TARGET?:string; EMAIL_TOKEN_KEY?:string; SITE_ORIGIN?:string };
      const link = email==='one-click';
      const emailRead = email==='getMine' || email==='getByToken';
      const optOutRoute = link || email==='unsubscribeByToken';
      const frozenRelay = optOutRoute && !emailWritesEnabled(env) && emailFrozenRelayEnabled(env);
      const allowed = emailRead ? emailReadsEnabled(env) : (emailWritesEnabled(env) || frozenRelay);
      if (!allowed || request.method!=='POST' || url.search || request.headers.has('upgrade'))
        return respond(404,'NOT_FOUND');
      if (url.origin!==config.SITE_ORIGIN || (!link && request.headers.get('origin')!==url.origin) ||
        (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site')!=='same-origin'))
        return respond(403,'FORBIDDEN');
      try {
        if (!/^[a-f0-9]{64}$/.test(config.EMAIL_TOKEN_KEY ?? '') || !await env.DB.withSession('first-primary')
          .prepare("SELECT 1 FROM backend_environment WHERE id=1 AND stage=?").bind(env.APP_ENV).first())
          return respond(503,'UNAVAILABLE');
        const user = email==='getMine' || email==='updateMine' ? await authenticate(request,env) : null;
        const input = await jsonInput(request,4096);
        if (link) {
          const {token,category} = optOut(input);
          await oneClick(env,token,category,{frozenOnly:frozenRelay});
          return new Response(null,{status:204,headers:{'cache-control':'private, no-store','referrer-policy':'no-referrer'}});
        }
        const data = await emailRequest(env,user,email,input,{frozenOnly:frozenRelay});
        return respond(200,'OK',data);
      } catch (error) {
        if (error instanceof AccessError) return respond(error.status,error.message);
        const code = error instanceof Error ? error.message : '';
        if (code==='INVALID_TOKEN') return respond(404,code);
        if (code==='INVALID_INPUT') return respond(400,code);
        if (code==='UNAUTHENTICATED') return respond(401,code);
        return respond(503,'UNAVAILABLE');
      }
    }
    const social = /^\/api\/v1\/social\/([A-Za-z.]+)$/.exec(url.pathname)?.[1];
    if (social && socialEnabled(env)) {
      const events = social === 'events';
      if (url.search || request.headers.has('upgrade') || (!events && !Object.hasOwn(socialOperations, social)) ||
          (request.method !== 'POST' && !(events && request.method === 'GET'))) return respond(404, 'NOT_FOUND');
      const access = events ? 'read' : socialOperations[social as keyof typeof socialOperations];
      if (access === 'write' && !socialWritesEnabled(env)) return respond(404, 'NOT_FOUND');
      const origin = (env as Env & { SITE_ORIGIN?:string }).SITE_ORIGIN;
      if (url.origin !== origin || (request.method === 'POST' && request.headers.get('origin') !== origin) ||
          (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) {
        return respond(403,'FORBIDDEN');
      }
      try {
        if (!await socialReady(env)) return respond(503,'UNAVAILABLE');
        const user = access === 'public' && !request.headers.has('authorization') ? null : await authenticate(request,env);
        const input = request.method === 'POST' ? await jsonInput(request, events ? 8192 : 73728) : undefined;
        if (user && user.expiresAt <= Date.now()) return respond(401,'UNAUTHENTICATED');
        if (events && user) return await socialSubscription(env,user,input);
        if (access === 'write' && user) await admitReaderWrite(env,user.owner);
        const data = user && (social.startsWith('consultations.') || social.startsWith('notifications.'))
          ? await consultationRequest(env,user,social,input)
          : await commentRequest(env,user,social,input);
        if (access === 'write') ctx.waitUntil(flushSocial(env).catch(() => {
          console.warn({code:'INVALIDATION_DEFERRED'});
        }));
        if (user && user.expiresAt <= Date.now()) return respond(401,'UNAUTHENTICATED');
        return respond(200,'OK',data === undefined ? null : data);
      } catch (error) {
        const code = error instanceof Error ? error.message : '';
        if (Object.hasOwn(socialStatus,code)) return respond(socialStatus[code as keyof typeof socialStatus],code);
        return respond(503,'UNAVAILABLE');
      }
    }
    const attachment = /^\/api\/v1\/attachments\/(comment|consultation)(?:\/([A-Za-z0-9_-]{1,256})(\/url)?)?$/.exec(url.pathname);
    if (attachment && attachmentsReadsEnabled(env)) {
      const [, purpose, id, resolve] = attachment;
      if (resolve && purpose !== 'comment') return respond(404, 'NOT_FOUND');
      const allowed = resolve ? ['GET'] : id ? ['GET', 'DELETE'] : ['POST'];
      if (url.search || request.headers.has('upgrade') || (purpose !== 'comment' && purpose !== 'consultation') ||
          !(allowed.includes(request.method) || request.method === 'OPTIONS')) return respond(404, 'NOT_FOUND');
      if ((request.method === 'POST' || request.method === 'DELETE') && !attachmentsWritesEnabled(env)) {
        return respond(404, 'NOT_FOUND');
      }
      const origin = (env as Env & { SITE_ORIGIN?: string }).SITE_ORIGIN;
      if (origin !== url.origin || (request.method !== 'GET' && request.headers.get('origin') !== origin) ||
          (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) {
        return respond(403, 'FORBIDDEN');
      }
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
        allow: allowed.join(', '), 'cache-control': 'private, no-store', vary: 'Origin',
      } });
      try {
        const stage = await env.DB.prepare('SELECT stage FROM backend_environment WHERE id=1').first('stage');
        if (stage !== env.APP_ENV) return respond(503, 'UNAVAILABLE');
        const user = await authenticate(request, env);
        if (request.method === 'GET') {
          const response = await readAttachment(env.DB, env.ATTACHMENTS, user, purpose, id);
          if (!resolve) return response;
          await response.body?.cancel();
          return respond(200, 'OK', { url: response.ok ? attachmentUrl(purpose, id) : null });
        }
        if (request.method === 'DELETE') return respond(200, 'OK', await discardAttachment(env.DB, user, purpose, id));
        return respond(201, 'OK', await uploadAttachment(env.DB, env.ATTACHMENTS, user, purpose, request));
      } catch (error) {
        if (error instanceof AccessError) return respond(error.status, error.message);
        const code = error instanceof Error ? error.message : '';
        switch (code) {
          case 'INVALID_FILE': case 'INVALID_INPUT': return respond(400, code);
          case 'FILE_TOO_LARGE': return respond(413, code);
          case 'RATE_LIMITED': return respond(429, code);
          case 'REQUEST_CONFLICT': return respond(409, code);
          case 'NOT_FOUND': return respond(404, code);
          case 'UNAUTHENTICATED': return respond(401, code);
          default: return respond(503, 'UNAVAILABLE');
        }
      }
    }
    const reader = /^\/api\/v1\/reader\/(getReadingMark|setReadingMark|clearReadingMark|listReadingMarks|listPageTextAnnotations|listTextAnnotations|createTextAnnotation|deleteTextAnnotation|events)$/.exec(url.pathname)?.[1];
    const action = reader ?? /^\/api\/v1\/bookmarks\/(get|set|list|events)$/.exec(url.pathname)?.[1];
    if (action && coreReadsEnabled(env)) {
      const write = ['set', 'setReadingMark', 'clearReadingMark', 'createTextAnnotation', 'deleteTextAnnotation'].includes(action);
      if (write && !coreWritesEnabled(env)) return respond(404, 'NOT_FOUND');
      const article = reader === 'events' && request.method === 'POST';
      if (url.search || request.headers.has('upgrade') || request.method !== (action === 'events' && !article ? 'GET' : 'POST')) {
        return respond(404, 'NOT_FOUND');
      }
      try {
        const stage = await env.DB.prepare('SELECT stage FROM backend_environment WHERE id=1').first('stage');
        if (stage !== env.APP_ENV) return respond(503, 'UNAVAILABLE');
        const user = await authenticate(request, env);
        if (action === 'events') {
          let scope = reader ? 'reader' : 'bookmarks';
          if (article) {
            const body = await jsonInput(request);
            if (!body || typeof body !== 'object' || !('pathname' in body) || Object.keys(body).length !== 1) {
              return respond(400, 'INVALID_INPUT');
            }
            const bytes = new TextEncoder().encode(readerPath(body.pathname));
            const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
            scope = 'article:' + Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
          }
          return await subscribe(env, user.owner, user.expiresAt, scope);
        }
        // Escaped JSON can use six bytes for each UTF-16 unit of a valid note.
        const input = await jsonInput(request, reader === 'createTextAnnotation' ? 49152 : 8192);
        if (user.expiresAt <= Date.now()) return respond(401, 'UNAUTHENTICATED');
        if (['set', 'setReadingMark', 'clearReadingMark', 'createTextAnnotation', 'deleteTextAnnotation'].includes(action)) {
          await admitReaderWrite(env, user.owner);
        }
        const result = action === 'get' || action === 'set' || action === 'list'
          ? await bookmarkRequest(env.DB, user, action, input)
          : await readerRequest(env.DB, user, action, input);
        if (result.changed) ctx.waitUntil(flushBookmarks(env, user.owner).catch(() => {
          console.warn({ code: 'INVALIDATION_DEFERRED' });
        }));
        return respond(200, 'OK', result.data);
      } catch (error) {
        if (error instanceof AccessError) return respond(error.status, error.message);
        if (error instanceof Error) {
          if (error.message === 'INVALID_INPUT') return respond(400, 'INVALID_INPUT');
          if (error.message === 'REQUEST_CONFLICT') return respond(409, 'REQUEST_CONFLICT');
          if (error.message === 'RATE_LIMITED') return respond(429, 'RATE_LIMITED');
          if (error.message === 'UNAUTHENTICATED') return respond(401, 'UNAUTHENTICATED');
        }
        return respond(503, 'UNAVAILABLE');
      }
    }
    if (url.search || request.headers.has('upgrade') || !(health || member || role) ||
        (request.method !== 'GET' && !(health && head)) ||
        (!health && env.BACKEND_READS_ENABLED !== 'true')) {
      return respond(404, 'NOT_FOUND');
    }
    if (!healthConfigValid(env)) return respond(503, 'UNAVAILABLE');
    try {
      const row = await env.DB.prepare('SELECT stage FROM backend_environment WHERE id = 1').first<{stage:string}>();
      if (row?.stage !== env.APP_ENV) return respond(503, 'UNAVAILABLE');
      if (health) {
        const res = respond(200, 'OK');
        res.headers.set('x-backend-compat', 'prod-v2');
        return res;
      }
      const user = await authenticate(request, env);
      return respond(200, 'OK', member ? membership(user, env) : { isAdmin: user.isAdmin, ready: user.ready });
    } catch (error) {
      if (error instanceof AccessError) return respond(error.status, error.message);
      return respond(503, 'UNAVAILABLE');
    }
  },
  async queue(batch,env) {
    await consumeEmail(env,batch);
  },
  async scheduled(_controller, env) {
    if (chatEnabled(env)) await purgeDeletedChats(env);
    await dispatchEmail(env);
    if (coreReadsEnabled(env)) await flushBookmarks(env);
    if (socialEnabled(env)) await flushSocial(env);
  },
} satisfies ExportedHandler<Env>;
