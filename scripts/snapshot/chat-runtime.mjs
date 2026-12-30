import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

// Bindings only, local persistent SQLite. The offline Worker has no secrets,
// origin credentials, network access, inbound import handler or browser.
export async function withArchiveChat(directory,exercise) {
  const bundle=await build({
    entryPoints:[fileURLToPath(new URL('./chat-loader.ts',import.meta.url))],
    bundle:true,format:'esm',platform:'browser',conditions:['workerd','worker'],
    alias:{path:'node:path'},banner:{js:"import {createRequire} from 'node:module';const require=createRequire('file:///offline.mjs');"},
    external:['cloudflare:*','node:*','workerd:*'],write:false,logLevel:'silent',
  });
  let attempts=0;
  const runtime=new Miniflare(convertV4MiniflareOptions({
    script:bundle.outputFiles[0].text,modules:true,compatibilityDate:'2026-09-07',
    compatibilityFlags:['nodejs_compat'],host:'127.0.0.1',cf:false,logRequests:false,
    durableObjects:{CHAT:{className:'ChatSession',useSQLite:true}},
    resourcePersistencePath:join(directory,'chat-state'),
    outboundService:()=>{ attempts++; throw Error('EGRESS_BLOCKED'); },
  }));
  try {
    const CHAT=await runtime.getDurableObjectNamespace('CHAT');
    const result=await exercise({CHAT,list:()=>runtime.listDurableObjectIds('CHAT')});
    if(attempts) throw Error('CHAT_IMPORT_EGRESS');
    return result;
  } finally { await runtime.dispose(); }
}
