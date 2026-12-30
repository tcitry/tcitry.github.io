import { emailCanSend } from './email-config';

type MailEnv = Env & {
  CLOUDFLARE_EMAIL_ACCOUNT_ID?: string;
  CLOUDFLARE_EMAIL_API_TOKEN?: string;
  CLOUDFLARE_EMAIL_FROM?: string;
};

export type ReplyMail = {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers: { 'List-Unsubscribe': string; 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
};

type Outcome =
  | { status: 'sent' | 'queued' | 'suppressed' | 'permanent_bounce'; id: string }
  | { status: 'rejected' | 'retryable' | 'unknown' };

const unknown = {status:'unknown'} as const;
const object = (v:unknown): v is Record<string, unknown> => !!v && typeof v==='object' && !Array.isArray(v);

export function singleAddress(address: string) {
  return address.length <= 320 && /^[^\s@,;<>":\\\u0000-\u001f\u007f]+@[^\s@,;<>":\\\u0000-\u001f\u007f]+\.[^\s@,;<>":\\\u0000-\u001f\u007f]+$/u.test(address);
}

// The REST API reports per-recipient status. The Workers binding only gives
// us a message ID. Never infer delivery, bounce or suppression from HTTP alone.
function classify(http: number, payload: unknown, to: string): Outcome {
  if (!object(payload)) return unknown;
  if (payload.success === false && payload.result == null) {
    const errors = payload.errors;
    if (!Array.isArray(errors) || errors.length !== 1 || !object(errors[0])) return unknown;
    const code = errors[0].code;
    if ((http===409 && code===10206) || (http===429 && code===10004)) return {status:'retryable'};
    // 10205 may be suppression of the sender. Do not disable a recipient.
    return [400,401,403,404,422].includes(http) && Number.isSafeInteger(code) ? {status:'rejected'} : unknown;
  }
  if (http !== 200 || payload.success !== true || !object(payload.result) ||
      (payload.errors !== undefined && (!Array.isArray(payload.errors) || payload.errors.length))) return unknown;
  const id = payload.result.message_id;
  if (typeof id !== 'string' || !id.trim() || id.length > 512 || /[\u0000-\u001f\u007f]/u.test(id)) return unknown;
  const groups = {
    delivered:'sent', queued:'queued', permanent_bounces:'permanent_bounce', suppressed_recipients:'suppressed',
  } as const;
  let result: Outcome | undefined;
  for (const [name,status] of Object.entries(groups)) {
    const values = payload.result[name];
    if (values === undefined) continue;
    if (!Array.isArray(values)) return unknown;
    if (!values.length) continue;
    if (result || values.length !== 1 || typeof values[0] !== 'string' ||
        values[0].toLowerCase() !== to.toLowerCase()) return unknown;
    result = {status,id};
  }
  return result ?? unknown;
}

export async function sendReplyMail(env: MailEnv, message: ReplyMail): Promise<Outcome> {
  const { CLOUDFLARE_EMAIL_ACCOUNT_ID: account, CLOUDFLARE_EMAIL_API_TOKEN: token, CLOUDFLARE_EMAIL_FROM: from } = env;
  if (!emailCanSend(env) || !from || !singleAddress(from) || !singleAddress(message.to) ||
      /[\u0000-\u001f\u007f]/u.test(message.subject)) return {status:'rejected'};
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/email/sending/send`, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(12_000),
      headers:{authorization:'Bearer ' + token,'content-type':'application/json'},
      body:JSON.stringify({from, ...message}),
    });
    return classify(response.status, await response.json(), message.to);
  } catch {
    // The service may have accepted the request even if the response was lost.
    return unknown;
  }
}
