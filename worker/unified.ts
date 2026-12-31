import redirects from '../dist/route-redirects.json';
import retirements from '../dist/route-retirements.json';
import { handleBackendFetch, handleBackendQueue, handleBackendScheduled } from './lib/backend-handler';
import { handleSiteRequest } from './lib/site-router';

export { ChatSession } from './chat/session';
export { RealtimeRoom } from './lib/bookmark-room';

export type UnifiedEnv = Env & {
  ASSETS: { fetch(request: Request): Promise<Response> };
  A7S_SECRET_KEY?: string;
  BLOG_SEARCH?: unknown;
  BLOG_BACKEND?: string;
  BLOG_STAGE?: string;
  BLOG_SITE_ORIGIN?: string;
  PUBLIC_CLERK_PUBLISHABLE_KEY?: string;
  SITE_ORIGIN?: string;
  CLERK_JWT_KEY?: string;
  CLERK_JWT_AUDIENCE?: string;
  CLERK_PRO_PLAN_SLUG?: string;
  CONSULTATION_ADMIN_TOKEN_IDENTIFIER?: string;
  AI_SEARCH_PUBLIC_URL?: string;
  CHAT_TARGET?: string;
  EMAIL_TARGET?: string;
  EMAIL_TOKEN_KEY?: string;
  INDEXNOW_TARGET?: string;
  INDEXNOW_RELEASE_SECRET?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
};

export default {
  async fetch(request: Request, env: UnifiedEnv, ctx: ExecutionContext): Promise<Response> {
    return handleSiteRequest(request, env, ctx, {
      redirects,
      retirements,
      unified: true,
      invokeBackend: handleBackendFetch,
    });
  },
  queue: handleBackendQueue,
  scheduled: handleBackendScheduled,
} satisfies ExportedHandler<UnifiedEnv>;
