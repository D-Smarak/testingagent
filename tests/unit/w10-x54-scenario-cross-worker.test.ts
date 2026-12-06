import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import pg from 'pg';
import {parseScenario} from '../../packages/contracts/src/index.ts';
import {leaseGrantable} from '../../apps/coordinator/src/services/leases.ts';
import {EventBus, type BusEvent} from '../../apps/coordinator/src/services/event-bus.ts';
import {hasGrant} from '../../apps/coordinator/src/services/devices.ts';
import {createJob} from '../../apps/coordinator/src/services/job-create.ts';
import {deviceRoutes} from '../../apps/coordinator/src/routes/devices.ts';
import {scenarioRoutes} from '../../apps/coordinator/src/routes/scenario.ts';
import {deviceGrantRequest} from '../../packages/contracts/src/index.ts';
import {root} from '../../packages/worker/src/config.ts';
import {SimCoordinatorDb} from '../../scripts/ta-bench/campaign-sim/coordinator-db.ts';
import {gymSimProject} from '../../scripts/ta-bench/campaign-sim/campaign-sim.ts';

/**
 * W10 X5.2 cross-worker mode, coordinator side, with a fake companion (Tier S; not a live proof — bar M4 "D" stays
 * open). The orchestrator `mobile-scenario` job is created through the real job-creation path (policy, grants,
 * exclusive account leases), leased by worker A; the real `routes/scenario.ts` creates the remote role's
 * `session-mobile` child job on the companion's device (worker C), fences every call to the orchestrator's lease, and
 * relays session commands that the fake companion answers. X2.5/X5.5: an iOS role is refused without a coordinator
 * grant and allowed with an exact one (`contracts/src/ios-grants.ts`: allowlisted iOS bundle id on an
 * `ios:simulator:*` / `ios:physical:*` device, granted through the real admin route).
 *
 * D-43: the Android test runs the NepoLive project (synthetic `local` lane, `.dev` package) and its qa-lane scenario
 * `e1-dm-delivery`; the fixture project it used is gone. The iOS grant tests keep the TestingAgent pilot bundle id (the
 * only allowlisted iOS bundle, `contracts/src/ios-grants.ts`) on the synthetic simulator project of the campaign sim.
 */
const PKG = 'internal.testingagent.pilot';
const NEPOLIVE_PKG = 'com.nepolive.nepo_live.dev';
const WORKER_A = '00000000-0000-4000-8000-00000000000a', WORKER_C = '00000000-0000-4000-8000-00000000000c';
const IOS_SIM = 'ios:simulator:A1B2C3D4-0000-4000-8000-0000000000E5';
const dmScenario = () => JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/scenarios/e1-dm-delivery.json'), 'utf8'));

async function setup(kind: 'nepolive' | 'synthetic' = 'synthetic') {
  const bus = new EventBus(() => new pg.Client({}));
  const db = new SimCoordinatorDb(bus);
  const project = kind === 'nepolive' ? JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8')) : gymSimProject();
  const pkg = kind === 'nepolive' ? NEPOLIVE_PKG : PKG;
  const {projectId} = db.addProject(project);
  db.addDevice({id: 'R1-orchestrator', workerId: WORKER_A, grants: [pkg]});
  db.addDevice({id: 'R2-companion', workerId: WORKER_C, grants: [pkg]});
  // The iOS simulator as the mac worker reports it; no grant yet.
  db.addDevice({id: IOS_SIM, workerId: WORKER_C, platform: 'ios', kind: 'simulator'});
  db.setSetting('execution', {productionEnabled: false});
  const app = Fastify();
  app.addHook('onRequest', async (req: any) => { req.identity = JSON.parse(String(req.headers['x-test-identity'] ?? '{}')); });
  await scenarioRoutes(app, {db: db as unknown as pg.Pool, events: bus} as any);
  await deviceRoutes(app, {db: db as unknown as pg.Pool, events: bus} as any);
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
  /** `testingagent device grant <id> …`: the CLI's request body through the real admin route. */
  const grant = (deviceId: string, body: {packageName: string}) => call(`/api/v1/devices/${encodeURIComponent(deviceId)}/grants`, {role: 'admin'}, body);
  return {bus, db, app, projectId, pkg, companion, call, grant};
}

async function orchestrator(env: Awaited<ReturnType<typeof setup>>, scenario: any, remote: any[]) {
  const r = await createJob(env.db as unknown as pg.Pool, {projectId: env.projectId, engine: 'mobile-scenario', environment: 'local', deviceId: 'R1-orchestrator', packageName: env.pkg, maxAttempts: 1,
    input: {scenario, mode: 'cross-worker', devices: [{role: 'userA', deviceId: 'R1-orchestrator'}], remote}}, 'test');
  assert.ok(r.job, JSON.stringify(r.denied));
  return env.db.leaseJob(r.job.id, WORKER_A);
}

