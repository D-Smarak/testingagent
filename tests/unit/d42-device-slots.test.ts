import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import Fastify from 'fastify';
import {
  MAX_DEVICE_JOB_CONCURRENCY, STAGING_CEILING, STAGING_FLEET_DEVICE_SLOTS, STAGING_FLEET_MAX_REQUESTS_PER_MINUTE, effectivePolicy, isDeviceJob, jobDeviceIds,
  mobileExploreInputSchema, mustWaitFor, safetyPolicySchema, nextHeavyLease, parseDeviceJobConcurrency, parseSlotRequest, promptRunConcurrent, slotAllows, stagingFleetAllows,
  type HeldSlot, type PromptDeviceRow,
} from '../../packages/contracts/src/index.ts';
import {workerRoutes} from '../../apps/coordinator/src/routes/workers.ts';
import {startPromptRun} from '../../apps/coordinator/src/services/prompt-runs.ts';

/**
 * D-42 device slots: one worker holds one lease per device at once (TESTINGAGENT_DEVICE_JOB_CONCURRENCY, default 1),
 * so the two accounts of a two-user prompt run explore side by side. The lease route runs against an in-memory fake of
 * the lease SQL (as in c2-fleet-routing.test.ts): it proves the selection logic, not the SQL against Postgres.
 */

// ---------------------------------------------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------------------------------------------
test('setting: default 1, whole numbers 1..4, anything else falls back to 1', () => {
  assert.equal(parseDeviceJobConcurrency(undefined), 1);
  assert.equal(parseDeviceJobConcurrency(''), 1);
  assert.equal(parseDeviceJobConcurrency('2'), 2);
  assert.equal(parseDeviceJobConcurrency('9'), MAX_DEVICE_JOB_CONCURRENCY);
  for (const bad of ['0', '-1', '1.5', 'two', 'NaN']) assert.equal(parseDeviceJobConcurrency(bad), 1, bad);
});

const dev = (jobId: string, ...deviceIds: string[]): HeldSlot => ({jobId, device: true, deviceIds});
const build = (jobId: string): HeldSlot => ({jobId, device: false, deviceIds: []});

test('worker planner, concurrency 1: exactly the old loop (one heavy job, then the next; the request has no slot fields)', () => {
  assert.deepEqual(nextHeavyLease([], 1), {lease: true, deviceOnly: false, busyDevices: []});
  assert.deepEqual(nextHeavyLease([dev('a', 'emulator-5554')], 1), {lease: false});
  assert.deepEqual(nextHeavyLease([build('b')], 1), {lease: false});
});

test('worker planner, concurrency 2: a second device job on another device; build jobs stay single', () => {
  assert.deepEqual(nextHeavyLease([dev('a', 'emulator-5556')], 2), {lease: true, deviceOnly: true, busyDevices: ['emulator-5556']});
  assert.deepEqual(nextHeavyLease([dev('a', 'emulator-5556'), dev('b', 'emulator-5554')], 2), {lease: false}, 'every slot full');
  assert.deepEqual(nextHeavyLease([build('b')], 2), {lease: false}, 'nothing beside a build');
  assert.deepEqual(nextHeavyLease([], 2), {lease: true, deviceOnly: false, busyDevices: []}, 'idle: any heavy job, as before');
});

test('worker fail-closed check: a leased job waits for a busy device or a running build (older coordinator)', () => {
  const explore = (device: string) => ({engine: 'mobile-explore', device_id: device});
  assert.deepEqual(mustWaitFor(explore('emulator-5554'), [dev('a', 'emulator-5556')]), []);
  assert.deepEqual(mustWaitFor(explore('emulator-5556'), [dev('a', 'emulator-5556')]), ['a']);
  assert.deepEqual(mustWaitFor(explore('emulator-5554'), [build('b')]), ['b']);
  assert.deepEqual(mustWaitFor({engine: 'flutter-build'}, [dev('a', 'emulator-5556')]), ['a'], 'a build waits for every device job');
  const scenario = {engine: 'mobile-scenario', device_id: 'emulator-5554', input: {devices: [{role: 'a', deviceId: 'emulator-5554'}, {role: 'b', deviceId: 'emulator-5556'}]}};
  assert.deepEqual(jobDeviceIds(scenario), ['emulator-5554', 'emulator-5556']);
  assert.deepEqual(mustWaitFor(scenario, [dev('a', 'emulator-5556')]), ['a'], 'a two-device check needs both devices');
});

