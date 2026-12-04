import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import type {NavGraph} from '../../packages/contracts/src/route-unlockers.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp, type FakeControl} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';

/** A hub with `branches` chains of `depth` screens; every chain screen carries `dead` extra controls that go nowhere. */
function deepApp(branches: number, depth: number, dead: (b: number, d: number) => number): FakeApp {
  const screens: FakeApp['screens'] = {'/home': {controls: Array.from({length: branches}, (_, b): FakeControl => ({label: `Branch ${b}`, to: `/b${b}/d0`}))}};
  for (let b = 0; b < branches; b++) {
    for (let d = 0; d < depth; d++) {
      // The way deeper comes first, so the walker leaves the dead controls of each screen untried behind it.
      const controls: FakeControl[] = d + 1 < depth ? [{label: `Deeper ${b}.${d}`, to: `/b${b}/d${d + 1}`}] : [];
      for (let k = 0; k < dead(b, d); k++) {
        controls.push({label: `Item ${b}.${d}.${k}`, to: `/b${b}/side${d}x${k}`});
        screens[`/b${b}/side${d}x${k}`] = {controls: []};
      }
      screens[`/b${b}/d${d}`] = {controls};
    }
  }
  return {start: '/home', screens};
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-y12-'));
test.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));

async function run(app: FakeApp, opts: {profile?: 'm9-baseline' | 'w10'; returnByRecipe?: unknown; maxSteps?: number; navGraph?: NavGraph}) {
  const driver = new FakeExploreDriver(app);
  const profile = opts.profile ?? 'w10';
  const maxSteps = opts.maxSteps ?? 40;
  const o: ExploreCoreOptions = {
    job: {id: 'w11-y12', input: {}, project: {config: {}}},
    input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64), strategy: 'rule', authenticate: false}),
    cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps, maxMinutes: 2, ...(opts.returnByRecipe === undefined ? {} : {returnByRecipe: opts.returnByRecipe})}),
    ctx: {}, profile, plugins: resolvePlugins(profile, driver), dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')),
    deviceProfile: 'fake-400x800dp', screen: driver.screen, runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps, maxMinutes: 2,
    goals: [], creds: {}, initialDisplayMode: '1x-light', ...(opts.navGraph ? {navGraph: opts.navGraph} : {}),
  };
  const s = createExploreSession(o);
  await runExploreLoop(s);
  const routes = new Set(s.trace.flatMap(r => [r.fromRoute, r.toRoute]));
  return {s, routes, sig: s.trace.map(r => `${r.source}|${r.fromState}>${r.action.kind}:${'label' in r.action ? r.action.label : ''}>${r.toState}`)};
}

const deep = () => deepApp(4, 6, (b, d) => (d % 2 === 1 ? 4 + b : 0));

test('Y1.2 flag on: the walker returns to the frontier by recipe and reaches more routes in the same step budget', async () => {
  const off = await run(deep(), {});
  const on = await run(deep(), {returnByRecipe: {stallSteps: 3}});
  assert.equal(off.s.w10.recipeReturns, 0);
  assert.ok(on.s.w10.recipeReturns >= 1, 'at least one return by recipe');
  assert.ok(on.routes.size > off.routes.size, `routes with the flag ${on.routes.size} > without ${off.routes.size}`);
  assert.equal(on.s.trace.length, off.s.trace.length, 'same step budget');
  const recs = on.s.trace.filter(r => r.source === 'recipe');
  assert.equal(recs.filter(r => r.recipe?.ok).length, on.s.w10.recipeReturns, 'every successful return is counted in s.w10');
  for (const r of recs) {
    assert.equal(r.action.kind, 'relaunch');
    assert.match(r.reason ?? '', /^\[return-by-recipe (stall|relaunch)\]/);
    assert.ok(r.recipe && r.recipe.steps.length >= 0);
  }
  assert.ok(recs.some(r => (r.recipe?.steps.length ?? 0) >= 2), 'a deep cell was reached by replaying a multi-step recipe');
  // The trace stays continuous: each record starts where the previous one ended.
  for (let i = 1; i < on.s.trace.length; i++) assert.equal(on.s.trace[i].fromState, on.s.trace[i - 1].toState);
});

test('Y1.2 flag off: the trace is identical to today (default, explicit false, and m9-baseline with the flag set)', async () => {
  const base = await run(deep(), {});
  const explicitOff = await run(deep(), {returnByRecipe: false});
  assert.deepEqual(explicitOff.sig, base.sig);
  assert.equal(base.s.addressed.length, 0, 'no addressed copy is kept with the flag off');
  assert.ok(!base.s.trace.some(r => r.source === 'recipe'));
  const m9 = await run(deep(), {profile: 'm9-baseline'});
  const m9Flag = await run(deep(), {profile: 'm9-baseline', returnByRecipe: {stallSteps: 3}});
  assert.deepEqual(m9Flag.sig, m9.sig, 'm9-baseline ignores the flag');
  assert.equal(m9Flag.s.w10.recipeReturns, 0);
});

