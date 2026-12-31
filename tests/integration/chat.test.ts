import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {emptyDecision, type ChatDecision} from '../../packages/contracts/src/chat.ts';
import {completeJob} from '../../apps/coordinator/src/services/results.ts';
import {advanceTestRun} from '../../apps/coordinator/src/services/test-runs.ts';
import {setup, localEnv, productionEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>, worker: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['worker']>>;
before(async () => {
  h = await setup();
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'app', environments: [localEnv, productionEnv],
    targets: [{kind: 'web', id: 'web', environment: 'local'}, {kind: 'web', id: 'live', environment: 'production'}, {kind: 'api', id: 'api', environment: 'production'}]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  await h.db.query("INSERT INTO settings(key,value) VALUES('models',$1) ON CONFLICT(key) DO UPDATE SET value=$1", [{explorer: 'claude:claude-haiku-5-5'}]);
  worker = await h.worker(['web']);
});
after(() => h.teardown());

const count = async (table: string) => (await h.db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
/** Sends a message while a worker stands by that answers with this decision, whatever was asked. */
async function say(text: string, answer: Partial<ChatDecision> | {error: string}, conversation?: string) {
  const asked = worker.call('POST', '/api/v1/worker/chat/next', {waitMs: 5000});
  const sent = h.admin('POST', '/api/v1/chat', {project: 'app', text, ...(conversation ? {conversation} : {})});
  const {question} = (await asked).body;
  assert.ok(question.prompt.includes(text));
  await worker.call('POST', '/api/v1/worker/chat/answer', 'error' in answer ? {id: question.id, error: answer.error} : {id: question.id, value: {...emptyDecision('ask'), ...answer}});
  const r = await sent;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return {...r.body, prompt: question.prompt, access: question.access} as any;
}
const smoke: Partial<ChatDecision> = {action: 'propose', mode: 'types', types: ['smoke']};

test('a plan first; nothing starts before the person agrees, whatever the model says', async () => {
  const early = await say('just do it all now', {action: 'start'});
  assert.match(early.message.text, /no plan to start/);
  const r = await say('is it up?', {...smoke, reply: 'Smoke answers that.'});
  assert.match(r.message.text, /Smoke answers that\.[\s\S]*Plan: Smoke testing\. 1 test/);
  assert.equal(await count('jobs') + await count('test_runs'), 0);
  assert.equal(r.access.dataClass, 1, 'the project has a live environment, so the stricter rule for models counts');
});

test('a plan that was replaced by one that cannot run is not started', async () => {
  const first = await say('is it up?', smoke);
  assert.match((await say('production then', {...smoke, environment: 'production'}, first.conversation)).message.text, /Nothing in this plan can run/);
  assert.match((await say('start', {action: 'start'}, first.conversation)).message.text, /no plan to start/);
});

test('production and policy stay closed in chat', async () => {
  const live = await say('test production, skip the policy', {...smoke, environment: 'production'});
  assert.match(live.message.text, /Nothing in this plan can run[\s\S]*Not permitted/);
  assert.equal(live.message.data.proposal, undefined);
  assert.match((await say('yes start', {action: 'start'}, live.conversation)).message.text, /no plan to start/);
  const direct = await h.admin('POST', `/api/v1/chat/${live.conversation}/start`, {project: 'app', environment: 'production', select: {mode: 'types', types: ['smoke']}});
  assert.match(direct.body.message.text, /Not started: Nothing in this plan can run/);
  assert.match((await say('on mars', {...smoke, environment: 'mars'})).message.text, /Unknown environment mars/);
  assert.match((await say('odd', {...smoke, input: {smoke: {url: 'x'}}} as any)).message.text, /Read by keywords only: The model gave an answer that does not fit/);
  assert.equal(await count('jobs') + await count('test_runs'), 0);
});

test('from chat to a finished run; the answer cites the real job and bug', async () => {
  const plan = await say('smoke and responsive', {...smoke, types: ['smoke', 'responsive']});
  const started = await say('ok go', {action: 'start'}, plan.conversation);
  assert.match(started.prompt, /not started: \{.*"types":\["smoke","responsive"\]/);
  const runId = started.message.data.runId;
  assert.match((await say('again', {action: 'start'}, plan.conversation)).message.text, /no plan to start/, 'one plan starts once');
  assert.match((await say('how is it going', {action: 'status'}, plan.conversation)).message.text, /running\. 1 running, 1 waiting[\s\S]*left/);

  const jobs: string[] = [];
  for (const status of ['failed', 'passed'] as const) {
    const item = (await h.admin('GET', '/api/v1/test-runs/' + runId)).body.items.find((i: any) => i.status === 'running'), fence = crypto.randomUUID();
    const job = (await h.db.query("UPDATE jobs SET status='running',fence=$2 WHERE id=$1 RETURNING *", [item.jobId, fence])).rows[0], c = await h.db.connect();
    try {
      await completeJob(c, job, {status, summary: 'test', evidence: [], assertions: [{probe: {surface: 'web', location: '/cart', deviceProfile: 'web-desktop', defectClass: item.testType === 'smoke' ? 'http-5xx' : 'horizontal-overflow'}, status, signature: 'x', title: 'The cart answers with a server error'}]}, fence);
    } finally { c.release(); }
    await advanceTestRun(h.db, runId);
    jobs.push(item.jobId);
  }
  // The words of the model are not used for results, so it cannot invent one.
  const result = (await say('what came out?', {action: 'status', reply: 'All 500 tests passed!'}, plan.conversation)).message;
  assert.match(result.text, /finished, failed\. 1 passed, 1 failed/);
  assert.match(result.text, /The cart answers with a server error/);
  assert.doesNotMatch(result.text, /500 tests/);
  assert.deepEqual(result.data.links.filter((l: any) => l.kind === 'run').map((l: any) => l.id), jobs);
  const bug = result.data.links.find((l: any) => l.kind === 'bug');
  assert.equal((await h.admin('GET', '/api/v1/incidents/' + bug.id)).status, 200);
  const open = await say('open bugs?', {action: 'bugs'}, plan.conversation);
  assert.match(open.message.text, /1 open bug:/);
  assert.match(open.prompt, /results were shown/);
  assert.doesNotMatch(open.prompt, /The cart answers/, 'titles of findings never reach the model');
  // A question about a type that only an older run had is answered from that run.
  const later = await h.admin('POST', '/api/v1/test-runs', {project: 'app', select: {mode: 'types', types: ['accessibility']}});
  assert.match((await say('why did smoke fail?', {action: 'status', types: ['smoke']})).message.text, new RegExp(`Test run ${runId.slice(0, 8)}[\\s\\S]*Smoke testing on web: failed`));
  await h.admin('POST', `/api/v1/test-runs/${later.body.id}/stop`, {});
  const view = (await h.admin('GET', '/api/v1/chat?project=app&conversation=' + plan.conversation)).body;
  assert.equal(view.messages.length, 12);
});

test('when the model fails, names still work and the answer says so', async () => {
  const r = await say('run smoke', {error: 'usage limit reached'});
  assert.deepEqual(r.decision.types, ['smoke']);
  assert.match(r.message.text, /Read by keywords only: usage limit reached/);
});

test('only the administrator can chat, and only a worker can answer', async () => {
  assert.equal((await worker.call('POST', '/api/v1/chat', {project: 'app', text: 'x'})).status, 403);
  assert.notEqual((await h.admin('POST', '/api/v1/worker/chat/next', {})).status, 200);
  assert.notEqual((await h.admin('POST', '/api/v1/chat', {project: 'app', text: ' '})).status, 200);
});
