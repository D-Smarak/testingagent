import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {changeSignature, TuningRegistry, validateBounds} from '../../packages/contracts/src/tuning-registry.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins, type ExplorePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {ScreenGraph, type ExploreAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {BEHAVIOUR_ARMS} from '../../packages/worker/src/engines/flutter/explore-learn.ts';
import {actionKeyFor, LevelRanker} from '../../packages/worker/src/engines/flutter/explore-rank.ts';
import {BehaviourHumanModel, buildW10Plugins, buildW10PluginSet, frontierHop, W10_DEFAULT_LEVELS, W10_REJECTED_LEVELS} from '../../packages/worker/src/engines/flutter/explore-w10.ts';
import {fixedHumanModel} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {getArm} from '../../packages/worker/src/gym/arms.ts';
import {runGymSlot} from '../../packages/worker/src/gym/run.ts';
import {gymW10Plugins, registerW10Arms} from '../../packages/worker/src/gym/w10-arms.ts';
import {cachedShape} from '../../scripts/ta-bench/gym/shapes.ts';
import {featureAreas, runCampaign} from '../../scripts/ta-bench/w10-i2.ts';
import {BOUNDS_FILE, gate, propose} from '../../scripts/harness2/tuning-loop-v3.ts';

registerW10Arms();

const shop: FakeApp = {
  start: '/home',
  screens: {
    '/home': {controls: [{label: 'Shop'}, {label: 'Cart', to: '/cart'}, {label: 'Profile', to: '/profile'}], text: ['Welcome']},
    '/cart': {controls: [{label: 'Checkout', to: '/checkout'}, {label: 'Coupon', kind: 'textField'}]},
    '/checkout': {controls: [{label: 'Pay later', to: '/done'}]},
    // The planted error screen: the X4 technical-text family must report it.
    '/profile': {controls: [{label: 'Settings'}], errorScreen: true},
    '/done': {controls: [{label: 'Home', to: '/home'}]},
  },
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x7-'));
test.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));

function options(driver: FakeExploreDriver, profile: 'm9-baseline' | 'w10', plugins: ExplorePlugins): ExploreCoreOptions {
  return {
    job: {id: 'w10-x7', input: {}, project: {config: {}}},
    input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64), strategy: 'rule', authenticate: false}),
    cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps: 20, maxMinutes: 2}), ctx: {}, profile, plugins,
    dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')), deviceProfile: 'fake', screen: driver.screen,
    runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: 20, maxMinutes: 2, goals: [], creds: {}, initialDisplayMode: '1x-light',
  };
}

const traceOf = (s: {trace: {fromState: string; action: {kind: string}; toState: string}[]}) =>
  s.trace.map((r) => `${r.fromState}>${r.action.kind}:${'label' in r.action ? (r.action as {label: string}).label : ''}>${r.toState}`);

test('X7 w10 factory: the core loop pays the ledger on new screens, credits the ranker with the keys it ranks, and checks fire', async () => {
  const driver = new FakeExploreDriver(shop);
  const set = buildW10PluginSet({driverKind: 'fake', seed: 7, config: {levels: ['L1', 'L2', 'L3']}});
  const s = createExploreSession(options(driver, 'w10', resolvePlugins('w10', driver, set.plugins)));
  await runExploreLoop(s);

  assert.ok(s.w10.rewardTotal > 0, `reward ${s.w10.rewardTotal}`);
  assert.ok(s.w10.summary && s.w10.summary.byKind['new-cell'].paid >= 5, JSON.stringify(s.w10.summary?.byKind));
  assert.ok(s.w10.summary!.byKind['new-route-run'].paid > 0);
  assert.equal(s.w10.summary!.total, set.reward.total());
  // Credit reaches the ranker through the ledger's onCredit, under the abstract keys L2 scores.
  const l2 = set.ranker.exportLearnStats().filter((x) => x.level === 'L2' && x.n > 0);
  assert.ok(l2.length > 0, 'L2 statistics learned');
  const tapped = set.reward.ledger.credits().filter((c) => c.level === 'L2');
  assert.ok(tapped.length > 0);
  const cartKey = actionKeyFor('/home', {kind: 'button', label: 'Cart', hint: '', identifier: ''} as ExploreAction);
  assert.ok(set.ranker.actions.estimate(cartKey).n > 0, `ranker knows ${cartKey}: ${tapped.map((c) => c.key).join(', ')}`);
  // X4 technical-text family reports the planted error screen; the check finding paid the ledger once.
  assert.ok(s.stepAssertions.some((a) => a.probe.defectClass === 'technical-text' && a.probe.location === '/profile'), JSON.stringify(s.stepAssertions.map((a) => a.probe)));
  assert.ok(s.w10.checkFindings >= 1 && s.w10.summary!.byKind['candidate-finding-e0'].paid > 0);
  assert.deepEqual(set.info.levels, ['L1', 'L2', 'L3']);
  assert.equal(set.info.human.mode, 'fast');
  assert.ok(set.info.checks.length >= 12 && set.info.rewardVersion === 'reward-v2.0');
});

