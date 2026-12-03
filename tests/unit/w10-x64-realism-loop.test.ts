/**
 * W10 X6.4 — realism cases inside the explore loop (`explore-realism.ts` wired into `explore-core.ts`).
 *
 * - `off` changes nothing: byte-for-byte traces against the pre-X6.4 code (golden from commit 60f787d), on the fake
 *   driver and on the gym, for `m9-baseline` (which ignores any realism config) and for `w10` with realism off.
 * - Determinism: the same seed gives the same case schedule and the same run.
 * - Safety: the catalogue gate's refusals hold inside the loop (non-synthetic lane, class C on a physical phone, no
 *   OS press on a physical phone even when OS controls are handed in, fail-closed without a device context).
 * - A planted realism-only defect is found with its case on and missed with it off, on 5 paired seeds, and the case
 *   causes no finding on the clean app.
 */
import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {flutterExplorerConfigSchema} from '../../packages/contracts/src/index.ts';
import type {RewardObservation, RewardSink} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {RealismScheduler, resolveRealismConfig, W10_REALISM_DEFAULT, withLifecycle} from '../../packages/worker/src/engines/flutter/explore-realism.ts';
import type {OsControl, RealismDevice} from '../../packages/worker/src/engines/flutter/realism/index.ts';
import {gymTraceRun, realismApp, traceRun} from '../fixtures/w10-x64-realism-app.ts';

const golden = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/w10-x64-trace-golden.json'), 'utf8')).traces as Record<string, string>;
const PHONE: RealismDevice = {physical: true, platform: 'android', lane: 'local'};
const EMULATOR: RealismDevice = {physical: false, platform: 'android', lane: 'local'};

// Every run in this file sees the same frozen wall clock, so traces compare byte for byte.
test.beforeEach(() => mock.timers.enable({apis: ['Date'], now: 1_800_000_000_000}));
test.afterEach(() => mock.timers.reset());

const lifecycleDriver = (app: FakeApp = realismApp) => new FakeExploreDriver(app, 'fake-x64', {lifecycle: true});
const realismCfg = (cases: 'off' | 'all' | string[], rate = 1, extra: Record<string, unknown> = {}) => ({realism: {cases, rate, ...extra}});
const cleanApp: FakeApp = {...realismApp, screens: {...realismApp.screens, '/me/edit': {...realismApp.screens['/me/edit'], clearOnResume: false}}};

function recordingSink() {
  const events: RewardObservation[] = [];
  const sink: RewardSink = {observe: (e) => { events.push(e); return 0; }, total: () => 0};
  return {events, sink};
}

// ---------------------------------------------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------------------------------------------

test('X6.4 config: explorer.realism parses; m9-baseline never runs realism; w10 is off unless configured', () => {
  const parsed = flutterExplorerConfigSchema.parse({realism: {cases: ['RC01', 'RC24']}});
  assert.deepEqual(parsed.realism, {cases: ['RC01', 'RC24'], rate: 0.15, maxFirings: 12});
  assert.equal(flutterExplorerConfigSchema.parse({}).realism, undefined);
  assert.throws(() => flutterExplorerConfigSchema.parse({realism: {cases: ['home-press']}}));
  assert.throws(() => flutterExplorerConfigSchema.parse({realism: {cases: 'all', rate: 2}}));

  assert.equal(resolveRealismConfig('m9-baseline', {cases: 'all', rate: 1, maxFirings: 12}, 1), undefined, 'the frozen arm ignores the config');
  assert.equal(resolveRealismConfig('w10', undefined, 1), undefined, 'w10 default is off');
  assert.equal(W10_REALISM_DEFAULT.cases, 'off');
  assert.equal(resolveRealismConfig('w10', {cases: 'off', rate: 1, maxFirings: 12}, 1), undefined);
  assert.equal(resolveRealismConfig('w10', {cases: 'all', rate: 0, maxFirings: 12}, 1), undefined, 'rate 0 is off');
  const all = resolveRealismConfig('w10', {cases: 'all', rate: 0.5, maxFirings: 12}, 99)!;
  assert.equal(all.caseIds.length, 28);
  assert.equal(all.seed, 99, 'seed defaults to the run seed');
  const some = resolveRealismConfig('w10', {cases: ['RC24', 'RC01', 'RC99'], rate: 1, seed: 5, maxFirings: 3}, 99)!;
  assert.deepEqual({ids: some.caseIds, unknown: some.unknown, seed: some.seed}, {ids: ['RC01', 'RC24'], unknown: ['RC99'], seed: 5});
});

