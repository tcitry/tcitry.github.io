// The live build keeps its existing hooks until the coordinated cutover.
// The isolated build replaces this module with worker-social-hooks.
export {api} from '../../../convex/_generated/api';
export {useConvexAuth as useSocialAuth, useMutation, useQuery, usePaginatedQuery, useAction} from 'convex/react';
export function socialConfigured() { return !!import.meta.env.PUBLIC_CONVEX_URL; }
