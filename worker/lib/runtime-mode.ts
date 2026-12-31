// Centralized runtime mode and production-protection gates.
// Development pilot flags are strictly confined to APP_ENV='dev' and can never
// activate reads, writes, or scheduled tasks in preview or production.

export type RuntimeEnv = Env & {
  SITE_ORIGIN?: string;
  BOOKMARK_PILOT?: string;
  SOCIAL_PILOT?: string;
  ATTACHMENT_PILOT?: string;
  CHAT_TARGET?: string;
  EMAIL_TARGET?: string;
  INDEXNOW_TARGET?: string;
  EMAIL_TOKEN_KEY?: string;
};

const productionOrigin = 'https://yindongliang.com';
const previewBaseHost = /^([a-z][a-z0-9-]{1,49}-preview)\.([a-z0-9][a-z0-9-]{0,62})\.workers\.dev$/;
const previewAliasLabel = /^[a-z][a-z0-9-]*$/;

function isBoolFlag(value: string | undefined): value is 'true' | 'false' {
  return value === 'true' || value === 'false';
}

function isSecureOrigin(value: string | undefined): value is string {
  if (!value || !value.startsWith('https://')) return false;
  try { return new URL(value).origin === value; } catch { return false; }
}

// Production and dev require exact origin equality. Preview may configure the
// canonical preview Worker origin (https://<worker>-preview.<subdomain>.workers.dev)
// so any valid branch preview alias (<alias>-<worker>-preview.<subdomain>.workers.dev)
// works against the shared isolated preview backend without relaxing same-origin checks.
export function matchesSiteOrigin(
  appEnv: string | undefined,
  configuredOrigin: string | undefined,
  candidateOrigin: string | undefined,
): boolean {
  if (!isSecureOrigin(configuredOrigin) || !isSecureOrigin(candidateOrigin)) return false;
  if (candidateOrigin === configuredOrigin) return true;
  if (appEnv !== 'preview' || configuredOrigin === productionOrigin || candidateOrigin === productionOrigin) return false;
  const baseUrl = new URL(configuredOrigin);
  const candidateUrl = new URL(candidateOrigin);
  if (baseUrl.port || candidateUrl.port) return false;
  const base = previewBaseHost.exec(baseUrl.hostname);
  if (!base) return false;
  const [, worker, subdomain] = base;
  const suffix = `-${worker}.${subdomain}.workers.dev`;
  if (!candidateUrl.hostname.endsWith(suffix)) return false;
  const alias = candidateUrl.hostname.slice(0, -suffix.length);
  return previewAliasLabel.test(alias) && alias.length + 1 + worker.length <= 63;
}

export function hasPilotFlags(env: RuntimeEnv): boolean {
  return Boolean(
    env.BOOKMARK_PILOT || env.SOCIAL_PILOT || env.ATTACHMENT_PILOT ||
    env.CHAT_TARGET === 'isolated-v1' || env.EMAIL_TARGET === 'isolated-v1'
  );
}

// Development-only opt-in. Absent from generated preview/production configs.
export function pilotEnabled(env: RuntimeEnv): boolean {
  return env.APP_ENV === 'dev' && env.BOOKMARK_PILOT === 'isolated-v1'
    && env.BACKEND_READS_ENABLED === 'true' && env.BACKEND_WRITES_ENABLED === 'true'
    && env.SIDE_EFFECTS_ENABLED === 'false' && env.CLOUDFLARE_EMAIL_ENABLED === 'false';
}

// Explicit production configuration without any development pilot flags.
// Allows read-only verification (reads=true, writes=false) and full operation
// (reads=true, writes=true) on the canonical production origin.
export function productionConfigured(env: RuntimeEnv): boolean {
  return env.APP_ENV === 'production' && !hasPilotFlags(env)
    && env.SITE_ORIGIN === productionOrigin
    && env.CHAT_TARGET === 'cloudflare' && env.EMAIL_TARGET === 'cloudflare'
    && isBoolFlag(env.BACKEND_READS_ENABLED) && isBoolFlag(env.BACKEND_WRITES_ENABLED)
    && isBoolFlag(env.SIDE_EFFECTS_ENABLED) && isBoolFlag(env.CLOUDFLARE_EMAIL_ENABLED)
    && !(env.BACKEND_WRITES_ENABLED === 'true' && env.BACKEND_READS_ENABLED !== 'true');
}

