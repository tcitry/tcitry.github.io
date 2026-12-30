type MailConfig = Env & {
  SITE_ORIGIN?: string;
  EMAIL_TARGET?: string;
  EMAIL_TOKEN_KEY?: string;
  CLOUDFLARE_EMAIL_ACCOUNT_ID?: string;
  CLOUDFLARE_EMAIL_API_TOKEN?: string;
  CLOUDFLARE_EMAIL_FROM?: string;
};

// This only describes local configuration. An active D1 generation, live
// notification, verified address and current consent are separate checks.
export function emailCanSend(env: MailConfig): boolean {
  return env.APP_ENV === 'production' && env.EMAIL_TARGET==='cloudflare' && env.SITE_ORIGIN === 'https://yindongliang.com'
    && env.BACKEND_READS_ENABLED === 'true' && env.BACKEND_WRITES_ENABLED === 'true'
    && env.SIDE_EFFECTS_ENABLED === 'true' && env.CLOUDFLARE_EMAIL_ENABLED === 'true'
    && /^[a-f0-9]{64}$/.test(env.EMAIL_TOKEN_KEY ?? '')
    && /^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_EMAIL_ACCOUNT_ID ?? '')
    && /^[\x21-\x7e]+$/.test(env.CLOUDFLARE_EMAIL_API_TOKEN ?? '')
    && /^[^\s@<>,;:\u0000-\u001f\u007f]+@[a-z0-9.-]+\.[a-z]+$/i.test(env.CLOUDFLARE_EMAIL_FROM ?? '');
}
