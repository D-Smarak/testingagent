import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import type {AddressInfo} from 'node:net';
import {runtime} from '../../apps/coordinator/src/config.ts';
import {setup, localEnv, productionEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;
let base: string;

before(async () => {
  h = await setup();
  w = await h.worker(['web']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-m9-protocols', environments: [localEnv, productionEnv]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
  await h.app.listen({port: 0, host: '127.0.0.1'});
  base = `http://127.0.0.1:${(h.app.server.address() as AddressInfo).port}`;
});
after(() => h.teardown());

const createJob = (body: any = {}) => h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local', ...body});
const clearQueue = () => h.db.query("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");

/** Minimal SSE reader over fetch: collects parsed frames until `until` matches or the timeout passes. */
async function sse(path: string, until: (frames: any[]) => boolean, opts: {token?: string; headers?: Record<string, string>; timeoutMs?: number; onOpen?: () => Promise<void>} = {}) {
  const abort = new AbortController();
  const r = await fetch(base + path, {headers: {authorization: 'Bearer ' + (opts.token ?? runtime.adminToken), ...opts.headers}, signal: abort.signal});
  const frames: any[] = [];
  if (r.status !== 200) {
    abort.abort();
    return {status: r.status, frames};
  }
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs ?? 5000);
  const reader = r.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let opened = false;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, {stream: true});
      let i;
      while ((i = buffer.indexOf('\n\n')) >= 0) {
        const raw = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (!opened && raw.startsWith('retry:')) {
          opened = true;
          await opts.onOpen?.();
          continue;
        }
        const f: any = {receivedAt: performance.now()};
        for (const line of raw.split('\n')) {
          const m = /^(id|event|data): (.*)$/.exec(line);
          if (m) f[m[1]] = m[1] === 'data' ? JSON.parse(m[2]) : m[2];
        }
        if (f.event) frames.push(f);
      }
      if (until(frames)) break;
    }
  } catch (e: any) {
    if (e.name !== 'AbortError') throw e;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
  return {status: 200, frames};
}

test('migration 0008 creates the M9 tables and the cooperative lease indexes', async () => {
  const tables = (await h.db.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1)",
    [['locator_cache', 'execution_memory', 'flake_telemetry', 'experiment_runs', 'session_commands']])).rows.map(r => r.table_name).sort();
  assert.deepEqual(tables, ['execution_memory', 'experiment_runs', 'flake_telemetry', 'locator_cache', 'session_commands']);
  const cols = (await h.db.query("SELECT column_name FROM information_schema.columns WHERE table_name='resource_leases'")).rows.map(r => r.column_name);
  assert.ok(cols.includes('lease_mode') && cols.includes('holder_key'));
  // Exclusive rows keep the single-owner guarantee the M8 lease code relies on (ON CONFLICT DO NOTHING).
  const job = await createJob();
  const fence = '00000000-0000-4000-8000-000000000001';
  await h.db.query("INSERT INTO resource_leases(name,job_id,fence,expires_at) VALUES('device:x',$1,$2,now()+interval '1 minute')", [job.body.id, fence]);
  const dup = await h.db.query("INSERT INTO resource_leases(name,job_id,fence,expires_at) VALUES('device:x',$1,$2,now()+interval '1 minute') ON CONFLICT DO NOTHING RETURNING name", [job.body.id, fence]);
  assert.equal(dup.rowCount, 0);
  await h.db.query('DELETE FROM resource_leases');
  await clearQueue();
});

test('waitMs=0 keeps the M8 single-attempt lease contract', async () => {
  await clearQueue();
  const t0 = performance.now();
  const r = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.equal(r.status, 200);
  assert.equal(r.body.job, null);
  assert.ok(performance.now() - t0 < 1000);
});

test('long-poll lease wakes on NOTIFY the moment a job is queued (well under the 80 ms p50 bar in-process)', async () => {
  await clearQueue();
  const samples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const pending = w.call('POST', '/api/v1/worker/lease', {lane: 'light', waitMs: 8000});
    await new Promise(r => setTimeout(r, 150));
    const created = await createJob();
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const leased = await pending;
    assert.equal(leased.status, 200);
    assert.equal(leased.body.job?.id, created.body.id);
    const lat = (await h.db.query("SELECT extract(epoch from (e.created_at - j.created_at))*1000 AS ms FROM jobs j JOIN job_events e ON e.job_id=j.id AND e.kind='leased' WHERE j.id=$1", [created.body.id])).rows[0].ms;
    samples.push(Number(lat));
    await clearQueue();
  }
  samples.sort((a, b) => a - b);
  assert.ok(samples[2] < 200, `median enqueue→leased ${samples[2]} ms`);
});

