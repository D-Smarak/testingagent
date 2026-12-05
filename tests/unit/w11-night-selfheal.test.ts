import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runCampaign, type Deps, type Options, type Timing} from '../../scripts/w11/night-campaign.ts';
import {DEVICE_FRESH_MS, deviceConnected} from '../../scripts/w11/night-client.ts';
import {evaluate, parseBaseline} from '../../scripts/w11/night-guard.ts';
import {assignSlot} from '../../scripts/w11/night-rotation.ts';
import {classify, newState, recoveryCounts, retryable, RETRY_CLASSES, summarize, type StateConfig} from '../../scripts/w11/night-state.ts';

const MIN = 60_000;
const baseline = parseBaseline(JSON.parse(fs.readFileSync('infra/fleet/contabo/staging-baseline.json', 'utf8')));
const healthy = async () => evaluate(baseline, Object.fromEntries(baseline.urls.map(u => [u.url, [{ms: 1, code: 200}]])));
// 1 slot of 30 min (hours 0.5, no gap), two devices.
const config: StateConfig = {hours: 0.5, devices: ['emulator-5554', 'emulator-5556'], roles: ['user1', 'host1'], areas: ['shop', 'chat'],
  buildJobId: '11111111-2222-3333-4444-555555555555', buildSha256: 'b'.repeat(64), slotMinutes: 30, gapMinutes: 0, hold: 0, project: 'nepolive'};
const timing: Timing = {slotMs: 30 * MIN, gapMs: 0, pollMs: 15_000, guardIntervalMs: 15 * MIN, guardRetryMs: MIN, lostMs: 40 * MIN};
const opts = (o: Partial<Options> = {}): Options => ({areas: config.areas.map(id => ({id, goal: 'Explore ' + id})), timing,
  projectId: 'p1', packageName: 'com.nepolive.nepo_live.dev', targetId: 'nepolive-android-stg', environment: 'staging-live', ...o});
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'w11-heal-')), 'state.json');

/** Scripted coordinator on a fake clock: each created job runs for `script[device][n].ms`, then ends with that status/result. */
type Script = {ms: number; status: string; result?: any}[];
function scripted(clock: {t: number}, scripts: Record<string, Script>) {
  const jobs = new Map<string, {end: number; s: Script[number]}>();
  const created: {id: string; device: string; body: any}[] = [];
  const counts: Record<string, number> = {};
  return {
    created,
    async createJob(body: any) {
      const n = counts[body.deviceId] = (counts[body.deviceId] ?? 0) + 1;
      const s = scripts[body.deviceId]?.[n - 1] ?? {ms: MIN, status: 'passed'};
      const id = `${body.deviceId}-job${n}`;
      jobs.set(id, {end: clock.t + s.ms, s});
      created.push({id, device: body.deviceId, body});
      return {id};
    },
    async getJob(id: string) {
      const j = jobs.get(id)!;
      return clock.t >= j.end ? {status: j.s.status, result: j.s.result, updated_at: 'end'} : {status: 'running', updated_at: 'run'};
    },
    async cancelJob() {},
  };
}
function deps(clock: {t: number}, client: any, extra: Partial<Deps> = {}) {
  const log: string[] = [];
  // The fake clock advances on every sleep except the guard loop's 15-minute wait, which only ends when the campaign does
  // (it runs concurrently and would otherwise move the shared clock).
  const sleep: Deps['sleep'] = async (ms, signal) => {
    if (ms === timing.guardIntervalMs) return new Promise<void>(res => signal?.aborted ? res() : signal?.addEventListener('abort', () => res(), {once: true}));
    clock.t += ms;
  };
  const d: Deps = {client, measure: healthy, sleep, now: () => clock.t, log: l => log.push(l),
    stateFile: tmpState(), save: () => {}, capacity: () => {}, ...extra};
  return {d, log};
}

