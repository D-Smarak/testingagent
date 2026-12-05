import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type {AddressInfo} from 'node:net';
import {jobBody, runCampaign, type Deps, type Options, type Timing} from '../../scripts/w11/night-campaign.ts';
import {SimClient} from '../../scripts/w11/night-client.ts';
import {measure, parseBaseline} from '../../scripts/w11/night-guard.ts';
import {mobileExploreInputSchema} from '../../packages/contracts/src/mobile-explore.ts';
import {loadState, newState, saveState, summarize, type StateConfig} from '../../scripts/w11/night-state.ts';

const baseline = parseBaseline(JSON.parse(fs.readFileSync('infra/fleet/contabo/staging-baseline.json', 'utf8')));
const config: StateConfig = {hours: 2, devices: ['emulator-5556', 'emulator-5558'], roles: ['user1', 'host1', 'seller1'], areas: ['shop', 'chat', 'live'],
  buildJobId: '11111111-2222-3333-4444-555555555555', buildSha256: 'b'.repeat(64), slotMinutes: 30, gapMinutes: 30, hold: 4, project: 'nepolive'};
const areas = config.areas.map(id => ({id, goal: 'Explore ' + id}));
const timing: Timing = {slotMs: 0, gapMs: 5, pollMs: 10, guardIntervalMs: 40, guardRetryMs: 20, lostMs: 60_000};
const opts = (o: Partial<Options> = {}): Options => ({areas, timing, projectId: 'p1', packageName: 'com.nepolive.nepo_live.stg', targetId: 'nepolive-android-stg', environment: 'staging-live', ...o});

/** Tiny local "staging": answers 200 after `delayMs` (changed at will). */
async function localServer() {
  const ctl = {delayMs: 0, hits: 0};
  const server = http.createServer((_req, res) => { ctl.hits++; setTimeout(() => { res.statusCode = 200; res.end('ok'); }, ctl.delayMs); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return {ctl, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); })};
}

const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'w11-night-')), 'state.json');

test('job body: w10 profile, clearState false, role only (no credentials), schema-valid', () => {
  const s = newState(config);
  const body = jobBody({slot: 3, device: 'emulator-5556', role: 'host1', area: 'shop', goal: 'Explore the shop', persona: 'unicode-a11y', seed: 7}, s, opts());
  assert.equal(body.engine, 'mobile-explore');
  assert.equal(body.environment, 'staging-live');
  assert.equal(body.input.clearState, false);
  assert.equal(body.input.explorerProfile, 'w10');
  assert.equal(body.input.authRole, 'host1');
  assert.equal(body.input.maxMinutes, 30);
  assert.ok(mobileExploreInputSchema.safeParse(body.input).success);
  assert.ok(!/password|token|secret/i.test(JSON.stringify(body)));
});

const realSleep = (ms: number, sig?: AbortSignal) => new Promise<void>(res => {
  if (sig?.aborted) return res();
  const t = setTimeout(res, ms);
  sig?.addEventListener('abort', () => { clearTimeout(t); res(); }, {once: true});
});

test('D-39 (a): 400 ms latency is recorded as capacity data with the running-job count; the campaign goes on', async () => {
  const srv = await localServer();
  const file = tmpState();
  const log: string[] = [];
  try {
    srv.ctl.delayMs = 400; // 8x the 50 ms baseline, below stopMs 2000
    const sim = new SimClient(Date.now, 3000);
    const probe = () => measure(baseline, {requests: 1, gapMs: 0, timeoutMs: 5000, urlOverride: srv.url});
    const r = await runCampaign(newState(config), opts(), {client: sim, measure: probe, sleep: realSleep, now: Date.now, isDay: () => false, stateFile: file, save: saveState, log: l => log.push(l)});
    assert.equal(r.exitCode, 0);
    assert.equal(r.state.stoppedByGuard, undefined);
    assert.equal(sim.calls.filter(c => c.op === 'cancel').length, 0);
    assert.ok(Object.values(r.state.entries).every(e => e.outcome === 'finished'));
    const cap = fs.readFileSync(file + '.capacity.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(cap.length >= 2, 'one capacity entry per guard measurement');
    assert.ok(cap.every(c => c.urls.length === 6 && c.urls.every((u: any) => u.medianMs >= 400 && u.non2xx === 0) && c.alarm === false && c.phase === 'check'));
    assert.equal(cap[0].runningJobs, 0, 'the first check runs before any job');
    assert.ok(cap.some(c => c.runningJobs === 2 && typeof c.slot === 'number'), 'a check while both devices ran records 2 running jobs');
    assert.ok(cap.every(c => typeof c.at === 'string' && c.at.endsWith('Z')));
    assert.ok(log.some(l => l.includes('guard capacity')));
    assert.ok(!log.some(l => l.includes('GUARD STOP')));
  } finally {
    await srv.close();
  }
});

test('CONTRACTS §4 by day: a median above 3x the baseline in both measurements still stops the campaign', async () => {
  const file = tmpState();
  const server = http.createServer((_req, res) => { setTimeout(() => res.end('ok'), 400); }); // 400 ms: above 3 x 50 ms, far below stopMs
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const sim = new SimClient(Date.now, 10);
    const r = await runCampaign(newState(config), opts(), {client: sim, measure: () => measure(baseline, {requests: 1, gapMs: 0, timeoutMs: 5000, urlOverride: url}),
      sleep: realSleep, now: Date.now, isDay: () => true, stateFile: file, save: saveState, log: () => {}});
    assert.equal(r.exitCode, 3);
    const stopped = loadState(file)!.stoppedByGuard!;
    assert.equal(stopped.reason, 'slow');
    assert.ok(stopped.second!.urls.every(u => u.medianMs > u.limitMs && u.medianMs < 2000));
    assert.equal(sim.calls.length, 0, 'stopped before the first slot');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
  }
});

