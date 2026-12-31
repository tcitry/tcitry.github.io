import { chatReadsEnabled, chatWritesEnabled, type RuntimeEnv } from '../lib/runtime-mode';

export { chatReadsEnabled, chatWritesEnabled };

export function chatEnabled(env: RuntimeEnv) {
  return chatWritesEnabled(env);
}
