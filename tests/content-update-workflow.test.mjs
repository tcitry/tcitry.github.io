import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {parse} from 'yaml';

const workflow = parse(await readFile(new URL('../.github/workflows/content-update.yml', import.meta.url), 'utf8'));
const job = workflow.jobs['request-build'];
const [gate, publish] = job.steps;
const hook = 'https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/synthetic-hook';
const events = ['repository_dispatch', 'workflow_dispatch'];

test('only main content updates and manual requests can reach the gated build step', () => {
  assert.deepEqual(workflow.on, {repository_dispatch: {types: ['blog-content-updated']}, workflow_dispatch: null});
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.concurrency, {group:'blog-content-build-request', 'cancel-in-progress':false});
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.equal(job.steps.length, 2);
  assert.equal(gate.id, 'gate');
  assert.deepEqual(gate.env, {BLOG_PUBLISH_FROZEN:'${{ vars.BLOG_PUBLISH_FROZEN }}'});
  assert.equal(publish.if, "steps.gate.outputs.state == 'publish'");
  assert.deepEqual(publish.env, {CLOUDFLARE_DEPLOY_HOOK:'${{ secrets.CLOUDFLARE_DEPLOY_HOOK }}'});
  assert.doesNotMatch(JSON.stringify(workflow), /github\.event\b|client_payload|actions\/checkout/);
});

// Execute the actual Bash and Python from the workflow with only Python and
// a fake curl on PATH. No network, repository credentials or Git checkout.
async function dispatch(t, event, frozen, {url = hook, reply = '{"success":true}\n200', exit = 0} = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'content-hook-'));
  t.after(() => rm(directory, {recursive:true, force:true}));
  const file = name => path.join(directory, name);
  const python = execFileSync('python3', ['-IB', '-c', 'import sys; print(sys.executable)'], {encoding:'utf8'}).trim();
  await symlink(python, file('python3'));
  await writeFile(file('curl'), `#!/bin/sh
printf '%s\\n' "$@" >> args
IFS= read -r config
[ "$config" = 'url = "${hook}"' ] || exit 8
[ -z "$CLOUDFLARE_DEPLOY_HOOK" ] || exit 9
printf '%s' "$FIXTURE_REPLY"
exit "$FIXTURE_EXIT"
`, {mode:0o700});
  for (const name of ['output','summary','args']) await writeFile(file(name), '');
  const run = (step, env) => spawnSync('/bin/bash', ['-e', '-c', step.run], {
    cwd:directory, encoding:'utf8', timeout:10000, env:{
      PATH:directory, GITHUB_OUTPUT:file('output'), GITHUB_STEP_SUMMARY:file('summary'),
      GITHUB_EVENT_NAME:event, GITHUB_EVENT_PATH:'private-path-should-not-be-read',
      ...env,
    },
  });
  const checked = run(gate, {BLOG_PUBLISH_FROZEN:frozen});
  const output = await readFile(file('output'), 'utf8');
  const final = checked.status===0 && output==='state=publish\n'
    ? run(publish, {CLOUDFLARE_DEPLOY_HOOK:url, FIXTURE_REPLY:reply, FIXTURE_EXIT:String(exit)})
    : checked;
  const args = await readFile(file('args'), 'utf8');
  const summary = await readFile(file('summary'), 'utf8');
  assert.doesNotMatch([checked.stdout, checked.stderr, final.stdout, final.stderr, output, summary, args].join('\n'),
    /private-path|synthetic-hook|provider-private|api\.cloudflare\.com/);
  return {status:final.status, output, summary, args:args.trim().split('\n').filter(Boolean)};
}

test('frozen automatic and manual requests stay pending without invoking the hook', async t => {
  for (const event of events) {
    const result = await dispatch(t, event, '1', {url:''});
    assert.equal(result.status, 0);
    assert.equal(result.output, 'state=pending\n');
    assert.match(result.summary, /pending.*run this workflow once on main.*latest Blog main/);
    assert.deepEqual(result.args, []);
  }
  const invalid = await dispatch(t, 'workflow_dispatch', 'yes');
  assert.notEqual(invalid.status, 0);
  assert.deepEqual(invalid.args, []);
});

test('an ordinary dispatch or a manual catch-up sends exactly one payload-free POST', async t => {
  for (const [index,event] of events.entries()) {
    const result = await dispatch(t, event, index ? '0' : '');
    assert.equal(result.status, 0);
    assert.match(result.summary, /Latest Blog main build requested/);
    assert.deepEqual(result.args, ['--disable', '--fail', '--silent', '--show-error',
      '--connect-timeout','10','--max-time','30','--request','POST','--write-out','\\n%{http_code}','--config','-']);
  }
});

test('invalid hooks, redirects, network and service failures never report a successful dispatch or retry', async t => {
  for (const options of [{url:hook+'?bad=1'}, {exit:28}, {reply:'{"success":true}\n307'},
    {reply:'{"success":false,"error":"provider-private"}\n200'}, {reply:'invalid\n200'}]) {
    const result = await dispatch(t, 'workflow_dispatch', '0', options);
    assert.notEqual(result.status, 0);
    assert.equal(result.summary, '');
    assert.equal(result.args.filter(x => x==='POST').length, options.url ? 0 : 1);
  }
});
