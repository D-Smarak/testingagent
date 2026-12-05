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
import {buildW10PluginSet, l2Candidates} from '../../packages/worker/src/engines/flutter/explore-w10.ts';

/**
 * P9 `0179921a-seed-1` shape: a feed tile opens a post cluster (post, comments, tag, user) whose screens all link back
 * into each other and whose content changes on every visit (new state ids on visited routes), so each tap into the
 * cluster pays a new-cell reward. The bottom tabs and their sub-screens are the unvisited frontier.
 */
const MOODS = ['calm', 'busy'];
function clusterApp(): FakeApp {
  const tabs = ['Discover', 'Live', 'Inbox', 'Me'];
  const screens: FakeApp['screens'] = {
    '/home': {controls: [{label: 'Rain in the valley', to: '/post'}, ...tabs.map((t) => ({label: t, to: `/${t.toLowerCase()}`}))]},
    '/post': {controls: [{label: 'View comments', to: '/comments'}, {label: 'monsoon', to: '/tag'}, {label: 'Asha Gurung', to: '/user'}, {label: 'Share'}, {label: 'Save'}, {label: 'Report'}]},
    '/comments': {controls: [{label: 'Feed', to: '/home'}, {label: 'Rain in the valley', to: '/post'}]},
    '/tag': {controls: [{label: 'Feed', to: '/home'}, {label: 'Rain in the valley', to: '/post'}, {label: 'Asha Gurung', to: '/user'}]},
    '/user': {controls: [{label: 'Feed', to: '/home'}, {label: 'Rain in the valley', to: '/post'}, {label: 'monsoon', to: '/tag'}]},
  };
  for (const t of tabs) {
    const r = `/${t.toLowerCase()}`;
    screens[r] = {controls: [{label: `${t} first`, to: `${r}/a`}, {label: `${t} second`, to: `${r}/b`}]};
    screens[`${r}/a`] = {controls: []};
    screens[`${r}/b`] = {controls: []};
  }
  return {start: '/home', screens};
}
const CLUSTER = new Set(['/home', '/post', '/comments', '/tag', '/user']);

/** Cluster screens show a mood badge that changes on every arrival (like the live counters on the real post screen). */
class LiveFeedDriver extends FakeExploreDriver {
  private visits = 0;
  private last = '';
  override async observe() {
    const route = this.route;
    const arrived = route !== this.last;
    this.last = route;
    if (CLUSTER.has(route) && arrived) {
      const screen = this.app.screens[route];
      screen.text = [];
      const base = screen.controls.filter((c) => !c.label.startsWith('Mood '));
      screen.controls = [...base, {label: `Mood ${MOODS[this.visits++ % MOODS.length]}`}];
    }
    return super.observe();
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-l2-frontier-'));
test.after(() => fs.rmSync(tmpRoot, {recursive: true, force: true}));

const STEPS = 45;
function options(driver: FakeExploreDriver, plugins: ExplorePlugins): ExploreCoreOptions {
  return {
    job: {id: 'w10-l2-frontier', input: {}, project: {config: {}}},
    input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64), strategy: 'rule', authenticate: false, seed: 1}),
    cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps: STEPS, maxMinutes: 2}), ctx: {}, profile: 'w10', plugins,
    dir: fs.mkdtempSync(path.join(tmpRoot, 'run-')), deviceProfile: 'fake', screen: driver.screen,
    runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: STEPS, maxMinutes: 2, goals: [], creds: {}, initialDisplayMode: '1x-light',
  };
}

/** Warm L2 statistics (as pooled from earlier slots): every cluster link paid well, as it did on the device. */
const CLUSTER_LINKS: [string, string][] = [['/home', 'Rain in the valley'], ['/comments', 'Rain in the valley'], ['/tag', 'Rain in the valley'],
  ['/user', 'Rain in the valley'], ['/post', 'View comments'], ['/post', 'monsoon'], ['/post', 'Asha Gurung'], ['/tag', 'Asha Gurung'], ['/user', 'monsoon']];

