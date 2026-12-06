import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {mobileExploreInputSchema, mobileScenarioInputSchema, w10ArmOverrideSchema} from '../../packages/contracts/src/index.ts';
import {SimClient} from '../../scripts/w11/night-client.ts';
import {BARS, I6_ARMS, NOT_RUNNABLE, metricsOf, planExploreJobs, planScenarioJobs, refusal, runJobs, scoreExplore, scoreScenarios, summaryMarkdown,
  type ExploreBar, type Row, type ScenarioBar} from '../../scripts/x10/nepolive.ts';

/** D-43: W10 bars on NepoLive as coordinator jobs (scripts/x10/nepolive.ts). Pure planning and scoring; no coordinator. */

const root = path.resolve(import.meta.dirname, '../..');
const base = {projectId: '00000000-0000-4000-8000-0000000000aa', env: 'staging-live' as const, packageName: 'com.nepolive.nepo_live.dev', targetId: 'nepolive-android-stg',
  device: 'emulator-5556', role: 'user1', buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64), tag: 'w10-r2-test'};

test('D-43: the deleted fixture project and app are gone; every G10 device bar names a NepoLive route', () => {
  for (const p of ['targets/ta-bench-mobile', 'fixtures/ta-bench-mobile', 'fixtures/ta-bench-social']) assert.equal(fs.existsSync(path.join(root, p)), false, p);
  const bars = ['R1', 'R2', 'R3', 'R4', 'R5', 'A1', 'A3', 'I2', 'I3', 'I4', 'I5', 'I6', 'B1', 'M1', 'M2', 'M3', 'H2', 'H3', 'H4'];
  for (const b of bars) assert.ok(BARS[b] || NOT_RUNNABLE[b], b);
  const scorecard = fs.readFileSync(path.join(root, 'docs/fleet/W10_SCORECARD.md'), 'utf8');
  assert.ok(!/targets\/ta-bench-mobile|fixtures\/ta-bench-mobile\//.test(scorecard.split('## Before D-43')[0]), 'the live scorecard rows name no fixture path');
});

test('refusals: production, unknown lanes, the wrong lane for a bar, other packages, and non-test accounts on staging', () => {
  assert.match(refusal(BARS.R2, {env: 'production', packageName: base.packageName}) ?? '', /production is never used/);
  assert.match(refusal(BARS.R2, {env: 'local', packageName: base.packageName}) ?? '', /not a W10 NepoLive lane/);
  assert.match(refusal(BARS.H3, {env: 'staging-live', packageName: base.packageName}) ?? '', /H3 runs on qa-clone/);
  assert.match(refusal(BARS.M2, {env: 'qa-clone', packageName: base.packageName}) ?? '', /M2 runs on staging-live/);
  for (const pkg of ['com.nepolive.nepo_live', 'internal.testingagent.pilot']) assert.match(refusal(BARS.R2, {env: 'staging-live', packageName: pkg}) ?? '', /is not com\.nepolive/);
  assert.match(refusal(BARS.R2, {env: 'staging-live', packageName: base.packageName, role: 'userA'}) ?? '', /test-account role/);
  assert.equal(refusal(BARS.R2, {env: 'staging-live', packageName: base.packageName, role: 'user1'}), null);
  assert.equal(refusal(BARS.H3, {env: 'qa-clone', packageName: base.packageName, role: 'userA'}), null);
});

test('R2 plan: arms interleaved by seed, same device and build, staging keeps app data, every input passes the job schema', () => {
  const jobs = planExploreJobs(BARS.R2 as ExploreBar, base);
  assert.equal(jobs.length, 10);
  assert.deepEqual(jobs.slice(0, 4).map(j => j.key), ['m9-baseline#20261206', 'w10#20261206', 'm9-baseline#20261207', 'w10#20261207']);
  for (const j of jobs) {
    const b = j.body as any;
    assert.deepEqual([b.engine, b.deviceId, b.environment, b.packageName, b.input.buildSha256, b.input.maxMinutes, b.input.clearState, b.input.authRole, b.input.sweepAllRoutes],
      ['mobile-explore', 'emulator-5556', 'staging-live', 'com.nepolive.nepo_live.dev', 'a'.repeat(64), 10, false, 'user1', false]);
    assert.equal(mobileExploreInputSchema.safeParse(b.input).success, true);
  }
  assert.deepEqual(jobs.filter(j => j.arm === 'w10').map(j => (j.body as any).input.w10Arm), Array(5).fill({carryOver: false}), 'seeds are independent: no memory carry-over');
  const qa = planExploreJobs(BARS.I3 as ExploreBar, {...base, env: 'qa-clone', role: 'userA'});
  assert.ok(qa.every(j => (j.body as any).input.clearState === true), 'qa-clone: clean restores');
});

test('I2 and I6 arms are per-job overrides; the override schema is strict', () => {
  const i2 = planExploreJobs(BARS.I2 as ExploreBar, {...base, seeds: 1});
  assert.deepEqual(i2.map(j => (j.body as any).input.w10Arm.rankLevels), [[], ['L0'], ['L1'], ['L2'], ['L3'], ['L4']]);
  assert.deepEqual(I6_ARMS('t').map(a => [a.profile, a.w10Arm?.learning]), [['m9-baseline', false], ['m9-baseline', true], ['m9-baseline', 'tiered']]);
  assert.equal(w10ArmOverrideSchema.safeParse({learning: true, profile: 'w10'}).success, false, 'the profile is not an arm override');
  assert.equal(w10ArmOverrideSchema.safeParse({denyActionPattern: '.*'}).success, false, 'safety settings are not arm overrides');
  assert.equal(w10ArmOverrideSchema.safeParse({learnerStore: '../x'}).success, false);
});

test('scenario bars: M2 runs the five staging scenarios 3 times each, one AVD per role, clearState false', () => {
  const devs = ['emulator-5556', 'emulator-5558', 'emulator-5560'];
  const jobs = planScenarioJobs(BARS.M2 as ScenarioBar, {projectId: base.projectId, env: 'staging-live', packageName: base.packageName, targetId: base.targetId, devices: devs});
  assert.equal(jobs.length, 15);
  for (const j of jobs) {
    const b = j.body as any;
    assert.equal(b.engine, 'mobile-scenario');
    assert.equal(b.input.clearState, false);
    assert.equal(mobileScenarioInputSchema.safeParse(b.input).success, true);
    assert.deepEqual(b.input.devices.map((d: any) => d.deviceId), devs.slice(0, b.input.devices.length));
  }
  assert.throws(() => planScenarioJobs(BARS.M2 as ScenarioBar, {projectId: base.projectId, env: 'staging-live', packageName: base.packageName, targetId: base.targetId, devices: devs.slice(0, 2)}), /needs 3 devices/);
});

test('metrics are counts only; scoring reports the ratio of medians with its interval and the bar threshold', () => {
  const m = metricsOf({status: 'passed', result: {details: {uniqueRoutes: 12, uniqueAbstractStates: 40, actionsPerMinute: 27.5, uniqueApiOpsCount: 30, confirmedDefectsCount: 2, durationSeconds: 600, routes: ['/secret'], persona: 'x'}}});
  assert.deepEqual(m, {status: 'passed', metrics: {routes: 12, states: 40, actionsPerMinute: 27.5, apiOps: 30, candidateDefectsPerHour: 12}, minutes: 10});
  const rows: Row[] = [];
  for (let s = 0; s < 5; s++) {
    rows.push({key: `m9-baseline#${s}`, arm: 'm9-baseline', seed: s, status: 'passed', metrics: {routes: 4 + (s % 2)}});
    rows.push({key: `w10#${s}`, arm: 'w10', seed: s, status: 'passed', metrics: {routes: 13 + s}});
  }
  rows.push({key: 'w10#9', arm: 'w10', seed: 9, status: 'blocked', errorClass: 'device-offline'});
  const sc = scoreExplore(BARS.R2 as ExploreBar, rows);
  assert.equal(sc.slots.measured, 10);
  assert.deepEqual(sc.slots.excluded, ['w10#9: blocked (device-offline)']);
  const c = sc.comparisons[0];
  assert.equal(c.point, 15 / 4);
  assert.equal(c.meets, true);
  assert.ok(c.lo! <= c.point! && c.point! <= c.hi!);
  const md = summaryMarkdown(BARS.R2, sc, {lane: 'staging-live'});
  assert.match(md, /≥ 3: met/);
  assert.ok(!md.includes('/secret'));
  const sx = scoreScenarios(BARS.M2 as ScenarioBar, [{key: 'a#1', arm: 'a', seed: 1, status: 'passed'}, {key: 'a#2', arm: 'a', seed: 2, status: 'passed'}, {key: 'a#3', arm: 'a', seed: 3, status: 'failed'}]);
  assert.equal(sx.allPass, false);
});

test('runJobs: one job at a time, resumable; a row with a job id is re-attached and never queued twice', async () => {
  let t = 0;
  const client = new SimClient(() => t, 5);
  const jobs = planExploreJobs(BARS.R2 as ExploreBar, {...base, seeds: 2});
  const state = {rows: [] as Row[]};
  const opts = {save: () => {}, log: () => {}, pollMs: 1, sleep: async () => { t += 10; }, timeoutMs: () => 1_000, now: () => t};
  await runJobs(jobs.slice(0, 2), state, client, opts);
  await runJobs(jobs, state, client, opts);
  assert.equal(client.calls.filter(c => c.op === 'create').length, 4);
  assert.deepEqual(state.rows.map(r => r.status), ['passed', 'passed', 'passed', 'passed']);
});
