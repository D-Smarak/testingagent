import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {
  ENGINE_POLICY, ENGINE_TOOL_REQUIREMENTS, engineManifestSchema, environmentSchema, explainRouting, jobEligibleForWorker,
  matchesWorkerRequirements, resolveWorkerRequirements, routableWorker, WORKER_TOOLS, type RoutingJob,
} from '../../packages/contracts/src/index.ts';
import {ENGINES} from '../../packages/worker/src/engines/index.ts';
import {loadWorkerConfig} from '../../packages/worker/src/config.ts';
import {workerTools} from '../../packages/worker/src/capabilities.ts';
import {ROUTING_SCAN_BATCH, workerRoutes} from '../../apps/coordinator/src/routes/workers.ts';
import {explainQueuedJob, routingJob} from '../../apps/coordinator/src/services/routing.ts';

/**
 * C2 fleet lease routing. The pure resolver/matcher are tested directly; the lease route runs against a fake pg client
 * that emulates the lease SQL in memory. That proves the selection logic in `tryLease` (scan → eligible ids → claim →
 * re-check), NOT the SQL itself against Postgres (see tests/integration/fleet-routing.test.ts, not run here).
 */

const contaboEnv = {hostSite: 'contabo', logs: {kind: 'container'}};
const fleetLinux = routableWorker('linux-1', {engines: ['web'], platform: 'linux', site: 'contabo', tools: ['containerEngine', 'modelGateway']});
const fleetMac = routableWorker('mac-1', {engines: ['web'], platform: 'darwin', site: 'mac-lab', devicePlatforms: ['ios', 'android'], tools: ['modelGateway']});
const standalone = routableWorker('solo', {engines: ['web']});

test('requirement resolver table: environment host site, device owner, iOS, engine tools, standalone', () => {
  const rows: {name: string; job: RoutingJob; expect: object}[] = [
    {name: 'web job on a contabo-only container log source', job: {engine: 'web', environment: contaboEnv}, expect: {site: 'contabo'}},
    {name: 'model engine does not read container logs', job: {engine: 'ux-review', environment: contaboEnv}, expect: {tools: ['modelGateway']}},
    {name: 'container logs without a declared host site are not pinned', job: {engine: 'web', environment: {logs: {kind: 'container'}}}, expect: {}},
    {name: 'device job on a remote AVD: the device owner wins over the log host', job: {engine: 'mobile-explore', environment: contaboEnv, deviceId: 'emulator-5554', device: {id: 'emulator-5554', workerId: 'mac-1', platform: 'android', connected: true}}, expect: {deviceId: 'emulator-5554'}},
    {name: 'a Flutter build never calls the environment, so it is not pinned to the log host', job: {engine: 'flutter-build', environment: contaboEnv}, expect: {tools: ['flutterSdk']}},
    {name: 'an APK import never calls the environment, so it goes to the androidSdk worker, not the log host', job: {engine: 'apk-import', environment: contaboEnv}, expect: {tools: ['androidSdk']}},
    {name: 'a repair still reads the log host', job: {engine: 'repair', environment: contaboEnv}, expect: {site: 'contabo', tools: ['containerEngine', 'modelGateway']}},
    {name: 'fixture restore with the exclusive fixture lease', job: {engine: 'repro-gate', environment: {hostSite: 'contabo', fixtures: {restore: {}}}, input: {resourceLeases: [{name: 'fixture:p:qa', mode: 'exclusive'}]}}, expect: {site: 'contabo'}},
    {name: 'fixture restore declared but no exclusive lease', job: {engine: 'repro-gate', environment: {hostSite: 'contabo', fixtures: {restore: {}}}, input: {resourceLeases: [{name: 'fixture:p:qa', mode: 'shared'}]}}, expect: {}},
    {name: 'Android device job', job: {engine: 'mobile-flow', deviceId: 'R5', device: {id: 'R5', workerId: 'linux-1', platform: 'android', connected: true}}, expect: {deviceId: 'R5'}},
    {name: 'iOS device job', job: {engine: 'mobile-flow', deviceId: 'ios:1', device: {id: 'ios:1', workerId: 'mac-1', platform: 'ios', connected: true}}, expect: {deviceId: 'ios:1', requiredPlatform: 'darwin'}},
    {name: 'engine manifest requires a tool', job: {engine: 'flutter-test'}, expect: {tools: ['flutterSdk']}},
    {name: 'Phase 1 job without environment', job: {engine: 'playwright', environment: null}, expect: {}},
  ];
  for (const row of rows) assert.deepEqual(resolveWorkerRequirements(row.job), row.expect, row.name);
});

