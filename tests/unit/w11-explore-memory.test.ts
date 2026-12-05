import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {ScreenGraph, type ExploreAction, type ExploreStepRecord} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {CarryOver, collectRun, type ExploreMemoryStore} from '../../packages/worker/src/engines/flutter/explore-memory.ts';
import {emptyMemory, mergeRun, untriedControls} from '../../packages/contracts/src/exploration-memory.ts';
import {buildW10PluginSet} from '../../packages/worker/src/engines/flutter/explore-w10.ts';

/** A tree deeper than one run's budget: 4 tabs × 3 sections × 3 pages (53 routes). */
function treeApp(): FakeApp {
  const screens: FakeApp['screens'] = {'/home': {controls: ['alpha', 'beta', 'gamma', 'delta'].map((t) => ({label: `Tab ${t}`, to: `/${t}`}))}};
  for (const t of ['alpha', 'beta', 'gamma', 'delta']) {
    screens[`/${t}`] = {controls: ['one', 'two', 'three'].map((c) => ({label: `${t} ${c}`, to: `/${t}/${c}`}))};
    for (const c of ['one', 'two', 'three']) {
      screens[`/${t}/${c}`] = {controls: ['red', 'green', 'blue'].map((g) => ({label: `${t} ${c} ${g}`, to: `/${t}/${c}/${g}`}))};
      for (const g of ['red', 'green', 'blue']) screens[`/${t}/${c}/${g}`] = {controls: [{label: 'Like'}]};
    }
  }
  return {start: '/home', screens};
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-explore-mem-'));
test.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));
const STEPS = 30;

function memoryStore() {
  let snapshot = emptyMemory();
  let loads = 0;
  let merges = 0;
  // Each worker gets a separate client. All clients share the same coordinator snapshot.
  return {
    get snapshot() { return snapshot; },
    get loads() { return loads; },
    get merges() { return merges; },
    client(id: string): ExploreMemoryStore {
      return {
        load: async () => { loads++; return structuredClone(snapshot); },
        merge: async contribution => { merges++; return snapshot = mergeRun(snapshot, id, contribution); },
      };
    },
  };
}

async function run(profile: 'w10' | 'm9-baseline', id: string, store?: ExploreMemoryStore) {
  const driver = new FakeExploreDriver(treeApp());
  const set = profile === 'w10' ? buildW10PluginSet({driverKind: 'fake', seed: 1}) : undefined;
  const o: ExploreCoreOptions = {
    job: {id, input: {}, project: {config: {}}},
    input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'b'.repeat(64), strategy: 'rule', authenticate: false, seed: 1}),
    cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps: STEPS, maxMinutes: 2, carryOver: true}), ctx: {}, profile,
    plugins: resolvePlugins(profile, driver, set?.plugins ?? {}),
    dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')), deviceProfile: 'fake', screen: driver.screen,
    runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: STEPS, maxMinutes: 2, goals: [], creds: {}, initialDisplayMode: '1x-light',
    targetId: 'mem-unit', explorationMemory: store,
  };
  const s = createExploreSession(o);
  await runExploreLoop(s);
  return {s, routes: new Set([...s.graph.routes].filter((r) => r !== '/unknown')), trace: s.trace.map(({at, ...step}) => step)};
}

