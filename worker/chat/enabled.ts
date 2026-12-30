type Config = Env & { CHAT_TARGET?:string; SITE_ORIGIN?:string };
export function chatEnabled(env:Config) {
  if (env.BACKEND_READS_ENABLED!=='true' || env.BACKEND_WRITES_ENABLED!=='true') return false;
  return (env.CHAT_TARGET==='isolated-v1' && env.APP_ENV==='dev' && env.SIDE_EFFECTS_ENABLED==='false')
    || (env.CHAT_TARGET==='cloudflare' && env.APP_ENV==='production' &&
      env.SITE_ORIGIN==='https://yindongliang.com' && env.SIDE_EFFECTS_ENABLED==='true');
}