test('eligibility: site, device owner, darwin for iOS, fleet tools; a standalone worker behaves as before', () => {
  const contaboJob: RoutingJob = {engine: 'web', environment: contaboEnv};
  assert.equal(jobEligibleForWorker(fleetLinux, contaboJob), true);
  assert.equal(jobEligibleForWorker(fleetMac, contaboJob), false, 'container logs of contabo never go to mac-lab');
  assert.equal(jobEligibleForWorker(standalone, contaboJob), false, 'a site-pinned environment needs that site');
  assert.equal(jobEligibleForWorker(standalone, {engine: 'web', environment: {logs: {kind: 'container'}}}), true, 'standalone: no hostSite, no pinning');

  const android: RoutingJob = {engine: 'mobile-flow', deviceId: 'R5', device: {id: 'R5', workerId: 'mac-1', platform: 'android', connected: true}};
  assert.equal(jobEligibleForWorker(fleetMac, android), true);
  assert.equal(jobEligibleForWorker(fleetLinux, android), false, 'an Android job never goes to a worker without that device');
  assert.equal(jobEligibleForWorker(fleetMac, {...android, device: {...android.device!, connected: false}}), false);
  assert.equal(jobEligibleForWorker(fleetMac, {...android, device: null}), false, 'unknown device: fail closed');

  const ios: RoutingJob = {engine: 'mobile-flow', deviceId: 'ios:1', device: {id: 'ios:1', workerId: 'linux-1', platform: 'ios', connected: true}};
  assert.equal(jobEligibleForWorker(fleetLinux, ios), false, 'an iOS device reported by a non-darwin worker is refused');
  assert.equal(jobEligibleForWorker(fleetMac, {...ios, device: {...ios.device!, workerId: 'mac-1'}}), true);

  assert.equal(jobEligibleForWorker(fleetMac, {engine: 'flutter-test'}), false, 'fleet worker without the Flutter SDK');
  assert.equal(jobEligibleForWorker(routableWorker('mac-2', {site: 'mac-lab', tools: ['flutterSdk']}), {engine: 'flutter-test'}), true);
  assert.equal(jobEligibleForWorker(standalone, {engine: 'flutter-test'}), true, 'standalone: tools are not routed (pre-C2 behavior)');
  assert.equal(jobEligibleForWorker(fleetLinux, {engine: 'repair'}), true);
  // The pre-C2 matcher contract is unchanged for callers that pass no tools.
  assert.equal(matchesWorkerRequirements({id: 'legacy'}, {}), true);
  assert.deepEqual(routableWorker('x', null), {id: 'x', platform: undefined, workspaces: undefined, site: undefined, devicePlatforms: undefined, tools: undefined, engines: []});
});

test('engine manifests and the reviewed tool table agree, and a disagreeing manifest is refused', () => {
  for (const [name, e] of ENGINES) {
    const declared = WORKER_TOOLS.filter(t => (e.manifest.requires as Record<string, boolean>)[t]);
    assert.deepEqual([...declared].sort(), [...((ENGINE_TOOL_REQUIREMENTS as any)[name] ?? [])].sort(), name);
  }
  for (const name of Object.keys(ENGINE_TOOL_REQUIREMENTS)) assert.ok(name in ENGINE_POLICY, name);
  const base = {targetKinds: ['api'], defaults: {timeoutMinutes: 5, memoryMiB: 256}, summary: 'a test engine manifest'};
  assert.throws(() => engineManifestSchema.parse({name: 'web', policyClass: 'observe', ...base, requires: {containerEngine: true}}), /ENGINE_TOOL_REQUIREMENTS/);
  assert.throws(() => engineManifestSchema.parse({name: 'api-fuzz', policyClass: 'destructive', ...base}), /ENGINE_TOOL_REQUIREMENTS/);
  assert.doesNotThrow(() => engineManifestSchema.parse({name: 'api-fuzz', policyClass: 'destructive', ...base, requires: {containerEngine: true}}));
});

test('environments may declare a host site; the value is a site slug', () => {
  const env = {name: 'qa-clone', kind: 'local', origin: 'https://localhost:9443', logs: {kind: 'container', containers: ['api']}};
  assert.equal(environmentSchema.parse({...env, hostSite: 'contabo'}).hostSite, 'contabo');
  assert.equal(environmentSchema.parse(env).hostSite, undefined);
  assert.throws(() => environmentSchema.parse({...env, hostSite: 'Bad Site'}));
});