test('X7 m9-baseline ignores the w10 plug-ins: no reward, no credit, no checks, same trace as the plain baseline', async () => {
  const plain = new FakeExploreDriver(shop);
  const a = createExploreSession(options(plain, 'm9-baseline', resolvePlugins('m9-baseline', plain)));
  await runExploreLoop(a);
  const driver = new FakeExploreDriver(shop);
  const set = buildW10PluginSet({driverKind: 'fake', seed: 7, config: {levels: ['L1', 'L2', 'L3']}});
  // The seam keeps an explicitly passed check registry even in m9-baseline (the gym baseline uses that); the Android
  // setup passes no w10 plug-ins at all in m9-baseline. Everything else from the factory must be dropped.
  const {checks: _checks, ...rest} = set.plugins;
  const s = createExploreSession(options(driver, 'm9-baseline', resolvePlugins('m9-baseline', driver, rest)));
  await runExploreLoop(s);
  assert.deepEqual(traceOf(s), traceOf(a));
  assert.equal(s.w10.rewardTotal, 0);
  assert.equal(s.w10.checkFindings, 0);
  assert.equal(s.w10.summary, undefined);
  assert.equal(set.reward.total(), 0);
  assert.equal(set.ranker.exportLearnStats().length, 0);
  assert.ok(!s.stepAssertions.some((a) => a.probe.defectClass === 'technical-text'));
});

test('X7 buildW10Plugins: the remote world graph only on a synthetic lane, memory fallback otherwise', async () => {
  const snapshot = {buildId: 'b', known: [], frontier: [], recipes: []};
  const calls: string[] = [];
  const ok = await buildW10Plugins({driver: {kind: 'android'}, job: {id: 'j1', fence: 'f1', environment: {kind: 'local'}, input: {}}, seed: 1,
    coordinator: async (p) => { calls.push(p); return snapshot; }, packageName: 'com.nepolive.nepo_live.dev'});
  assert.deepEqual(ok.info.world, {kind: 'remote'});
  assert.deepEqual(calls, ['/api/v1/worker/world/snapshot']);
  const staging = await buildW10Plugins({driver: {kind: 'android'}, job: {id: 'j2', fence: 'f', environment: {kind: 'staging-live'}}, seed: 1,
    coordinator: async () => { throw Error('must not be called'); }});
  assert.equal(staging.info.world.kind, 'memory');
  assert.match(staging.info.world.reason ?? '', /synthetic/);
  const down = await buildW10Plugins({driver: {kind: 'android'}, job: {id: 'j3', fence: 'f', environment: {kind: 'local'}}, seed: 1,
    coordinator: async () => { throw Error('ECONNREFUSED'); }});
  assert.deepEqual(down.info.world, {kind: 'memory', reason: 'ECONNREFUSED'});
  // Target config sets levels and the human model; the defaults follow the I2 measurement.
  const cfg = await buildW10Plugins({driver: {kind: 'android'}, job: {}, seed: 1, target: {explorer: {rankLevels: ['L2'], human: {mode: 'human', persona: 'hurried'}}}});
  assert.deepEqual(cfg.info.levels, ['L2']);
  assert.deepEqual(cfg.info.human, {mode: 'human', persona: 'hurried'});
  const def = await buildW10Plugins({driver: {kind: 'android'}, job: {}, seed: 1});
  assert.deepEqual(def.info.levels, [...W10_DEFAULT_LEVELS]);
  for (const l of Object.keys(W10_REJECTED_LEVELS)) assert.ok(!W10_DEFAULT_LEVELS.includes(l as never), `${l} is rejected and off by default`);
});

