import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import {
  ENGINE_POLICY, HEARTBEAT_MAX_JOBS, HEAVY_LANE_JOBS, LIGHT_LANE_JOBS_MAX, laneAdmissionMiB, laneCapacity, laneOf, parseLightJobs, routableWorker, type Lane,
} from '../../packages/contracts/src/index.ts';
import {loadWorkerConfig} from '../../packages/worker/src/config.ts';
import {workerCapabilities} from '../../packages/worker/src/capabilities.ts';
import {runLane} from '../../packages/worker/src/lane-runner.ts';
import {webParallelViewports} from '../../packages/worker/src/engines/web/index.ts';
import {workerRoutes} from '../../apps/coordinator/src/routes/workers.ts';

/**
 * Light-lane concurrency. Config parsing, the admission rule and the lane loop are tested directly (the loop against a
 * fake coordinator); the coordinator's per-worker lane guard runs in `tryLease` against a fake pg client (in-memory
 * emulation of the lease SQL, the pattern of c2-fleet-routing.test.ts). Neither proves a real run of two light jobs on
 * a worker against Postgres.
 */

const MIN: Record<Lane, number> = {heavy: 4096, light: 1536};

test('light-jobs setting: strict 1..6, default 1, saved config, env override; the heartbeat limit holds', () => {
  for (const ok of [1, 2, 6, '3', ' 4 ']) assert.equal(parseLightJobs(ok), Number(ok));
  for (const bad of [0, 7, -1, 1.5, '1.5', '', 'two', '0x2', null, undefined, NaN, true]) assert.throws(() => parseLightJobs(bad), /1 to 6/, String(bad));
  assert.ok(HEAVY_LANE_JOBS + LIGHT_LANE_JOBS_MAX <= HEARTBEAT_MAX_JOBS, 'every job a worker can hold fits in one heartbeat');
  assert.equal(HEAVY_LANE_JOBS, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-light-jobs-'));
  try {
    const file = path.join(dir, 'worker-config.json');
    assert.equal(loadWorkerConfig(file, {}).lightJobs, 1, 'no config: today\'s single light job');
    fs.writeFileSync(file, JSON.stringify({lightJobs: 3}));
    assert.equal(loadWorkerConfig(file, {}).lightJobs, 3);
    assert.equal(loadWorkerConfig(file, {TESTINGAGENT_LIGHT_JOBS: '5'}).lightJobs, 5, 'env overrides the saved value');
    assert.equal(loadWorkerConfig(file, {TESTINGAGENT_LIGHT_JOBS: ''}).lightJobs, 3, 'an empty env value is unset');
    assert.throws(() => loadWorkerConfig(file, {TESTINGAGENT_LIGHT_JOBS: '9'}), /1 to 6/);
    fs.writeFileSync(file, JSON.stringify({lightJobs: 7}));
    assert.throws(() => loadWorkerConfig(file, {}), /1 to 6/, 'an out-of-range saved value fails worker start');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('capabilities report lightJobs; fleet routing ignores it; coordinator capacity never exceeds it or 1 for heavy', () => {
  const caps = workerCapabilities();
  assert.equal(caps.lightJobs, loadWorkerConfig().lightJobs);
  const base = {engines: ['web'], platform: 'linux', site: 'contabo', tools: ['modelGateway']};
  assert.deepEqual(routableWorker('w', {...base, lightJobs: 4}), routableWorker('w', base));
  assert.equal(laneCapacity({lightJobs: 4}, 'light'), 4);
  assert.equal(laneCapacity({lightJobs: 6}, 'heavy'), 1, 'heavy is always one job');
  for (const bad of [undefined, null, {}, {lightJobs: 0}, {lightJobs: 7}, {lightJobs: 50}, {lightJobs: '4'}, {lightJobs: 2.5}])
    assert.equal(laneCapacity(bad, 'light'), 1, JSON.stringify(bad));
});

test('admission: heavy unchanged; light needs one light minimum per running light job plus one for the new job', () => {
  assert.equal(laneAdmissionMiB('heavy', 0, MIN), 4096);
  assert.equal(laneAdmissionMiB('heavy', 3, MIN), 4096);
  assert.equal(laneAdmissionMiB('light', 0, MIN), 1536, 'the first light job: exactly today\'s rule');
  assert.equal(laneAdmissionMiB('light', 1, MIN), 3072);
  assert.equal(laneAdmissionMiB('light', 5, MIN), 9216);
});

test('web jobs run one viewport at a time on a worker configured for concurrent light jobs', () => {
  assert.equal(webParallelViewports(undefined, 1), 2);
  assert.equal(webParallelViewports({maxParallelViewports: 1}, 1), 1);
  assert.equal(webParallelViewports({}, 2), 1);
});

test('subscription CLI home: only heavy-lane engines run the subscription CLI', () => {
  const runners = /\b(subscriptionStructured|codexStructured|codexIndependentReview|probeSubscription)\b/;
  const root = path.resolve('packages/worker/src');
  const users: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, {withFileTypes: true})) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts') && runners.test(fs.readFileSync(p, 'utf8'))) users.push(path.relative(root, p));
    }
  };
  walk(root);
  // repair (source policy) and the mobile-explore AI planner (device policy) are the only callers; both are heavy.
  assert.deepEqual(users.sort(), ['engines/flutter/explore-ai.ts', 'repair/codex-review.ts', 'repair/index.ts']);
  assert.equal(laneOf('repair'), 'heavy');
  assert.equal(laneOf('mobile-explore'), 'heavy');
  // prompt-tune (light) imports only prompt builders from explore-ai.ts, never the planner that calls the CLI.
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'engines/tune/index.ts'), 'utf8'), /MobileAiPlanner|subscriptionStructured/);
});

