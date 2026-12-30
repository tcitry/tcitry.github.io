// Only the digest is used for lookup. Bind the encrypted link credential
// to its original owner and its digest. Never log any part of this envelope.
type TokenEnv = { EMAIL_TOKEN_KEY?:string };
const utf8 = new TextEncoder();
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,'0')).join('');
function bytes(value: string) {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) throw Error('UNAVAILABLE');
  return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair,16));
}

async function key(env: Env | TokenEnv, purpose: 'lookup'|'link') {
  const value = (env as TokenEnv).EMAIL_TOKEN_KEY;
  if (!value || !/^[a-f0-9]{64}$/.test(value)) throw Error('UNAVAILABLE');
  const root = await crypto.subtle.importKey('raw', bytes(value), 'HKDF', false, ['deriveKey']);
  const lookup = purpose === 'lookup';
  return crypto.subtle.deriveKey({
    name:'HKDF', hash:'SHA-256', salt:utf8.encode('email-preferences-v1'), info:utf8.encode(purpose),
  }, root, lookup ? {name:'HMAC',length:256,hash:'SHA-256'} : {name:'AES-GCM',length:256},
  false, lookup ? ['sign'] : ['encrypt','decrypt']);
}

export async function emailTokenDigest(env: Env | TokenEnv, token: string) {
  if (!token || token.length>128 || token!==token.trim() || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(token))
    throw Error('INVALID_TOKEN');
  return hex(await crypto.subtle.sign('HMAC', await key(env,'lookup'), utf8.encode(token)));
}

export async function sealEmailToken(env: Env | TokenEnv, owner: string, token: string) {
  if (!owner) throw Error('UNAVAILABLE');
  const digest = await emailTokenDigest(env,token);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = utf8.encode(JSON.stringify(['v1',owner,digest]));
  const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData},await key(env,'link'),utf8.encode(token));
  return ['v1',digest,hex(iv.buffer),hex(ciphertext)].join('.');
}

export async function openEmailToken(env: Env | TokenEnv, owner: string, protectedValue: string) {
  try {
    if (!owner || !/^v1\.[a-f0-9]{64}\.[a-f0-9]{24}\.[a-f0-9]{34,800}$/.test(protectedValue)) throw Error();
    const [,digest,nonce,ciphertext] = protectedValue.split('.');
    const additionalData = utf8.encode(JSON.stringify(['v1',owner,digest]));
    const raw = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(nonce),additionalData},
      await key(env,'link'),bytes(ciphertext));
    const token = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw);
    if (await emailTokenDigest(env,token)!==digest) throw Error();
    return token;
  } catch { throw Error('UNAVAILABLE'); }
}

export function newEmailToken(env: Env | TokenEnv, owner: string) {
  return sealEmailToken(env,owner,hex(crypto.getRandomValues(new Uint8Array(24)).buffer));
}