async function run(levels: ('L2' | 'L3')[]) {
  const driver = new LiveFeedDriver(clusterApp());
  const set = buildW10PluginSet({driverKind: 'fake', seed: 1, config: {levels}});
  set.ranker.importLearnStats(CLUSTER_LINKS.map(([route, label]) =>
    ({level: 'L2' as const, key: actionKeyFor(route, {kind: 'button', label, hint: '', identifier: ''} as ExploreAction), n: 50, mean: 3})));
  const s = createExploreSession(options(driver, resolvePlugins('w10', driver, set.plugins)));
  await runExploreLoop(s);
  const routes = new Set(s.trace.flatMap((r) => [r.fromRoute, r.toRoute]));
  return {s, routes};
}

test('L2 frontier: L2+L3 covers at least as many routes as the rule-only walker on a rewarding cluster with unvisited tabs', async () => {
  const rule = await run([]);
  const ranked = await run(['L2', 'L3']);
  assert.ok(rule.routes.size >= 14, `rule-only reaches the tabs: ${[...rule.routes].join(' ')}`);
  assert.ok(ranked.routes.size >= rule.routes.size, `L2+L3 ${ranked.routes.size} [${[...ranked.routes].join(' ')}] < rule ${rule.routes.size}`);
  // L2 never re-taps an already-exercised control in place of a frontier move.
  for (const [i, rec] of ranked.s.trace.entries()) {
    if (rec.source !== 'l2') continue;
    const label = 'label' in rec.action ? rec.action.label : '';
    const earlier = ranked.s.trace.slice(0, i).some((p) => p.fromRoute === rec.fromRoute && 'label' in p.action && p.action.label === label);
    assert.ok(!earlier, `step ${rec.step}: L2 re-tapped "${label}" on ${rec.fromRoute}`);
  }
});

test('L2 frontier: steps chosen by L2 are recorded with source "l2", rule steps keep "rule"', async () => {
  const {s} = await run(['L2', 'L3']);
  const l2 = s.trace.filter((r) => (r.reason ?? '').startsWith('[L2 ranked]'));
  assert.equal(s.w10.l2Overrides, l2.length);
  for (const r of l2) assert.equal(r.source, 'l2', r.reason);
  for (const r of s.trace.filter((x) => x.source === 'rule')) assert.ok(!(r.reason ?? '').includes('[L2 ranked]'), r.reason);
});

test('l2Candidates: only route-new controls; a BFS hop or re-tap on a visited route is kept as the only candidate', () => {
  const g = new ScreenGraph();
  const mk = (label: string, i: number): ExploreAction => ({id: `a${i}`, kind: 'button', label, hint: '', identifier: '', enabled: true,
    center: [100, 300 + i * 100], box: {left: 0, top: 250 + i * 100, right: 200, bottom: 350 + i * 100}, controlKey: `button|${label}`, selector: {}} as unknown as ExploreAction);
  const [tile, tab, back] = [mk('Tile', 0), mk('Tab', 1), mk('Back', 2)];
  g.observe('/post', '/post#1', [tile, tab, back], false, 1);
  g.recordTransition('/post#1', '/comments#1', '/post', tile.controlKey, 'Tile', 'tap', true, 1);
  g.observe('/post', '/post#2', [tile, tab, back], false, 2);
  // Tile was tried on /post (in another state): never offered next to a route-new pick.
  assert.deepEqual(l2Candidates(g, '/post#2', '/post', [tile, tab, back], tab).map((a) => a.label), ['Tab', 'Back']);
  // The pick is itself not route-new (BFS hop or re-tap): L2 keeps it.
  assert.deepEqual(l2Candidates(g, '/post#2', '/post', [tile, tab, back], tile).map((a) => a.label), ['Tile']);
});