// ---------------------------------------------------------------------------------------------------------------
// Off changes nothing (byte for byte against the pre-X6.4 code)
// ---------------------------------------------------------------------------------------------------------------

test('X6.4 off: m9-baseline traces are byte-for-byte the pre-X6.4 traces, with or without a realism config', async () => {
  assert.equal((await traceRun({profile: 'm9-baseline'})).json, golden['fake/m9-baseline']);
  // A realism config, a device context and a lifecycle-capable driver are all ignored by the frozen arm.
  const r = await traceRun({profile: 'm9-baseline', cfg: realismCfg('all', 1), driver: lifecycleDriver(), extra: {realism: {device: PHONE}}});
  assert.equal(r.json, golden['fake/m9-baseline']);
  assert.equal(r.session.realism.scheduler, undefined);
  assert.equal(r.session.realismSummary().reason, 'm9-baseline: realism off');
  assert.deepEqual(r.driver.lifecycleEvents, []);

  assert.equal((await gymTraceRun({profile: 'm9-baseline', shapeName: 'small-form', maxSteps: 40})).json, golden['gym-small-form/m9-baseline']);
  assert.equal((await gymTraceRun({profile: 'm9-baseline', shapeName: 'wide-tab', maxSteps: 40, cfg: realismCfg('all', 1)})).json, golden['gym-wide-tab/m9-baseline']);
});

test('X6.4 off: w10 with realism absent or `off` is byte-for-byte the pre-X6.4 w10 trace', async () => {
  assert.equal((await traceRun({profile: 'w10'})).json, golden['fake/w10']);
  assert.equal((await traceRun({profile: 'w10', cfg: realismCfg('off'), driver: lifecycleDriver(), extra: {realism: {device: PHONE}}})).json, golden['fake/w10']);
  assert.equal((await gymTraceRun({profile: 'w10', shapeName: 'wide-tab', maxSteps: 40, cfg: realismCfg('off')})).json, golden['gym-wide-tab/w10']);
});

// ---------------------------------------------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------------------------------------------

test('X6.4 determinism: same seed, same case schedule and same run; another seed, another schedule (fake driver)', async () => {
  const run = (seed: number) => traceRun({profile: 'w10', cfg: realismCfg('all', 0.5, {seed}), driver: lifecycleDriver(), extra: {realism: {device: PHONE}}});
  const a = await run(11), b = await run(11), c = await run(12);
  const schedule = (r: Awaited<ReturnType<typeof run>>) => r.session.realismSummary().firings.map((f) => `${f.decision}:${f.caseId}@${f.route}=${f.status}`);
  assert.ok(schedule(a).length >= 3, schedule(a).join(', '));
  assert.deepEqual(schedule(a), schedule(b));
  assert.equal(a.json, b.json, 'the whole run repeats byte for byte');
  assert.deepEqual(a.driver.lifecycleEvents, b.driver.lifecycleEvents);
  assert.notDeepEqual(schedule(a), schedule(c));
  // Realism steps stay out of the trace and the step budget.
  assert.equal(a.session.trace.length, 30);
});

test('X6.4 determinism on the gym: the simulator gets an implicit gym context and repeats its schedule', async () => {
  const run = () => gymTraceRun({profile: 'w10', shapeName: 'small-form', maxSteps: 40, cfg: realismCfg('all', 0.4, {seed: 3})});
  const a = await run(), b = await run();
  const sa = a.session.realismSummary(), sb = b.session.realismSummary();
  assert.equal(sa.enabled, true);
  assert.deepEqual(sa.device, {physical: false, platform: 'gym', lane: 'gym'});
  assert.ok(sa.firings.length > 0, 'cases fired on the gym');
  assert.deepEqual(sa.firings, sb.firings);
  assert.equal(a.json, b.json);
  assert.equal(sa.lifecycleMode, 'in-app-signal', 'no OS controls handed in: abstract background compiles to the in-app signal');
  assert.ok(sa.firings.every((f) => !f.calls.os), 'no OS-level call');
});

