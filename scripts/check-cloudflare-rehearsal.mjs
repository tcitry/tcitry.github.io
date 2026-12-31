// One synthetic pass. No archive, API token, deployment or live service.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cwd=fileURLToPath(new URL('../',import.meta.url));
const env=Object.fromEntries(['PATH','TMPDIR','HOME','LANG','PLAYWRIGHT_BROWSERS_PATH']
  .filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
Object.assign(env,{CI:'1',WRANGLER_SEND_METRICS:'false',CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false',
  GIT_NO_LAZY_FETCH:'1'});
const steps={};
function run(name,file,json=true) {
  const start=performance.now();
  const child=spawnSync(process.execPath,['--experimental-strip-types',file],{
    cwd,env,encoding:'utf8',timeout:300000,stdio:['ignore','pipe','inherit'],
  });
  assert.equal(child.status,0,'Failed rehearsal step '+name);
  steps[name]=Math.ceil(performance.now()-start);
  if(json) return JSON.parse(child.stdout.trimEnd().split('\n').at(-1));
  process.stderr.write(child.stdout);
}
const source=run('source','scripts/snapshot/rehearsal.mjs');
const backend=run('backend','tests/fixtures/rehearsal-backend.mjs');
run('services','tests/browser/cloudflare-services.mjs',false);
const chat=run('chat','tests/browser/cloudflare-chat-rehearsal.mjs');
assert.equal(backend.productionGuard,'closed');
assert.equal(backend.unified,true);
assert.deepEqual(backend.topologies,['split-previous','split-unified','unified-direct']);
assert.equal(backend.previous,'6a4d3f8abbd49a4ddc4f38f353b3b1c4bf5dcf00');
assert.deepEqual(backend.runs.map(r=>r.stage),['production','production']);
assert.deepEqual(backend.runs.map(r=>r.rollback),[false,true]);
for(const r of backend.runs) {
  assert.equal(r.load.unexpected,0);
  assert.equal(r.oldestOutboxAfterDrainMs,null);
}
assert.equal(chat.unified,true);
assert.equal(chat.resumed,4);
assert.equal(chat.migratedFollowUps,2);
console.log(JSON.stringify({synthetic:true,unified:true,steps,source,backend,chat}));
