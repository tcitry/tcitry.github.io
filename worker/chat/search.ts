import { publicAIEndpoint } from '../../src/lib/public-ai-search-url.mjs';
import retrievalOptions from '../../src/lib/ai-search-retrieval-options.json';
import type { Source } from './turn';

type Reference = Omit<Source,'id'> & {key:string; hash:string; updatedAt?:string};
type Snippet = Omit<Reference,'key'|'url'|'hash'> & {source:number; text:string};
type RecordValue = Record<string,unknown>;
type References = Map<string,Reference>;

const record = (v:unknown): v is RecordValue => !!v && typeof v === 'object' && !Array.isArray(v);
const unavailable = () => Error('SEARCH_UNAVAILABLE');
const digest = /^[a-f0-9]{64}$/;
const maxResponseBytes = 512 * 1024;

// Use the sealed public corpus manifest. Remote chunk metadata and the
// browser's abbreviated title index are insufficient to authorize a hit.
function reference(value:unknown): Reference|null {
  if (!record(value) || typeof value.id!=='string' || !digest.test(value.id)
    || value.key!=='tcitry-blog/articles/'+value.id+'.md'
    || typeof value.hash!=='string' || !digest.test(value.hash)
    || typeof value.title!=='string' || !value.title.trim() || value.title.length>1000
    || typeof value.url!=='string' || /[\\\s\u0000-\u001f\u007f]/u.test(value.url)
    || (value.sourceKind!=='author' && value.sourceKind!=='ai-assisted')) return null;
  try {
    const url = new URL(value.url);
    const path = decodeURIComponent(url.pathname);
    if (url.origin!=='https://yindongliang.com' || url.href!==value.url || url.username || url.password || url.search || url.hash
      || !/^\/(docs|posts|weekly)\/.+\/$/.test(url.pathname) || /[\\\u0000-\u001f\u007f]/u.test(path)
      || path.split('/').some(part=>['.','..','private'].includes(part.toLowerCase()))) return null;
    return {key:value.key,hash:value.hash,title:value.title,url:value.url,sourceKind:value.sourceKind,
      ...(typeof value.updatedAt==='string' && value.updatedAt.length<=50 && Number.isFinite(Date.parse(value.updatedAt))
        ? {updatedAt:value.updatedAt} : {})};
  } catch { return null; }
}

async function manifest(bucket:R2Bucket|undefined, signal:AbortSignal): Promise<References> {
  const object = await bucket?.get('references.json');
  if (!object || object.size>4*1024*1024 || signal.aborted) {
    await object?.body?.cancel().catch(()=>{});
    throw unavailable();
  }
  const data:unknown = await object.json();
  if (!record(data) || data.version!==1 || !Array.isArray(data.documents)) throw unavailable();
  const refs:References = new Map();
  for (const entry of data.documents) {
    const ref = reference(entry);
    if (!ref) continue;
    if (refs.has(ref.key)) throw unavailable();
    refs.set(ref.key,ref);
  }
  return refs;
}

async function chunks(url:string, query:string, signal:AbortSignal): Promise<unknown[]> {
  signal.throwIfAborted();
  const options = {method:'POST', credentials:'omit', redirect:'error', signal, headers:{'content-type':'application/json'},
    body:JSON.stringify({query,ai_search_options:{...retrievalOptions,query_rewrite:{enabled:false}}})} as const;
  const response = await fetch(url,options);
  const size = response.headers.get('content-length');
  if (!response.ok || response.redirected || !response.body || signal.aborted ||
      (size && (!/^\d+$/.test(size) || Number(size)>maxResponseBytes))) {
    await response.body?.cancel().catch(()=>{});
    throw unavailable();
  }
  const reader=response.body.getReader();
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  try {
    const bytes=new Uint8Array(maxResponseBytes);
    let length=0;
    for (;;) {
      const {value,done}=await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.length+length>maxResponseBytes) {cancel();throw unavailable();}
      bytes.set(value,length);
      length+=value.length;
    }
    const data:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,length)));
    if (!record(data) || data.success!==true || !record(data.result) || !Array.isArray(data.result.chunks)
      || data.result.chunks.length>50) throw unavailable();
    return data.result.chunks;
  } finally {
    reader.releaseLock();
    signal.removeEventListener('abort',cancel);
  }
}

type SearchQuery = {query:string; candidates:ReadonlySet<string>};
const words = /[a-z0-9_.@/+%=-]+/gi;