// ---------------------------------------------------------------------------------------------------------------
// The lane loop against a fake coordinator.
// ---------------------------------------------------------------------------------------------------------------
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return {promise, resolve};
}
const tick = () => new Promise<void>(r => setImmediate(r));
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 2000 && !cond(); i++) await tick();
  assert.ok(cond(), 'timed out waiting for ' + what);
}

function fakeWorker(lane: Lane, jobs: string[], opts: {capacity: number; availableMiB?: () => number}) {
  const queue = [...jobs];
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const state = new Map<string, {lane: Lane; events: string[]}>();
  const leases: {id: string | null; runningAtLease: number}[] = [];
  const logs: string[] = [];
  let running = 0, peak = 0, stop = false;
  const done = runLane(lane, {
    capacity: opts.capacity, minMiB: MIN, dispatch: 'poll',
    stopping: () => stop,
    flush: async () => {},
    availableMiB: opts.availableMiB ?? (() => 64 * 1024),
    lease: async l => {
      assert.equal(l, lane);
      const id = queue.shift() ?? null;
      leases.push({id, runningAtLease: running});
      return {job: id ? {id, fence: 'f-' + id, engine: lane === 'heavy' ? 'flutter-build' : 'web'} : null};
    },
    execute: async (job, _sentAt, l) => {
      running++;
      peak = Math.max(peak, running);
      // Per-job state keyed by job id, never by lane.
      state.set(job.id, {lane: l, events: ['started:' + job.fence]});
      const gate = deferred();
      gates.set(job.id, gate);
      await gate.promise;
      state.get(job.id)!.events.push('finished');
      running--;
    },
    sleep: () => tick(),
    now: () => 0,
    log: m => logs.push(m),
  });
  return {
    done, gates, state, leases, logs, get running() { return running; }, get peak() { return peak; },
    stop() { stop = true; },
  };
}