test('slot request: device-only slots take device jobs on free devices; unknown shapes mean no restriction', () => {
  assert.deepEqual(parseSlotRequest({}), {deviceOnly: false, busyDevices: []});
  assert.deepEqual(parseSlotRequest({deviceOnly: 'yes', busyDevices: 'x'}), {deviceOnly: false, busyDevices: []});
  const req = parseSlotRequest({deviceOnly: true, busyDevices: ['emulator-5556', 7]});
  assert.deepEqual(req, {deviceOnly: true, busyDevices: ['emulator-5556']});
  assert.equal(slotAllows({engine: 'mobile-explore', device_id: 'emulator-5554'}, req), true);
  assert.equal(slotAllows({engine: 'mobile-explore', device_id: 'emulator-5556'}, req), false);
  assert.equal(slotAllows({engine: 'flutter-build'}, req), false);
  assert.equal(slotAllows({engine: 'web'}, {}), true);
  assert.equal(isDeviceJob({engine: 'mobile-explore'}), false, 'no device, not a device job');
});

test('rate limits unchanged: ≤ 120 req/min per device, ≤ 600 req/min fleet = 5 staging devices at once', () => {
  assert.equal(STAGING_CEILING.maxRequestsPerMinute, 120);
  assert.equal(STAGING_FLEET_MAX_REQUESTS_PER_MINUTE, 600);
  assert.equal(STAGING_FLEET_DEVICE_SLOTS, 5);
  assert.equal(effectivePolicy('staging', safetyPolicySchema.parse({maxRequestsPerMinute: 600})).maxRequestsPerMinute, 120, 'each job keeps its own per-device limiter');
  assert.equal(stagingFleetAllows(['a', 'b', 'c', 'd'], ['e']), true);
  assert.equal(stagingFleetAllows(['a', 'b', 'c', 'd', 'e'], ['f']), false);
  assert.equal(stagingFleetAllows(['a', 'b', 'c', 'd', 'e'], ['e']), true, 'a device already counted is not counted twice');
  // The per-job limiter in the HTTP client is per job, i.e. per device; this change does not touch it.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  assert.match(fs.readFileSync(path.join(root, 'packages/worker/src/shared/http-client.ts'), 'utf8'), /this\.minGapMs = 60000 \/ Math\.max\(1, env\.safety\?\.maxRequestsPerMinute \?\? 120\)/);
});

test('prompt run concurrency: same worker needs a slot per device; different workers always run side by side', () => {
  assert.equal(promptRunConcurrent([{worker: 'mac', slots: 2}, {worker: 'mac', slots: 2}]), true);
  assert.equal(promptRunConcurrent([{worker: 'mac', slots: 1}, {worker: 'mac', slots: 1}]), false);
  assert.equal(promptRunConcurrent([{worker: 'mac'}, {worker: 'mac'}]), false, 'an older worker reports nothing: one slot');
  assert.equal(promptRunConcurrent([{worker: 'mac', slots: 1}, {worker: 'fedora', slots: 1}]), true);
  assert.equal(promptRunConcurrent([{worker: null}, {worker: null}]), false);
  assert.equal(promptRunConcurrent([{worker: 'mac', slots: 2}]), false, 'one device: nothing to run beside');
});

// ---------------------------------------------------------------------------------------------------------------
// Coordinator lease route against an in-memory fake of the lease SQL
// ---------------------------------------------------------------------------------------------------------------
type FakeJob = {id: string; engine: string; status: string; created: number; device_id?: string; input?: any; envKind?: string; project_id: string};
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const A = 'emulator-5556', B = 'emulator-5554';

