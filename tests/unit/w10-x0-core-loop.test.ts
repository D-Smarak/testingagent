import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {CheckRegistry, MemoryWorldGraph, resolveExplorerProfile, resolvePlugins, ruleOrderRanker, type ExploreCheck, type HumanModel, type RewardObservation, type RewardSink} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';

/** A tiny scripted shop: 5 screens, one crash button, one text field. */
const shop: FakeApp = {
  start: '/home',
  screens: {
    '/home': {controls: [{label: 'Shop'}, {label: 'Cart', to: '/cart'}, {label: 'Profile', to: '/profile'}], text: ['Welcome']},
    '/shop': {controls: []},
    '/cart': {controls: [{label: 'Checkout', to: '/checkout'}, {label: 'Coupon', kind: 'textField'}]},
    '/checkout': {controls: [{label: 'Pay later', to: '/done'}, {label: 'Broken offer', crash: true}], routeHasExtra: true},
    '/profile': {controls: [{label: 'Settings'}], errorScreen: true},
    '/done': {controls: [{label: 'Home', to: '/home'}]},
  },
};
// '/home' → "Shop" is a dead control (no `to`): the loop must still move on.

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x0-core-'));
test.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));

const baseInput = () => mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64), strategy: 'rule', authenticate: false});
const baseCfg = () => flutterExplorerConfigSchema.parse({enabled: true, maxSteps: 25, maxMinutes: 2});

function options(driver: FakeExploreDriver, over: Partial<ExploreCoreOptions> = {}): ExploreCoreOptions {
  const input = baseInput();
  const cfg = baseCfg();
  const profile = over.profile ?? 'm9-baseline';
  return {
    job: {id: 'w10-x0-core-loop', input: {}, project: {config: {}}},
    input, cfg, ctx: {}, profile,
    plugins: over.plugins ?? resolvePlugins(profile, driver),
    dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')),
    deviceProfile: 'fake-400x800dp', screen: driver.screen,
    runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: 25, maxMinutes: 2,
    goals: [], creds: {}, initialDisplayMode: '1x-light',
    ...over,
  };
}

test('X0.3: the core loop runs end-to-end against the fake driver and produces step records', async () => {
  const driver = new FakeExploreDriver(shop, 'fake-1', {screenshots: true});
  const s = createExploreSession(options(driver));
  const loop = await runExploreLoop(s);

  assert.equal(loop.exploreStartStep, 0);
  assert.equal(s.trace.length, 25, 'the rule arm spends exactly its step budget');
  for (const [i, rec] of s.trace.entries()) {
    assert.equal(rec.step, i + 1);
    assert.equal(rec.source, 'rule');
    assert.ok(rec.fromRoute.startsWith('/') && rec.toRoute.startsWith('/'));
    assert.ok(rec.fromState.startsWith(rec.fromRoute + '#'), rec.fromState);
    if (i > 0) assert.equal(rec.fromState, s.trace[i - 1].toState, 'each step starts where the previous one ended');
  }
  const reached = new Set(s.trace.flatMap(r => [r.fromRoute, r.toRoute]));
  for (const route of ['/home', '/cart', '/checkout', '/profile', '/done']) assert.ok(reached.has(route), `reached ${route}: ${[...reached]}`);
  assert.equal(driver.acted.length, 25, 'every step went through the driver');

  // Driver-reported crash → app-crash assertion + trace defect; ErrorWidget → health snapshot; extra-argument route recorded.
  assert.ok(s.trace.some(r => r.defects?.includes('app-crash')));
  assert.ok(s.stepAssertions.some(a => a.probe.defectClass === 'app-crash' && a.probe.location === '/checkout'));
  assert.ok(s.uiHealthSnapshots.some(h => h.route === '/profile' && h.health.errorScreen === true));
  assert.ok(s.routesWithArgs.has('/checkout'));
  assert.ok(s.trace.some(r => r.action.kind === 'type' && r.fromRoute === '/cart'), 'the text field was typed into');

  // Screenshots come from the generic driver path and pair with the route they show.
  assert.ok(s.shots.length >= 5);
  for (const shot of s.capturedScreens) assert.ok(reached.has(shot.route), shot.route);
  assert.ok(fs.existsSync(s.shots[0].path));
  // m9-baseline: no reward, no check findings, world graph is in memory only.
  assert.deepEqual({reward: s.w10.rewardTotal, checks: s.w10.checkFindings}, {reward: 0, checks: 0});
});