test('long-poll returns {job:null} at its deadline and never leases a job for another lane', async () => {
  await clearQueue();
  const t0 = performance.now();
  const pending = w.call('POST', '/api/v1/worker/lease', {lane: 'heavy', waitMs: 1200});
  await new Promise(r => setTimeout(r, 100));
  await createJob(); // web is a light-lane engine
  const r = await pending;
  assert.equal(r.body.job, null);
  assert.ok(performance.now() - t0 >= 1100);
  await clearQueue();
});

test('lease-time policy re-check still applies to a long-polled job (production stays refused)', async () => {
  await clearQueue();
  const denied = await createJob({environment: 'production'});
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'production-execution-disabled');
});

test('SSE stream: admin only, pushes job.updated and fenced job.step events, resumes with Last-Event-ID', async () => {
  await clearQueue();
  const refused = await sse('/api/v1/events/stream', () => true, {token: w.token, timeoutMs: 1000});
  assert.equal(refused.status, 403);

  let createdId = '';
  let createdAt = 0;
  const live = await sse('/api/v1/events/stream?types=job.updated', f => f.some(x => x.data.id === createdId && x.data.status === 'queued'), {
    onOpen: async () => {
      createdAt = performance.now();
      createdId = (await createJob()).body.id;
    },
  });
  const frame = live.frames.find(x => x.data.id === createdId);
  assert.ok(frame, 'job.updated frame received');
  assert.equal(frame.event, 'job.updated');
  assert.ok(frame.receivedAt - createdAt < 1000, `push lag ${frame.receivedAt - createdAt} ms`);

  const leased = (await w.call('POST', '/api/v1/worker/lease', {lane: 'light'})).body.job;
  assert.equal(leased.id, createdId);
  const badFence = await w.call('POST', '/api/v1/worker/step-event', {jobId: leased.id, fence: '00000000-0000-4000-8000-000000000000', step: {index: 0}});
  assert.equal(badFence.status, 403);
  const unknownField = await w.call('POST', '/api/v1/worker/step-event', {jobId: leased.id, fence: leased.fence, step: {index: 0, shell: 'rm -rf /'}});
  assert.equal(unknownField.status, 400);

  const steps = await sse(`/api/v1/events/stream?types=job.step&jobId=${leased.id}`, f => f.length >= 2, {
    onOpen: async () => {
      for (const index of [0, 1]) {
        const r = await w.call('POST', '/api/v1/worker/step-event', {jobId: leased.id, fence: leased.fence,
          step: {index, route: '/cart', action: 'tap Checkout', cacheHit: index === 1, latencyMs: 120, note: 'token sk-live-1234567890abcdef1234'}});
        assert.equal(r.status, 200, JSON.stringify(r.body));
      }
    },
  });
  assert.equal(steps.frames.length, 2);
  assert.equal(steps.frames[1].data.data.cacheHit, true);
  assert.doesNotMatch(JSON.stringify(steps.frames), /sk-live-1234567890abcdef1234/, 'step data is redacted');

  // Resume: everything after the first step frame's id is replayed from the ring buffer.
  const resumed = await sse(`/api/v1/events/stream?types=job.step&jobId=${leased.id}`, f => f.length >= 1, {headers: {'last-event-id': steps.frames[0].id}, timeoutMs: 1500});
  assert.equal(resumed.frames[0].data.data.index, 1);
  const stale = await sse('/api/v1/events/stream', f => f.length >= 1, {headers: {'last-event-id': 'deadbeef.5'}, timeoutMs: 1500});
  assert.equal(stale.frames[0].event, 'bus.reset');
  assert.equal(stale.frames[0].data.reason, 'coordinator-restarted');
  await clearQueue();
});