// Explicit preview configuration without development pilot flags or side effects.
export function previewConfigured(env: RuntimeEnv): boolean {
  return env.APP_ENV === 'preview' && !hasPilotFlags(env)
    && isSecureOrigin(env.SITE_ORIGIN) && env.SITE_ORIGIN !== productionOrigin
    && env.CHAT_TARGET === 'cloudflare' && env.EMAIL_TARGET === 'cloudflare'
    && env.SIDE_EFFECTS_ENABLED === 'false' && env.CLOUDFLARE_EMAIL_ENABLED === 'false'
    && isBoolFlag(env.BACKEND_READS_ENABLED) && isBoolFlag(env.BACKEND_WRITES_ENABLED)
    && !(env.BACKEND_WRITES_ENABLED === 'true' && env.BACKEND_READS_ENABLED !== 'true');
}

export function coreReadsEnabled(env: RuntimeEnv): boolean {
  return pilotEnabled(env)
    || ((productionConfigured(env) || previewConfigured(env)) && env.BACKEND_READS_ENABLED === 'true');
}

export function coreWritesEnabled(env: RuntimeEnv): boolean {
  return pilotEnabled(env)
    || ((productionConfigured(env) || previewConfigured(env))
        && env.BACKEND_READS_ENABLED === 'true' && env.BACKEND_WRITES_ENABLED === 'true');
}

export function attachmentsReadsEnabled(env: RuntimeEnv): boolean {
  return (pilotEnabled(env) && env.ATTACHMENT_PILOT === 'isolated-v1')
    || ((productionConfigured(env) || previewConfigured(env)) && env.BACKEND_READS_ENABLED === 'true');
}

export function attachmentsWritesEnabled(env: RuntimeEnv): boolean {
  return (pilotEnabled(env) && env.ATTACHMENT_PILOT === 'isolated-v1')
    || ((productionConfigured(env) || previewConfigured(env))
        && env.BACKEND_READS_ENABLED === 'true' && env.BACKEND_WRITES_ENABLED === 'true');
}

export function socialReadsEnabled(env: RuntimeEnv): boolean {
  return (pilotEnabled(env) && env.SOCIAL_PILOT === 'isolated-v1' && env.ATTACHMENT_PILOT === 'isolated-v1')
    || ((productionConfigured(env) || previewConfigured(env)) && env.BACKEND_READS_ENABLED === 'true');
}

export function socialWritesEnabled(env: RuntimeEnv): boolean {
  return (pilotEnabled(env) && env.SOCIAL_PILOT === 'isolated-v1' && env.ATTACHMENT_PILOT === 'isolated-v1')
    || ((productionConfigured(env) || previewConfigured(env))
        && env.BACKEND_READS_ENABLED === 'true' && env.BACKEND_WRITES_ENABLED === 'true');
}

export function expectedSocialMode(env: RuntimeEnv): 'isolated-v1' | 'preview' | 'production' | null {
  if (pilotEnabled(env) && env.SOCIAL_PILOT === 'isolated-v1' && env.ATTACHMENT_PILOT === 'isolated-v1') {
    return 'isolated-v1';
  }
  if (productionConfigured(env) && env.BACKEND_READS_ENABLED === 'true') return 'production';
  if (previewConfigured(env) && env.BACKEND_READS_ENABLED === 'true') return 'preview';
  return null;
}

export function emailReadsEnabled(env: RuntimeEnv): boolean {
  if (pilotEnabled(env) && env.EMAIL_TARGET === 'isolated-v1') return true;
  if (env.APP_ENV === 'production' && !hasPilotFlags(env) && env.EMAIL_TARGET === 'cloudflare'
      && env.SITE_ORIGIN === productionOrigin && env.BACKEND_READS_ENABLED === 'true'
      && isBoolFlag(env.BACKEND_WRITES_ENABLED)) return true;
  if (previewConfigured(env) && env.BACKEND_READS_ENABLED === 'true') return true;
  return false;
}

