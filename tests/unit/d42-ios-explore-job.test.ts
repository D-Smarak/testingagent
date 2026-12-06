import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import pg from 'pg';
import {
  ENGINE_POLICY, D28_IOS_BUNDLE_ID, assertionSchema, decide, explainRouting, iosExploreInputSchema, iosExploreLaneDecision, iosStepFloorMs,
  jobEligibleForWorker, laneOf, mentionsIOS, planIosExplore, safetyPolicySchema, type RoutingJob,
} from '../../packages/contracts/src/index.ts';
import {hasGrant} from '../../apps/coordinator/src/services/devices.ts';
import {createJob} from '../../apps/coordinator/src/services/job-create.ts';
import {decideJob, resolveEnvironment} from '../../apps/coordinator/src/services/policy.ts';
import {deviceRoutes} from '../../apps/coordinator/src/routes/devices.ts';
import {root} from '../../packages/worker/src/config.ts';
import {ENGINES} from '../../packages/worker/src/engines/index.ts';
import {iosExploreResult, iosFindingAssertions} from '../../packages/worker/src/ios/explore-engine.ts';
import {simulatorDevices} from '../../packages/worker/src/ios/devices.ts';
import {SimCoordinatorDb} from '../../scripts/ta-bench/campaign-sim/coordinator-db.ts';

/**
 * D-42: the `ios-explore` job. Schema, routing (only a darwin worker that owns the iOS device and reports iOS
 * devices), the iOS lane (D-28 bundle scope, simulator only, staging origin and test accounts), the coordinator's
 * creation and grant paths against the real services, the prompt planner mapping and the result shape.
 */
const SIM = 'ios:simulator:0D6C1F2A-1111-4222-8333-444455558307';
const SIM_OTHER = 'ios:simulator:0D6C1F2A-1111-4222-8333-444455550001';
const MAC = '00000000-0000-4000-8000-0000000000ac', LINUX = '00000000-0000-4000-8000-00000000000b';
const project = () => JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
const STAGING_ACCOUNTS = {user1: 'bao:testingagent/targets/nepolive/test-user1'};

test('ios-explore schema: strict, rule walker only, never clears app data; defaults are bounded', () => {
  const d = iosExploreInputSchema.parse({});
  assert.deepEqual(d, {strategy: 'rule', maxSteps: 40, maxMinutes: 6, clearState: false});
  for (const bad of [{strategy: 'ai'}, {clearState: true}, {secrets: ['x']}, {sessionSecrets: []}, {maxSteps: 0}, {maxSteps: 301}, {maxMinutes: 31}, {bundleId: D28_IOS_BUNDLE_ID}, {goals: ['ab']}])
    assert.equal(iosExploreInputSchema.safeParse(bad).success, false, JSON.stringify(bad));
  assert.equal(ENGINE_POLICY['ios-explore'], 'device');
  assert.equal(laneOf('ios-explore'), 'heavy');
  const manifest = ENGINES.get('ios-explore')?.manifest;
  assert.equal(manifest?.policyClass, 'device');
  assert.equal(manifest?.requires.device, true);
});