test('X7 gym arms: full-stack and all-levels pay the ledger and use their levels; the baseline earns nothing', async () => {
  const shape = cachedShape('nepolive');
  const all = await runGymSlot({shape, arm: getArm('all-levels'), seed: 3});
  assert.ok(all.reward > 0 && all.rewardPerDeviceMinute > 0, JSON.stringify({reward: all.reward}));
  assert.ok(all.levelUse && all.levelUse.l2Overrides > 0, JSON.stringify(all.levelUse));
  assert.ok(all.falseFindings <= all.findings);
  const full = await runGymSlot({shape, arm: getArm('full-stack'), seed: 3});
  assert.ok(full.reward > 0);
  const base = await runGymSlot({shape, arm: getArm('m9-baseline'), seed: 3});
  assert.equal(base.reward, 0);
  assert.equal(base.levelUse, undefined);
  // The gym plug-in set credits L2 under the keys LevelRanker scores.
  const set = gymW10Plugins({levels: ['L2']}, {shape, seed: 3});
  assert.equal(set.reward.creditsRanker, true);
  assert.ok(set.info.checks.includes('crash') && !set.info.checks.includes('accessibility'));
});

test('X7 L1 frontierHop: heads for the chosen frontier cell by the first hop of an observed path; off without L1', () => {
  const g = new ScreenGraph();
  const act = (id: string, label: string, y: number): ExploreAction => ({id, kind: 'button', label, hint: '', identifier: '', enabled: true, focused: false, value: '',
    center: [100, y], box: {left: 0, top: y - 40, right: 200, bottom: y + 40}, controlKey: `button:${label.toLowerCase()}`} as ExploreAction);
  const home = [act('a', 'A', 100), act('b', 'B', 300)];
  g.observe('/home', 'home#1', home, false, 0);
  g.observe('/a', 'a#1', [act('x', 'X', 100), act('y', 'Y', 300)], false, 1);
  g.recordTransition('home#1', 'a#1', '/home', 'button:a', 'A', 'tap', true, 1);
  g.observe('/home', 'home#1', home, false, 2);
  g.recordTransition('a#1', 'home#1', '/a', 'back', 'back', 'back', true, 2);
  g.states.get('home#1')!.triedActionKeys.add('button:b');
  const on = new LevelRanker({levels: ['L1']});
  const hop = frontierHop(g, 'home#1', home, on);
  assert.ok(hop, 'a hop toward /a');
  assert.equal(hop!.cell.stateId, 'a#1');
  assert.equal(hop!.action.kind === 'tap' && hop!.action.label, 'A');
  assert.equal(frontierHop(g, 'home#1', home, new LevelRanker({levels: ['L2']})), undefined);
});

test('X7 L4 behind the human model: the optimizer sets the wait and its key; L4 off keeps the wrapped model', () => {
  const on = new BehaviourHumanModel(fixedHumanModel, new LevelRanker({levels: ['L4'], seed: 2}));
  const ms = on.thinkMs({labels: 3});
  assert.ok(BEHAVIOUR_ARMS.thinkMs.includes(ms), String(ms));
  assert.equal(on.lastBehaviourKey, `fast|thinkMs=${ms}`);
  on.afterAct({changed: true, newState: true, newRoute: false, newFindings: 0, elapsedMs: 900});
  const off = new BehaviourHumanModel(fixedHumanModel, new LevelRanker({levels: []}));
  assert.equal(off.thinkMs({labels: 3}), 0);
  assert.equal(off.lastBehaviourKey, undefined);
});

test('X7 L0 campaign: feature areas from the shape and a short campaign records its arm pulls', async () => {
  const shape = cachedShape('small-form');
  const areas = featureAreas(shape);
  assert.ok(areas.length >= 2, JSON.stringify(areas));
  assert.deepEqual(featureAreas(cachedShape('nepolive')).map((a) => a.area), ['/feed', '/explore', '/live', '/chat', '/profile']);
  const c = await runCampaign(shape, 1, {l0: false, slots: 2, spec: {levels: []}});
  assert.equal(Object.values(c.armPulls).reduce((a, b) => a + b, 0), 2);
  assert.equal(Object.keys(c.armPulls).length, 2, 'rotation visits two areas in two slots');
  assert.ok(c.routes > 0 && c.routeShare > 0 && c.routeShare <= 1);
});

