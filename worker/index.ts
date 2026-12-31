import redirects from '../dist/route-redirects.json';
import retirements from '../dist/route-retirements.json';
import { handleSiteRequest, type SiteRouterEnv, type SiteRouterContext } from './lib/site-router';

export default {
  async fetch(request: Request, env: SiteRouterEnv, ctx: SiteRouterContext): Promise<Response> {
    return handleSiteRequest(request, env, ctx, { redirects, retirements, unified: false });
  },
};
