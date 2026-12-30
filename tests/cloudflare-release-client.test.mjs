import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {cloudflareClient} from '../scripts/lib/cloudflare-client.mjs';
import {assertCloudflareScript} from '../scripts/verify-deployment.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const entries = ['chat/mount-chat','chat/mount-launcher','comments/mount-comments','email/EmailUnsubscribe','auth/GoogleOneTapPrompt']
  .map(name => root + 'src/components/' + name + '.tsx');

test('Cloudflare release resolves the existing islands to Worker adapters, including lazy panels', async () => {
  const result = await build({
    root, configFile:false, envFile:false, logLevel:'error', plugins:[cloudflareClient()],
    build:{write:false, minify:false, rolldownOptions:{
      input:entries, preserveEntrySignatures:'strict',
      external:id => !id.startsWith('.') && !id.startsWith('/') && !id.startsWith('@/'),
    }},
  });
  const chunks = result.output.filter(item => item.type==='chunk');
  const names = chunks.flatMap(chunk => Object.keys(chunk.modules));
  for (const expected of [
    'auth/ServiceBoundary.tsx','auth/worker-service-errors.ts',
    'auth/WorkerServices.tsx','auth/worker-session.ts','reader/WorkerAnnotations.tsx','reader/worker-reader.ts',
    'reader/worker-reader-drafts.ts','comments/worker-attachments.ts','chat/worker-chat.ts',
    'social/worker-social.ts','social/worker-social-errors.ts','email/worker-email.ts',
    'chat/AgentChat.tsx','chat/AssistantWorkspace.tsx','consultations/ConsultationsPanel.tsx','reader/MyPanel.tsx',
  ]) assert.ok(names.some(path => path.endsWith('/components/' + expected)), expected);
  for (const chunk of chunks) {
    assertCloudflareScript(chunk.code,chunk.fileName);
    for (const path of [...chunk.imports,...chunk.dynamicImports,...Object.keys(chunk.modules)])
      assert.doesNotMatch(path, /(?:^|\/)(?:convex|@convex-dev)(?:\/|$)/);
  }
});

test('Cloudflare release refuses unadapted direct and aliased backend imports', () => {
  const plugin = cloudflareClient();
  for (const id of ['convex/react','@convex-dev/agent/react','../../../convex/_generated/api',
    '/node_modules/convex/dist/esm/server/index.js?import']) {
    assert.throws(() => plugin.resolveId(id),/legacy backend/);
    assert.throws(() => plugin.load(id),/legacy backend/);
  }
  assert.equal(plugin.resolveId('./reader-hooks', '/other/entry.ts'), undefined);
});