test('ios-explore routing: only the darwin worker that owns the iOS device and reports iOS devices', () => {
  const mac = {id: MAC, platform: 'darwin', site: 'mac-lab', devicePlatforms: ['android', 'ios'], tools: ['modelGateway'], engines: ['ios-explore', 'mobile-explore']};
  const job = (device: RoutingJob['device']): RoutingJob => ({engine: 'ios-explore', deviceId: device?.id ?? SIM, device, environment: {hostSite: 'contabo', logs: {kind: 'container'}}});
  const iosDevice = {id: SIM, workerId: MAC, platform: 'ios' as const, connected: true};
  assert.equal(jobEligibleForWorker(mac, job(iosDevice)), true);
  // Not the owner, not darwin, no iOS devices reported, device disconnected, device unknown, an Android device.
  assert.equal(jobEligibleForWorker({...mac, id: LINUX}, job(iosDevice)), false);
  assert.equal(jobEligibleForWorker({...mac, platform: 'linux'}, job(iosDevice)), false);
  assert.equal(jobEligibleForWorker({...mac, devicePlatforms: ['android']}, job(iosDevice)), false);
  assert.equal(jobEligibleForWorker(mac, job({...iosDevice, connected: false})), false);
  assert.equal(jobEligibleForWorker(mac, {...job(null), deviceId: SIM}), false);
  assert.equal(jobEligibleForWorker(mac, job({id: 'emulator-5554', workerId: MAC, platform: 'android', connected: true})), false);
  // The same device job of an Android engine keeps its old routing (unchanged by D-42).
  assert.equal(jobEligibleForWorker({...mac, devicePlatforms: ['android']}, {engine: 'mobile-explore', deviceId: 'emulator-5554', device: {id: 'emulator-5554', workerId: MAC, platform: 'android', connected: true}}), true);
  // A linux worker that also advertises the engine is never eligible; the explanation says what is missing.
  const linux = {id: LINUX, platform: 'linux', site: 'contabo', devicePlatforms: ['android'], tools: ['modelGateway'], engines: ['ios-explore']};
  const ex = explainRouting(job({...iosDevice, workerId: LINUX}), [linux]);
  assert.deepEqual(ex.eligibleWorkers, []);
  assert.match(ex.waitingFor!, /platform darwin/);
  assert.match(ex.waitingFor!, /ios devices reported/);
  assert.deepEqual(explainRouting(job(iosDevice), [mac, linux]).eligibleWorkers, [MAC]);
});

test('ios-explore lane: D-28 bundle on staging with a test account; fixture bundle on local/qa; everything else refused', () => {
  const staging = {environmentKind: 'staging', origin: 'https://dev.nepolive.com', accounts: STAGING_ACCOUNTS as Record<string, string>, authRole: 'user1', bundleId: D28_IOS_BUNDLE_ID, deviceId: SIM};
  assert.deepEqual(iosExploreLaneDecision(staging), {allowed: true, lane: 'staging-live'});
  const code = (o: Partial<typeof staging>) => {
    const d = iosExploreLaneDecision({...staging, ...o});
    return d.allowed ? 'allowed' : d.code;
  };
  assert.equal(code({environmentKind: 'local'}), 'ios-bundle-scope', 'D-28 build talks to staging-live only');
  assert.equal(code({environmentKind: 'qa'}), 'ios-bundle-scope');
  assert.equal(code({environmentKind: 'production'}), 'ios-explore-lane');
  assert.equal(code({deviceId: 'ios:physical:0D6C1F2A-1111-4222-8333-444455558307'}), 'ios-explore-device');
  assert.equal(code({deviceId: 'emulator-5554'}), 'ios-explore-device');
  assert.equal(code({bundleId: 'com.nepolive.nepo_live'}), 'ios-bundle-denied', 'the Android production app stays prohibited');
  assert.equal(code({bundleId: 'com.nepolive.nepoLive.dev'}), 'ios-bundle-denied');
  assert.equal(code({bundleId: 'Com.nepolive.nepoLive'}), 'ios-bundle-denied', 'exact match');
  assert.equal(code({bundleId: 'internal.testingagent.pilot'}), 'ios-bundle-scope', 'the fixture app is not a staging build');
  assert.equal(code({origin: 'https://localhost:9443'}), 'staging-origin');
  assert.equal(code({origin: 'https://dev.nepolive.com/api'}), 'staging-origin');
  assert.equal(code({authRole: 'userA'}), 'staging-test-accounts-required');
  assert.equal(code({accounts: {user1: 'bao:testingagent/targets/nepolive/real-user'}}), 'staging-test-accounts-required');
  for (const kind of ['local', 'qa']) assert.equal(code({environmentKind: kind, bundleId: 'internal.testingagent.pilot', origin: 'https://localhost:8443', accounts: {}}), 'allowed', kind);
  // decide() still runs first for the device class: staging needs test accounts and clearState=false.
  const permissive = safetyPolicySchema.parse({allowMutatingHttp: true, allowClearState: true});
  assert.equal(decide('staging', permissive, {engine: 'ios-explore', testAccountsOnly: true, clearState: false}, {productionEnabled: false}).allowed, true);
  assert.equal(decide('staging', permissive, {engine: 'ios-explore', testAccountsOnly: false}, {productionEnabled: false}).allowed, false);
  assert.equal(decide('production', permissive, {engine: 'ios-explore', testAccountsOnly: true}, {productionEnabled: false}).allowed, false);
  // Staging pacing: at most the environment ceiling (capped at 120/min), assuming up to 4 requests per step.
  assert.equal(iosStepFloorMs('staging-live', 60), 4000);
  assert.equal(iosStepFloorMs('staging-live', 600), 2000);
  assert.equal(iosStepFloorMs('local', 60), 0);
});