test('X0.3: m9-baseline is deterministic and ignores plug-ins; the same seed reproduces the same trace', async () => {
  const run = async (plugins?: ReturnType<typeof resolvePlugins>) => {
    const driver = new FakeExploreDriver(shop);
    const s = createExploreSession(options(driver, plugins ? {plugins} : {}));
    await runExploreLoop(s);
    return s.trace.map(r => `${r.fromState}>${r.action.kind}:${'label' in r.action ? r.action.label : ''}>${r.toState}`);
  };
  const a = await run();
  const b = await run();
  assert.deepEqual(a, b);
  // A reversing ranker, a jittering human model and a paying reward sink are all dropped by `m9-baseline`.
  const driver = new FakeExploreDriver(shop);
  const jitter: HumanModel = {mode: 'human', tapPoint: (_b, c) => [c[0] + 7, c[1] + 7], swipePath: (f, t) => [[...f, 0], [...t, 300]], thinkMs: () => 0, typingPlan: t => ({chars: [...t], delaysMs: []})};
  const ignored = resolvePlugins('m9-baseline', driver, {ranker: {...ruleOrderRanker, rankActions: (_c, xs) => [...xs].reverse()}, human: jitter});
  assert.equal(ignored.ranker, ruleOrderRanker);
  assert.deepEqual(await run(ignored), a);
});

test('X0.3: the w10 profile routes observations to the world graph, reward sink, checks, ranker and human model', async () => {
  const driver = new FakeExploreDriver(shop);
  const events: RewardObservation[] = [];
  const reward: RewardSink = {observe: e => { events.push(e); return e.kind === 'new-cell' ? 1 : 0; }, total: () => events.filter(e => e.kind === 'new-cell').length};
  const world = new MemoryWorldGraph({project: 'fixture', platform: 'fake', buildFamily: 't'});
  const errorScreenCheck: ExploreCheck = {
    family: 'error-screen',
    onObservation: (obs, step) => obs.uiHealth?.errorScreen ? [{family: 'error-screen', signature: `error-screen:${obs.route}`, severity: 'high', message: `Error screen on ${obs.route}`, route: obs.route, step}] : [],
  };
  const taps: [number, number][] = [];
  const human: HumanModel = {mode: 'human', tapPoint: (_box, c) => { const p: [number, number] = [c[0] + 3, c[1]]; taps.push(p); return p; },
    swipePath: (f, t) => [[...f, 0], [...t, 300]], thinkMs: () => 0, typingPlan: t => ({chars: [...t], delaysMs: []})};
  const plugins = resolvePlugins('w10', driver, {world, reward, checks: new CheckRegistry().register(errorScreenCheck), human});
  const s = createExploreSession(options(driver, {profile: 'w10', plugins}));
  await runExploreLoop(s);

  assert.ok(s.w10.newCells >= 5 && s.w10.rewardTotal === s.w10.newCells, JSON.stringify(s.w10));
  assert.ok(events.some(e => e.kind === 'new-route-run' && e.source === 'semantics'));
  assert.ok(events.some(e => e.kind === 'no-change'), 'the dead "Shop" control earns a no-change event');
  assert.ok(world.frontier().length >= 0 && world.recipeTo('x') === undefined);
  assert.ok(s.stepAssertions.some(a => a.probe.defectClass === 'error-screen' && a.probe.location === '/profile' && a.severity === 'P1'));
  assert.ok(taps.length > 0, 'taps went through the human model');
  // The trace keeps the intended (rule) centre; the driver received the human point.
  const tapped = s.trace.map((r, i) => ({rec: r, acted: driver.acted[i]})).filter(x => 'center' in x.rec.action);
  assert.ok(tapped.length > 0);
  for (const {rec, acted} of tapped) {
    const c = (rec.action as {center: [number, number]}).center;
    assert.deepEqual(acted.center, [c[0] + 3, c[1]]);
  }
});

test('X0.3: in m9-baseline the driver receives the exact control centre', async () => {
  const driver = new FakeExploreDriver(shop);
  const s = createExploreSession(options(driver));
  await runExploreLoop(s);
  const tapped = s.trace.map((r, i) => ({rec: r, acted: driver.acted[i]})).filter(x => 'center' in x.rec.action);
  assert.ok(tapped.length > 10);
  for (const {rec, acted} of tapped) assert.deepEqual(acted.center, (rec.action as {center: [number, number]}).center);
});

test('X0.1: the explorer profile defaults to m9-baseline; job input overrides the target config', () => {
  assert.equal(resolveExplorerProfile(), 'm9-baseline');
  assert.equal(resolveExplorerProfile(baseInput(), baseCfg()), 'm9-baseline');
  assert.equal(resolveExplorerProfile(baseInput(), flutterExplorerConfigSchema.parse({profile: 'w10'})), 'w10');
  assert.equal(resolveExplorerProfile(mobileExploreInputSchema.parse({...baseInput(), explorerProfile: 'm9-baseline'}), flutterExplorerConfigSchema.parse({profile: 'w10'})), 'm9-baseline');
  assert.equal(mobileExploreInputSchema.safeParse({...baseInput(), explorerProfile: 'turbo'}).success, false);
});
