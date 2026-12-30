// Operator-only adapter for mergeUnsubscribes(..., 'source', ...). Never
// put recovery credentials in a Worker, URL, CLI arguments or an error.
import { ConvexHttpClient } from 'convex/browser';
import { PRODUCTION_CONVEX_URL, assertProductionDeployKey } from './reader-config.mjs';

export function sourceReplayer(config, transport=fetch) {
  const convexUrl=PRODUCTION_CONVEX_URL;
  if (config.PUBLIC_CONVEX_URL!==convexUrl) throw Error('INVALID_SOURCE');
  assertProductionDeployKey(config,{convexUrl});
  const client=new ConvexHttpClient(convexUrl,{
    logger:false,
    fetch:(url,init)=>transport(url,{...init,redirect:'error',signal:AbortSignal.timeout(8000)}),
  });
  client.setAdminAuth(config.CONVEX_DEPLOY_KEY);
  return async (token,category)=>{
    try {
      return (await client.mutation('emailPreferences:replayFrozenOptOut',{token,category}))===true;
    } catch { return false; }
  };
}