test('worker loop: two light jobs run at once and finish with separate state', async () => {
  const w = fakeWorker('light', ['L1', 'L2', 'L3'], {capacity: 2});
  await until(() => w.running === 2, 'two light jobs running');
  assert.deepEqual(w.leases.map(l => l.id), ['L1', 'L2'], 'no third lease while both slots are busy');
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(w.leases.length, 2);
  w.gates.get('L2')!.resolve();
  await until(() => w.running === 2 && w.gates.has('L3'), 'the freed slot takes the next job');
  w.gates.get('L1')!.resolve();
  w.gates.get('L3')!.resolve();
  await until(() => w.running === 0, 'all jobs finished');
  w.stop();
  await w.done;
  assert.equal(w.peak, 2);
  for (const id of ['L1', 'L2', 'L3']) assert.deepEqual(w.state.get(id), {lane: 'light', events: ['started:f-' + id, 'finished']});
});

test('worker loop: the heavy lane stays serial, and refuses a capacity other than 1', async () => {
  await assert.rejects(runLane('heavy', {capacity: 2, minMiB: MIN, dispatch: 'poll', stopping: () => true, flush: async () => {}, availableMiB: () => 1e6, lease: async () => ({job: null}), execute: async () => {}}), /exactly one/);
  const w = fakeWorker('heavy', ['H1', 'H2'], {capacity: 1});
  await until(() => w.running === 1, 'one heavy job');
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual(w.leases.map(l => l.id), ['H1'], 'no heavy lease while a heavy job runs');
  w.gates.get('H1')!.resolve();
  await until(() => w.gates.has('H2'), 'second heavy job');
  w.gates.get('H2')!.resolve();
  await until(() => w.running === 0, 'heavy jobs finished');
  w.stop();
  await w.done;
  assert.equal(w.peak, 1);
  assert.ok(w.leases.every(l => l.runningAtLease === 0), 'every heavy lease was requested with no heavy job running');
});

test('worker loop: each further light job passes memory admission; a small machine never over-commits', async () => {
  let available = 3500; // MiB: room for 2 light jobs (3072), not 3 (4608)
  const w = fakeWorker('light', ['L1', 'L2', 'L3'], {capacity: 3, availableMiB: () => available});
  await until(() => w.running === 2, 'two light jobs admitted');
  for (let i = 0; i < 30; i++) await tick();
  assert.deepEqual(w.leases.map(l => l.id), ['L1', 'L2'], 'the third job is postponed, not leased');
  assert.equal(w.logs.filter(m => /3500 MiB available < 4608 MiB for job 3; postponing/.test(m)).length, 1, 'logged once');
  w.gates.get('L1')!.resolve();
  await until(() => w.gates.has('L3'), 'one finished job frees admission for the third');
  assert.equal(w.leases.at(-1)!.runningAtLease, 1);
  available = 1000; // below even one light minimum: nothing new is leased
  w.gates.get('L2')!.resolve();
  w.gates.get('L3')!.resolve();
  await until(() => w.running === 0, 'all finished');
  const before = w.leases.length;
  for (let i = 0; i < 30; i++) await tick();
  assert.equal(w.leases.length, before, 'no lease below the light minimum');
  w.stop();
  await w.done;
  assert.equal(w.peak, 2);
});

test('worker loop: a failing job is logged and frees its slot; stopping waits for running jobs', async () => {
  let stop = false, finished = 0;
  const logs: string[] = [];
  const queue = ['A', 'B'];
  const gate = deferred();
  const done = runLane('light', {
    capacity: 2, minMiB: MIN, dispatch: 'poll', stopping: () => stop, flush: async () => {}, availableMiB: () => 1e6,
    lease: async () => ({job: queue.length ? {id: queue.shift()} : null}),
    execute: async job => {
      if (job.id === 'A') throw Error('engine crashed');
      await gate.promise;
      finished++;
    },
    sleep: () => tick(), log: m => logs.push(m),
  });
  await until(() => logs.some(m => /job A error: engine crashed/.test(m)) && queue.length === 0, 'A failed, B running');
  stop = true;
  let settled = false;
  void done.then(() => { settled = true; });
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(settled, false, 'the loop does not return while B is still running');
  gate.resolve();
  await done;
  assert.equal(finished, 1);
});