test('X7.2 parameter registry: versions, out-of-bounds and unknown changes refused, rollback drill', () => {
  const bounds = JSON.parse(fs.readFileSync(BOUNDS_FILE, 'utf8'));
  validateBounds(bounds);
  const reg = new TuningRegistry(bounds);
  const v0 = reg.current();
  assert.equal(v0.version, 0);
  assert.equal(v0.values.l2C, 0.9);
  const ok = reg.apply({l2C: 1.1, humanThinkScale: 0.75}, 'cycle 1');
  assert.ok(ok.ok && ok.version.version === 1 && ok.version.values.l2C === 1.1);
  const refused = reg.apply({l2C: 9, l2Prior: 0.4}, 'bad');
  assert.ok(!refused.ok && refused.refused.some((r) => r.key === 'l2C' && /out of bounds/.test(r.reason)));
  assert.equal(reg.current().values.l2Prior, 1.2, 'all-or-nothing: the in-bounds part was not applied');
  assert.ok(!reg.apply({rewardNewCell: 2} as Record<string, number>, 'x').ok, 'unknown parameter');
  assert.ok(!reg.apply({l2C: 1.05}, 'x').ok, 'off grid');
  assert.throws(() => validateBounds({...bounds, params: [...bounds.params, {key: 'rewardWeight', component: 'ranker', min: 0, max: 1, step: 0.1, default: 0.5, note: ''}]}), /not tunable/);
  // Rollback drill: back to the defaults (a new version), then forward to the adopted one; history only grows.
  const back = reg.rollback(0, 'drill');
  assert.deepEqual(back.values, v0.values);
  assert.equal(back.rollbackOf, 0);
  const fwd = reg.rollback(1, 'drill forward');
  assert.equal(fwd.values.humanThinkScale, 0.75);
  assert.deepEqual(reg.history().map((v) => v.version), [0, 1, 2, 3]);
  const again = TuningRegistry.fromJSON(bounds, JSON.parse(JSON.stringify(reg.toJSON())));
  assert.deepEqual(again.current(), reg.current());
  assert.deepEqual(Object.keys(reg.diffFromDefaults()).sort(), ['humanThinkScale', 'l2C']);
});

test('X7.1 tuning loop: anti-patterns are never proposed again; the gate judges outside measures only', () => {
  const bounds = JSON.parse(fs.readFileSync(BOUNDS_FILE, 'utf8'));
  const reg = new TuningRegistry(bounds);
  const first = propose(reg, 1, new Set(), 42);
  assert.ok(first.length === 3 && new Set(first.map((p) => p.key)).size === 3);
  const kinds = new Set(first.map((p) => reg.param(p.key)!.component));
  assert.ok(kinds.has('ranker') && kinds.has('human'), 'each cycle tries a ranker and a human parameter');
  const banned = new Set(first.map((p) => changeSignature(p.key, p.to)));
  for (let c = 1; c <= 20; c++) for (const p of propose(reg, c, banned, 42)) assert.ok(!banned.has(changeSignature(p.key, p.to)), `re-proposed ${p.key}=${p.to}`);
  // Pattern search: a harmful move is followed by the opposite one.
  const opp = propose(reg, 2, banned, 42, 3, [{key: 'l2C', from: 0.9, to: 1.3}]);
  assert.deepEqual(opp[0], {key: 'l2C', from: 0.9, to: 0.5});
  // Gate: a change that only reaches more routes on every seed is adopted; one that loses plants is rejected.
  const run = (seed: number, shape: string, routes: number, plants: number) => ({shape, seed, routes, plantsFound: plants, findings: plants, falseFindings: 0}) as never;
  const seeds = Array.from({length: 12}, (_, i) => i + 1);
  const base = seeds.flatMap((s) => [run(s, 'a', 10, 1), run(s, 'b', 20, 0)]);
  const more = seeds.flatMap((s) => [run(s, 'a', 12, 1), run(s, 'b', 22, 0)]);
  const fewer = seeds.flatMap((s) => [run(s, 'a', 12, 0), run(s, 'b', 22, 0)]);
  assert.equal(gate({key: 'l2C', from: 0.9, to: 1.1}, base, more, ['a', 'b'], 500, 1).verdict, 'adopt');
  assert.equal(gate({key: 'l2C', from: 0.9, to: 1.1}, base, fewer, ['a', 'b'], 500, 1).verdict, 'reject');
});