test('D-39 (c): errors in both measurements stop the campaign (non-2xx)', async () => {
  const file = tmpState();
  const server = http.createServer((_req, res) => { res.statusCode = 503; res.end('down'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const sim = new SimClient(Date.now, 10);
    const r = await runCampaign(newState(config), opts(), {client: sim, measure: () => measure(baseline, {requests: 2, gapMs: 0, timeoutMs: 5000, urlOverride: url}),
      sleep: realSleep, now: Date.now, isDay: () => false, stateFile: file, save: saveState, log: () => {}});
    assert.equal(r.exitCode, 3);
    assert.equal(loadState(file)!.stoppedByGuard!.reason, 'non-2xx');
    assert.equal(sim.calls.length, 0, 'stopped before the first slot');
    const cap = fs.readFileSync(file + '.capacity.jsonl', 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(cap.map(c => [c.phase, c.alarm]), [['check', true], ['recheck', true]]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
  }
});

test('Y0.1 / D-39 (b): latency above stopMs in both measurements stops a dry-run campaign, cancels its jobs, and refuses to restart', async () => {
  const srv = await localServer();
  const file = tmpState();
  const log: string[] = [];
  const stopBaseline = {...baseline, stopMs: 300}; // a low stop line keeps the test fast; the rule is the same at 2000 ms
  try {
    const sim = new SimClient(Date.now, 60_000); // jobs would run for a minute: only the guard can end them
    const probe = () => measure(stopBaseline, {requests: 1, gapMs: 0, timeoutMs: 5000, urlOverride: srv.url});
    const deps: Deps = {client: sim, measure: probe, sleep: realSleep, now: Date.now, isDay: () => false, stateFile: file, save: saveState,
    log: l => { log.push(l); if (l.includes('job=dry-2 started')) srv.ctl.delayMs = 400; /* above stopMs 300 */ }};

    const state = newState(config);
    const r = await runCampaign(state, opts(), deps);
    assert.equal(r.exitCode, 3);
    const saved = loadState(file)!;
    assert.ok(saved.stoppedByGuard, 'stoppedByGuard recorded');
    assert.equal(saved.stoppedByGuard!.reason, 'slow');
    assert.ok(saved.stoppedByGuard!.second!.slow.length > 0);
    assert.ok(saved.stoppedByGuard!.second!.urls.every(u => u.medianMs > u.limitMs));
    const creates = sim.calls.filter(c => c.op === 'create').map(c => c.id), cancels = sim.calls.filter(c => c.op === 'cancel').map(c => c.id);
    assert.deepEqual(creates, ['dry-1', 'dry-2']);
    assert.deepEqual(cancels.sort(), creates);
    assert.deepEqual(saved.stoppedByGuard!.cancelled.sort(), creates);
    assert.ok(Object.values(saved.entries).every(e => e.outcome === 'cancelled' && e.class === 'guard-stop'));
    assert.ok(log.some(l => l.includes('GUARD STOP')));

    // Restart refused without the flag: no job is created and nothing is measured.
    const hitsBefore = srv.ctl.hits;
    const sim2 = new SimClient(Date.now, 10);
    const refused = await runCampaign(loadState(file)!, opts(), {...deps, client: sim2, log: () => {}});
    assert.equal(refused.exitCode, 3);
    assert.equal(sim2.calls.length, 0);
    assert.equal(srv.ctl.hits, hitsBefore);

    // With --clear-guard-stop and a healthy server it continues at the next unfinished slot, never redoing slot 0.
    srv.ctl.delayMs = 0;
    const sim3 = new SimClient(Date.now, 5);
    const resumed = await runCampaign(loadState(file)!, opts({clearGuardStop: true}), {...deps, client: sim3, log: () => {}});
    assert.equal(resumed.exitCode, 4, "guard-stop slots do not count towards the bar");
    assert.equal(resumed.state.stoppedByGuard, undefined);
    assert.equal(resumed.state.guardStopHistory!.length, 1);
    assert.deepEqual(sim3.calls.filter(c => c.op === 'create').map(c => c.body.input.seed).sort(), [20261205 + 100, 20261205 + 101].sort());
    const sum = summarize(resumed.state);
    assert.deepEqual([sum.planned, sum.finished, sum.open], [4, 2, 0]);
  } finally {
    await srv.close();
  }
});

test('resume: a slot that already has a job id re-attaches and never starts a second job; failed and lost slots close with a class', async () => {
  const file = tmpState();
  let t = 0;
  const now = () => t;
  const jobs: Record<string, any> = {
    'job-a': {status: 'running', updated_at: 'x'}, // finishes after re-attach
    'job-b': {status: 'running', updated_at: 'y'}, // never changes: lost
  };
  const created: string[] = [], cancelled: string[] = [];
  const client = {
    async createJob(b: any) { const id = `new-${created.length}`; created.push(id); jobs[id] = {status: 'failed', result: {details: {errorClass: 'app-crash'}}}; return {id, b}; },
    async getJob(id: string) { if (id === 'job-a') jobs[id] = {status: 'passed'}; return jobs[id]; },
    async cancelJob(id: string) { cancelled.push(id); },
  };
  const c1: StateConfig = {...config, hours: 1, gapMinutes: 30};
  const state = newState(c1);
  assert.equal(state.plannedSlots, 1);
  state.entries['0:emulator-5556'] = {slot: 0, device: 'emulator-5556', role: 'user1', area: 'shop', goal: 'g', persona: 'default', seed: 1, jobId: 'job-a', startedAt: 'x'};
  state.entries['0:emulator-5558'] = {slot: 0, device: 'emulator-5558', role: 'host1', area: 'chat', goal: 'g', persona: 'default', seed: 2, jobId: 'job-b', startedAt: 'x'};
  const r = await runCampaign(state, opts({timing: {...timing, lostMs: 100}}), {client, measure: async () => (await import('../../scripts/w11/night-guard.ts')).evaluate(baseline, Object.fromEntries(baseline.urls.map(u => [u.url, [{ms: 1, code: 200}]]))),
    sleep: async ms => { t += ms + 60; }, now, log: () => {}, stateFile: file, save: saveState});
  assert.equal(r.exitCode, 4, '1 finished + 1 lost of 2 misses the bar');
  assert.deepEqual(created, [], 'no new job for a slot that has a job id');
  assert.equal(r.state.entries['0:emulator-5556']!.outcome, 'finished');
  assert.equal(r.state.entries['0:emulator-5558']!.outcome, 'lost');
  assert.deepEqual(cancelled, ['job-b']);
  assert.equal(loadState(file)!.entries['0:emulator-5558']!.class, 'lost');
});

test('a failed job closes its slot with the class from the result and the campaign goes on', async () => {
  const file = tmpState();
  const client = {
    n: 0,
    async createJob() { return {id: 'j' + this.n++}; },
    async getJob(id: string) { return id === 'j0' ? {status: 'blocked', result: {details: {errorClass: 'device-offline'}}} : {status: 'passed'}; },
    async cancelJob() {},
  };
  const state = newState({...config, hours: 2, gapMinutes: 30}); // 2 slots
  const r = await runCampaign(state, opts(), {client, measure: async () => (await import('../../scripts/w11/night-guard.ts')).evaluate(baseline, Object.fromEntries(baseline.urls.map(u => [u.url, [{ms: 1, code: 200}]]))),
    sleep: async () => {}, now: Date.now, isDay: () => false, log: () => {}, stateFile: file, save: saveState});
  assert.equal(r.exitCode, 0);
  const s = summarize(r.state);
  assert.deepEqual([s.planned, s.finished, s.closedWithClass, s.open, s.barMet], [4, 3, 1, 0, true]);
  assert.equal(s.byClass['blocked:device-offline'], 1);
});

test('a night of only lost slots misses the bar and exits 4; interrupted jobs close as class interrupted', async () => {
  const file = tmpState();
  const client = {async createJob() { return {id: 'x' + Math.random()}; }, async getJob() { return {status: 'running', updated_at: 'same'}; }, async cancelJob() {}};
  const ok = async () => (await import('../../scripts/w11/night-guard.ts')).evaluate(baseline, Object.fromEntries(baseline.urls.map(u => [u.url, [{ms: 1, code: 200}]])));
  let t = 0;
  const r = await runCampaign(newState(config), opts({timing: {...timing, lostMs: 100}}), {client, measure: ok, sleep: async ms => { t += ms + 60; }, now: () => t, log: () => {}, stateFile: file, save: saveState});
  assert.equal(r.exitCode, 4);
  assert.ok(Object.values(r.state.entries).every(e => e.outcome === 'lost'));
  const c2 = {...client, async getJob() { return {status: 'interrupted'}; }};
  const r2 = await runCampaign(newState(config), opts(), {client: c2, measure: ok, sleep: async () => {}, now: Date.now, isDay: () => false, log: () => {}, stateFile: file, save: saveState});
  assert.equal(r2.exitCode, 4);
  assert.ok(Object.values(r2.state.entries).every(e => e.outcome === 'interrupted' && e.class === 'interrupted'));
});
