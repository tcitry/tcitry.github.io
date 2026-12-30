// Only the isolated Cloudflare build substitutes worker-chat-hooks. Until
// cutover the existing client still talks exclusively to the original writer.
import {useUIMessages as useOriginalMessages} from '@convex-dev/agent/react';
import {api} from '../../../convex/_generated/api';

export {api};
export type {Id} from '../../../convex/_generated/dataModel';
export type {UIMessage} from '@convex-dev/agent/react';
export {ConvexError as ChatError} from 'convex/values';
export {useMutation, usePaginatedQuery, useQuery} from 'convex/react';
export {normalizeAskText} from '../../../convex/assistantQuote';

export function useUIMessages(query: typeof api['assistant']['listThreadMessages'],
  {threadId}: {threadId: string; conversationId: string}, options: {initialNumItems: number; stream: boolean}) {
  return useOriginalMessages(query, {threadId}, options);
}