// Explicit browser run: node tests/cloudflare-release-client.test.mjs --with-browser
// The ordinary release CI does not install Chromium.
if (process.argv.includes('--with-browser')) test('Clerk roots share live drafts, drop closed sessions and never request a legacy token', async () => {
  const {chromium} = await import('playwright');
  const {build: bundle} = await import('esbuild');
  const result = await bundle({
    absWorkingDir:root, write:false, outfile:'app.js', bundle:true, format:'esm', platform:'browser', jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"', 'import.meta.env.DEV':'false'},
    plugins:[{name:'synthetic-clerk', setup(builder) {
      const adapters = cloudflareClient();
      builder.onResolve({filter:/.*/}, ({path,importer}) => {
        const mapped = adapters.resolveId(path,importer);
        if (mapped) return {path:mapped};
      });
      builder.onResolve({filter:/^@clerk\/react$/}, () => ({path:'clerk',namespace:'local'}));
      builder.onLoad({filter:/^clerk$/,namespace:'local'}, () => ({resolveDir:root,contents:`
        import {useSyncExternalStore} from 'react';
        const observers=new Set(), listeners=new Set();
        const clerk={
          addListener(notify) { listeners.add(notify); notify(clerk); return ()=>listeners.delete(notify); },
          openSignIn(options) { window.login=options.oauthFlow; }
        };
        let auth;
        window.change=id=>{
          clerk.user=id ? {id} : null;
          clerk.session=id ? {user:clerk.user,id:'s'+id,status:'active',getToken:async options=>{
            if('template' in options) throw Error('template');
            return 'demo-'+id;
          }} : null;
          auth={isLoaded:true,isSignedIn:!!id,userId:id,sessionId:clerk.session?.id};
          listeners.forEach(fn=>fn(clerk)); observers.forEach(fn=>fn());
        };
        window.change('alice');
        export const useClerk=()=>clerk;
        export const useAuth=()=>useSyncExternalStore(fn=>{observers.add(fn);return ()=>observers.delete(fn)},()=>auth);
        export const ClerkLoaded=({children})=>children, SignInButton=ClerkLoaded, ClerkFailed=()=>null, ClerkLoading=()=>null;
      `}));
    }}],
    stdin:{resolveDir:root,loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {useContext,useEffect} from 'react';
      import Session from './src/components/auth/WorkerServices';
      import Annotations from './src/components/reader/WorkerAnnotations';
      import {SocialContext} from './src/components/social/worker-social-hooks';
      import {useReaderStorage} from './src/components/reader/worker-reader-hooks';
      import {readAnnotationDraft} from './src/scripts/annotation-draft.mjs';
      function Panel() {
        const {session}=useContext(SocialContext);
        const storage=useReaderStorage();
        useEffect(()=>{
          window.current=session;
          window.draft=()=>readAnnotationDraft(storage)?.quote??null;
        },[session,storage]);
        return <div id="ready">{session?'account':'guest'}</div>;
      }
      const launcher=document.getElementById('launcher');
      createRoot(launcher).render(<Annotations launcher={launcher}/>);
      createRoot(document.getElementById('panel')).render(<Session><Panel/></Session>);
      window.select=()=>document.dispatchEvent(new CustomEvent('blog:text-annotation',{detail:{
        pathname:'/',title:'Article',prefix:'',suffix:'',type:'note',quote:'Sample'
      }}));
    `},
  });
  const script = result.outputFiles.find(f=>f.path.endsWith('.js')).text;
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage({serviceWorkers:'block'});
    page.setDefaultTimeout(6000);
    const unexpected = [];
    page.on('pageerror', e => unexpected.push(e.name));
    await page.route('**/*', async route => {
      const url = route.request().url();
      if (url==='https://example.invalid/') return route.fulfill({contentType:'text/html',
        body:'<!doctype html><div id="launcher"></div><div id="panel"></div><script type="module" src="/app.js"></script>'});
      if (url==='https://example.invalid/app.js') return route.fulfill({contentType:'text/javascript', body:script});
      if (url==='https://example.invalid/api/v1/me/membership')
        return route.fulfill({json:{account:(await route.request().allHeaders()).authorization}});
      unexpected.push('network'); return route.abort();
    });
    await page.goto('https://example.invalid/');
    await page.waitForFunction(()=>!!window.current);
    assert.deepEqual(await page.evaluate(()=>window.current.read('membership')), {account:'Bearer demo-alice'});
    await page.evaluate(()=>{ window.previous=window.current; window.select(); });
    await page.waitForFunction(()=>window.draft()==='Sample');
    await page.evaluate(()=>window.change('bob'));
    await page.waitForFunction(()=>window.current && window.current!==window.previous);
    assert.equal(await page.evaluate(()=>window.previous.signal.aborted && !window.draft()),true);
    assert.deepEqual(await page.evaluate(()=>window.current.read('membership')), {account:'Bearer demo-bob'});
    await page.evaluate(()=>window.change(null));
    await page.waitForFunction(()=>window.current===null);
    await page.evaluate(()=>window.select());
    assert.equal(await page.evaluate(()=>window.login),'redirect');
    assert.deepEqual(unexpected,[]);
  } finally { await browser.close(); }
});