test('a second worker reaches more routes within the same budget, and a third adds coverage', async t => {
  const store = memoryStore();
  const r1 = await run('w10', 'r1', store.client('r1'));
  assert.ok(r1.routes.size < 53, 'app must be deeper than one run');
  assert.equal(r1.s.carrySummary?.newRoutes, r1.routes.size);
  assert.equal(r1.s.carrySummary?.runIndex, 1);

  const r2 = await run('w10', 'r2', store.client('r2'));
  const fresh = await run('w10', 'cold');
  const newIn2 = [...r2.routes].filter(route => !r1.routes.has(route));
  assert.ok(r2.routes.size > r1.routes.size, `expected growth from ${r1.routes.size} to ${r2.routes.size} routes`);
  assert.ok(newIn2.length > [...fresh.routes].filter(route => !r1.routes.has(route)).length);
  assert.equal(r2.s.carrySummary?.routesReached, r2.routes.size);
  assert.equal(r2.s.carrySummary?.newRoutes, newIn2.length);
  assert.equal(r2.s.carrySummary?.runIndex, 2);
  assert.equal(r2.s.carrySummary?.cumulativeRoutes, new Set([...r1.routes, ...r2.routes]).size);
  assert.ok((r2.s.carrySummary?.cumulativeRoutes ?? 0) > fresh.routes.size);
  assert.ok(r2.s.trace.some(step => step.reason?.startsWith('Memory target:')), 'rule walker followed a bounded goal');

  const r3 = await run('w10', 'r3', store.client('r3'));
  assert.ok((r3.s.carrySummary?.cumulativeRoutes ?? 0) > (r2.s.carrySummary?.cumulativeRoutes ?? 0));
  t.diagnostic(`30 steps each: run 1 reached ${r1.routes.size}, run 2 reached ${r2.routes.size} (${newIn2.length} new), run 3 brought cumulative coverage to ${r3.s.carrySummary?.cumulativeRoutes}`);
  assert.deepEqual(store.snapshot.runs.map(run => [run.runId, run.runIndex]), [['r1', 1], ['r2', 2], ['r3', 3]]);
  assert.ok(store.snapshot.targets.length <= 6);
});

test('m9-baseline ignores populated memory and preserves the cold action trace', async () => {
  const store = memoryStore();
  await run('w10', 'r1', store.client('r1'));
  const cold = await run('m9-baseline', 'm1');
  const warm = await run('m9-baseline', 'm2', store.client('m2'));
  assert.equal(store.loads, 1);
  assert.equal(store.merges, 1);
  assert.equal(warm.s.carry, undefined);
  assert.equal(warm.s.carrySummary, undefined);
  assert.deepEqual(warm.trace, cold.trace);
});

const control = (label: string, i = 0): ExploreAction => ({
  id: `a${i}`, kind: 'button', label, hint: '', identifier: '', enabled: true, obscured: false, focused: false, controlKey: `button:${label}`,
  center: [200, 300 + i * 180], box: {left: 0, top: 250 + i * 180, right: 400, bottom: 350 + i * 180},
});

test('mergeRun unions controls, slots, edges, dead ends, errors and run routes without duplicating a retry', () => {
  const first = new ScreenGraph({templateSaturation: true});
  first.observe('/home', 'h', [control('a'), control('b', 1)], false, 0);
  first.observe('/a/1', 'x', [control('deep'), control('dead', 1)], false, 1);
  first.recordTransition('h', 'x', '/home', 'button:a', 'a', 'tap', true, 1);
  for (const step of [2, 3]) first.recordTransition('x', 'x', '/a/1', 'button:dead', 'dead', 'tap', false, step);
  const trace: ExploreStepRecord[] = [{
    step: 1, at: '', source: 'rule', fromRoute: '/home', fromState: 'h', action: {kind: 'back', count: 1},
    toRoute: '/a/1', toState: 'x', changed: true, defects: ['boom'],
  }];
  const m1 = mergeRun(emptyMemory(), 'r1', collectRun(first, trace));
  const [opener] = m1.routes['/home'].tried;
  assert.equal(m1.routes['/home'].tried.length, 1);
  assert.deepEqual(m1.routes['/home'].edges, {[opener]: ['/a/:id']});
  assert.deepEqual(m1.routes['/a/:id'].errors, ['boom']);
  assert.equal(m1.routes['/a/:id'].dead.length, 1);
  const [slot] = m1.routes['/a/:id'].slotsTried;
  assert.ok(slot);
  assert.deepEqual(m1.runs[0].routes, ['/home', '/a/:id']);
  assert.equal(m1.runs[0].newRoutes, 2);
  const view = new CarryOver(m1);
  assert.equal(view.exhausted('/home', 'button:a'), false, '/a still has an untried control');
  assert.equal(view.exhausted('/home', 'button:b'), false);
  assert.equal(view.exhausted('/a/2', 'button:renamed', slot), true);
  assert.deepEqual(m1.targets, [{route: '/a/:id', path: [{route: '/home', controlKey: opener}]}]);

  const second = new ScreenGraph({templateSaturation: true});
  second.observe('/a/2', 'y', [control('deep')], false, 0);
  second.recordTransition('y', 'y', '/a/2', 'button:deep', 'deep', 'tap', false, 0);
  const delta = collectRun(second, []);
  const m2 = mergeRun(m1, 'r2', delta);
  assert.deepEqual(m2.routes['/home'], m1.routes['/home']);
  assert.equal(m2.runs.length, 2);
  assert.equal(m2.runs[1].newRoutes, 0);
  assert.deepEqual(m2.targets, m1.targets, 'coverage fell, so no new goals were generated');
  assert.equal(new CarryOver(m2).exhausted('/home', 'button:a'), true);
  assert.equal(m1.routes['/a/:id'].tried.length, 1, 'merge is pure');
  assert.equal(mergeRun(m2, 'r2', delta), m2);
});