async function setup(opts: {site?: string; name?: string} = {}) {
  const db = new SimCoordinatorDb();
  const {projectId} = db.addProject(project());
  db.addWorker(MAC, {site: opts.site ?? 'mac-lab', platform: 'darwin', devicePlatforms: ['android', 'ios']});
  db.addWorker(LINUX, {site: 'contabo', platform: 'linux'});
  db.addDevice({id: SIM, workerId: MAC, platform: 'ios', kind: 'simulator', name: opts.name ?? 'ta-iphone'});
  db.addDevice({id: SIM_OTHER, workerId: MAC, platform: 'ios', kind: 'simulator'});
  db.setSetting('execution', {productionEnabled: false});
  const app = Fastify();
  app.addHook('onRequest', async (req: any) => { req.identity = {role: 'admin'}; });
  await deviceRoutes(app, {db: db as unknown as pg.Pool} as any);
  const grant = (deviceId: string, packageName: string) => app.inject({method: 'POST', url: `/api/v1/devices/${encodeURIComponent(deviceId)}/grants`, payload: {packageName}});
  const create = (body: Record<string, unknown>) => createJob(db as unknown as pg.Pool, {projectId, engine: 'ios-explore', environment: 'staging-live', deviceId: SIM, packageName: D28_IOS_BUNDLE_ID,
    targetId: 'nepolive-android-stg', input: {goals: ['Check the reels feed'], maxSteps: 30, maxMinutes: 8}, ...body}, 'test');
  return {db, projectId, grant, create};
}

test('ios-explore creation: D-28 grant only on a ta-* simulator of mac-lab; staging job is Class 1, keeps the lane in its input', async () => {
  const {db, grant, create} = await setup();
  // No grant yet: refused (403 device-grant-missing), audited.
  await assert.rejects(create({}), (e: any) => e.code === 'device-grant-missing');
  // The grant route: an unnamed simulator and a non-mac-lab worker are refused; the ta-iphone of mac-lab is granted.
  assert.equal((await grant(SIM_OTHER, D28_IOS_BUNDLE_ID)).statusCode, 403);
  assert.equal((await grant(SIM, 'com.nepolive.nepo_live')).statusCode, 400, 'Android production app');
  const ok = await grant(SIM, D28_IOS_BUNDLE_ID);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(await hasGrant(db as unknown as pg.Pool, SIM, D28_IOS_BUNDLE_ID), true);

  const r = await create({});
  assert.ok(r.job, JSON.stringify(r.denied));
  assert.equal(r.job.engine, 'ios-explore');
  assert.equal(r.job.lane, 'heavy');
  assert.equal(r.job.data_class, 1, 'staging-live is Class 1');
  assert.equal(r.job.policy_snapshot.packageName, D28_IOS_BUNDLE_ID);
  assert.deepEqual({bundleId: r.job.input.bundleId, deviceId: r.job.input.deviceId, clearState: r.job.input.clearState, strategy: r.job.input.strategy}, {bundleId: D28_IOS_BUNDLE_ID, deviceId: SIM, clearState: false, strategy: 'rule'});

  // Refusals through the same path: local environment (D-28 scope), the wrong engine for the bundle, bad input.
  const local = await create({environment: 'local', targetId: 'nepolive-android'});
  assert.equal(local.denied?.code, 'ios-bundle-scope');
  // The D-28 bundle is not an Android package: an Android device engine on the same simulator is refused (400).
  await assert.rejects(create({engine: 'mobile-explore', input: {buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64), clearState: false}}), (e: any) => e.statusCode === 400);
  await assert.rejects(create({input: {strategy: 'ai'}}), /Invalid ios-explore input/);
  await assert.rejects(create({input: {secrets: ['00000000-0000-4000-8000-000000000001']}}), /Invalid ios-explore input/);
  await assert.rejects(create({input: {clearState: true}}), /Invalid ios-explore input/);
  assert.equal((await create({deviceId: undefined})).denied?.code, 'ios-explore-device');

  // Lease-time re-decision: the stored input still passes, and fails if the environment loses its test accounts.
  const stored = db.job(r.job.id)!;
  const proj = db.t.projects[0] as {id: string; config: any; schema_version: number};
  const env = await resolveEnvironment(db as unknown as pg.Pool, proj, 'staging-live');
  assert.equal((await decideJob(db as unknown as pg.Pool, env, 'ios-explore', {config: proj.config}, stored.input, 1)).allowed, true);
  const noTest = {...env, config: {...env.config, accounts: {user1: 'bao:testingagent/targets/nepolive/real-user'}}};
  assert.equal((await decideJob(db as unknown as pg.Pool, noTest, 'ios-explore', {config: proj.config}, stored.input, 1)).allowed, false);
  // A device that moves to a worker of another site loses the D-28 grant (re-checked at lease through hasGrant).
  db.t.devices.find(d => d.id === SIM)!.worker_id = LINUX;
  assert.equal(await hasGrant(db as unknown as pg.Pool, SIM, D28_IOS_BUNDLE_ID), false);
});

