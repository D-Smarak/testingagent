import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {ScreenGraph} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {CarryOver, emptyMemory, loadMemory, mergeRun} from '../../packages/worker/src/engines/flutter/explore-memory.ts';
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
const STEPS = 40;

async function run(profile: 'w10' | 'm9-baseline', memFile: string | false, id: string) {
  const driver = new FakeExploreDriver(treeApp());
  const set = profile === 'w10' ? buildW10PluginSet({driverKind: 'fake', seed: 1}) : undefined;
  const o: ExploreCoreOptions = {
    job: {id, input: {}, project: {config: {}}},
    input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'b'.repeat(64), strategy: 'rule', authenticate: false, seed: 1}),
    cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps: STEPS, maxMinutes: 2, carryOver: true}), ctx: {}, profile,
    plugins: resolvePlugins(profile, driver, set?.plugins ?? {}),
    dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')), deviceProfile: 'fake', screen: driver.screen,
    runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: STEPS, maxMinutes: 2, goals: [], creds: {}, initialDisplayMode: '1x-light',
    targetId: 'mem-unit', exploreMemoryFile: memFile,
  };
  const s = createExploreSession(o);
  await runExploreLoop(s);
  return {s, routes: new Set([...s.graph.routes].filter((r) => r !== '/unknown')), trace: s.trace.map((t) => `${t.fromRoute}>${t.toRoute}`)};
}

test('carry-over: run 2 with run 1 memory reaches new routes within the same budget; run 3 keeps growing', async () => {
  const file = path.join(tmpRoot, 'mem.json');
  const r1 = await run('w10', file, 'r1');
  assert.ok(r1.routes.size < 53, 'app must be deeper than one run');
  assert.equal(r1.s.carrySummary?.newRoutes, r1.routes.size);
  const r2 = await run('w10', file, 'r2');
  const fresh = await run('w10', false, 'r2-cold');
  const newIn2 = [...r2.routes].filter((r) => !r1.routes.has(r));
  assert.ok(newIn2.length > [...fresh.routes].filter((r) => !r1.routes.has(r)).length, `memory run found ${newIn2.length} new routes`);
  assert.equal(r2.s.carrySummary?.newRoutes, newIn2.length);
  assert.ok(r2.s.carrySummary!.cumulativeRoutes > r1.routes.size);
  assert.ok(r2.s.carrySummary!.cumulativeRoutes > fresh.routes.size, 'two runs with memory cover more than a run without');
  const r3 = await run('w10', file, 'r3');
  assert.ok(r3.s.carrySummary!.cumulativeRoutes > r2.s.carrySummary!.cumulativeRoutes);
  const mem = loadMemory(file, r3.s.carrySummary!.key);
  assert.deepEqual(mem.runs.map((x) => x.runId), ['r1', 'r2', 'r3']);
  assert.ok(mem.targets.length <= 6);
});

test('m9-baseline: no memory loaded or written, walk unchanged', async () => {
  const file = path.join(tmpRoot, 'm9.json');
  const a = await run('m9-baseline', file, 'm1');
  const b = await run('m9-baseline', file, 'm2');
  assert.equal(fs.existsSync(file), false);
  assert.equal(a.s.carry, undefined);
  assert.deepEqual(a.trace, b.trace);
});

test('mergeRun: unions controls, edges and runs; targets only when coverage holds; exhausted logic', () => {
  const key = {targetId: 't', packageName: 'p', app: 'v'};
  const mk = (label: string, i: number) => ({id: `a${i}`, kind: 'button', label, hint: '', identifier: '', enabled: true,
    center: [200, 300 + i * 180], box: {left: 0, top: 250, right: 400, bottom: 350}, controlKey: `button:${label}`}) as any;
  const g1 = new ScreenGraph({templateSaturation: true});
  g1.observe('/home', 'h', [mk('a', 0), mk('b', 1)], false, 0);
  g1.observe('/a', 'x', [mk('deep', 0)], false, 1);
  g1.recordTransition('h', 'x', '/home', 'button:a', 'a', 'tap', true, 1);
  const trace1 = [{step: 0, at: '', source: 'rule', fromRoute: '/home', fromState: 'h', action: {kind: 'back', count: 1}, toRoute: '/a', toState: 'x', changed: true, defects: ['boom']}] as any;
  const m1 = mergeRun(emptyMemory(key), {runId: 'r1', graph: g1, trace: trace1});
  assert.deepEqual(m1.routes['/home'].tried, ['button:a']);
  assert.deepEqual(m1.routes['/home'].edges, {'button:a': ['/a']});
  assert.deepEqual(m1.routes['/a'].errors, ['boom']);
  assert.equal(m1.runs[0].newRoutes, 2);
  const c1 = new CarryOver(m1);
  assert.equal(c1.exhausted('/home', 'button:a'), false, '/a still has an untried control');
  assert.equal(c1.exhausted('/home', 'button:b'), false, 'untried in memory');
  assert.deepEqual(m1.targets.map((t) => t.route), ['/a']);
  const g2 = new ScreenGraph({templateSaturation: true});
  g2.observe('/a', 'x', [mk('deep', 0)], false, 0);
  g2.recordTransition('x', 'x', '/a', 'button:deep', 'deep', 'tap', false, 0);
  const m2 = mergeRun(m1, {runId: 'r2', graph: g2, trace: []});
  assert.deepEqual(m2.routes['/home'].tried, ['button:a'], 'earlier knowledge kept');
  assert.equal(m2.runs.length, 2);
  assert.deepEqual(m2.targets.map((t) => t.route), ['/a'], 'coverage fell (1 < 2): previous targets kept');
  assert.equal(new CarryOver(m2).exhausted('/home', 'button:a'), true, 'everything behind it is tried');
  assert.equal(m1.routes['/a'].tried.length, 0, 'merge is pure');
});
