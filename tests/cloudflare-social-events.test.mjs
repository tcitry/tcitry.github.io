import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints:['worker/backend.ts'], platform:'node', format:'esm', bundle:true, write:false,
  plugins:[{name:'local-runtime', setup(build) {
    // Chat RPC and SDK are exercised separately in workerd.
    build.onResolve({filter:/^\.\.?\/chat\/(session|directory)$/}, () => ({
      path:'data:text/javascript,export class ChatSession{};export function chatRequest(){throw Error()};export function purgeDeletedChats(){}', external:true,
    }));
    build.onResolve({filter:/^cloudflare:workers$/}, () => ({
      path:'data:text/javascript,export class DurableObject {}', external:true,
    }));
    build.onResolve({filter:/^@clerk\/backend$/}, () => ({path:import.meta.resolve('@clerk/backend'),external:true}));
  }}],
});
const {default:worker} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const issuer = 'https://issuer.invalid';
const owner = issuer + '|member';

function fixture(t, stage='dev') {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const dir = new URL('../migrations/',import.meta.url);
  for (const file of readdirSync(dir).filter(n => /^000[1-8]_/.test(n)).sort()) {
    sql.exec(readFileSync(new URL(file,dir),'utf8'));
  }
  sql.prepare('INSERT INTO backend_environment VALUES(1,?)').run(stage);
  const DB = {
    withSession(mode) { assert.equal(mode,'first-primary'); return this; },
    prepare(query) {
      const stmt = sql.prepare(query);
      return {
        bind(...values) {
          return {
            all:async () => ({results:stmt.all(...values)}),
            run:async () => stmt.run(...values),
            first:async field => { const row = stmt.get(...values); return field ? row?.[field] : row; },
          };
        },
        first:async field => field ? stmt.get()?.[field] : stmt.get(),
      };
    },
  };
  const delivered = [];
  const env = {
    DB, APP_ENV:'dev', BOOKMARK_PILOT:'isolated-v1', SOCIAL_PILOT:'isolated-v1', ATTACHMENT_PILOT:'isolated-v1',
    BACKEND_READS_ENABLED:'true', BACKEND_WRITES_ENABLED:'true', SIDE_EFFECTS_ENABLED:'false',
    CLOUDFLARE_EMAIL_ENABLED:'false', CLERK_FRONTEND_API_URL:issuer,
    REALTIME:{getByName(name) {return {fetch:async (url,init) => {
      delivered.push({name,url,init});
      return env.respond(name);
    }};}},
    respond:() => ({status:204}),
  };
  const mark = () => sql.prepare("INSERT INTO social_pending(scope,target) VALUES('account',?) " +
    'ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0').run(owner);
  const get = () => sql.prepare('SELECT token,due FROM social_pending').get();
  const enable = () => sql.exec("INSERT INTO social_runtime VALUES(1,'isolated-v1')");
  return {env,sql,delivered,mark,get,enable,drain:() => worker.scheduled({},env)};
}

test('scheduled delivery checks both the dev binding and the independent runtime marker', async t => {
  for (const stage of ['dev','preview','production']) {
    const {env,delivered,mark,get,enable,drain} = fixture(t,stage);
    mark();
    await drain();
    enable();
    env.ATTACHMENT_PILOT = '';
    await drain();
    assert.ok(get());
    assert.equal(delivered.length,0);
    env.ATTACHMENT_PILOT = 'isolated-v1';
    await drain();
    assert.equal(delivered.length,stage==='dev' ? 1 : 0);
    assert.equal(!!get(),stage!=='dev');
  }
});

test('development pilot flags cannot activate application writes in production', async t => {
  const {env,delivered,mark,get,enable,drain}=fixture(t,'production');
  const origin='https://rehearsal.example.invalid';
  Object.assign(env,{APP_ENV:'production',SITE_ORIGIN:origin,
    CLERK_FRONTEND_API_URL:'https://clerk-production.example.invalid',CHAT_TARGET:'isolated-v1',
    EMAIL_TARGET:'isolated-v1'});
  enable();
  mark();
  await drain();
  assert.ok(get());
  assert.deepEqual(delivered,[]);
  for(const route of ['bookmarks/set','reader/setReadingMark','social/comments.add',
    'attachments/comment','assistant/sendMessage','email/updateMine']) {
    const response=await worker.fetch(new Request(origin+'/api/v1/'+route,{method:'POST'}),env);
    assert.equal(response.status,404,route);
  }
  assert.equal((await worker.fetch(new Request(origin+'/api/v1/me/membership'),env)).status,503);
});

test('a failed delivery stays pending until due and does not delay unrelated invalidations', async t => {
  const {env,sql,delivered,mark,get,enable,drain} = fixture(t);
  enable();
  mark();
  sql.exec("INSERT INTO social_pending(scope,target) VALUES('article','/posts/example/'),('account','github:user:1')");
  env.respond = name => name.startsWith('social:') ? {status:503} : {status:204};
  const before = Date.now();
  await drain();
  assert.ok(get().due >= before+15000);
  assert.equal(delivered.length,2);
  assert.match(delivered[1].name,/^social-article:[0-9a-f]{64}$/);
  assert.deepEqual(delivered[1].init,{method:'POST'});
  env.respond = () => ({status:204});
  await drain();
  assert.equal(delivered.length,2);
  sql.exec('UPDATE social_pending SET due=0');
  await drain();
  assert.equal(delivered[2].name,'social:'+owner);
  assert.equal(get(),undefined);
});

test('neither a stale acknowledgement nor a stale failure hides a concurrent update', async t => {
  const {env,delivered,mark,get,enable,drain} = fixture(t);
  enable();
  mark();
  for (const status of [204,503]) {
    const previous = get().token;
    env.respond = () => {mark(); mark(); return {status};};
    await drain();
    assert.notEqual(get().token,previous);
    assert.equal(get().due,0);
  }
  env.respond = () => ({status:204});
  await drain();
  assert.equal(get(),undefined);
  assert.equal(delivered.length,3);
});