export function emailWritesEnabled(env: RuntimeEnv): boolean {
  if (pilotEnabled(env) && env.EMAIL_TARGET === 'isolated-v1') return true;
  if (env.APP_ENV === 'production' && !hasPilotFlags(env) && env.EMAIL_TARGET === 'cloudflare'
      && env.SITE_ORIGIN === productionOrigin
      && env.BACKEND_READS_ENABLED === 'true' && env.BACKEND_WRITES_ENABLED === 'true') return true;
  if (previewConfigured(env) && env.BACKEND_READS_ENABLED === 'true' && env.BACKEND_WRITES_ENABLED === 'true') return true;
  return false;
}

// During a freeze window (writes disabled), the dedicated frozen inbox can
// still accept opt-out receipts in production once EMAIL_TARGET=cloudflare and
// email_runtime.mode='frozen' are active, without enabling any other write.
export function emailFrozenRelayEnabled(env: RuntimeEnv): boolean {
  return env.APP_ENV === 'production' && !hasPilotFlags(env)
    && env.EMAIL_TARGET === 'cloudflare' && env.SITE_ORIGIN === productionOrigin
    && isBoolFlag(env.BACKEND_READS_ENABLED) && isBoolFlag(env.BACKEND_WRITES_ENABLED)
    && !(env.BACKEND_WRITES_ENABLED === 'true' && env.BACKEND_READS_ENABLED !== 'true');
}

export function chatReadsEnabled(env: RuntimeEnv): boolean {
  if (env.BACKEND_READS_ENABLED !== 'true') return false;
  if (env.CHAT_TARGET === 'isolated-v1' && env.APP_ENV === 'dev' && env.SIDE_EFFECTS_ENABLED === 'false') {
    return true;
  }
  if (productionConfigured(env)) return true;
  if (previewConfigured(env)) return true;
  return false;
}

export function chatWritesEnabled(env: RuntimeEnv): boolean {
  if (env.BACKEND_READS_ENABLED !== 'true' || env.BACKEND_WRITES_ENABLED !== 'true') return false;
  if (env.CHAT_TARGET === 'isolated-v1' && env.APP_ENV === 'dev' && env.SIDE_EFFECTS_ENABLED === 'false') {
    return true;
  }
  if (productionConfigured(env) && env.SIDE_EFFECTS_ENABLED === 'true') return true;
  if (previewConfigured(env)) return true;
  return false;
}

// Validates the overall environment configuration for /api/v1/health and
// account read routes (/api/v1/me/membership, /api/v1/me/consultation-role).
export function healthConfigValid(env: RuntimeEnv): boolean {
  if (!['dev', 'preview', 'production'].includes(env.APP_ENV)) return false;
  if (!isBoolFlag(env.BACKEND_READS_ENABLED) || !isBoolFlag(env.BACKEND_WRITES_ENABLED)
      || !isBoolFlag(env.SIDE_EFFECTS_ENABLED) || !isBoolFlag(env.CLOUDFLARE_EMAIL_ENABLED)) {
    return false;
  }
  if (env.APP_ENV !== 'dev' && hasPilotFlags(env)) return false;
  if (env.BACKEND_WRITES_ENABLED === 'true' && env.BACKEND_READS_ENABLED !== 'true') return false;
  const allClosed = env.BACKEND_READS_ENABLED === 'false' && env.BACKEND_WRITES_ENABLED === 'false'
    && env.SIDE_EFFECTS_ENABLED === 'false' && env.CLOUDFLARE_EMAIL_ENABLED === 'false';
  if (allClosed) return true;
  if (env.APP_ENV === 'production') return productionConfigured(env);
  if (env.SIDE_EFFECTS_ENABLED !== 'false' || env.CLOUDFLARE_EMAIL_ENABLED !== 'false') return false;
  if (env.BACKEND_WRITES_ENABLED === 'false') return env.BACKEND_READS_ENABLED === 'true';
  return pilotEnabled(env) || previewConfigured(env);
}