test('Y1.2 config: off by default; `true` means the defaults (15-step stall, 40 returns); bounds are enforced', () => {
  assert.equal(flutterExplorerConfigSchema.parse({enabled: true}).returnByRecipe, false);
  assert.equal(flutterExplorerConfigSchema.parse({enabled: true, returnByRecipe: true}).returnByRecipe, true);
  assert.deepEqual(flutterExplorerConfigSchema.parse({enabled: true, returnByRecipe: {}}).returnByRecipe, {stallSteps: 15, maxReturns: 40});
  assert.throws(() => flutterExplorerConfigSchema.parse({enabled: true, returnByRecipe: {stallSteps: 0}}));
});

test('Y1.2 default stall of 15 steps: a short run does not return', async () => {
  const r = await run(deep(), {returnByRecipe: true});
  assert.equal(r.s.w10.recipeReturns, 0);
});

test('Y1.2 route unlockers: with no frontier a recipe can reach, the walker goes to the nearest opener of an unreached route', async () => {
  const app: FakeApp = {start: '/home', screens: {
    '/home': {controls: [{label: 'Open A', to: '/a'}]},
    '/a': {controls: [{label: 'Dive', to: '/a/deep'}]},
    '/a/deep': {controls: []},
  }};
  const route = (path: string) => ({path, file: 'lib/r.dart', line: 1, params: [], argumentKind: 'none' as const});
  const navGraph: NavGraph = {
    routes: [route('/home'), route('/a'), route('/a/deep'), route('/vault')],
    edges: [{fromScreen: 'A', fromRoutes: ['/a'], toRoute: '/vault', via: 'context.go', file: 'lib/a.dart', line: 3, passesArgument: false}],
    apiCalls: [], argumentRoutes: [], paramRoutes: [], unresolved: [],
  };
  const off = await run(app, {maxSteps: 14, navGraph});
  const on = await run(app, {maxSteps: 14, navGraph, returnByRecipe: {stallSteps: 2}});
  assert.ok(!off.s.trace.some(r => r.source === 'recipe'));
  const unlock = on.s.trace.filter(r => r.source === 'recipe' && /opener \/a of unreached \/vault/.test(r.reason ?? ''));
  assert.equal(unlock.length, 1, 'the unreached route is attempted once');
  assert.equal(unlock[0].toRoute, '/a');
  assert.equal(unlock[0].recipe?.ok, true);
  assert.ok(on.s.w10.recipeReturns >= 1);
  // Without a nav graph the same run makes no unlock return.
  const noGraph = await run(app, {maxSteps: 14, returnByRecipe: {stallSteps: 2}});
  assert.ok(!noGraph.s.trace.some(r => /unreached/.test(r.reason ?? '')));
});

test('Y1.2 failed replay: a recipe that cannot be replayed is recorded as failed, counted apart, and not retried', async () => {
  const app = deep();
  const driver = new FakeExploreDriver(app);
  // A driver whose taps silently stop working after the first relaunch makes every replay fail.
  let relaunches = 0;
  const origRelaunch = driver.relaunch.bind(driver);
  driver.relaunch = async () => { relaunches++; await origRelaunch(); };
  const origAct = driver.act.bind(driver);
  driver.act = async (step, target, signal, ctx) => (relaunches > 0 && step.kind === 'tap' ? {performed: true, inputVia: 'sim' as const, elapsedMs: 1} : origAct(step, target, signal, ctx));
  const profile = 'w10' as const;
  const o: ExploreCoreOptions = {
    job: {id: 'w11-y12-fail', input: {}, project: {config: {}}},
    input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64), strategy: 'rule', authenticate: false}),
    cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps: 30, maxMinutes: 2, returnByRecipe: {stallSteps: 3}}),
    ctx: {}, profile, plugins: resolvePlugins(profile, driver), dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')),
    deviceProfile: 'fake-400x800dp', screen: driver.screen, runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: 30, maxMinutes: 2,
    goals: [], creds: {}, initialDisplayMode: '1x-light',
  };
  const s = createExploreSession(o);
  await runExploreLoop(s);
  const failed = s.trace.filter(r => r.source === 'recipe' && r.recipe?.ok === false);
  assert.ok(failed.length >= 1);
  assert.equal(s.w10.recipeReturnFails, failed.length);
  const goals = failed.map(r => r.recipe?.route);
  assert.equal(new Set(goals).size, goals.length, 'a cell whose replay failed is not retried');
});
