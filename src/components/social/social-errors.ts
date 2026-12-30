export {ConvexError as SocialError} from 'convex/values';

export function usernameTokenOptions(claims?: {aud?: unknown} | null) {
  return claims?.aud === 'convex' ? {skipCache: true} : {template: 'convex' as const, skipCache: true};
}