function sensitive(text:string) {
  const value=text.normalize('NFKC');
  return /@|:\/\/|www\.|\.[a-z]{2,}\/|%[a-f0-9]{2}|[\p{Cf}\p{Cc}]/iu.test(value)
    || /(?:\p{Nd}[\s().+-]*){7}/u.test(value)
    || /(?:\bbearer\s+|\b(?:password|api[_ -]?key|secret|token)\s*[:=]|(?:密码|密钥|令牌)\s*[:=])/i.test(value)
    || /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)|[a-z0-9_-]{32,}/i.test(value);
}

// A follow-up can select a public topic but must never copy tokens from
// private prompts, quotations or answers straight into a search request.
function publicQuery({query,candidates}:SearchQuery,refs:References) {
  if (!candidates.size || query.length>197) return query;
  const remaining=new Set(candidates);
  const topics:string[]=[];
  let length=query.length;
  for (const ref of refs.values()) {
    for (const word of ref.title.match(words) ?? []) {
      if (length+1+word.length<=200 && remaining.delete(word.toLowerCase())) {
        topics.push(word);
        length+=1+word.length;
        if (topics.length===4 || !remaining.size) return [...topics,query].join(' ');
      }
    }
  }
  return [...topics,query].join(' ');
}

export function searchQuery(input:unknown, history:{content:string}[]):SearchQuery|null {
  if (!record(input) || Object.keys(input).length!==1 || typeof input.query!=='string') return null;
  const query=input.query.trim();
  if (!query || query.length>200 || sensitive(query)) return null;
  const candidates=new Set<string>();
  if (/^(?:它|这个|那个|这|那|上面|前面|刚才|(?:this|that|it)\b)/i.test(query)) {
    for (const message of history.slice(-2)) {
      for (const word of message.content.match(words) ?? []) {
        if (/^[a-z][a-z0-9.-]{1,30}$/i.test(word) && !sensitive(word)
          && !/^(an|the|is|are|was|be|this|that|and|or|of|to|in|on|for|with|it|its|from|by)$/i.test(word))
          candidates.add(word.toLowerCase());
      }
    }
  }
  return {query,candidates};
}

export class PublicSearch {
  readonly #endpoint:string;
  readonly #bucket?: R2Bucket;
  #refs?:References;
  #sources:Source[]=[];
  #snippets:Snippet[]=[];
  #remaining=14_000;

  constructor(endpoint:string,bucket?:R2Bucket) {
    this.#endpoint=publicAIEndpoint(endpoint,{allowChatPath:true});
    this.#bucket=bucket;
  }

  async retrieve(query:SearchQuery,signal:AbortSignal):Promise<Snippet[]> {
    const refs=this.#refs ?? await manifest(this.#bucket,signal);
    signal.throwIfAborted();
    this.#refs=refs;
    const values=await chunks(this.#endpoint,publicQuery(query,refs),signal);
    signal.throwIfAborted();
    const added:Snippet[]=[];
    const sizes=new Map<string,number>();
    for (const chunk of values) {
      if (!this.#remaining || added.length>=10) break;
      if (!record(chunk) || typeof chunk.score!=='number' || !Number.isFinite(chunk.score) || chunk.score<0.4 ||
          typeof chunk.text!=='string' || !chunk.text.trim()) continue;
      const item='item' in chunk ? chunk.item : chunk;
      if (!record(item) || typeof item.key!=='string' || !record(item.metadata)) continue;
      const ref=refs.get(item.key);
      if (!ref || item.metadata.content_hash!==ref.hash || item.metadata.canonical_url!==ref.url ||
          item.metadata.source_kind!==ref.sourceKind) continue;
      const used=sizes.get(ref.key) ?? 0;
      const text=chunk.text.trim().slice(0,Math.min(this.#remaining,4000-used));
      if (!text) continue;
      let source=this.#sources.find(entry=>entry.url===ref.url);
      if (!source) {
        if (this.#sources.length>=5) continue;
        source={id:String(this.#sources.length+1),title:ref.title,url:ref.url,sourceKind:ref.sourceKind};
        this.#sources.push(source);
      }
      const id=Number(source.id);
      if (this.#snippets.some(previous=>previous.source===id && previous.text===text)) continue;
      const snippet={source:id,title:ref.title,sourceKind:ref.sourceKind,updatedAt:ref.updatedAt,text};
      this.#snippets.push(snippet);
      added.push(snippet);
      this.#remaining-=text.length;
      sizes.set(ref.key,used+text.length);
    }
    return added;
  }

  cited(answer:string) {
    if (answer.includes('博客中暂未找到足够依据')) return [];
    const ids=new Set<string>();
    for (const match of answer.matchAll(/\[(\d{1,2})\]|来源\s*(\d{1,2})(?!\d)/g)) ids.add(match[1] ?? match[2]);
    return this.#sources.filter(source=>ids.has(source.id));
  }
}
