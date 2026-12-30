import { generateKeyPairSync, sign, randomBytes } from 'node:crypto';
import { openEmailToken } from '../../worker/lib/email-token.ts';
import assert from 'node:assert/strict';
import { verifyBookmarkPilot } from './cloudflare-bookmark-pilot.mjs';
import { verifyReaderPilot } from './cloudflare-reader-pilot.mjs';
import { verifyAttachmentPilot } from './cloudflare-attachment-pilot.mjs';
import { verifySocialPilot } from './cloudflare-social-pilot.mjs';

export function tokens(issuer, origin) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  // Session category in the pinned Clerk SDK. The SDK rejects generic JWTs.
  const header = encode({ alg: 'RS256', typ: 'JWT', kid: 'test_key', cat: 'cl_B7d4PD111AAA' });
  return {
    key: publicKey.export({ type: 'spki', format: 'pem' }),
    sign(changes = {}) {
      const now = Math.floor(Date.now() / 1000);
      const payload = encode({ v: 2, sub: 'memberA', sid: 'synthetic-session', iss: issuer,
        azp: origin, iat: now - 1, nbf: now - 2, exp: now + 60, aud: 'blog-api-dev',
        sts: 'active', pla: 'u:pro', ...changes });
      const input = header + '.' + payload;
      return input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
    },
  };
}

