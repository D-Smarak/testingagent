import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {learnedLine, type ExploreMemoryStore} from '../../packages/worker/src/engines/flutter/explore-memory.ts';
import {emptyMemory, mergeRun} from '../../packages/contracts/src/exploration-memory.ts';
import {buildW10PluginSet} from '../../packages/worker/src/engines/flutter/explore-w10.ts';

/** D-42: every run updates exploration memory, says what it learned, and the next run on the same app starts from it. */
function app(): FakeApp {
  const screens: FakeApp['screens'] = {'/home': {controls: ['a', 'b', 'c'].map(t => ({label: `Tab ${t}`, to: `/${t}`}))}};
  for (const t of ['a', 'b', 'c']) {
    screens[`/${t}`] = {controls: ['x', 'y', 'z'].map(c => ({label: `${t} ${c}`, to: `/${t}/${c}`})).concat([{label: `${t} nothing`} as any])};
    for (const c of ['x', 'y', 'z']) screens[`/${t}/${c}`] = {controls: [{label: 'Like'}]};
  }
  return {start: '/home', screens};
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-learned-'));
test.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));
const STEPS = 12;

function store() {
  let snapshot = emptyMemory();
  const loaded: ReturnType<typeof emptyMemory>[] = [];
  return {
    get snapshot() { return snapshot; },
    loaded,
    client(id: string): ExploreMemoryStore {
      return {
        load: async () => { const copy = structuredClone(snapshot); loaded.push(copy); return copy; },
        merge: async contribution => (snapshot = mergeRun(snapshot, id, contribution)),
      };
    },
  };
}

async function run(id: string, memory: ExploreMemoryStore) {
  const driver = new FakeExploreDriver(app());
  const set = buildW10PluginSet({driverKind: 'fake', seed: 1});
  const o: ExploreCoreOptions = {
    job: {id, input: {}, project: {config: {}}},
    input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'b'.repeat(64), strategy: 'rule', authenticate: false, seed: 1}),
    cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps: STEPS, maxMinutes: 2, carryOver: true}), ctx: {}, profile: 'w10',
    plugins: resolvePlugins('w10', driver, set.plugins),
    dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')), deviceProfile: 'fake', screen: driver.screen,
    runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: STEPS, maxMinutes: 2, goals: [], creds: {}, initialDisplayMode: '1x-light',
    targetId: 'learned-unit', explorationMemory: memory,
  };
  const s = createExploreSession(o);
  await runExploreLoop(s);
  return s;
}

test('each run reports "learned this run" and the next run starts from what the previous one saved', async () => {
  const mem = store();
  const r1 = await run('r1', mem.client('r1'));
  const first = r1.carrySummary!;
  assert.equal(first.status, 'saved');
  assert.deepEqual(first.startedFrom, {runs: 0, routes: 0, lastRunId: null}, 'the first run starts cold');
  assert.ok(first.controlsTried > 0);
  assert.match(first.learned, /^learned this run: \d+ new of \d+ routes reached, \d+ controls tried, .* memory now \d+ routes after run 1 .*started from 0 routes of 0 earlier runs\)$/);
  assert.equal(first.learned, learnedLine(first));
  const savedAfter1 = Object.keys(mem.snapshot.routes).length;
  assert.equal(first.cumulativeRoutes, savedAfter1);

  const r2 = await run('r2', mem.client('r2'));
  const second = r2.carrySummary!;
  // The second run loaded exactly the memory the first run saved, before its first step.
  assert.equal(mem.loaded.length, 2);
  assert.deepEqual(mem.loaded[1].runs.map(r => r.runId), ['r1']);
  assert.equal(Object.keys(mem.loaded[1].routes).length, savedAfter1);
  assert.deepEqual(second.startedFrom, {runs: 1, routes: savedAfter1, lastRunId: 'r1'});
  assert.equal(second.runIndex, 2);
  assert.match(second.learned, new RegExp(`after run 2 .*started from ${savedAfter1} routes of 1 earlier run\\)$`));
  assert.ok((second.cumulativeRoutes ?? 0) >= savedAfter1, 'memory never shrinks');
  // The rule walker used the memory: it did not spend the new budget re-trying what run 1 exhausted first.
  assert.notDeepEqual(r2.trace.map(step => step.action), r1.trace.map(step => step.action));
});

test('the learned line says plainly when nothing was saved', () => {
  const base = {store: 'provided' as const, runIndex: null, routesReached: 4, newRoutes: null, cumulativeRoutes: null, targets: [], targetsReached: 0,
    nextTargets: null, startedFrom: {runs: 2, routes: 9, lastRunId: 'r2'}, controlsTried: 3, newDeadControls: 0};
  assert.equal(learnedLine({...base, status: 'merge-failed'}), 'learned this run: nothing saved, the memory merge failed (4 routes reached)');
  assert.match(learnedLine({...base, status: 'load-failed', runIndex: 3, cumulativeRoutes: 11}), /did not start from it; memory now 11 routes after run 3$/);
});
