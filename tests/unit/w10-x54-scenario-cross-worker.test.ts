import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import pg from 'pg';
import {parseScenario} from '../../packages/contracts/src/index.ts';
import {leaseGrantable} from '../../apps/coordinator/src/services/leases.ts';
import {EventBus, type BusEvent} from '../../apps/coordinator/src/services/event-bus.ts';
import {createJob} from '../../apps/coordinator/src/services/job-create.ts';
import {scenarioRoutes} from '../../apps/coordinator/src/routes/scenario.ts';
import {root} from '../../packages/worker/src/config.ts';
import {SimCoordinatorDb} from '../../scripts/ta-bench/campaign-sim/coordinator-db.ts';

/**
 * W10 X5.2 cross-worker mode, coordinator side, with a fake companion (Tier S; not a live proof — bar M4 "D" stays
 * open). The orchestrator `mobile-scenario` job is created through the real job-creation path (policy, grants,
 * exclusive account leases), leased by worker A; the real `routes/scenario.ts` creates the remote role's
 * `session-mobile` child job on the companion's device (worker C), fences every call to the orchestrator's lease, and
 * relays session commands that the fake companion answers. An iOS role is refused today: device grants are
 * Android-only on the coordinator (`services/devices.ts` `hasGrant`, `routes/devices.ts`).
 */
const PKG = 'internal.testingagent.pilot';
const WORKER_A = '00000000-0000-4000-8000-00000000000a', WORKER_C = '00000000-0000-4000-8000-00000000000c';
const IOS_SIM = 'A1B2C3D4-0000-4000-8000-0000000000I5';
const fixtureScenario = () => JSON.parse(fs.readFileSync(path.join(root, 'fixtures/ta-bench-mobile/scenarios/tbm-message-delivery.json'), 'utf8'));

