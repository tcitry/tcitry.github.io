import type { Principal } from '../lib/identity';
import { fields, socialPage, valid } from '../lib/social-page';
import { commitOperation } from '../lib/write-batch';
import { checkBinding, type Binding } from './catalog';
import { normalizeAskText } from './quote';
import { chatStub } from './stub';

type Summary = { id:string; title:string; updatedAt:number; created:number };
type Row = Omit<Binding, 'expiresAt'>;

function session(user: Principal) {
  if (!user?.owner || !Number.isSafeInteger(user.expiresAt) || user.expiresAt <= Date.now()) {
    throw Error('UNAUTHENTICATED');
  }
}

function requestKey(value: unknown): asserts value is string {
  valid(typeof value==='string' && /^[A-Za-z0-9_-]{16,100}$/.test(value));
}

function text(value: unknown) {
  valid(typeof value==='string' && value.length<=2000 && !/[\ud800-\udfff]/u.test(value));
  const trimmed = value.trim();
  valid(!trimmed || normalizeAskText(trimmed));
  return trimmed;
}

async function create(db: D1Database, user: Principal, input: unknown) {
  fields(input,['requestId']);
  requestKey(input.requestId);
  try {
    const result = await commitOperation(db, user, {
      action:'assistant.createConversation', requestId:input.requestId, limiter:'assistantThreads', args:[],
    }, (id, now) => ({
      events:[],
      statements:[
        db.prepare(`INSERT INTO assistant_conversations(id,creation_time,owner,thread_id,title,created_at,updated_at)
          VALUES(?,?,?,?,'新对话',?,?)`).bind(id,now,user.owner,crypto.randomUUID(),now,now),
        db.prepare('INSERT INTO chat_directory(conversation_id) VALUES(?)').bind(id),
      ],
    }));
    // A receipt survives deletion. Returning it must not resurrect the thread.
    if (result.replay) await lookup(db,user,result.id,false);
    return result.id;
  } catch (error) {
    if (error instanceof Error && error.message.includes('RATE_LIMITED')) throw Error('RATE_LIMITED');
    throw error;
  }
}

async function list(db: D1Database, user: Principal, input: unknown) {
  fields(input,['limit'],['cursor']);
  const {limit,position,finish} = await socialPage(
    {numItems:input.limit, cursor:input.cursor ?? null}, ['chat',user.owner]);
  const boundary = position.length ? ' AND (c.updated_at,c.creation_time,c.id)<(?,?,?)' : '';
  session(user);
  const {results} = await db.withSession('first-primary').prepare(`
    SELECT c.id,c.title,c.updated_at AS updatedAt,c.creation_time AS created
    FROM assistant_conversations c JOIN chat_directory d ON d.conversation_id=c.id
    WHERE c.owner=? AND d.deleted_at IS NULL${boundary}
    ORDER BY c.updated_at DESC,c.creation_time DESC,c.id DESC LIMIT ?`)
    .bind(user.owner,...position,limit+1).all<Summary>();
  const last = results[limit-1];
  return finish(results.slice(0,limit).map(({id,title,updatedAt})=>({id,title,updatedAt})),
    results.length>limit ? [last.updatedAt,last.created,last.id] : null);
}

async function lookup(db: D1Database, user: Principal, id: string, deleting: boolean): Promise<Binding> {
  const row = await db.withSession('first-primary').prepare(`
    SELECT c.id,c.owner,c.thread_id AS threadId,c.title,c.updated_at AS updatedAt,d.version,d.manifest
    FROM assistant_conversations c JOIN chat_directory d ON d.conversation_id=c.id
    WHERE c.id=? AND c.owner=?` + (deleting ? '' : ' AND d.deleted_at IS NULL'))
    .bind(id,user.owner).first<Row>();
  if (!row) throw Error('NOT_FOUND');
  return {...row,expiresAt:user.expiresAt};
}

function parameters(action: string, input: unknown) {
  valid(['getConversation','cancel','deleteConversation','sendMessage','listThreadMessages'].includes(action));
  fields(input, ['conversationId', ...(action==='sendMessage' ? ['requestId','prompt']
    : action==='listThreadMessages' ? ['limit'] : [])],
    action==='sendMessage' ? ['quote'] : action==='listThreadMessages' ? ['cursor'] : []);
  const {conversationId, requestId, limit, cursor} = input;
  valid(typeof conversationId==='string' && /^[A-Za-z0-9_-]{1,256}$/.test(conversationId));
  if (action==='sendMessage') {
    requestKey(requestId);
    const prompt = text(input.prompt);
    const quote = input.quote===undefined ? '' : text(input.quote);
    valid(prompt || quote);
    return {conversationId,requestId,prompt,...(quote ? {quote} : {})};
  }
  if (action==='listThreadMessages') {
    valid(typeof limit==='number' && Number.isInteger(limit) && limit>=1 && limit<=50);
    valid(cursor==null || (typeof cursor==='string' && /^[A-Za-z0-9_-]{1,560}$/.test(cursor)));
    return {conversationId,limit,cursor:cursor ?? null};
  }
  return {conversationId};
}

export async function chatRequest(env: Env, user: Principal, action: string, input: unknown) {
  session(user);
  if (action==='createConversation' || action==='listConversations') {
    const data = action==='createConversation' ? await create(env.DB,user,input) : await list(env.DB,user,input);
    session(user);
    return data;
  }
  const args = parameters(action,input);
  const deleting = action==='deleteConversation';
  const binding = await lookup(env.DB,user,args.conversationId,deleting);
  session(user);
  if (deleting) {
    // Revoke first, even if cleanup RPC fails. A retry may revisit this
    // binding only to finish cleanup, never to read a deleted transcript.
    await env.DB.prepare(`UPDATE chat_directory SET deleted_at=?
      WHERE conversation_id=? AND deleted_at IS NULL AND manifest IS ?
        AND EXISTS (SELECT 1 FROM assistant_conversations WHERE id=? AND owner=? AND thread_id=?)`)
      .bind(Date.now(),binding.id,binding.manifest ?? null,binding.id,user.owner,binding.threadId).run();
  }
  const agent = await chatStub(env,binding.id);
  session(user);
  const reply = await agent.command(binding,action,args);
  if (!reply.ok) throw Error(reply.code);
  if (!deleting && !await checkBinding(env.DB,binding)) throw Error('NOT_FOUND');
  session(user);
  return reply.data;
}
