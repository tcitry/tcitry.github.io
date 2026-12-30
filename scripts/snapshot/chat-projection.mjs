// Pure, offline projection. The original manifest (including credentials,
// tool I/O, file bytes and raw deltas) stays in separate restricted storage.
import { applicationTables } from './projection.mjs';

const agentTables = ['threads','messages','streamingMessages','streamDeltas','files','memories','apiKeys'];
const vectorTables = new Set([128,256,512,768,1024,1408,1536,2048,2560,3072,4096].map(n=>'embeddings_'+n));
const rootTables = ['assistantConversations','assistantRuns','_storage'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
const id = value => text(value) && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const time = value => count(value) && value <= 8.64e15;
const byId = (a,b) => a._id < b._id ? -1 : Number(a._id !== b._id);
const byStep = (a,b) => a.stepOrder-b.stepOrder || byId(a,b);

function check(ok,code) {
  if (!ok) throw Error('CHAT_PROJECTION_'+code);
}
function decode(value) {
  // SyntaxError can contain an excerpt of a private message.
  try { return JSON.parse(value); }
  catch { throw Error('CHAT_PROJECTION_JSON'); }
}
function list(value) {
  check(value === undefined || Array.isArray(value),'ARRAY');
  return value ?? [];
}
function index(snapshot,audit) {
  const tables = Object.fromEntries([...agentTables,...rootTables,'vectors'].map(name=>[name,new Map()]));
  const seen = new Set(), extras = new Set();
  check(Array.isArray(snapshot?.entries),'INPUT');
  for (const entry of snapshot.entries) {
    check(typeof entry?.key === 'string' && typeof entry.body === 'string','INPUT');
    const parts = decode(entry.key);
    check(Array.isArray(parts) && parts.length===3 && parts.every(id),'KEY');
    const key = JSON.stringify(parts);
    check(!seen.has(key),'DUPLICATE');
    seen.add(key);
    const [group,table,itemId] = parts;
    const metadata = table==='_schema' || table==='_tables';
    const name = metadata ? itemId : table;
    const agent = group==='agent', root = group==='root';
    const vector = agent && vectorTables.has(name);
    const target = (agent && agentTables.includes(name)) || (root && rootTables.includes(name));
    if (!target && !vector) {
      if (!(root && Object.hasOwn(applicationTables,name)) && !(agent && name==='_storage')
        && !(group==='rateLimiter' && ['rateLimits','_storage'].includes(name))) {
        extras.add(JSON.stringify([group,name]));
        if (!metadata) audit.extraRows++;
      }
      continue;
    }
    if (metadata) continue;
    const row = decode(entry.body);
    check(record(row) && row._id===itemId,'ROW');
    const tableMap = vector ? tables.vectors : tables[name];
    check(!tableMap.has(itemId),'DUPLICATE');
    if (vector) {
      check(Array.isArray(row.vector) && row.vector.length===Number(name.slice('embeddings_'.length))
        && row.vector.every(Number.isFinite),'VECTOR');
    }
    tableMap.set(itemId,row);
  }
  audit.extraTables = extras.size;
  for (const name of ['messages','threads','memories','files','apiKeys','vectors']) audit[name] = tables[name].size;
  audit.conversations = tables.assistantConversations.size;
  audit.runs = tables.assistantRuns.size;
  audit.streams = tables.streamingMessages.size;
  audit.deltas = tables.streamDeltas.size;
  return tables;
}

function checkOwner(row,thread) {
  check(thread && (row.userId===undefined || row.userId===thread.userId),'THREAD_OWNER');
}
function references(db) {
  for (const file of db.files.values()) check(db._storage.has(file.storageId),'FILE_STORAGE');
  for (const row of db.vectors.values()) {
    if (row.threadId!==undefined) checkOwner(row,db.threads.get(row.threadId));
  }
  for (const name of ['messages','memories']) for (const row of db[name].values()) {
    if (name==='messages' || row.threadId!==undefined) checkOwner(row,db.threads.get(row.threadId));
    for (const fileId of list(row.fileIds)) check(db.files.has(fileId),'FILE');
    if (row.embeddingId!==undefined) {
      const vector = db.vectors.get(row.embeddingId);
      check(vector?.table===name && (vector.threadId===undefined || vector.threadId===row.threadId)
        && (vector.userId===undefined || vector.userId===(row.userId ?? db.threads.get(row.threadId)?.userId)),'EMBEDDING');
    }
    // Old parentMessageId links can outlive their parent during cleanup.
    const parent = db.messages.get(row.parentMessageId);
    if (parent) check(parent.threadId===row.threadId && parent.order===row.order
      && parent.stepOrder<row.stepOrder,'PARENT');
  }
}

function sources(values) {
  check(Array.isArray(values) && values.length<=5,'SOURCES');
  const ids = new Set(), urls = new Set();
  return values.map(item=>{
    check(record(item) && text(item.id) && /^[1-9]\d*$/.test(item.id) && text(item.title)
      && text(item.url) && URL.canParse(item.url) && ['author','ai-assisted'].includes(item.sourceKind),'SOURCE');
    const {id,title,url,sourceKind} = item;
    const link = new URL(url);
    check(link.origin==='https://yindongliang.com' && link.protocol==='https:' && !link.username && !link.password
      && !link.search && !ids.has(id) && !urls.has(link.href),'SOURCE');
    ids.add(id);
    urls.add(link.href);
    return {id,title,url,sourceKind};
  });
}

function turn(run) {
  const {owner,requestId,promptMessageId:promptId,promptOrder:order,status,phase,toolCalls,quote,createdAt,completedAt,deadlineAt} = run;
  check(['completed','failed','canceled'].includes(status),'RUN_STATUS');
  check(id(requestId) && requestId.length>=16 && requestId.length<=100 && count(order) && order<Number.MAX_SAFE_INTEGER
    && id(promptId) && (run.streamId===undefined || id(run.streamId)),'RUN_ID');
  check((phase===undefined || ['thinking','searching','writing'].includes(phase))
    && (toolCalls===undefined || count(toolCalls)) && (quote===undefined || text(quote) && quote.length<=2000)
    && time(createdAt) && time(deadlineAt) && deadlineAt>=createdAt
    && (completedAt===undefined || time(completedAt) && completedAt>=createdAt),'RUN_FIELDS');
  const error = status==='failed' && run.error
    ? run.error==='回答已超时，请重新提问。' ? run.error : '回答暂时无法完成，请稍后重新提问。'
    : null;
  return {id:run._id,owner,requestId,promptId,order,prompt:'',answer:'',contextAnswer:null,
    status,phase:phase ?? null,toolCalls:toolCalls ?? 0,quote:quote ?? null,sources:sources(run.sources),
    createdAt,completedAt:completedAt ?? null,deadlineAt,progressAt:completedAt ?? createdAt,error,
    ...(run.streamId===undefined ? {} : {originalStreamId:run.streamId})};
}

function readMessage(row,audit) {
  check(count(row.order) && count(row.stepOrder) && ['success','failed','pending'].includes(row.status),'MESSAGE');
  if (row.status==='pending') audit.pendingMessages++;
  if (row.message===undefined) {
    check(row.status!=='success','MESSAGE_CONTENT');
    return {stepOrder:row.stepOrder,_id:row._id,status:row.status,parts:[],body:''};
  }
  check(record(row.message),'MESSAGE_CONTENT');
  const {role,content} = row.message;
  check(['user','assistant','tool','system'].includes(role) && (text(content) || Array.isArray(content)),'MESSAGE_ROLE');
  const parts = typeof content==='string' ? [{type:'text',text:content}] : content;
  check(parts.every(p=>record(p) && text(p.type) && (p.type!=='text' || text(p.text))),'MESSAGE_PART');
  const tool = role==='tool' || role==='assistant' && parts.some(p=>p.type==='tool-call');
  check(row.tool===undefined || row.tool===tool,'TOOL');
  if (tool) audit.toolMessages++;
  const chunks = parts.filter(p=>p.type==='text').map(p=>p.text);
  // 0.7.2 extracts user .text with joinText. AgentChat renders assistant
  // .parts directly, joining text with no separator (including across steps).
  const joined = chunks.join('');
  let body = role==='user' ? chunks.filter(Boolean).join(' ') : role==='assistant' ? joined : '';
  // A failed step may only have a cached text field. The UI fallback is
  // never applied to a structured tool, reasoning or file part.
  if (role==='assistant' && !content.length && row.text!==undefined) {
    check(text(row.text),'MESSAGE_TEXT');
    body = row.text;
  }
  const plain = chunks.length===parts.length && joined.trim() ? joined : null;
  return {_id:row._id,stepOrder:row.stepOrder,status:row.status,role,parts,body,plain,tool};
}

function projectRound(round,audit) {
  const {messages,stored} = round;
  messages.sort(byStep);
  const prompt = messages.find(m=>m._id===stored.promptId);
  check(prompt?.role==='user' && prompt.status==='success' && prompt.body.trim() && prompt.body.length<=2000,'PROMPT');
  round.promptStep = prompt.stepOrder;
  stored.prompt = prompt.body;
  const calls = new Map();
  let previous = -1;
  for (const m of messages) {
    check(m.stepOrder>previous,'STEP_CONFLICT');
    previous = m.stepOrder;
    if (!m.role || m===prompt) continue;
    if (m.role==='system') {
      check(m.stepOrder<prompt.stepOrder,'SYSTEM_STEP');
      continue;
    }
    check(m.role!=='user' && m.stepOrder>prompt.stepOrder,'PROMPT_ORDER');
    for (const p of m.parts) {
      if (p.type==='tool-call') {
        check(m.role==='assistant' && text(p.toolCallId) && p.toolCallId && text(p.toolName)
          && !calls.has(p.toolCallId),'TOOL_CALL');
        calls.set(p.toolCallId,p.toolName);
        audit.toolCalls++;
      } else if (p.type==='tool-result') {
        check(calls.has(p.toolCallId) && calls.get(p.toolCallId)===p.toolName,'TOOL_RESULT');
        calls.delete(p.toolCallId);
      }
    }
    if (m.role==='assistant') stored.answer += m.body;
  }
  if (stored.status==='completed') {
    check(messages.some(m=>m.role==='assistant' && m.status==='success' && m.body.trim()) && !calls.size,'INCOMPLETE');
    // completedContext queried ten successful non-tool rows descending.
    const recent = messages.filter(m=>m.status==='success' && !m.tool).slice(-10);
    if (recent.includes(prompt) && prompt.plain===stored.prompt) {
      stored.contextAnswer = recent.findLast(m=>m.role==='assistant' && m.plain)?.plain ?? null;
    }
  }
  audit.visibleMessages += stored.answer ? 2 : 1;
  audit.sources += stored.sources.length;
  if (stored.quote) audit.quotes++;
}

// syncStreams lists only active streams. Terminal delta rows are evidence,
// not additional messages. Reassemble them in cursor and text-start order
// for reconciliation, without reviving abandoned output or replaying tools.
function streamText(stream,deltas) {
  const parts = [], active = new Map();
  let cursor = 0;
  for (const delta of deltas.sort((a,b)=>a.start-b.start || byId(a,b))) {
    check(delta.start===cursor && delta.end===cursor+delta.parts.length,'STREAM_GAP');
    cursor = delta.end;
    for (const part of delta.parts) {
      check(record(part) && text(part.type),'STREAM_PART');
      if (part.type==='text-start' && stream.format!=='TextStreamPart') {
        check(text(part.id) && !active.has(part.id),'STREAM_PART');
        active.set(part.id,parts.length);
        parts.push('');
      } else if (part.type==='text-delta') {
        if (stream.format==='TextStreamPart') {
          const value = part.text ?? part.textDelta;
          check(text(value),'STREAM_PART');
          parts.push(value);
        } else {
          check(active.has(part.id) && text(part.delta),'STREAM_PART');
          parts[active.get(part.id)] += part.delta;
        }
      } else if (part.type==='text-end' && stream.format!=='TextStreamPart') {
        check(active.delete(part.id),'STREAM_PART');
      }
    }
  }
  return parts.join('');
}

function checkStreams(db,dialogs,audit) {
  const chunks = new Map();
  for (const delta of db.streamDeltas.values()) {
    check(id(delta.streamId) && count(delta.start) && count(delta.end) && Array.isArray(delta.parts),'DELTA');
    if (!db.streamingMessages.has(delta.streamId)) {
      audit.orphanDeltas++;
      continue;
    }
    if (!chunks.has(delta.streamId)) chunks.set(delta.streamId,[]);
    chunks.get(delta.streamId).push(delta);
  }
  for (const stream of db.streamingMessages.values()) {
    check(['aborted','finished'].includes(stream.state?.kind) && count(stream.order) && count(stream.stepOrder)
      && [undefined,'TextStreamPart','UIMessageChunk'].includes(stream.format),'STREAM_STATE');
    for (const ref of list(stream.fileRefs)) check(record(ref) && db.files.has(ref.fileId),'STREAM_FILE');
    const thread = db.threads.get(stream.threadId);
    if (thread) checkOwner(stream,thread);
    const dialog = dialogs.get(stream.threadId);
    if (!dialog) {
      audit.orphanStreams++;
      continue;
    }
    const round = dialog.rounds.get(stream.order);
    check(round && stream.stepOrder>round.promptStep,'STREAM_ORDER');
    const body = streamText(stream,chunks.get(stream._id) ?? []);
    if (body) {
      const saved = round.messages.filter(m=>m.role==='assistant' && m.stepOrder>=stream.stepOrder).map(m=>m.body).join('');
      if (body===saved) audit.streamTextMatches++;
      else audit.streamTextDifferences++;
    }
  }
}

export function projectChat(snapshot) {
  const audit = {completed:0,failed:0,canceled:0,visibleMessages:0,pendingMessages:0,toolMessages:0,toolCalls:0,
    quotes:0,sources:0,orphanMessages:0,orphanStreams:0,orphanDeltas:0,extraRows:0,
    streamTextMatches:0,streamTextDifferences:0};
  const db = index(snapshot,audit);
  references(db);
  const dialogs = new Map();
  for (const conversation of [...db.assistantConversations.values()].sort(byId)) {
    const {_id:id,threadId,owner,title,updatedAt} = conversation;
    const thread = db.threads.get(threadId);
    check(thread?.status==='active' && !dialogs.has(threadId) && thread.userId===owner
      && text(owner) && owner.trim() && text(title) && time(updatedAt),'CONVERSATION');
    check(conversation.activeRunId===undefined,'ACTIVE_RUN');
    dialogs.set(threadId,{id,threadId,owner,title,updatedAt,rounds:new Map(),requests:new Set()});
  }
  audit.orphanThreads = db.threads.size-dialogs.size;
  for (const run of db.assistantRuns.values()) {
    const dialog = dialogs.get(db.assistantConversations.get(run.conversationId)?.threadId);
    check(dialog && run.owner===dialog.owner && !dialog.rounds.has(run.promptOrder)
      && !dialog.requests.has(run.requestId),'RUN_CONFLICT');
    const stored = turn(run);
    const stream = db.streamingMessages.get(run.streamId);
    if (stream) check(stream.threadId===dialog.threadId && stream.order===stored.order,'RUN_STREAM');
    dialog.requests.add(stored.requestId);
    dialog.rounds.set(stored.order,{stored,messages:[]});
    audit[stored.status]++;
  }
  for (const row of db.messages.values()) {
    const message = readMessage(row,audit);
    const dialog = dialogs.get(row.threadId);
    if (!dialog) {
      audit.orphanMessages++;
      continue;
    }
    const round = dialog.rounds.get(row.order);
    check(round,'MISSING_RUN');
    round.messages.push(message);
  }
  const threads = [];
  for (const {id,threadId,owner,title,updatedAt,rounds} of dialogs.values()) {
    const turns = [];
    for (const round of rounds.values()) {
      projectRound(round,audit);
      turns.push(round.stored);
    }
    turns.sort((a,b)=>a.order-b.order);
    threads.push({id,threadId,owner,title,updatedAt,turns});
  }
  checkStreams(db,dialogs,audit);
  return {threads,audit};
}