test('explainRouting names the unmet requirement of a queued job', () => {
  const r = explainRouting({engine: 'web', environment: contaboEnv}, [fleetMac, standalone]);
  assert.deepEqual(r.eligibleWorkers, []);
  assert.match(r.waitingFor!, /site contabo/);
  assert.deepEqual(explainRouting({engine: 'web', environment: contaboEnv}, [fleetMac, fleetLinux]).eligibleWorkers, ['linux-1']);
  assert.equal(explainRouting({engine: 'web', environment: contaboEnv}, [fleetLinux]).waitingFor, undefined);
  assert.match(explainRouting({engine: 'flutter-test'}, [routableWorker('w', {engines: ['web'], site: 's'})]).waitingFor!, /engine flutter-test.*flutterSdk/);
  const dev = explainRouting({engine: 'mobile-flow', deviceId: 'R5', device: {id: 'R5', workerId: 'gone', platform: 'android', connected: false}}, [routableWorker('w', {engines: ['mobile-flow']})]);
  assert.match(dev.waitingFor!, /owns device R5/);
});

test('worker: host tools from the manifest flags, and no implicit parent workspace once a site is set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-c2-'));
  try {
    const file = path.join(dir, 'worker-config.json');
    fs.writeFileSync(file, JSON.stringify({workspaceRoots: {app: '/srv/app'}}));
    assert.deepEqual(Object.keys(loadWorkerConfig(file, {}).workspaceRoots).sort(), ['app', 'default'], 'standalone keeps the default root');
    assert.deepEqual(Object.keys(loadWorkerConfig(file, {TESTINGAGENT_SITE: 'contabo'}).workspaceRoots), ['app']);
    fs.writeFileSync(file, JSON.stringify({site: 'mac-lab', androidSdk: path.join(dir, 'absent-sdk')}));
    assert.deepEqual(loadWorkerConfig(file, {}).workspaceRoots, {});
    const cfg = loadWorkerConfig(file, {});
    assert.deepEqual(workerTools({...cfg, flutterSdks: {}}, () => undefined), ['modelGateway']);
    assert.deepEqual(workerTools({...cfg, flutterSdks: {'3.35.0': '/sdk'}}, name => (name === cfg.containerEngine ? '/bin/' + name : undefined)), ['modelGateway', 'containerEngine', 'flutterSdk']);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// ---------------------------------------------------------------------------------------------------------------
// tryLease against a fake pg client (in-memory emulation of the lease SQL; see the header comment).
// ---------------------------------------------------------------------------------------------------------------
type FakeJob = {id: string; engine: string; status: string; created: number; device_id?: string; environment_id?: string; input?: any; project_id: string};
type FakeDevice = {id: string; worker_id: string; platform: 'android' | 'ios'; connected: boolean};

function fakeDb(opts: {workers: Record<string, any>; jobs: FakeJob[]; devices?: FakeDevice[]; envs?: Record<string, any>; grants?: string[]; sqlDevicePredicate?: boolean; locked?: Set<string>}) {
  const devices = opts.devices ?? [];
  const envs = opts.envs ?? {};
  const log: string[] = [];
  const pad = (n: number) => `2026-11-28 00:00:00.${String(n).padStart(6, '0')}+00`;
  const leasable = (j: FakeJob, engines: string[], workerId: string) =>
    j.status === 'queued' && engines.includes(j.engine) &&
    (opts.sqlDevicePredicate === false || !j.device_id || devices.some(d => d.id === j.device_id && d.worker_id === workerId && d.connected));
  const routing = (j: FakeJob) => {
    const env = j.environment_id ? envs[j.environment_id] : undefined;
    const d = devices.find(x => x.id === j.device_id);
    return {
      routing_engine: j.engine, routing_device_id: j.device_id ?? null, routing_resource_leases: j.input?.resourceLeases ?? null,
      routing_host_site: env?.hostSite ?? null, routing_log_kind: env?.logs?.kind ?? null, routing_fixture_restore: !!env?.fixtures?.restore,
      routing_device_worker: d?.worker_id ?? null, routing_device_platform: d?.platform ?? null, routing_device_connected: d?.connected ?? false,
    };
  };
  const sorted = () => [...opts.jobs].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  const query = async (sql: string, params: any[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    log.push(s.slice(0, 60));
    if (s.startsWith('SELECT capabilities FROM workers')) return {rows: [{capabilities: opts.workers[params[0]]}], rowCount: 1};
    if (s.includes('routing_cursor')) {
      const limit = Number(/LIMIT (\d+)/.exec(s)![1]);
      const after = params[2] ? [params[2], params[3]] : undefined;
      const rows = sorted().filter(j => leasable(j, params[0], params[1]))
        .filter(j => !after || pad(j.created) > after[0] || (pad(j.created) === after[0] && j.id > after[1]))
        .slice(0, limit).map(j => ({id: j.id, routing_cursor: pad(j.created), ...routing(j)}));
      return {rows, rowCount: rows.length};
    }
    if (s.includes('FOR UPDATE OF j SKIP LOCKED')) {
      const job = sorted().find(j => params[2].includes(j.id) && leasable(j, params[0], params[1]) && !opts.locked?.has(j.id));
      const rows = job ? [{...job, project: {packageName: 'internal.testingagent.pilot'}, project_schema_version: job.environment_id ? 2 : 1, policy_snapshot: null, ...routing(job)}] : [];
      return {rows, rowCount: rows.length};
    }
    if (s.startsWith('SELECT name FROM environments')) return {rows: [{name: 'qa'}], rowCount: 1};
    if (s.startsWith('SELECT * FROM environments')) {
      const rows = Object.entries(envs).map(([id, config]) => ({id, name: 'qa', kind: 'local', config}));
      return {rows, rowCount: rows.length};
    }
    if (s.includes('FROM device_package_grants')) return {rows: [], rowCount: opts.grants?.includes(params[0]) ? 1 : 0};
    if (s.startsWith('SELECT 1 FROM devices'))
      return {rows: devices.some(d => d.id === params[0] && (opts.sqlDevicePredicate === false || d.worker_id === params[1])) ? [{}] : [], rowCount: 1};
    if (s.startsWith('INSERT INTO resource_leases')) return {rows: [{name: params[0]}], rowCount: 1};
    if (s.startsWith("UPDATE jobs SET status='running'")) {
      opts.jobs.find(j => j.id === params[0])!.status = 'running';
      return {rows: [], rowCount: 1};
    }
    if (s.startsWith("UPDATE jobs SET status='blocked'")) {
      opts.jobs.find(j => j.id === params[0])!.status = 'blocked';
      return {rows: [], rowCount: 1};
    }
    if (s.startsWith('SELECT id,capabilities FROM workers')) {
      const rows = Object.entries(opts.workers).map(([id, capabilities]) => ({id, capabilities}));
      return {rows, rowCount: rows.length};
    }
    if (s.startsWith('SELECT j.engine AS routing_engine')) {
      const j = opts.jobs.find(x => x.id === params[0] && x.status === 'queued');
      return {rows: j ? [routing(j)] : [], rowCount: j ? 1 : 0};
    }
    return {rows: [], rowCount: 0}; // BEGIN/COMMIT/ROLLBACK, expired-lease cleanup, settings, audit, job events, advisory lock
  };
  return {query, connect: async () => ({query, release() {}}), log};
}

async function leaseAs(db: any, workerId: string) {
  const app = Fastify();
  app.addHook('onRequest', async (req: any) => { req.identity = {role: 'worker', workerId}; });
  await workerRoutes(app, {db, s3: {} as any, bucket: 'b', artifactMaxBytes: 1, allowedOrigins: []});
  const r = await app.inject({method: 'POST', url: '/api/v1/worker/lease', payload: {}});
  await app.close();
  assert.equal(r.statusCode, 200, r.body);
  return JSON.parse(r.body).job;
}

const job = (id: string, created: number, extra: Partial<FakeJob> = {}): FakeJob => ({id, engine: 'web', status: 'queued', created, project_id: 'p1', ...extra});
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('lease: an Android job never leases to a worker without that device, even if the SQL device predicate were gone', async () => {
  for (const sqlDevicePredicate of [true, false]) {
    const jobs = [job(uuid(1), 1, {engine: 'mobile-flow', device_id: 'R5'})];
    const db = fakeDb({
      workers: {a: {engines: ['mobile-flow'], site: 'contabo'}, b: {engines: ['mobile-flow'], site: 'mac-lab', devicePlatforms: ['android']}},
      jobs, devices: [{id: 'R5', worker_id: 'b', platform: 'android', connected: true}], grants: ['R5'], sqlDevicePredicate,
    });
    assert.equal(await leaseAs(db, 'a'), null, `worker a has no device (sql predicate ${sqlDevicePredicate})`);
    assert.equal(jobs[0].status, 'queued', 'the ineligible job stays queued, untouched');
    assert.equal((await leaseAs(db, 'b'))?.id, uuid(1));
    assert.equal(jobs[0].status, 'running');
  }
});

test('lease: an ineligible job does not starve the jobs behind it; the right site picks it up later', async () => {
  const jobs = [job(uuid(1), 1, {environment_id: 'e1'}), job(uuid(2), 2)];
  const db = fakeDb({
    workers: {mac: {engines: ['web'], platform: 'darwin', site: 'mac-lab'}, box: {engines: ['web'], platform: 'linux', site: 'contabo'}},
    jobs, envs: {e1: {hostSite: 'contabo', logs: {kind: 'container', containers: ['api']}}},
  });
  const leased = await leaseAs(db, 'mac');
  assert.equal(leased?.id, uuid(2), 'mac-lab skips the contabo-only job and takes the next one');
  assert.equal(Object.keys(leased).some(k => k.startsWith('routing_')), false, 'routing columns never reach the worker');
  assert.equal(jobs[0].status, 'queued');
  assert.equal(await leaseAs(db, 'mac'), null);
  assert.equal((await leaseAs(db, 'box'))?.id, uuid(1));
});

test('lease: a standalone worker (no site, engines only) leases in creation order exactly as before', async () => {
  const jobs = [job(uuid(1), 1, {environment_id: 'e1'}), job(uuid(2), 2, {engine: 'flutter-test'}), job(uuid(3), 3, {engine: 'repair'})];
  const db = fakeDb({workers: {solo: {engines: ['web', 'flutter-test', 'repair']}}, jobs, envs: {e1: {logs: {kind: 'container', containers: ['api']}}}});
  for (const id of [uuid(1), uuid(2), uuid(3)]) assert.equal((await leaseAs(db, 'solo'))?.id, id);
  assert.equal(await leaseAs(db, 'solo'), null);
});

test('lease: the scan pages past a full batch of ineligible jobs, and skips rows another worker holds locked', async () => {
  const jobs = Array.from({length: ROUTING_SCAN_BATCH + 5}, (_, i) => job(uuid(i + 1), i + 1, {engine: 'flutter-test'}));
  jobs.push(job(uuid(900), 900), job(uuid(901), 901));
  const db = fakeDb({workers: {mac: {engines: ['web', 'flutter-test'], site: 'mac-lab', tools: ['modelGateway']}}, jobs, locked: new Set([uuid(900)])});
  assert.equal((await leaseAs(db, 'mac'))?.id, uuid(901));
  assert.ok(jobs.slice(0, ROUTING_SCAN_BATCH + 5).every(j => j.status === 'queued'));
});

test('lease: an iOS device job is never leased to a non-darwin owner; lease-time grant re-check still blocks', async () => {
  const jobs = [job(uuid(1), 1, {engine: 'mobile-flow', device_id: 'ios:1'})];
  const db = fakeDb({workers: {lin: {engines: ['mobile-flow'], platform: 'linux'}}, jobs, devices: [{id: 'ios:1', worker_id: 'lin', platform: 'ios', connected: true}]});
  assert.equal(await leaseAs(db, 'lin'), null);
  assert.equal(jobs[0].status, 'queued');
  // Eligible worker, but the device grant is missing: the unchanged lease-time re-check blocks the job.
  const jobs2 = [job(uuid(2), 1, {engine: 'mobile-flow', device_id: 'R5'})];
  const db2 = fakeDb({workers: {b: {engines: ['mobile-flow']}}, jobs: jobs2, devices: [{id: 'R5', worker_id: 'b', platform: 'android', connected: true}]});
  assert.equal(await leaseAs(db2, 'b'), null);
  assert.equal(jobs2[0].status, 'blocked');
});

test('explainQueuedJob reports what a queued job is waiting for', async () => {
  const jobs = [job(uuid(1), 1, {environment_id: 'e1'})];
  const db = fakeDb({workers: {mac: {engines: ['web'], site: 'mac-lab'}}, jobs, envs: {e1: {hostSite: 'contabo', logs: {kind: 'container'}}}});
  const r = await explainQueuedJob(db as any, uuid(1));
  assert.deepEqual(r?.requirements, {site: 'contabo'});
  assert.match(r!.waitingFor!, /site contabo/);
  jobs[0].status = 'running';
  assert.equal(await explainQueuedJob(db as any, uuid(1)), undefined);
  assert.equal(routingJob({routing_engine: 'web'}).environment, null);
});