// ---------------------------------------------------------------------------------------------------------------
// Coordinator per-worker lane guard in tryLease, against a fake pg client.
// ---------------------------------------------------------------------------------------------------------------
type FakeJob = {id: string; engine: string; status: string; created: number; project_id: string; worker_id?: string; lease_until?: number};

function fakeDb(workers: Record<string, any>, jobs: FakeJob[]) {
  const log: {sql: string; params: any[]}[] = [];
  const pad = (n: number) => `2026-11-29 00:00:00.${String(n).padStart(6, '0')}+00`;
  const leasable = (j: FakeJob, engines: string[]) => j.status === 'queued' && engines.includes(j.engine);
  const routing = (j: FakeJob) => ({routing_engine: j.engine, routing_device_id: null, routing_resource_leases: null, routing_host_site: null, routing_log_kind: null,
    routing_fixture_restore: false, routing_device_worker: null, routing_device_platform: null, routing_device_connected: false});
  const sorted = () => [...jobs].sort((a, b) => a.created - b.created);
  const query = async (sql: string, params: any[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    log.push({sql: s, params});
    if (s.startsWith('SELECT capabilities FROM workers')) return {rows: [{capabilities: workers[params[0]]}], rowCount: 1};
    if (s.startsWith('SELECT engine FROM jobs WHERE worker_id=$1')) {
      const rows = jobs.filter(j => j.worker_id === params[0] && j.status === 'running' && (j.lease_until ?? 0) > Date.now()).map(j => ({engine: j.engine}));
      return {rows, rowCount: rows.length};
    }
    if (s.includes('routing_cursor')) {
      const rows = sorted().filter(j => leasable(j, params[0])).map(j => ({id: j.id, routing_cursor: pad(j.created), ...routing(j)}));
      return {rows, rowCount: rows.length};
    }
    if (s.includes('FOR UPDATE OF j SKIP LOCKED')) {
      const job = sorted().find(j => params[2].includes(j.id) && leasable(j, params[0]));
      const rows = job ? [{...job, project: {packageName: 'internal.testingagent.pilot'}, project_schema_version: 1, policy_snapshot: null, ...routing(job)}] : [];
      return {rows, rowCount: rows.length};
    }
    if (s.startsWith("UPDATE jobs SET status='running'")) {
      Object.assign(jobs.find(j => j.id === params[0])!, {status: 'running', worker_id: params[1], lease_until: Date.now() + 90_000});
      return {rows: [], rowCount: 1};
    }
    if (s.startsWith('SELECT * FROM environments')) return {rows: [], rowCount: 0};
    return {rows: [], rowCount: 0}; // BEGIN/COMMIT/ROLLBACK, advisory lock, expired-lease cleanup, settings, audit, job events
  };
  return {query, connect: async () => ({query, release() {}}), log};
}

async function lease(db: any, workerId: string, lane?: Lane) {
  const app = Fastify();
  app.addHook('onRequest', async (req: any) => { req.identity = {role: 'worker', workerId}; });
  await workerRoutes(app, {db, s3: {} as any, bucket: 'b', artifactMaxBytes: 1, allowedOrigins: []});
  const r = await app.inject({method: 'POST', url: '/api/v1/worker/lease', payload: lane ? {lane} : {}});
  await app.close();
  assert.equal(r.statusCode, 200, r.body);
  return JSON.parse(r.body).job;
}
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const fjob = (n: number, engine: string): FakeJob => ({id: uuid(n), engine, status: 'queued', created: n, project_id: 'p1'});

test('coordinator: a light-lane worker holds at most its reported lightJobs; heavy stays at one', async () => {
  assert.equal(laneOf('web'), 'light');
  assert.equal(laneOf('flutter-build'), 'heavy');
  assert.ok('flutter-build' in ENGINE_POLICY);
  const jobs = [fjob(1, 'web'), fjob(2, 'web'), fjob(3, 'web'), fjob(4, 'flutter-build'), fjob(5, 'flutter-build')];
  const db = fakeDb({w: {engines: ['web', 'flutter-build'], lightJobs: 2}}, jobs);
  assert.equal((await lease(db, 'w', 'light'))?.id, uuid(1));
  assert.equal((await lease(db, 'w', 'light'))?.id, uuid(2), 'second light job while the first runs');
  assert.equal(await lease(db, 'w', 'light'), null, 'never more than lightJobs');
  assert.equal(jobs[2].status, 'queued', 'the refused job is untouched');
  assert.equal((await lease(db, 'w', 'heavy'))?.id, uuid(4), 'the heavy lane is counted separately');
  assert.equal(await lease(db, 'w', 'heavy'), null, 'heavy: one job per worker');
  jobs[0].status = 'passed';
  assert.equal((await lease(db, 'w', 'light'))?.id, uuid(3), 'a finished job frees its slot');
  jobs[3].lease_until = Date.now() - 1000;
  assert.equal((await lease(db, 'w', 'heavy'))?.id, uuid(5), 'an expired lease does not hold the slot');
  // Each guarded attempt takes the per-worker, per-lane transaction lock before counting.
  const locks = db.log.filter(q => q.sql.includes('pg_advisory_xact_lock')).map(q => q.params[0]);
  assert.ok(locks.includes('lease:w:light') && locks.includes('lease:w:heavy'));
  const claims = db.log.filter(q => q.sql.includes('FOR UPDATE OF j SKIP LOCKED')).length;
  assert.equal(claims, 5, 'one SKIP LOCKED claim per successful request; a full lane never reaches the claim');
});

test('coordinator: an older or misreporting worker gets one light job; a lane-less request keeps its old behavior', async () => {
  for (const caps of [{engines: ['web']}, {engines: ['web'], lightJobs: 50}, {engines: ['web'], lightJobs: '3'}]) {
    const jobs = [fjob(1, 'web'), fjob(2, 'web')];
    const db = fakeDb({w: caps}, jobs);
    assert.equal((await lease(db, 'w', 'light'))?.id, uuid(1));
    assert.equal(await lease(db, 'w', 'light'), null, JSON.stringify(caps));
  }
  const jobs = [fjob(1, 'web'), fjob(2, 'web')];
  const db = fakeDb({w: {engines: ['web']}}, jobs);
  assert.equal((await lease(db, 'w'))?.id, uuid(1));
  assert.equal((await lease(db, 'w'))?.id, uuid(2), 'lane-less legacy request: no lane guard (pre-lane semantics)');
  assert.equal(db.log.some(q => q.sql.includes('pg_advisory_xact_lock')), false);
});

test('coordinator: the heartbeat renews up to HEARTBEAT_MAX_JOBS jobs', async () => {
  const renewed: string[] = [];
  const db = {query: async (sql: string, params: any[] = []) => {
    if (sql.startsWith('UPDATE jobs SET lease_until')) { renewed.push(params[0]); return {rows: [{id: params[0]}], rowCount: 1}; }
    return {rows: [], rowCount: 0};
  }};
  const app = Fastify();
  app.addHook('onRequest', async (req: any) => { req.identity = {role: 'worker', workerId: 'w'}; });
  await workerRoutes(app, {db: db as any, s3: {} as any, bucket: 'b', artifactMaxBytes: 1, allowedOrigins: []});
  const held = Array.from({length: HEAVY_LANE_JOBS + LIGHT_LANE_JOBS_MAX}, (_, i) => ({jobId: uuid(i + 1), fence: uuid(100 + i)}));
  const r = await app.inject({method: 'POST', url: '/api/v1/worker/heartbeat', payload: {capabilities: {}, devices: [], jobs: held}});
  await app.close();
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(renewed.length, held.length, 'every job a maximal worker holds is renewed');
  assert.ok(Object.values(JSON.parse(r.body).jobs).every((j: any) => j.active));
});
