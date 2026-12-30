import { getAgentByName } from 'agents';
import type { ChatSession } from './session';

// Never expose routeAgentRequest or a client-chosen capability. Only the
// authenticated Worker can reach a named instance by RPC.
export function chatStub(env: Env, id: string) {
  return getAgentByName(env.CHAT as DurableObjectNamespace<ChatSession>, id);
}