test('retry: an infrastructure end with >= 12 min left gets ONE replacement job with maxMinutes cut; the cell keeps the final outcome', async () => {
  const clock = {t: 0};
  const client = scripted(clock, {
    'emulator-5554': [{ms: 5 * MIN, status: 'blocked', result: {details: {errorClass: 'device-offline'}}}, {ms: 10 * MIN, status: 'passed'}],
    'emulator-5556': [{ms: 4 * MIN, status: 'interrupted'}, {ms: 2 * MIN, status: 'blocked', result: {details: {reason: 'build-missing'}}}, {ms: MIN, status: 'passed'}],
  });
  const {d, log} = deps(clock, client);
  const r = await runCampaign(newState(config), opts(), d);
  const a = r.state.entries['0:emulator-5554']!, b = r.state.entries['0:emulator-5556']!;
  assert.deepEqual(client.created.map(c => c.id).sort(), ['emulator-5554-job1', 'emulator-5554-job2', 'emulator-5556-job1', 'emulator-5556-job2']);
  // First job: full slot. Retry: the remaining whole minutes (30 - ~5 = 24).
  const retryBody = client.created.find(c => c.id === 'emulator-5554-job2')!.body;
  assert.equal(client.created.find(c => c.id === 'emulator-5554-job1')!.body.input.maxMinutes, 30);
  assert.ok(retryBody.input.maxMinutes >= 24 && retryBody.input.maxMinutes <= 25, String(retryBody.input.maxMinutes));
  assert.equal(retryBody.input.clearState, false);
  assert.deepEqual([a.outcome, a.jobId, a.retries!.length, a.retries![0]!.jobId, a.retries![0]!.class], ['finished', 'emulator-5554-job2', 1, 'emulator-5554-job1', 'device-offline']);
  // Never more than one retry per device per slot: the second infrastructure end stays the final outcome.
  assert.deepEqual([b.outcome, b.class, b.retries!.length, b.retries![0]!.outcome], ['blocked', 'build-missing', 1, 'interrupted']);
  const recs = r.state.recoveries!.filter(x => x.kind === 'retry');
  assert.equal(recs.length, 2);
  assert.equal(recs.find(x => x.device === 'emulator-5554')!.result, 'finished');
  assert.equal(recs.find(x => x.device === 'emulator-5556')!.result, 'blocked:build-missing');
  assert.ok(recs.every(x => x.slot === 0 && /retry-job=/.test(x.detail!)));
  // The 90 % bar counts the final outcome: one finished + one blocked with a named class.
  const s = summarize(r.state);
  assert.deepEqual([s.finished, s.closedWithClass, s.barMet], [1, 1, true]);
  assert.ok(log.some(l => l.includes('summary') && l.includes('"retry:finished":1')));
});

test('retry: not with less than 12 minutes left, not for a product failure, not for a cancelled job', async () => {
  const clock = {t: 0};
  const client = scripted(clock, {
    'emulator-5554': [{ms: 19 * MIN, status: 'blocked', result: {details: {errorClass: 'host-disk-low'}}}], // 11 min left
    'emulator-5556': [{ms: 2 * MIN, status: 'failed', result: {details: {reason: 'app-crash'}}}],
  });
  const {d, log} = deps(clock, client);
  const r = await runCampaign(newState(config), opts(), d);
  assert.equal(client.created.length, 2);
  assert.equal(r.state.recoveries, undefined);
  assert.ok(log.some(l => l.includes('not retried')));
  assert.equal(retryable({outcome: 'cancelled', class: 'cancelled'}), false);
  assert.equal(retryable({outcome: 'failed', class: 'failed-unclassified'}), false);
  assert.equal(retryable({outcome: 'lost', class: 'lost'}), true);
  for (const c of RETRY_CLASSES) assert.equal(retryable({outcome: 'blocked', class: c}), true, c);
});

test('device offline before a slot: waits up to 5 minutes; a device that comes back runs, one that does not closes blocked device-offline', async () => {
  const clock = {t: 0};
  const client = scripted(clock, {});
  const checks: Record<string, number> = {};
  const deviceOnline = async (device: string) => {
    checks[device] = (checks[device] ?? 0) + 1;
    if (device === 'emulator-5554') return checks[device]! > 3; // back on the 4th check (after 90 s)
    return false; // never back
  };
  const {d, log} = deps(clock, client, {deviceOnline});
  const r = await runCampaign(newState(config), opts(), d);
  assert.deepEqual(client.created.map(c => c.device), ['emulator-5554'], 'no job for the offline device');
  const off = r.state.entries['0:emulator-5556']!;
  assert.deepEqual([off.outcome, off.class, off.jobId], ['blocked', 'device-offline', undefined]);
  const recs = r.state.recoveries!.filter(x => x.kind === 'device-wait');
  assert.deepEqual(recs.map(x => [x.device, x.result]), [['emulator-5554', 'back'], ['emulator-5556', 'offline']]);
  assert.match(recs[1]!.detail!, /after 300s/);
  assert.ok(log.some(l => l.includes('not connected; waiting up to 300 s')));
  // An unknown answer (coordinator error) does not block the device.
  const clock2 = {t: 0};
  const client2 = scripted(clock2, {});
  const r2 = await runCampaign(newState(config), opts(), deps(clock2, client2, {deviceOnline: async () => { throw Error('coordinator down'); }}).d);
  assert.equal(client2.created.length, 2);
  assert.equal(r2.state.recoveries, undefined);
});