// ---------------------------------------------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------------------------------------------

function spyOs(): OsControl & {calls: string[]} {
  const calls: string[] = [];
  return {
    calls,
    pressHome: async () => { calls.push('home'); return true; },
    appSwitch: async () => { calls.push('app-switch'); return true; },
    bringToFront: async () => { calls.push('front'); return true; },
    rotate: async (o) => { calls.push(`rotate:${o}`); return true; },
  };
}

test('X6.4 safety: on a physical phone no case presses Home or app-switch, even with OS controls handed in (OD-12)', async () => {
  const os = spyOs();
  const r = await traceRun({profile: 'w10', cfg: realismCfg('all', 1, {seed: 4, maxFirings: 40}), driver: lifecycleDriver(),
    extra: {realism: {device: PHONE, env: {os}}}});
  const sum = r.session.realismSummary();
  assert.equal(sum.lifecycleMode, 'in-app-signal');
  assert.deepEqual(os.calls, [], 'no OS-level call reached the phone');
  assert.ok(sum.firings.length >= 3, sum.firings.map((f) => f.caseId).join(','));
  assert.ok(sum.firings.every((f) => !f.calls.os));
  // Class C (rotation, the OS part of case 4) and the blocked case are refused with their reason, never fired.
  const refused = new Map(sum.refused.map((x) => [x.id, x.reason]));
  assert.match(refused.get('RC04') ?? '', /class C/);
  assert.match(refused.get('RC27') ?? '', /^blocked/);
  assert.ok(!sum.allowed.includes('RC04') && !sum.firings.some((f) => f.caseId === 'RC04' || f.caseId === 'RC27'));
  // Backgrounding went through the in-app lifecycle signal.
  assert.ok(r.driver.lifecycleEvents.includes('pause') && r.driver.lifecycleEvents.includes('resume'));
});

test('X6.4 safety: an emulator that hands in OS controls gets real presses; the gate is per device', async () => {
  const os = spyOs();
  const r = await traceRun({profile: 'w10', cfg: realismCfg(['RC01'], 1, {seed: 4}), driver: lifecycleDriver(), extra: {realism: {device: EMULATOR, env: {os}}}});
  const sum = r.session.realismSummary();
  assert.equal(sum.lifecycleMode, 'os-press');
  const ran = sum.firings.filter((f) => f.caseId === 'RC01' && f.steps > 0).length;
  assert.ok(ran >= 1);
  assert.deepEqual(os.calls, Array.from({length: ran}, () => ['home', 'front']).flat(), 'each background is a Home press, then back to the front');
  assert.deepEqual(r.driver.lifecycleEvents, [], 'no in-app signal needed on the emulator');
});

test('X6.4 safety: a non-synthetic lane refuses every case; the run is the realism-off run', async () => {
  const r = await traceRun({profile: 'w10', cfg: realismCfg('all', 1), driver: lifecycleDriver(), extra: {realism: {device: {...PHONE, lane: 'staging-live'}}}});
  const sum = r.session.realismSummary();
  assert.equal(sum.allowed.length, 0);
  assert.equal(sum.refused.length, 28);
  assert.ok(sum.refused.every((x) => /not synthetic/.test(x.reason)));
  assert.equal(sum.firings.length, 0);
  assert.deepEqual(r.driver.lifecycleEvents, []);
  // Same trace as w10 with realism off, apart from nothing: compare against the golden.
  assert.equal(r.json, golden['fake/w10']);
});

test('X6.4 safety: without a device context the scheduler does not start (fail-closed)', async () => {
  const r = await traceRun({profile: 'w10', cfg: realismCfg('all', 1), driver: lifecycleDriver()});
  assert.equal(r.session.realism.scheduler, undefined);
  assert.match(r.session.realismSummary().reason ?? '', /fail-closed/);
  assert.equal(r.json, golden['fake/w10']);
});

