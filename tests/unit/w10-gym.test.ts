import test from 'node:test';
import assert from 'node:assert/strict';
import {experimentRunInputSchema, median} from '../../packages/contracts/src/index.ts';
import {resolvePlugins, MemoryWorldGraph, type ExploreDriver, type HumanModel, type Ranker, type RewardObservation, type RewardSink} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import type {ExploreAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {BASELINE_ARM, getArm, registerArm} from '../../packages/worker/src/gym/arms.ts';
import {gymDefaultChecks} from '../../packages/worker/src/gym/gym-checks.ts';
import {createGym} from '../../packages/worker/src/gym/gym-driver.ts';
import {runExploreLoop} from '../../packages/worker/src/gym/gym-explore.ts';
import {defaultSlot, runGymSlot} from '../../packages/worker/src/gym/run.ts';
import {buildShape, cachedShape, GYM_SHAPE_NAMES, reachableRoutes, shapeSha256} from '../../scripts/ta-bench/gym/shapes.ts';
import {checkManifest} from '../../scripts/ta-bench/gym-shapes.ts';
import {leagueExperimentRows, leagueMarkdown, runLeague} from '../../scripts/ta-bench/league.ts';

const byLabel = (actions: ExploreAction[], re: RegExp) => {
  const a = actions.find((x) => re.test(x.label));
  assert.ok(a, `no action matching ${re} in [${actions.map((x) => x.label).join(', ')}]`);
  return a!;
};
const tap = (d: ExploreDriver, a: ExploreAction) => d.act({kind: 'tap', actionId: a.id, label: a.label, center: a.center}, a);
const type = (d: ExploreDriver, a: ExploreAction, text: string) => d.act({kind: 'type', actionId: a.id, label: a.label, center: a.center, text}, a);

test('the five frozen gym shapes match their recorded sha256 and are deterministic', () => {
  const r = checkManifest();
  assert.equal(r.ok, true, r.problems.join('; '));
  for (const n of GYM_SHAPE_NAMES) assert.equal(shapeSha256(buildShape(n)), shapeSha256(buildShape(n)));
  assert.notEqual(shapeSha256(buildShape('nepolive', 214)), shapeSha256(buildShape('nepolive')), 'another seed is another shape');
});

test('NepoLive-shaped gym: 213 routes, 25 argument routes only via list items, role gates and plants', () => {
  const s = cachedShape('nepolive');
  assert.equal(s.routes.length, 213);
  const arg = s.routes.filter((r) => r.needsArg);
  assert.equal(arg.length, 25);
  const listTargets = new Set(s.routes.flatMap((r) => r.list ? [r.list.to, ...(r.list.mix ?? []).map((m) => m.to)] : []));
  for (const r of arg) {
    const viaList = listTargets.has(r.pattern);
    const viaArgParent = s.routes.some((p) => p.needsArg && p.controls.some((c) => 'to' in c.effect && c.effect.to === r.pattern));
    assert.ok(viaList || viaArgParent, `${r.pattern} must be reached by a list item (directly or under an argument route)`);
  }
  assert.ok(s.routes.filter((r) => r.tabRoot).length === 5);
  assert.ok(s.routes.some((r) => typeof r.gate === 'object' && r.gate.role === 'host'));
  assert.ok(s.routes.some((r) => typeof r.gate === 'object' && r.gate.role === 'admin'));
  assert.ok(s.routes.some((r) => r.controls.some((c) => c.flakyP)), 'flaky transitions');
  assert.ok(s.routes.some((r) => r.controls.some((c) => c.effect.type === 'dead')), 'dead controls');
  assert.ok(s.routes.some((r) => r.controls.some((c) => c.validation === 'digits')), 'validated fields');
  assert.equal(s.plants.length, 12);
  const reach = reachableRoutes(s);
  assert.ok(!reach.has('/live/studio/start') && reach.has('/upgrade-required'), 'host routes are unreachable for the viewer account');
  assert.ok(reach.has('/stream/:id/gifts'));
});

test('gym driver: sign-in gate, role gate, argument routes refuse navigate, list items open them', async () => {
  const s = cachedShape('nepolive');
  const {driver, oracle} = createGym(s, 1);
  let obs = await driver.observe();
  assert.equal(obs.route, '/onboarding');
  assert.equal((await driver.navigate!('/profile')).route, '/sign-in', 'signed out ⇒ sign-in gate');
  obs = await driver.observe();
  await type(driver, byLabel(obs.actions, /^Email$/), s.account.email);
  await type(driver, byLabel(obs.actions, /^Password$/), s.account.password);
  await driver.act({kind: 'hide-keyboard'}, undefined);
  obs = await driver.observe();
  await tap(driver, byLabel(obs.actions, /^Sign in$/));
  obs = await driver.observe();
  assert.equal(obs.route, '/feed');
  const nav = await driver.navigate!('/stream/101');
  assert.equal(nav.navigated, false);
  assert.match(nav.error!, /argument object/);
  await driver.navigate!('/feed');
  obs = await driver.observe();
  if (obs.labels.includes('Daily reward')) { await driver.act({kind: 'back'}, undefined); obs = await driver.observe(); }
  const item = obs.actions.find((a) => /^(Live now: host|Suggested creator|Post by creator|Upcoming event) 1$/.test(a.label));
  assert.ok(item, 'the home feed starts with list items');
  await tap(driver, item!);
  obs = await driver.observe();
  assert.match(obs.route!, /^\/(stream|user|post|event)\/100$/);
  assert.equal((await driver.navigate!('/live/studio')).route, '/upgrade-required', 'viewer ⇒ role gate');
  const t0 = obs.atMs;
  await driver.observe();
  assert.ok((await driver.observe()).atMs > t0, 'simulated clock advances');
  assert.ok(oracle.visitedRoutes().includes('/upgrade-required'));
});

test('gym driver: a planted action sequence fires its symptom and the crash check sees it', async () => {
  const s = cachedShape('nepolive');
  const {driver, oracle} = createGym(s, 3);
  await driver.navigate!('/sign-in');
  let obs = await driver.observe();
  await type(driver, byLabel(obs.actions, /^Email$/), s.account.email);
  await type(driver, byLabel(obs.actions, /^Password$/), s.account.password);
  await driver.act({kind: 'hide-keyboard'}, undefined);
  obs = await driver.observe();
  await tap(driver, byLabel(obs.actions, /^Sign in$/));
  await driver.navigate!('/profile/wallet/top-up');
  obs = await driver.observe();
  await type(driver, byLabel(obs.actions, /^Amount$/), '12');
  await driver.act({kind: 'hide-keyboard'}, undefined);
  obs = await driver.observe();
  const valid = await tap(driver, byLabel(obs.actions, /^Top up$/));
  assert.equal(valid.leftApp, undefined, 'a valid amount does not crash');
  obs = await driver.observe();
  await type(driver, byLabel(obs.actions, /^Amount$/), 'abc');
  await driver.act({kind: 'hide-keyboard'}, undefined);
  const before = await driver.observe();
  const res = await tap(driver, byLabel(before.actions, /^Top up$/));
  assert.equal(res.leftApp, true);
  assert.equal(res.reason, 'app-crashed');
  assert.deepEqual(oracle.firedPlantIds(), ['NL-01']);
  const after = await driver.observe();
  assert.equal(after.foreground, false);
  const findings = gymDefaultChecks().act({kind: 'tap', actionId: 'x', label: 'Top up', center: [0, 0]}, res, before, after, 0);
  assert.equal(findings[0]?.family, 'crash');
  await driver.relaunch();
  assert.equal((await driver.observe()).route, '/feed', 'relaunch keeps the session');
});

test('observations never carry ground truth (effects, control keys, plants, reachable routes)', async () => {
  const s = cachedShape('nepolive');
  const {driver} = createGym(s, 5);
  const plugins = resolvePlugins('m9-baseline', driver, {checks: gymDefaultChecks()});
  const seen: string[] = [];
  const spy: ExploreDriver = {
    kind: driver.kind, deviceId: driver.deviceId,
    observe: async (sig) => { const o = await driver.observe(sig); seen.push(JSON.stringify(o)); return o; },
    act: (st, t, sig) => driver.act(st, t, sig), screenshot: (sig) => driver.screenshot(sig), navigate: driver.navigate!.bind(driver),
    relaunch: (sig) => driver.relaunch(sig), close: () => driver.close(),
  };
  await runExploreLoop({...plugins, driver: spy}, {...defaultSlot(s), seed: 5, idle: (ms) => driver.idle(ms)});
  const blob = seen.join('\n');
  for (const p of s.plants) assert.ok(!blob.includes(p.id), `plant id ${p.id} leaked`);
  for (const bad of ['"effect"', 'nav-item', '"flakyP"', '"validation"', 'dead:', 'toggle:', 'nav:/', '"plants"', '"reachable"']) assert.ok(!blob.includes(bad), `${bad} leaked`);
  const keys = new Set(seen.flatMap((o) => (JSON.parse(o).actions as object[]).flatMap((a) => Object.keys(a))));
  for (const k of keys) assert.ok(['id', 'controlKey', 'kind', 'label', 'hint', 'identifier', 'value', 'obscured', 'focused', 'enabled', 'box', 'center', 'selector', 'logicalSize'].includes(k), `unexpected action field ${k}`);
});

test('gym runs are deterministic per seed and vary across seeds', async () => {
  const a = await runGymSlot({shape: cachedShape('nepolive'), arm: BASELINE_ARM, seed: 11});
  const b = await runGymSlot({shape: cachedShape('nepolive'), arm: BASELINE_ARM, seed: 11});
  assert.deepEqual(a, b);
  const routes = new Set<number>();
  for (let s = 1; s <= 12; s++) routes.add((await runGymSlot({shape: cachedShape('nepolive'), arm: BASELINE_ARM, seed: s})).routes);
  assert.ok(routes.size > 1, 'feed mix, network speed, interrupts and flakiness vary between seeds');
});

test('calibration: m9-baseline on the NepoLive shape (45 steps / 5 min) is within 2× of the live 7–10 routes (≈ 8.5)', async () => {
  const rs = [];
  for (let s = 1; s <= 30; s++) rs.push(await runGymSlot({shape: cachedShape('nepolive'), arm: BASELINE_ARM, seed: s}));
  const m = median(rs.map((r) => r.routes))!;
  assert.ok(m >= 8.5 / 2 && m <= 8.5 * 2, `median routes ${m}`);
  const apm = median(rs.map((r) => r.actionsPerMinute))!;
  assert.ok(apm >= 8 / 2 && apm <= 11 * 2, `actions/min ${apm}`);
  assert.ok(rs.every((r) => r.falseFindings === 0), 'gym checks raise no false alarms');
});

test('the loop runs at least 1,000 simulated steps per second', async () => {
  const t0 = performance.now();
  const r = await runGymSlot({shape: cachedShape('nepolive'), arm: BASELINE_ARM, seed: 2, slot: {maxSteps: 1500, budgetMs: 1e12}});
  const perSec = (r.steps + r.bootstrapSteps) / ((performance.now() - t0) / 1000);
  assert.equal(r.steps, 1500);
  assert.ok(perSec >= 1000, `${perSec.toFixed(0)} steps/s`);
});

test('plug-ins hook in: A/A arm equals baseline; L2 ranker, reward sink, world graph and human model are used', async () => {
  for (let s = 1; s <= 3; s++) {
    const base = await runGymSlot({shape: cachedShape('maze'), arm: BASELINE_ARM, seed: s});
    const aa = await runGymSlot({shape: cachedShape('maze'), arm: 'w10-defaults', seed: s});
    assert.deepEqual({...aa, arm: 'x'}, {...base, arm: 'x'});
  }
  const shape = cachedShape('small-form');
  const events: RewardObservation[] = [];
  const reward: RewardSink = {observe: (e) => { events.push(e); return e.kind === 'new-route-run' ? 1 : 0; }, total: () => events.filter((e) => e.kind === 'new-route-run').length};
  let ranked = 0, credited = 0;
  const ranker: Ranker = {levels: ['L2'], rankActions: (_c, xs) => { ranked++; return [...xs].reverse(); }, credit: () => { credited++; }};
  const world = new MemoryWorldGraph();
  const gym = createGym(shape, 1);
  const res = await runExploreLoop(resolvePlugins('w10', gym.driver, {ranker, reward, world, checks: gymDefaultChecks()}), {...defaultSlot(shape), seed: 1, idle: (ms) => gym.driver.idle(ms)});
  assert.ok(ranked > 0 && credited > 0);
  assert.ok(events.some((e) => e.kind === 'new-route-run' && e.source === 'route-log'));
  assert.ok(events.every((e) => e.source !== undefined));
  assert.equal(res.reward, res.routes.length);
  assert.ok(world.frontier(100).length > 0);
  // A human model that always taps outside the control misses every tap.
  const missing: HumanModel = {mode: 'human', tapPoint: () => [1, 1], swipePath: (a, b) => [[...a, 0], [...b, 300]], thinkMs: () => 1000, typingPlan: (t) => ({chars: [...t], delaysMs: [...t].map(() => 50)})};
  const g2 = createGym(shape, 1);
  const r2 = await runExploreLoop(resolvePlugins('w10', g2.driver, {human: missing, checks: gymDefaultChecks()}), {...defaultSlot(shape), seed: 1, idle: (ms) => g2.driver.idle(ms)});
  assert.ok(r2.routes.length < res.routes.length && r2.noChange > 20, `miss-taps change nothing (routes ${r2.routes.length} vs ${res.routes.length}, noChange ${r2.noChange})`);
});

test('arm registry: built-ins exist, names are validated, duplicates refused', () => {
  assert.equal(getArm(BASELINE_ARM).profile, 'm9-baseline');
  assert.throws(() => registerArm({name: BASELINE_ARM, profile: 'w10', description: 'dup'}), /already registered/);
  assert.throws(() => registerArm({name: 'Bad Name', profile: 'w10', description: 'x'}), /lowercase/);
  assert.throws(() => getArm('nope'), /unknown arm/);
});

test('league: arms × shapes × seeds with intervals, markdown and valid experiment_runs rows', async () => {
  const l = await runLeague({seeds: 6, shapes: ['maze', 'small-form'], arms: [BASELINE_ARM, 'shuffle-l2'], resamples: 1000});
  assert.equal(l.runs.length, 2 * 2 * 6);
  assert.equal(l.rows.length, 4);
  const row = l.rows.find((r) => r.arm === 'shuffle-l2' && r.shape === 'maze')!;
  assert.ok(row.vsBaseline && row.vsBaseline.routesRatio.paired);
  assert.ok(row.ci.routes.lo <= row.medians.routes! && row.medians.routes! <= row.ci.routes.hi);
  assert.ok(l.throughput.stepsPerSecond > 0);
  assert.match(leagueMarkdown(l), /\| shuffle-l2 \| 6 \|/);
  const rows = leagueExperimentRows(l);
  assert.equal(rows.length, 2);
  for (const r of rows) experimentRunInputSchema.parse(r);
  const again = await runLeague({seeds: 6, shapes: ['maze', 'small-form'], arms: [BASELINE_ARM, 'shuffle-l2'], resamples: 1000});
  assert.deepEqual(again.rows, l.rows, 'the league is reproducible');
});