test('cross-worker: an Android remote role becomes a fenced session-mobile child on the companion, and commands relay', async () => {
  const env = await setup('nepolive');
  const {db, call, companion} = env;
  const job = await orchestrator(env, dmScenario(), [{role: 'userB', surface: 'mobile', deviceId: 'R2-companion', packageName: NEPOLIVE_PKG}]);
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
    ['session-mobile', 'R2-companion', job.id, 'queued', 'userB', NEPOLIVE_PKG]);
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

const iosScenario = () => {
  // The iOS role is named so that it sorts after userB: children are created in role order (all or nothing).
  const base = dmScenario();
  return {...base, roles: [...base.roles, {id: 'zoe', platform: 'ios', account: 'userA', device: 'any'}],
    steps: {...base.steps, zoe: [{kind: 'ui', step: {action: 'wait', ms: 100}}, {kind: 'barrier', name: 'in-thread', timeoutMs: 120000}, {kind: 'ui', step: {action: 'wait', ms: 100}}]}};
};
const iosRemote = [
  {role: 'userB', surface: 'mobile', deviceId: 'R2-companion', packageName: PKG},
  {role: 'zoe', surface: 'mobile', deviceId: IOS_SIM, packageName: PKG},
];

test('cross-worker: an iOS role without a coordinator grant is refused, and creation is all or nothing', async () => {
  const env = await setup();
  const {db, call} = env;
  parseScenario(iosScenario());
  const job = await orchestrator(env, iosScenario(), iosRemote);
  const r = await call('/api/v1/worker/scenario/children', {role: 'worker', workerId: WORKER_A}, {jobId: job.id, fence: job.fence});
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(r.json().role, 'zoe');
  assert.match(r.json().error, /no grant/);
  // userB's child was created first (roles in order) and is cancelled again: no half-created session stays queued.
  const kids = db.t.jobs.filter(j => j.parent_job_id === job.id);
  assert.deepEqual(kids.map(k => [k.input.scenarioRole, k.status]), [['userB', 'cancelled']]);
  assert.ok(db.t.audit_events.some(a => a.action === 'scenario.children-denied' && a.data.role === 'zoe'));
  assert.ok(db.t.audit_events.some(a => a.action === 'policy.denied' && a.data.code === 'device-grant-missing'));
});

test('X2.5 iOS grants: only an exact allowlisted bundle id on a well-formed iOS device; then the iOS role runs', async () => {
  const env = await setup();
  const {db, call, grant} = env;
  // The CLI builds the request for `ios:*` ids from --bundle-id, exact match, fail-closed.
  assert.deepEqual(deviceGrantRequest(IOS_SIM, {bundleId: PKG}), {packageName: PKG});
  // D-42/D-28: the CLI passes the exact D-28 bundle through for a simulator (the coordinator decides its scope below);
  // for an iPhone it stays refused.
  assert.deepEqual(deviceGrantRequest(IOS_SIM, {bundleId: 'com.nepolive.nepoLive'}), {packageName: 'com.nepolive.nepoLive'});
  assert.throws(() => deviceGrantRequest('ios:physical:A1B2C3D4-0000-4000-8000-0000000000E9', {bundleId: 'com.nepolive.nepoLive'}), /allowlisted TestingAgent iOS bundle/);
  assert.throws(() => deviceGrantRequest(IOS_SIM, {bundleId: 'com.nepolive.nepoLive.dev'}), /allowlisted TestingAgent iOS bundle/);
  assert.throws(() => deviceGrantRequest(IOS_SIM, {bundleId: 'Internal.testingagent.pilot'}), /allowlisted TestingAgent iOS bundle/);
  assert.throws(() => deviceGrantRequest(IOS_SIM, {bundleId: ' internal.testingagent.pilot'}), /allowlisted TestingAgent iOS bundle/);
  assert.throws(() => deviceGrantRequest(IOS_SIM, {bundleId: PKG, package: 'com.nepolive.nepo_live.dev'}), /once/);
  assert.throws(() => deviceGrantRequest('R2-companion', {bundleId: PKG}), /only for ios/);
  assert.deepEqual(deviceGrantRequest('R2-companion', {package: PKG}), {packageName: PKG});

  // The admin route: production and unknown ids are refused before anything else; Android-only ids, malformed iOS
  // devices and an id/kind mismatch are refused for iOS; nothing is stored.
  // D-28 bundle: refused (403) on this simulator, which reports no ta-* name and belongs to no mac-lab worker.
  assert.equal((await grant(IOS_SIM, {packageName: 'com.nepolive.nepoLive'})).statusCode, 403);
  assert.equal((await grant(IOS_SIM, {packageName: 'com.nepolive.nepo_live'})).statusCode, 400);
  assert.equal((await grant(IOS_SIM, {packageName: 'com.nepolive.nepoLive.dev'})).statusCode, 400, 'dev/stg iOS ids need the CHECK migration first');
  assert.equal((await grant(IOS_SIM, {packageName: 'com.nepolive.nepo_live.dev'})).statusCode, 403, 'an Android-only package is not an iOS grant');
  db.addDevice({id: 'A1B2C3D4-0000-4000-8000-0000000000E6', workerId: WORKER_C, platform: 'ios', kind: 'simulator'});
  assert.equal((await grant('A1B2C3D4-0000-4000-8000-0000000000E6', {packageName: PKG})).statusCode, 403, 'not an ios:* id');
  db.addDevice({id: 'ios:physical:A1B2C3D4-0000-4000-8000-0000000000E7', workerId: WORKER_C, platform: 'ios', kind: 'simulator'});
  assert.equal((await grant('ios:physical:A1B2C3D4-0000-4000-8000-0000000000E7', {packageName: PKG})).statusCode, 403, 'id and kind disagree');
  assert.equal((await grant('ios:simulator:unknown-0001', {packageName: PKG})).statusCode, 404);
  assert.equal(db.t.device_package_grants.filter(g => g.device_id.startsWith('ios:') || g.device_id.startsWith('A1B2')).length, 0);
  // The table's CHECK holds the Android allowlist plus the D-28 bundle only (any other id cannot be stored at all).
  await assert.rejects(db.query("INSERT INTO device_package_grants(device_id,package_name,granted_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [IOS_SIM, 'com.nepolive.nepoLive.dev', 'sql']), /check constraint/);
  // A grant row on a malformed iOS device never counts (fail-closed in hasGrant as well as in the route).
  db.addDevice({id: 'A1B2C3D4-0000-4000-8000-0000000000E8', workerId: WORKER_C, platform: 'ios', kind: 'simulator', grants: [PKG]});
  await assert.rejects(createJob(db as unknown as pg.Pool, {projectId: env.projectId, engine: 'session-mobile', environment: 'local', deviceId: 'A1B2C3D4-0000-4000-8000-0000000000E8', packageName: PKG, input: {}}, 'test'),
    (e: any) => e.code === 'device-grant-missing');

  // The exact grant, then the same scenario: both remote roles get their session child; zoe's is on the simulator.
  const ok = await grant(IOS_SIM, {packageName: PKG});
  assert.equal(ok.statusCode, 200, ok.body);
  assert.ok(db.t.audit_events.some(a => a.action === 'device.grant' && a.subject === IOS_SIM && a.data.packageName === PKG));
  const job = await orchestrator(env, iosScenario(), iosRemote);
  const r = await call('/api/v1/worker/scenario/children', {role: 'worker', workerId: WORKER_A}, {jobId: job.id, fence: job.fence});
  assert.equal(r.statusCode, 200, r.body);
  const kids = db.t.jobs.filter(j => j.parent_job_id === job.id);
  assert.deepEqual(kids.map(k => [k.input.scenarioRole, k.engine, k.device_id, k.status]).sort(),
    [['userB', 'session-mobile', 'R2-companion', 'queued'], ['zoe', 'session-mobile', IOS_SIM, 'queued']]);
  // hasGrant: the exact grant counts; an Android-only package never counts on an iOS device, even if a row for it
  // reached the table some other way (raw SQL); a well-formed Android grant is unchanged.
  assert.equal(await hasGrant(db as unknown as pg.Pool, IOS_SIM, PKG), true);
  await db.query('INSERT INTO device_package_grants(device_id,package_name,granted_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [IOS_SIM, 'com.nepolive.nepo_live.dev', 'sql']);
  assert.equal(await hasGrant(db as unknown as pg.Pool, IOS_SIM, 'com.nepolive.nepo_live.dev'), false);
  assert.equal(await hasGrant(db as unknown as pg.Pool, 'R2-companion', PKG), true);
  assert.equal(await hasGrant(db as unknown as pg.Pool, 'R2-companion', 'com.nepolive.nepo_live.dev'), false);
});