// Exercise the bundled Worker, its actual Clerk SDK and D1 in workerd.
// Keys are generated per run and exist only for this local harness.
export async function verifySessions(harness, workers, registry, dir) {
  const origin = 'https://dev.blog.invalid';
  const issuer = registry.dev.clerkIssuer;
  const fixture = tokens(issuer, origin);
  const admin = issuer + '|author';
  const vars = { BACKEND_READS_ENABLED: 'true', SITE_ORIGIN: origin, CLERK_JWT_KEY: fixture.key,
    CLERK_PRO_PLAN_SLUG: 'pro', CONSULTATION_ADMIN_TOKEN_IDENTIFIER: admin };
  const dev = () => harness.getWorker(registry.dev.worker);
  const path = '/api/v1/me/membership';
  assert.equal((await dev().fetch(origin + path)).status, 404);
  const { DB } = await dev().getEnv();
  for (const subject of ['memberA', 'memberB', 'author']) {
    await DB.prepare("INSERT INTO identity_map VALUES (?, ?, ?, 'import', 0)")
      .bind(issuer, subject, issuer + '|' + subject).run();
  }
  await DB.prepare("INSERT INTO legacy_identities VALUES ('github:user:123', 'github')").run();
  await DB.prepare("INSERT INTO legacy_identities VALUES (?, 'unresolved')").bind(issuer + '|pending').run();
  await assert.rejects(DB.prepare("INSERT INTO identity_map VALUES (?, 'pending', ?, 'import', 0)")
    .bind(issuer, issuer + '|pending').run(), /IDENTITY_CONFLICT/);
  await assert.rejects(DB.prepare("INSERT OR REPLACE INTO identity_map VALUES (?, 'author', ?, 'import', 0)")
    .bind(issuer, admin).run(), /IDENTITY_CONFLICT/);
  const change = overrides => harness.update({ root: dir,
    workers: [{ ...workers[0], vars: { ...vars, ...overrides } }, ...workers.slice(1)] });
  await change({});
  async function call(claims, expected, options = {}) {
    const token = options.token ?? fixture.sign(claims);
    const response = await dev().fetch(origin + (options.path ?? path), {
      headers: { ...(token && { authorization: 'Bearer ' + token }), ...options.headers },
    });
    const body = await response.text();
    assert.equal(response.status, expected, 'Unexpected session result: ' + response.status + ' ' + body);
    assert.match(response.headers.get('cache-control'), /private, no-store/);
    assert.doesNotMatch(body, /memberA|memberB|synthetic-session|author|https:|\bsub\b|\bsid\b/);
    return JSON.parse(body);
  }
  const base = { isAdmin: false, consultationsReady: true, validUntil: null, configured: true };
  for (const pla of ['u:pro', 'ou:pro', 'uo:pro', 'o:free, u:pro']) {
    assert.deepEqual(await call({ pla }, 200), { ...base, isPro: true });
  }
  for (const pla of ['o:pro', 'u:free', 'u:professional']) {
    assert.deepEqual(await call({ sub:'memberB', pla, isPro:true, role:'admin',
      publicMetadata:{ isPro:true } }, 200), { ...base, isPro: false });
  }
  const role = '/api/v1/me/consultation-role';
  assert.deepEqual(await call({ sub:'author', pla:undefined }, 200, { path:role }), { isAdmin:true, ready:true });
  assert.deepEqual(await call({ sub:'memberB', pla:'u:free' }, 200, { path:role }), { isAdmin:false, ready:true });
  for (const pla of ['', 'u:pro,o:', 'invalid', undefined]) {
    assert.equal((await call({ pla }, 503)).code, 'CLAIMS_UNAVAILABLE');
  }
  for (const invalid of [{ exp:1 }, { iat:4102444800 }, { nbf:4102444800 }, { sid:'' }, { sts:'pending' },
    { v:1 }, { aud:'convex' }, { aud:['convex','blog-api-dev'] }, { aud:undefined }, { azp:undefined },
    { azp:'https://other.invalid' }, { iss:registry.preview.clerkIssuer }, { sub:'github:user:123' }]) {
    await call(invalid, 401);
  }
  await call({}, 401, { token:'' });
  await call({}, 401, { token:tokens(issuer, origin).sign() });
  await call({ sub:'pending' }, 403);
  await call({ sub:'unmapped' }, 403);
  await call({}, 403, { headers:{ origin:'https://other.invalid' } });
  await call({}, 403, { headers:{ 'sec-fetch-site':'cross-site' } });
  await call({}, 404, { path:path + '?token=synthetic-only' });
  await change({ CLERK_PRO_PLAN_SLUG:'', CONSULTATION_ADMIN_TOKEN_IDENTIFIER:'' });
  assert.deepEqual(await call({}, 200), { ...base, configured:false, consultationsReady:false, isPro:false });
  await change({ CLERK_JWT_KEY:'' });
  await call({}, 503);
  await verifyBookmarkPilot({ change, dev, origin, fixture });
  await verifyReaderPilot({ change, dev, origin, fixture });
  await verifyAttachmentPilot({ change, dev, origin, fixture, issuer });
  const key = randomBytes(32).toString('hex');
  await verifySocialPilot({ change, dev, origin, fixture,key });
  const mail = {BACKEND_WRITES_ENABLED:'true',BOOKMARK_PILOT:'isolated-v1',
    EMAIL_TARGET:'isolated-v1',EMAIL_TOKEN_KEY:key};
  const request = async (name,body,status,headers={})=>{
    const response = await dev().fetch(origin+'/api/v1/email/'+name,{method:'POST',body:JSON.stringify(body),
      headers:{origin,'content-type':'application/json',...headers}});
    assert.equal(response.status,status,name);
    assert.match(response.headers.get('cache-control'),/private, no-store/);
    const data=await response.text();
    assert.doesNotMatch(data,/unsubscribeToken|unsubscribe_token|v1\.[0-9a-f]{64}|Bearer |eyJhbGci|synthetic-session/);
    return data ? JSON.parse(data) : null;
  };
  await request('getMine',{},404);
  await change(mail);
  const target = (await dev().getEnv()).DB;
  const headers = {authorization:'Bearer '+fixture.sign({sub:'author',email:'test@example.invalid',email_verified:true})};
  await request('getMine',{},503,headers);
  await target.prepare("INSERT INTO email_runtime VALUES(1,'active',1)").run();
  await request('getMine',{},401);
  await request('getMine',{},403,{origin:'https://other.invalid'});
  await request('getByToken?token=synthetic-only',{},404);
  await request('updateMine',{owner:admin},400,headers);
  const person = await request('updateMine',{enabled:true,commentReply:true,newsletter:true},200,headers);
  assert.equal(person.cachedEmail,'test@example.invalid');
  assert.equal(person.commentReplyDeliveryEnabled,false);
  const credential = await target.prepare('SELECT unsubscribe_token FROM email_preferences WHERE owner=?')
    .bind(admin).first('unsubscribe_token');
  const token = await openEmailToken({EMAIL_TOKEN_KEY:key},admin,credential);
  assert.equal((await request('getByToken',{token},200)).commentReply,true);
  await request('one-click',{token,category:'unknown'},400);
  await request('one-click',{token:'synthetic-only',category:null},404);
  for (let i=0;i<2;i++) await request('one-click',{token,category:'commentReply'},204);
  const after = await request('getMine',{},200,headers);
  assert.equal(after.commentReply,false);
  assert.equal(after.newsletter,true);
  await target.prepare("UPDATE email_runtime SET mode='frozen' WHERE id=1").run();
  await request('updateByToken',{token,enabled:true},503);
  await request('one-click',{token,category:null},204);
  await request('one-click',{token,category:null},204);
  assert.equal((await request('getByToken',{token},200)).newsletter,false);
  assert.equal(await target.prepare('SELECT count(*) AS n FROM email_unsubscribe_inbox').first('n'),1);
  assert.equal(await target.prepare('SELECT count(*) AS n FROM email_send_log').first('n'),0);
  assert.ok(!JSON.stringify(harness.getLogs()).includes(token));
  await change({});
  console.log('Private email reads, single-writer opt-out, freeze and isolated sessions passed.');
  // Simulate a development Worker pointing at the wrong isolated binding.
  await harness.update({ root: dir, workers: [workers[0], { ...workers[1], vars: {
    ...vars, APP_ENV: 'dev', BACKEND_WRITES_ENABLED: 'true', BOOKMARK_PILOT: 'isolated-v1',
  } }, ...workers.slice(2)] });
  const mismatched = harness.getWorker(registry.preview.worker);
  const blocked = await mismatched.fetch(origin + '/api/v1/bookmarks/events', {
    headers: { authorization: 'Bearer ' + fixture.sign() },
  });
  assert.equal(blocked.status, 503);
  assert.equal(await (await mismatched.getEnv()).DB.prepare('SELECT count(*) AS n FROM outbox').first('n'), 0);
  const logs = JSON.stringify(harness.getLogs());
  assert.doesNotMatch(logs, /memberA|memberB|synthetic-session|Bearer |eyJhbGci|synthetic-only/);
  await harness.update({ root:dir, workers });
  assert.equal((await dev().fetch(origin + path)).status, 404);
  console.log('Isolated Clerk verification and identity mapping passed.');
}