test('ios-explore grant: refused on a simulator of a worker outside mac-lab, and on a simulator without a ta-* name', async () => {
  for (const opts of [{site: 'contabo'}, {name: 'Ram iPhone'}]) {
    const {db, grant} = await setup(opts);
    assert.equal((await grant(SIM, D28_IOS_BUNDLE_ID)).statusCode, 403, JSON.stringify(opts));
    assert.equal(db.t.device_package_grants.length, 0);
  }
  // The worker reports a simulator's name only when it is a ta-* name.
  const sims = simulatorDevices({devices: {'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
    {isAvailable: true, udid: '0D6C1F2A-1111-4222-8333-444455558307', state: 'Booted', name: 'ta-iphone'},
    {isAvailable: true, udid: '0D6C1F2A-1111-4222-8333-444455550001', state: 'Booted', name: "Ram's iPhone"}]}});
  assert.deepEqual(sims.map(s => s.info.name), ['ta-iphone', undefined]);
});

test('prompt planner: "iOS", "iPhone" and "simulator" plan an ios-explore run on ta-iphone with the D-28 build on staging', () => {
  for (const text of ['Test reels on iOS', 'check the iPhone app', 'run it on the simulator', 'IOS login']) assert.equal(mentionsIOS(text), true, text);
  for (const text of ['Test reels on Android', 'check the emulator', 'biosphere page']) assert.equal(mentionsIOS(text), false, text);
  const fresh = new Date().toISOString();
  const devices = [
    {id: SIM_OTHER, platform: 'ios', kind: 'simulator', info: {status: 'connected', name: 'ta-ipad'}, grants: [D28_IOS_BUNDLE_ID], last_seen: fresh},
    {id: SIM, platform: 'ios', kind: 'simulator', info: {status: 'connected', name: 'ta-iphone'}, grants: [D28_IOS_BUNDLE_ID], last_seen: fresh},
    {id: 'emulator-5554', platform: 'android', kind: 'emulator', info: {status: 'connected'}, grants: ['com.nepolive.nepo_live.dev'], last_seen: fresh},
  ];
  const plan = planIosExplore({goal: 'Test the reels feed on the iPhone', effort: 'low', project: project(), devices});
  assert.ok(plan.ok);
  if (!plan.ok) return;
  assert.equal(plan.deviceName, 'ta-iphone');
  assert.deepEqual(plan.job, {engine: 'ios-explore', environment: 'staging-live', targetId: 'nepolive-android-stg', deviceId: SIM, packageName: D28_IOS_BUNDLE_ID,
    input: {strategy: 'rule', maxSteps: 15, maxMinutes: 4, clearState: false, goals: ['Test the reels feed on the iPhone']}});
  // No granted, connected ta-* simulator: no plan (and nothing is queued).
  const ungranted = devices.map(d => ({...d, grants: []}));
  assert.equal(planIosExplore({goal: 'Test reels', project: project(), devices: ungranted}).ok, false);
  const stale = devices.map(d => ({...d, last_seen: new Date(Date.now() - 10 * 60_000).toISOString()}));
  assert.equal(planIosExplore({goal: 'Test reels', project: project(), devices: stale}).ok, false);
  assert.equal(planIosExplore({goal: 'Test reels', project: {...project(), environments: project().environments.filter((e: any) => e.kind !== 'staging')}, devices}).ok, false);
});