async function setup() {
  const bus = new EventBus(() => new pg.Client({}));
  const db = new SimCoordinatorDb(bus);
  const {projectId} = db.addProject(JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-mobile/project.json'), 'utf8')));
  db.addDevice({id: 'R1-orchestrator', workerId: WORKER_A, grants: [PKG]});
  db.addDevice({id: 'R2-companion', workerId: WORKER_C, grants: [PKG]});
  // Even with a grant row, a non-Android device never passes the coordinator grant check.
  db.addDevice({id: IOS_SIM, workerId: WORKER_C, platform: 'ios', kind: 'simulator', grants: [PKG]});
  db.setSetting('execution', {productionEnabled: false});
  const app = Fastify();
  app.addHook('onRequest', async (req: any) => { req.identity = JSON.parse(String(req.headers['x-test-identity'] ?? '{}')); });
  await scenarioRoutes(app, {db: db as unknown as pg.Pool, events: bus} as any);
  // The fake companion (worker C): answers every command queued on a session job it leased, a moment later.
  const companion = {leased: new Set<string>(), seen: [] as any[]};
  bus.on('event', (e: BusEvent) => {
    if (e.type !== 'session.command' || e.data.status !== 'queued' || !companion.leased.has(String(e.data.jobId))) return;
    setImmediate(() => {
      const c = db.t.session_commands.find(x => x.id === e.data.id)!;
      companion.seen.push(c.command);
      const result = c.command.op === 'snapshot' ? {route: '/inbox', candidates: [{index: 0, text: 'Message', label: 'Message'}]}
        : c.command.op === 'step' ? {ok: true, routeAfter: '/inbox/thread'} : {stopping: true};
      db.answerCommand(c.id, 'done', result);
    });
  });
  const call = (url: string, identity: object, payload: object) =>
    app.inject({method: 'POST', url, headers: {'x-test-identity': JSON.stringify(identity)}, payload});
  return {bus, db, app, projectId, companion, call};
}

async function orchestrator(env: Awaited<ReturnType<typeof setup>>, scenario: any, remote: any[]) {
  const r = await createJob(env.db as unknown as pg.Pool, {projectId: env.projectId, engine: 'mobile-scenario', environment: 'local', deviceId: 'R1-orchestrator', packageName: PKG, maxAttempts: 1,
    input: {scenario, mode: 'cross-worker', devices: [{role: 'alice', deviceId: 'R1-orchestrator'}], remote}}, 'test');
  assert.ok(r.job, JSON.stringify(r.denied));
  return env.db.leaseJob(r.job.id, WORKER_A);
}

test('cross-worker: an Android remote role becomes a fenced session-mobile child on the companion, and commands relay', async () => {
  const env = await setup();
  const {db, call, companion} = env;
  const job = await orchestrator(env, fixtureScenario(), [{role: 'bob', surface: 'mobile', deviceId: 'R2-companion', packageName: PKG}]);
  // Creation path: both scenario accounts became exclusive account leases; two orchestrators cannot share them.
  const leases = job.input.resourceLeases as {name: string; mode: string}[];
  assert.deepEqual(leases.filter(l => l.name.startsWith('account:')).map(l => [l.name, l.mode]), [['account:local.userA', 'exclusive'], ['account:local.userB', 'exclusive']]);
  assert.equal(leaseGrantable('exclusive', [{mode: 'exclusive', holder: `${job.id}:${job.fence}`}], 'other-orchestrator:f'), false);

  const asA = {role: 'worker', workerId: WORKER_A};
  // Every route is fenced to the orchestrator's current lease.
  assert.equal((await call('/api/v1/worker/scenario/children', {role: 'admin'}, {jobId: job.id, fence: job.fence})).statusCode, 403, 'workers only');
  assert.equal((await call('/api/v1/worker/scenario/children', asA, {jobId: job.id, fence: '00000000-0000-4000-8000-0000000000ff'})).statusCode, 403, 'stale fence');
  assert.equal((await call('/api/v1/worker/scenario/children', {role: 'worker', workerId: WORKER_C}, {jobId: job.id, fence: job.fence})).statusCode, 403, 'another worker');

  const created = await call('/api/v1/worker/scenario/children', asA, {jobId: job.id, fence: job.fence});
  assert.equal(created.statusCode, 200, created.body);
  const children = created.json().children;
  assert.equal(children.length, 1);
  const child = db.job(children[0].id)!;
  assert.deepEqual([child.engine, child.device_id, child.parent_job_id, child.status, child.input.scenarioRole, child.policy_snapshot.packageName],
    ['session-mobile', 'R2-companion', job.id, 'queued', 'bob', PKG]);
  assert.equal(child.input.allowModel, false);
  assert.deepEqual((await call('/api/v1/worker/scenario/children', asA, {jobId: job.id, fence: job.fence})).json().children.map((c: any) => c.id), [child.id], 'idempotent');

  // Not leased by the companion yet: commands are refused.
  const early = await call('/api/v1/worker/scenario/command', asA, {jobId: job.id, fence: job.fence, childJobId: child.id, command: {op: 'snapshot'}});
  assert.equal(early.statusCode, 409);
  // The companion leases its child; commands now relay through session_commands and come back.
  db.leaseJob(child.id, WORKER_C);
  companion.leased.add(child.id);
  const snap = await call('/api/v1/worker/scenario/command', asA, {jobId: job.id, fence: job.fence, childJobId: child.id, command: {op: 'snapshot'}, timeoutMs: 5000});
  assert.equal(snap.statusCode, 200, snap.body);
  assert.equal(snap.json().status, 'done');
  assert.equal(snap.json().result.route, '/inbox');
  const step = await call('/api/v1/worker/scenario/command', asA, {jobId: job.id, fence: job.fence, childJobId: child.id, command: {op: 'step', step: {action: 'tap', target: {text: 'Message'}}}, timeoutMs: 5000});
  assert.equal(step.json().result.routeAfter, '/inbox/thread');
  assert.deepEqual(companion.seen.map(c => c.op), ['snapshot', 'step']);
  // A command can only reach the orchestrator's own children.
  const stranger = await call('/api/v1/worker/scenario/command', asA, {jobId: job.id, fence: job.fence, childJobId: job.id, command: {op: 'snapshot'}});
  assert.equal(stranger.statusCode, 404);
  // Stop: the running child gets a stop command.
  const stop = await call('/api/v1/worker/scenario/stop-children', asA, {jobId: job.id, fence: job.fence});
  assert.equal(stop.json().stopped, 1);
  assert.deepEqual(db.t.session_commands.filter(c => c.job_id === child.id).map(c => c.command.op), ['snapshot', 'step', 'stop']);
  // A finished orchestrator is no longer a valid lease holder.
  db.completeJob(job.id, {status: 'passed', summary: 'done'});
  assert.equal((await call('/api/v1/worker/scenario/children/status', asA, {jobId: job.id, fence: job.fence})).statusCode, 409);
});

test('cross-worker: an iOS role is refused (coordinator grants are Android-only) and creation is all or nothing', async () => {
  const env = await setup();
  const {db, call} = env;
  const base = fixtureScenario();
  const scenario = {...base, roles: [...base.roles, {id: 'carol', platform: 'ios', account: 'userA', device: 'any'}],
    steps: {...base.steps, carol: [{kind: 'barrier', name: 'ready', timeoutMs: 120000}, {kind: 'ui', step: {action: 'wait', ms: 100}}, {kind: 'barrier', name: 'done', timeoutMs: 120000}]}};
  parseScenario(scenario);
  const job = await orchestrator(env, scenario, [
    {role: 'bob', surface: 'mobile', deviceId: 'R2-companion', packageName: PKG},
    {role: 'carol', surface: 'mobile', deviceId: IOS_SIM, packageName: PKG},
  ]);
  const r = await call('/api/v1/worker/scenario/children', {role: 'worker', workerId: WORKER_A}, {jobId: job.id, fence: job.fence});
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(r.json().role, 'carol');
  assert.match(r.json().error, /no grant/);
  // bob's child was created first (roles in order) and is cancelled again: no half-created session stays queued.
  const kids = db.t.jobs.filter(j => j.parent_job_id === job.id);
  assert.deepEqual(kids.map(k => [k.input.scenarioRole, k.status]), [['bob', 'cancelled']]);
  assert.ok(db.t.audit_events.some(a => a.action === 'scenario.children-denied' && a.data.role === 'carol'));
  assert.ok(db.t.audit_events.some(a => a.action === 'policy.denied' && a.data.code === 'device-grant-missing'));
});