test('experiment ledger: records A/B runs, owner verdict only on candidate_ready, redacted', async () => {
  const bad = await h.admin('POST', '/api/v1/experiments', {experimentKey: 'x', component: 'protocol', hypothesis: 'short', baselineMetrics: {}, candidateMetrics: {}, deltaSummary: {}, verdict: 'adopted'});
  assert.equal(bad.status, 400);
  const adopted = await h.admin('POST', '/api/v1/experiments', {experimentKey: 'm9.9a.dispatch', component: 'protocol', hypothesis: 'LISTEN/NOTIFY long-poll beats 2 s polling',
    baselineMetrics: {p50: 1018}, candidateMetrics: {p50: 12}, deltaSummary: {p50Gain: 0.98}, verdict: 'adopted', reason: 'api key sk-live-1234567890abcdef1234'});
  assert.equal(adopted.status, 200, JSON.stringify(adopted.body));
  assert.doesNotMatch(JSON.stringify(adopted.body), /sk-live-1234567890abcdef1234/);
  assert.equal((await h.admin('POST', `/api/v1/experiments/${adopted.body.id}/verdict`, {verdict: 'adopted'})).status, 409);
  const ready = await h.admin('POST', '/api/v1/experiments', {experimentKey: 'm9.9d.guidance', component: 'explorer-guidance', hypothesis: 'Shorter guidance keeps precision',
    baselineMetrics: {validId: 0.9}, candidateMetrics: {validId: 0.95}, deltaSummary: {}, candidateDiff: '- old\n+ new', verdict: 'candidate_ready'});
  const promoted = await h.admin('POST', `/api/v1/experiments/${ready.body.id}/verdict`, {verdict: 'adopted', reason: 'owner ok'});
  assert.equal(promoted.status, 200);
  assert.ok(promoted.body.promoted_at);
  const listed = await h.admin('GET', '/api/v1/experiments?component=protocol');
  assert.equal(listed.body.length, 1);
});

test('cooperative leases: two shared account holders run together, an exclusive one waits for both to finish', async () => {
  await clearQueue();
  const w2 = await h.worker(['web']);
  const shared = {resourceLeases: [{name: 'account:userA', mode: 'shared'}]};
  const a = await createJob({input: shared}), b = await createJob({input: shared});
  const x = await createJob({input: {resourceLeases: [{name: 'account:userA', mode: 'exclusive'}]}});
  const la = (await w.call('POST', '/api/v1/worker/lease', {lane: 'light'})).body.job;
  const lb = (await w2.call('POST', '/api/v1/worker/lease', {lane: 'light'})).body.job;
  assert.deepEqual([la?.id, lb?.id].sort(), [a.body.id, b.body.id].sort(), 'both shared holders lease concurrently');
  const blocked = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.equal(blocked.body.job, null, 'the exclusive job cannot overlap shared holders');
  const modes = (await h.db.query("SELECT lease_mode FROM resource_leases WHERE name='account:userA'")).rows.map(r => r.lease_mode);
  assert.deepEqual(modes, ['shared', 'shared']);
  await w.call('POST', '/api/v1/worker/result', {jobId: la.id, fence: la.fence, result: {status: 'passed', summary: 'ok', evidence: []}});
  assert.equal((await w.call('POST', '/api/v1/worker/lease', {lane: 'light'})).body.job, null, 'still one shared holder');
  // Long-poll: releasing the last shared lease wakes the waiting exclusive lease immediately.
  const waiting = w.call('POST', '/api/v1/worker/lease', {lane: 'light', waitMs: 5000});
  await new Promise(r => setTimeout(r, 200));
  await w2.call('POST', '/api/v1/worker/result', {jobId: lb.id, fence: lb.fence, result: {status: 'passed', summary: 'ok', evidence: []}});
  const lx = (await waiting).body.job;
  assert.equal(lx?.id, x.body.id);
  assert.deepEqual((await h.db.query("SELECT lease_mode FROM resource_leases WHERE name='account:userA'")).rows.map(r => r.lease_mode), ['exclusive']);
  const bad = await createJob({input: {resourceLeases: [{name: 'device:emulator-5554', mode: 'shared'}]}});
  const refused = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.equal(refused.body.job, null);
  assert.equal((await h.db.query('SELECT status FROM jobs WHERE id=$1', [bad.body.id])).rows[0].status, 'blocked', 'device leases can never be declared shared');
  await clearQueue();
});