test('ios-explore result: mobile-explore shapes; touch targets grouped per route at P3 with no labels; no user text in titles', () => {
  const findings = [
    {step: 1, kind: 'small-touch-target', route: '/feed/42', detail: 'Elegance 30x30dp'},
    {step: 2, kind: 'small-touch-target', route: '/feed/43', detail: 'Ram Bahadur 20x20dp'},
    {step: 3, kind: 'small-touch-target', route: '/profile', detail: 'Back 40x40dp'},
    {step: 4, kind: 'app-exit', route: '/live', detail: 'The app process ended after this action'},
    {step: 5, kind: 'raw-error-text', route: '/wallet', detail: '"DioException: 500 for user ram@example.com"'},
  ];
  const assertions = iosFindingAssertions(findings, 'ios-simulator', r => (r === '/live' ? 'ios-screen-004.png' : undefined));
  for (const a of assertions) assert.equal(assertionSchema.safeParse(a).success, true, JSON.stringify(a));
  const touch = assertions.filter(a => a.probe.defectClass === 'target-size');
  assert.deepEqual(touch.map(a => [a.probe.location, a.severity, a.title]), [
    ['/feed/:id', 'P3', '2 tappable controls on /feed/:id measured under 48×48 dp'],
    ['/profile', 'P3', '1 tappable control on /profile measured under 48×48 dp'],
  ]);
  const exit = assertions.find(a => a.probe.defectClass === 'app-exit')!;
  assert.deepEqual([exit.severity, exit.probe.surface, exit.probe.deviceProfile, exit.evidenceRefs], ['P1', 'flutter', 'ios-simulator', ['ios-screen-004.png']]);
  for (const a of assertions) assert.doesNotMatch(String(a.title), /Elegance|Ram|example\.com/);

  const r = iosExploreResult({steps: 12, minutes: 2.5, seed: 7, lane: 'staging-live', kind: 'simulator',
    graph: {uniqueStates: 6, uniqueRoutes: 3, routes: ['/feed/42', '/profile', '/live'], edges: 9, deadControls: 0}, findings, apiOps: ['GET /api/feed'],
    frames: {count: 100, jankOver32ms: 2}, relaunches: 0, screens: [{stateId: 's1', route: '/live', file: 'screens/004.png', step: 4}], stagingSkips: {refusedControls: 3, skippedSteps: 0, samples: []}},
  {lane: 'staging-live', deviceProfile: 'ios-simulator', bundleId: D28_IOS_BUNDLE_ID, goals: ['Check reels'], evidence: [], screenNames: new Map([['/live', 'ios-screen-004.png']]), stepFloorMs: 4000});
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.coverage.map(c => [c.surface, c.location]), [['flutter', '/feed/:id'], ['flutter', '/profile'], ['flutter', '/live']]);
  assert.deepEqual(r.details.capturedScreens, [{artifactName: 'ios-screen-004.png', route: '/live', stateId: 's1', deviceProfile: 'ios-simulator', imeShown: false}]);
  assert.equal(r.details.platform, 'ios');
  assert.equal(r.details.environmentKind, 'staging');
  assert.ok(r.details.stagingLane);
  const clean = iosExploreResult({steps: 3, minutes: 1, seed: 1, lane: 'local', kind: 'simulator', graph: {uniqueStates: 1, uniqueRoutes: 1, routes: ['/'], edges: 0, deadControls: 0},
    findings: [], apiOps: [], frames: {count: 0, jankOver32ms: 0}, relaunches: 0, screens: []}, {lane: 'local', deviceProfile: 'ios-simulator', bundleId: 'internal.testingagent.pilot', evidence: [], screenNames: new Map(), stepFloorMs: 0});
  assert.equal(clean.status, 'passed');
  assert.equal(clean.details.stagingLane, undefined);
});