test('a seen template slot stays useful when its opener label changes across instances', () => {
  const graph = new ScreenGraph({templateSaturation: true});
  const from = graph.observe('/feed/1', 'f', [control('old label')], false, 0).node;
  graph.observe('/detail/1', 'd', [control('open details')], false, 1);
  graph.recordTransition('f', 'd', '/feed/1', 'button:old label', 'old label', 'tap', true, 1);
  const view = new CarryOver(mergeRun(emptyMemory(), 'r1', collectRun(graph, [])));
  assert.equal(view.exhausted('/feed/2', 'button:new label', from.slots?.['button:old label']), false);
});

test('legacy position-only memory leaves an untried tool available and keeps exact tried keys', () => {
  const graph = new ScreenGraph({templateSaturation: true});
  const node = graph.observe('/post/1', 'p1', [control('Edit'), control('Report')], false, 0).node;
  graph.recordTransition('p1', 'e1', '/post/1', 'button:Edit', 'Edit', 'tap', true, 1);
  const delta = collectRun(graph, []);
  const [edit, report] = delta.routes['/post/:id'].seen;
  const oldSlot = 'button@1,3';
  const old = emptyMemory();
  old.routes['/post/:id'] = {...delta.routes['/post/:id'], slotOf: {[edit]: oldSlot, [report]: oldSlot}, slotsTried: [oldSlot]};
  const view = new CarryOver(old);
  assert.equal(view.exhausted('/post/2', 'button:Edit', node.slots?.['button:Edit']), true);
  assert.equal(view.exhausted('/post/2', 'button:Report', node.slots?.['button:Report']), false);
  assert.deepEqual(untriedControls(old.routes['/post/:id']), [report]);
  assert.deepEqual(untriedControls(mergeRun(old, 'r2', delta).routes['/post/:id']), [report]);
});

test('two visible tags sharing a cell remain distinct frontier', () => {
  const graph = new ScreenGraph({templateSaturation: true});
  const node = graph.observe('/post/1', 'p1', [control('#first'), {...control('#second', 1), center: [250, 300]}], false, 0).node;
  graph.recordTransition('p1', 't1', '/post/1', 'button:#first', '#first', 'tap', true, 1);
  assert.equal(graph.isUntried(node, 'button:#second'), true);
  assert.equal(untriedControls(collectRun(graph, []).routes['/post/:id']).length, 1);
});

test('a store outage leaves exploration running and reports missing metrics', async () => {
  const unavailable = async () => { throw Error('synthetic artifact outage'); };
  const failed = await run('w10', 'outage', {load: unavailable, merge: unavailable});
  const cold = await run('w10', 'cold');
  assert.deepEqual(failed.trace, cold.trace);
  assert.equal(failed.s.carrySummary?.status, 'merge-failed');
  assert.equal(failed.s.carrySummary?.routesReached, cold.routes.size);
  assert.equal(failed.s.carrySummary?.newRoutes, null);
  assert.equal(failed.s.carrySummary?.runIndex, null);
});