function fakeDb(jobs: FakeJob[], opts: {devices?: string[]; leases?: {name: string; job_id: string}[]; runningStaging?: FakeJob[]} = {}) {
  const devices = opts.devices ?? [A, B];
  const leases = opts.leases ?? [];
  const pad = (n: number) => `2026-12-06 00:00:00.${String(n).padStart(6, '0')}+00`;
  const deviceHeld = (id: string) => leases.some(l => l.name === 'device:' + id);
  const leasable = (j: FakeJob, engines: string[]) => j.status === 'queued' && engines.includes(j.engine) &&
    (!j.device_id || (devices.includes(j.device_id) && !deviceHeld(j.device_id)));
  const routing = (j: FakeJob) => ({
    routing_engine: j.engine, routing_device_id: j.device_id ?? null, routing_resource_leases: null, routing_host_site: null, routing_log_kind: null,
    routing_fixture_restore: false, routing_device_worker: j.device_id ? 'mac' : null, routing_device_platform: j.device_id ? 'android' : null, routing_device_connected: !!j.device_id,
    slot_env_kind: j.envKind ?? null, slot_scenario_devices: j.input?.devices ?? null, slot_prompt_run: j.input?.promptRun ?? null,
  });
  const sorted = () => [...jobs].sort((a, b) => a.created - b.created);
  const query = async (sql: string, params: any[] = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT capabilities FROM workers')) return {rows: [{capabilities: {engines: ['mobile-flow', 'flutter-test'], devicePlatforms: ['android'], deviceJobConcurrency: 2}}], rowCount: 1};
    if (s.includes('routing_cursor')) {
      const rows = sorted().filter(j => leasable(j, params[0])).map(j => ({id: j.id, routing_cursor: pad(j.created), ...routing(j)}));
      return {rows, rowCount: rows.length};
    }
    if (s.includes('FOR UPDATE OF j SKIP LOCKED')) {
      const job = sorted().find(j => params[2].includes(j.id) && leasable(j, params[0]));
      const rows = job ? [{...job, input: job.input ?? {}, project: {packageName: 'internal.testingagent.pilot'}, project_schema_version: 1, policy_snapshot: null, ...routing(job)}] : [];
      return {rows, rowCount: rows.length};
    }
    if (s.includes('FROM jobs j JOIN environments e') && s.includes("e.kind='staging'")) return {rows: opts.runningStaging ?? [], rowCount: 0};
    if (s.includes("input->'promptRun'->>'id'=$1")) {
      const rows = jobs.filter(j => j.input?.promptRun?.id === params[0] && j.id !== params[1] && ['queued', 'running'].includes(j.status));
      return {rows, rowCount: rows.length};
    }
    if (s.startsWith('SELECT job_id FROM resource_leases')) {
      const rows = leases.filter(l => l.name === params[0]).map(l => ({job_id: l.job_id}));
      return {rows, rowCount: rows.length};
    }
    if (s.startsWith('SELECT lease_mode AS mode')) {
      const rows = leases.filter(l => l.name === params[0]).map(l => ({mode: 'exclusive', holder: l.job_id + ':x'}));
      return {rows, rowCount: rows.length};
    }
    if (s.includes('FROM device_package_grants')) return {rows: [], rowCount: 1};
    if (s.startsWith('SELECT 1 FROM devices')) return {rows: devices.includes(params[0]) ? [{}] : [], rowCount: 1};
    if (s.startsWith('INSERT INTO resource_leases')) {
      leases.push({name: params[0], job_id: params[1]});
      return {rows: [{name: params[0]}], rowCount: 1};
    }
    if (s.startsWith("UPDATE jobs SET status='running'")) {
      jobs.find(j => j.id === params[0])!.status = 'running';
      return {rows: [], rowCount: 1};
    }
    if (s.startsWith("UPDATE jobs SET status='blocked'")) {
      jobs.find(j => j.id === params[0])!.status = 'blocked';
      return {rows: [], rowCount: 1};
    }
    return {rows: [], rowCount: 0};
  };
  return {query, connect: async () => ({query, release() {}}), leases};
}