test('X6.4 safety: a case whose capability is missing is skipped, not improvised (no lifecycle signal on the driver)', async () => {
  const driver = new FakeExploreDriver(realismApp, 'fake-x64');
  const r = await traceRun({profile: 'w10', cfg: realismCfg(['RC01'], 1), driver, extra: {realism: {device: PHONE}}});
  const sum = r.session.realismSummary();
  assert.ok(sum.firings.length > 0);
  assert.ok(sum.firings.every((f) => f.status === 'skipped' && /lifecycle/.test(f.details.join(' '))), JSON.stringify(sum.firings));
  assert.equal(r.session.stepAssertions.filter((a) => a.probe.defectClass === 'realism').length, 0);
});

test('X6.4 safety: the scheduler itself applies the gate (unit) and caps firings', () => {
  const cfg = resolveRealismConfig('w10', {cases: 'all', rate: 1, seed: 1, maxFirings: 2}, 1)!;
  const s = new RealismScheduler(cfg, PHONE, {osControl: true});
  assert.equal(s.lifecycleMode, 'in-app-signal', 'osControl is ignored on a physical device');
  assert.ok(!s.allowed.some((c) => c.usesClasses.includes('C')));
  const emu = new RealismScheduler(cfg, EMULATOR, {osControl: true});
  assert.equal(emu.lifecycleMode, 'os-press');
  assert.ok(emu.allowed.some((c) => c.id === 'RC04'));
  // withLifecycle adds a hook only when the driver has none.
  const plain = new FakeExploreDriver(realismApp);
  const hook = async () => true;
  assert.equal(withLifecycle(plain, hook).lifecycle, hook);
  const own = lifecycleDriver();
  assert.equal(withLifecycle(own, hook), own);
});

// ---------------------------------------------------------------------------------------------------------------
// Planted realism-only defect: found with the case on, missed with it off (5 paired seeds), clean app stays clean
// ---------------------------------------------------------------------------------------------------------------

test('X6.4 plant: the realism-only defect on /me/edit is found with RC01 on and missed with it off, 5 paired seeds', async () => {
  const finding = (r: Awaited<ReturnType<typeof traceRun>>) => r.session.stepAssertions.filter((a) => a.probe.location === '/me/edit');
  const results: {seed: number; on: boolean; off: boolean; clean: boolean}[] = [];
  for (const seed of [1, 2, 3, 4, 5]) {
    const {events, sink} = recordingSink();
    const on = await traceRun({profile: 'w10', seed, cfg: realismCfg(['RC01'], 1), driver: lifecycleDriver(), plugins: {reward: sink}, extra: {realism: {device: PHONE}}});
    const off = await traceRun({profile: 'w10', seed, cfg: realismCfg('off'), driver: lifecycleDriver(), extra: {realism: {device: PHONE}}});
    const clean = await traceRun({profile: 'w10', seed, cfg: realismCfg(['RC01'], 1), driver: lifecycleDriver(cleanApp), extra: {realism: {device: PHONE}}});
    const onHit = finding(on).some((a) => a.signature === 'realism/RC01@/me/edit' && a.probe.defectClass === 'realism' && a.status === 'failed');
    results.push({seed, on: onHit, off: finding(off).length > 0, clean: clean.session.stepAssertions.some((a) => a.probe.defectClass === 'realism')});
    // The firing is recorded through the seams: a check-sourced candidate finding in the reward ledger, and the log.
    assert.ok(events.some((e) => e.kind === 'candidate-finding-e0' && e.source === 'check' && e.key === 'realism|RC01|/me/edit' && e.route === '/me/edit'));
    assert.ok(on.session.realismSummary().firings.some((f) => f.caseId === 'RC01' && f.route === '/me/edit' && f.status === 'failed'));
    assert.ok(clean.session.realismSummary().firings.some((f) => f.caseId === 'RC01' && f.route === '/me/edit' && f.status === 'passed'));
    // The off arm still explored the screen (typed into the form), it just never backgrounded the app.
    assert.ok(off.session.trace.some((t) => t.fromRoute === '/me/edit' && t.action.kind === 'type'));
    assert.deepEqual(off.driver.lifecycleEvents, []);
  }
  assert.deepEqual(results.filter((r) => !(r.on && !r.off && !r.clean)), [], JSON.stringify(results));
});
