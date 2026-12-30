import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {build} from 'esbuild';

const repo=new URL('../',import.meta.url);
const bundle=await build({entryPoints:['worker/chat/turn.ts'],format:'esm',bundle:true,write:false});
const {contextFor,expired}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

test('only four eligible candidates among the 32 most recent rounds enter model history',()=>{
  const pair={owner:'A',status:'completed',answer:'answer',prompt:'question'};
  const excluded={...pair,status:'failed'};
  const recent=[{...pair,prompt:'first',quote:'quote',contextAnswer:'last text'},
    {...pair,status:'canceled'}, {...pair,owner:'B'}, excluded, {...pair,contextAnswer:null},
    {...pair,answer:'x'.repeat(12001)}, {...pair,prompt:'prior'}, {...pair,prompt:'too old'}];
  const result=contextFor(recent,'A');
  assert.equal(result.previousQuestion,'first');
  assert.equal(result.history.length,4);
  assert.equal(result.history[0].content,'prior');
  assert.ok(result.history[2].content.includes('quote'));
  assert.equal(result.history[3].content,'last text');
  assert.deepEqual(contextFor([...Array(32).fill(excluded),pair],'A'),{previousQuestion:null,history:[]});
  assert.equal(expired({deadlineAt:120000,progressAt:20000},65000),true);
  assert.equal(expired({deadlineAt:120000,progressAt:119999},120000),true);
});

test('locked Agents SDK builds a backend graph without Convex, private archives or client chat transport',async()=>{
  const lock=JSON.parse(readFileSync(new URL('package-lock.json',repo),'utf8'));
  const pkg=JSON.parse(readFileSync(new URL('package.json',repo),'utf8'));
  for(const [name,version] of [['agents','0.35.0'],['@cloudflare/ai-chat','0.12.4']]){
    assert.equal(pkg.dependencies[name],version);
    assert.equal(lock.packages['node_modules/'+name].version,version);
  }
  const {metafile}=await build({entryPoints:['worker/backend.ts'],platform:'node',format:'esm',
    bundle:true,write:false,external:['cloudflare:*','workerd:*'],metafile:true,conditions:['workerd','worker']});
  const paths=Object.keys(metafile.inputs).join('\n');
  assert.match(paths,/node_modules\/@cloudflare\/ai-chat\//);
  assert.match(paths,/node_modules\/agents\//);
  assert.doesNotMatch(paths,/convex|scripts\/snapshot|\.generated\/|ai-chat\/dist\/react/);
});