async function lease(db: any, payload: Record<string, unknown> = {}) {
  const app = Fastify();
  app.addHook('onRequest', async (req: any) => { req.identity = {role: 'worker', workerId: 'mac'}; });
  await workerRoutes(app, {db, s3: {} as any, bucket: 'b', artifactMaxBytes: 1, allowedOrigins: []});
  const r = await app.inject({method: 'POST', url: '/api/v1/worker/lease', payload: {lane: 'heavy', ...payload}});
  await app.close();
  assert.equal(r.statusCode, 200, r.body);
  return JSON.parse(r.body).job;
}
const flow = (n: number, device: string, extra: Partial<FakeJob> = {}): FakeJob => ({id: uuid(n), engine: 'mobile-flow', status: 'queued', created: n, device_id: device, project_id: 'p1', ...extra});

test('lease: two device jobs are leased together on two devices', async () => {
  const jobs = [flow(1, A), flow(2, B)];
  const db = fakeDb(jobs);
  assert.equal((await lease(db))?.id, uuid(1), 'the first slot asks exactly as before');
  const second = await lease(db, {deviceOnly: true, busyDevices: [A]});
  assert.equal(second?.id, uuid(2));
  assert.deepEqual(jobs.map(j => j.status), ['running', 'running']);
  assert.deepEqual(db.leases.map(l => l.name).sort(), ['device:' + A, 'device:' + B].sort());
});

test('lease: never two jobs on one device (resource lease, and the worker\'s busy list even without a lease row)', async () => {
  const jobs = [flow(1, A), flow(2, A)];
  const db = fakeDb(jobs);
  assert.equal((await lease(db))?.id, uuid(1));
  assert.equal(await lease(db, {deviceOnly: true, busyDevices: [A]}), null);
  assert.equal(await lease(db), null, 'an older worker without slot fields is still stopped by the exclusive device lease');
  assert.equal(jobs[1].status, 'queued');
  // Teardown: the coordinator released A, but the worker still uses it; the busy list keeps the next job away.
  const jobs2 = [flow(3, A)];
  assert.equal(await lease(fakeDb(jobs2), {deviceOnly: true, busyDevices: [A]}), null);
  assert.equal(jobs2[0].status, 'queued');
});

test('lease: a device-only slot never takes a build/host-heavy job; the build waits for an idle worker', async () => {
  const jobs: FakeJob[] = [{id: uuid(1), engine: 'flutter-test', status: 'queued', created: 1, project_id: 'p1'}, flow(2, B)];
  const db = fakeDb(jobs, {leases: [{name: 'device:' + A, job_id: uuid(99)}]});
  assert.equal((await lease(db, {deviceOnly: true, busyDevices: [A]}))?.id, uuid(2), 'skips the older build, takes the device job');
  assert.equal(jobs[0].status, 'queued');
  assert.equal((await lease(db))?.id, uuid(1), 'an idle slot request takes the build');
});

test('lease: staging device jobs wait while the fleet already uses 5 staging devices', async () => {
  const running = ['p1', 'p2', 'p3', 'p4', 'p5'].map((d, i) => flow(50 + i, d, {status: 'running'}));
  const jobs = [flow(1, A, {envKind: 'staging'}), flow(2, B)];
  assert.equal((await lease(fakeDb(jobs, {runningStaging: running})))?.id, uuid(2), 'the staging job waits; the local one behind it is not starved');
  assert.equal(jobs[0].status, 'queued');
  assert.equal((await lease(fakeDb([flow(3, A, {envKind: 'staging'})], {runningStaging: running.slice(0, 4)})))?.id, uuid(3));
});