test('server load care: waits in 30 s steps while load1 > CPUs, up to 10 minutes, then goes on regardless', async () => {
  const clock = {t: 0};
  const client = scripted(clock, {});
  let n = 0;
  const {d} = deps(clock, client, {load: () => ({load1: ++n <= 3 ? 9.5 : 1.2, cpus: 4})});
  const r = await runCampaign(newState(config), opts(), d);
  const rec = r.state.recoveries!.find(x => x.kind === 'load-wait')!;
  assert.equal(rec.result, 'fell');
  assert.match(rec.detail!, /waited=90s/);
  assert.equal(client.created.length, 2);

  const clock2 = {t: 0};
  const client2 = scripted(clock2, {});
  const {d: d2} = deps(clock2, client2, {load: () => ({load1: 20, cpus: 4})});
  const r2 = await runCampaign(newState(config), opts(), d2);
  const rec2 = r2.state.recoveries!.find(x => x.kind === 'load-wait')!;
  assert.equal(rec2.result, 'still-high');
  assert.match(rec2.detail!, /waited=600s; going on regardless/);
  assert.equal(client2.created.length, 2, 'the slot still runs');
  assert.deepEqual(recoveryCounts(r2.state), {'load-wait:still-high': 1});
});

test('--hold 0: a device keeps its first account for the whole night', () => {
  const cfg = {devices: ['d1', 'd2'], roles: ['user1', 'host1', 'seller1'], areas: [{id: 'a', goal: 'g'}, {id: 'b', goal: 'g'}], hold: 0};
  for (let slot = 0; slot < 40; slot++) assert.deepEqual(assignSlot(cfg, slot).map(a => a.role), ['user1', 'host1'], String(slot));
  // Other values unchanged: hold 1 switches every slot.
  assert.notDeepEqual(assignSlot({...cfg, hold: 1}, 1).map(a => a.role), ['user1', 'host1']);
});

test('classification names the worker device-gone and lease-expiry markers; device freshness from the coordinator list', () => {
  assert.equal(classify({status: 'blocked', result: {details: {interrupted: true, recoverableDevice: true}}}).class, 'device-offline');
  assert.equal(classify({status: 'blocked', result: {details: {localLeaseExpired: true}}}).class, 'worker-lost');
  assert.equal(classify({status: 'blocked', result: {details: {errorClass: 'host-disk-low', recoverableDevice: true}}}).class, 'host-disk-low', 'an explicit class wins');
  const now = Date.parse('2026-12-05T02:00:00Z');
  const row = (status: string, ageMs: number) => ({id: 'emulator-5554', info: {status}, last_seen: new Date(now - ageMs).toISOString()});
  assert.equal(deviceConnected([row('connected', 20_000)], 'emulator-5554', now), true);
  assert.equal(deviceConnected([row('connected', DEVICE_FRESH_MS + 1)], 'emulator-5554', now), false, 'stale worker');
  assert.equal(deviceConnected([row('disconnected', 1000)], 'emulator-5554', now), false);
  assert.equal(deviceConnected([], 'emulator-5554', now), false);
});

test('a slot refused for infrastructure reasons still takes its slot time (the disk floor must not burn the night)', async () => {
  const clock = {t: 0};
  const disk = {ms: 15_000, status: 'blocked', result: {details: {errorClass: 'host-disk-low'}}};
  const client = scripted(clock, {'emulator-5554': [disk, disk, {ms: 10 * MIN, status: 'passed'}], 'emulator-5556': [disk, disk, {ms: 10 * MIN, status: 'passed'}]});
  const at: number[] = [];
  const create = client.createJob.bind(client);
  client.createJob = async (body: any) => { at.push(clock.t); return create(body); };
  const {d, log} = deps(clock, client);
  const r = await runCampaign(newState({...config, hours: 1}), opts(), d);
  assert.equal(client.created.length, 6);
  // Slot 0: first jobs and their retries, all refused within the first minutes. Slot 1 starts only after the 30 minutes.
  assert.ok(Math.max(...at.slice(0, 4)) < 5 * MIN, JSON.stringify(at));
  assert.ok(Math.min(...at.slice(4)) >= 30 * MIN, JSON.stringify(at));
  assert.ok(log.some(l => /slot=0 refused for infrastructure reasons/.test(l)), log.join('\n'));
  assert.ok(!log.some(l => /slot=1 refused/.test(l)));
  assert.deepEqual(['1:emulator-5554', '1:emulator-5556'].map(k => r.state.entries[k]!.outcome), ['finished', 'finished']);
});
