import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins, type ExplorePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {ScreenGraph, type ExploreAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {actionKeyFor} from '../../packages/worker/src/engines/flutter/explore-rank.ts';
import {buildW10PluginSet} from '../../packages/worker/src/engines/flutter/explore-w10.ts';

/**
 * P2 1205 `w10+L2L3/seed-1` shape: a home feed whose tiles open `/post/:id` instances; each post shows an author link
 * and a tag chip labelled for that instance, and the author and tag pages link on to more posts (unbounded content).
 * The four bottom tabs and their sub-screens are the frontier the walker must still reach.
 */
const SYL = ['ka', 'mo', 'ri', 'sa', 'tu', 'ne', 'pa', 'lo', 'vi', 'gu', 'he', 'da'];
const word = (k: number) => SYL[k % 12] + SYL[Math.floor(k / 12) % 12] + SYL[Math.floor(k / 144) % 12];
const N = 400;
const TABS = ['Discover', 'Live', 'Inbox', 'Me'];
function feedApp(): FakeApp {
  const screens: FakeApp['screens'] = {
    '/home': {controls: [1, 2, 3].map((k) => ({label: `Story ${word(k)} valley`, to: `/post/${k}`})).concat(TABS.map((t) => ({label: t, to: `/${t.toLowerCase()}`})))},
  };
  for (let k = 1; k < N; k++) {
    screens[`/post/${k}`] = {controls: [{label: `Author ${word(k + 7)}`, to: `/user/${k}`}, {label: `#${word(k + 3)}`, to: `/tag/${k}`}, {label: 'Like'}]};
    screens[`/user/${k}`] = {controls: [{label: `Story ${word(k + 11)} river`, to: `/post/${(k * 3) % (N - 1) + 1}`}, {label: `Story ${word(k + 13)} hill`, to: `/post/${(k * 5) % (N - 1) + 1}`}]};
    screens[`/tag/${k}`] = {controls: [{label: `Story ${word(k + 17)} lake`, to: `/post/${(k * 7) % (N - 1) + 1}`}]};
  }
  for (const t of TABS) {
    const r = `/${t.toLowerCase()}`;
    screens[r] = {controls: [{label: `${t} first`, to: `${r}/a`}, {label: `${t} second`, to: `${r}/b`}]};
    screens[`${r}/a`] = {controls: []};
    screens[`${r}/b`] = {controls: []};
  }
  return {start: '/home', screens};
}
const TAB_ROUTES = TABS.flatMap((t) => [`/${t.toLowerCase()}`, `/${t.toLowerCase()}/a`, `/${t.toLowerCase()}/b`]);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-frontier-sat-'));
test.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));

const STEPS = 80;
function options(driver: FakeExploreDriver, plugins: ExplorePlugins, profile: 'w10' | 'm9-baseline'): ExploreCoreOptions {
  return {
    job: {id: 'w10-frontier-sat', input: {}, project: {config: {}}},
    input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64), strategy: 'rule', authenticate: false, seed: 1}),
    cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps: STEPS, maxMinutes: 2}), ctx: {}, profile, plugins,
    dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')), deviceProfile: 'fake', screen: driver.screen,
    runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: STEPS, maxMinutes: 2, goals: [], creds: {}, initialDisplayMode: '1x-light',
  };
}

async function run(levels: ('L2' | 'L3')[]) {
  const driver = new FakeExploreDriver(feedApp());
  const set = buildW10PluginSet({driverKind: 'fake', seed: 1, config: {levels}});
  // Warm L2 statistics: feed tiles paid well on earlier slots (as on the device).
  set.ranker.importLearnStats([1, 2, 3].map((k) =>
    ({level: 'L2' as const, key: actionKeyFor('/home', {kind: 'button', label: `Story ${word(k)} valley`, hint: '', identifier: ''} as ExploreAction), n: 50, mean: 3})));
  const s = createExploreSession(options(driver, resolvePlugins('w10', driver, set.plugins), 'w10'));
  await runExploreLoop(s);
  return {s, routes: new Set(s.trace.flatMap((r) => [r.fromRoute, r.toRoute]))};
}

test('frontier saturation: w10 with L2+L3 reaches every tab route despite unbounded instance-labelled content', async () => {
  const {routes} = await run(['L2', 'L3']);
  const missing = TAB_ROUTES.filter((r) => !routes.has(r));
  assert.deepEqual(missing, [], `w10+L2L3 missed ${missing.join(' ')}; reached ${[...routes].join(' ')}`);
});

test('frontier saturation: plain w10 reaches every tab route too', async () => {
  const {routes} = await run([]);
  const missing = TAB_ROUTES.filter((r) => !routes.has(r));
  assert.deepEqual(missing, [], `w10 missed ${missing.join(' ')}`);
});

test('ScreenGraph template saturation: a slot exercised on one instance is not frontier on the next; off by default', () => {
  const mk = (label: string, i: number): ExploreAction => ({id: `a${i}`, kind: 'button', label, hint: '', identifier: '', enabled: true,
    center: [200, 300 + i * 180], box: {left: 0, top: 250 + i * 180, right: 400, bottom: 350 + i * 180}, controlKey: `button:${label}`} as unknown as ExploreAction);
  for (const on of [true, false]) {
    const g = new ScreenGraph({templateSaturation: on});
    g.observe('/post/:id', 's1', [mk('author asha', 0), mk('like', 1)], false, 1);
    g.recordTransition('s1', 'u1', '/post/:id', 'button:author asha', 'author asha', 'tap', true, 1);
    g.recordTransition('s1', 's1', '/post/:id', 'button:like', 'like', 'tap', false, 2);
    const n2 = g.observe('/post/:id', 's2', [mk('author bikash', 0), mk('like', 1), mk('report', 2)], false, 3).node;
    const untried = n2.actionKeys.filter((k) => g.isUntried(n2, k));
    assert.deepEqual(untried, on ? ['button:report'] : ['button:author bikash', 'button:like', 'button:report']);
    // A non-parameterized route keeps per-state accounting.
    g.observe('/home', 'h1', [mk('a', 0)], false, 4);
    g.recordTransition('h1', 's1', '/home', 'button:a', 'a', 'tap', true, 4);
    const h2 = g.observe('/home', 'h2', [mk('b', 0)], false, 5).node;
    assert.deepEqual(h2.actionKeys.filter((k) => g.isUntried(h2, k)), ['button:b']);
  }
});