test('lease: a side-by-side prompt run part starts only when its peer\'s device is free of other jobs', async () => {
  const run = '11111111-1111-4111-8111-111111111111';
  const part = (n: number, device: string, role: string) => flow(n, device, {input: {promptRun: {id: run, role, together: true}}});
  const jobs = [part(1, A, 'user1'), part(2, B, 'user2')];
  const db = fakeDb(jobs, {leases: [{name: 'device:' + B, job_id: uuid(77)}]});
  assert.equal(await lease(db), null, 'user1 does not start while user2\'s device is busy with an unrelated job');
  db.leases.splice(0, 1);
  assert.equal((await lease(db))?.id, uuid(1));
  assert.equal((await lease(db, {deviceOnly: true, busyDevices: [A]}))?.id, uuid(2), 'user2 starts beside user1 (its peer holds A)');
  // Without `together` (sequential fallback) a part starts whenever its own device is free, as before.
  const seq = [flow(3, A, {input: {promptRun: {id: run, role: 'user1'}}}), flow(4, B, {input: {promptRun: {id: run, role: 'user2'}}})];
  assert.equal((await lease(fakeDb(seq, {leases: [{name: 'device:' + B, job_id: uuid(77)}]})))?.id, uuid(3));
});

// ---------------------------------------------------------------------------------------------------------------
// Prompt run: side by side when the worker allows two device jobs, sequential otherwise
// ---------------------------------------------------------------------------------------------------------------
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const project = {id: '00000000-0000-4000-8000-0000000000aa', name: 'nepolive', config: JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'))};
const OWNER = 'Test the calling feature, messaging feature between two users using mac-mini 2 emulators';
const DEV = 'com.nepolive.nepo_live.dev';
const NOW = Date.parse('2026-12-06T12:00:00Z');
const BUILD = {id: '00000000-0000-4000-8000-00000000b011', created_at: '2026-12-06T08:00:00Z', d: {packageName: DEV, sha256: 'b'.repeat(64)}};
const emu = (id: string, avd: string, slots?: number) => ({id, platform: 'android', kind: 'emulator', avd_name: avd, info: {status: 'connected'}, last_seen: new Date(NOW - 10_000).toISOString(),
  grants: [DEV], worker_name: 'mac-lab', ...(slots === undefined ? {} : {worker_device_slots: slots})}) as PromptDeviceRow;
const promptDb = (devices: PromptDeviceRow[]) => ({query: async (q: string) => {
  if (/FROM jobs j JOIN environments/.test(q)) return {rows: [BUILD], rowCount: 1};
  if (/FROM devices d/.test(q)) return {rows: devices, rowCount: devices.length};
  return {rows: [], rowCount: 0};
}}) as any;

async function ownerRun(slots?: number) {
  const created: any[] = [];
  const createJob = (async (_db: any, body: any) => { created.push(body); return {job: {id: uuid(created.length)}}; }) as any;
  const r = await startPromptRun(promptDb([emu(B, 'ta-small-phone', slots), emu(A, 'ta-large-phone', slots)]), project, {text: OWNER}, 'admin', {now: () => NOW, createJob, loadScenarios: () => []});
  assert.equal(r.status, 'started', JSON.stringify(r).slice(0, 300));
  return {r: r as {notes: string[]}, explores: created.filter(b => b.engine === 'mobile-explore')};
}

test('prompt run: with 2 device slots on the Mac both accounts start together', async () => {
  const {r, explores} = await ownerRun(2);
  assert.equal(explores.length, 2);
  assert.ok(explores.every(b => b.input.promptRun.together === true));
  assert.notEqual(explores[0].deviceId, explores[1].deviceId);
  assert.ok(r.notes.some(n => /start at the same time/.test(n)));
  assert.ok(explores.every(b => mobileExploreInputSchema.safeParse(b.input).success), 'the explore input schema accepts `together`');
});

test('prompt run: one slot (or an older worker) keeps the sequential fallback', async () => {
  for (const slots of [1, undefined]) {
    const {r, explores} = await ownerRun(slots);
    assert.ok(explores.every(b => b.input.promptRun.together === undefined), String(slots));
    assert.ok(r.notes.some(n => /one after another/.test(n) && /TESTINGAGENT_DEVICE_JOB_CONCURRENCY=2/.test(n)));
  }
});
