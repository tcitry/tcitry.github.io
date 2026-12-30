// RFC 8058 and the older no-category header use the same action. Never
// interpret malformed input as consent to unsubscribe from every category.
const categories = ['commentReply', 'likes', 'newComment', 'newsletter'] as const;
type Category = typeof categories[number];
export type OptOut = { token:string; category:Category|null };

export function optOut(input: unknown): OptOut {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).length !== 2 || !Object.hasOwn(input,'token') || !Object.hasOwn(input,'category'))
    throw Error('INVALID_INPUT');
  const {token,category} = input as OptOut;
  if (typeof token!=='string' || !token || token.length>128 || token.trim()!==token ||
    /[\u0000-\u001f\u007f\ufffd\ud800-\udfff]/u.test(token) || (category!==null && !categories.includes(category)))
    throw Error('INVALID_INPUT');
  return {token,category};
}

export async function parseOneClick(request:Request, allowRelay=false):Promise<OptOut> {
  const url = new URL(request.url);
  const type = request.headers.get('content-type') ?? '';
  if (request.method!=='POST' || request.headers.has('content-encoding') || !request.body ||
    Number(request.headers.get('content-length'))>4096) throw Error('INVALID_INPUT');
  const reader = request.body.getReader();
  const bytes = new Uint8Array(4096);
  let length = 0;
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    if (length+value.length>bytes.length) {
      await reader.cancel();
      throw Error('INVALID_INPUT');
    }
    bytes.set(value,length);
    length+=value.length;
  }
  const body = bytes.slice(0,length);
  if (allowRelay && !url.search && type==='application/json') {
    return optOut(JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(body)));
  }
  if (url.searchParams.getAll('token').length!==1 || url.searchParams.getAll('category').length>1 ||
    [...url.searchParams.keys()].some(field=>field!=='token' && field!=='category') ||
    !/^(application\/x-www-form-urlencoded|multipart\/form-data)(?:;|$)/i.test(type))
    throw Error('INVALID_INPUT');
  const form = await new Response(body,{headers:{'content-type':type}}).formData();
  if ([...form.keys()].length!==1 || form.get('List-Unsubscribe')!=='One-Click') throw Error('INVALID_INPUT');
  return optOut({token:url.searchParams.get('token'),category:url.searchParams.get('category')});
}
