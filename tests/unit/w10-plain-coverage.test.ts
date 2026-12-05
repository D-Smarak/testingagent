import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {mulberry32} from '../../packages/contracts/src/experiment-stats.ts';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp, type FakeControl} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {buildW10PluginSet} from '../../packages/worker/src/engines/flutter/explore-w10.ts';

const SEEDS = [1, 7, 19, 42, 105];
const STEPS = 210;
const POST_TOOLS = [
  [['Edit post', '/edit'], ['Draft history', '/history'], ['Preview', '/preview']],
  [['Report post', '/report'], ['Save post', '/save'], ['Share post', '/share']],
  [['Read transcript', '/transcript'], ['View sources', '/sources'], ['See credits', '/credits']],
] as const;
const TABS = [['Discover', '/discover'], ['Inbox', '/inbox'], ['Me', '/me']] as const;

function app(seed: number): FakeApp {
  const random = mulberry32(seed);
  const posts = Array.from({length: 12}, (_, i) => i);
  for (let i = posts.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [posts[i], posts[j]] = [posts[j], posts[i]];
  }
  const screens: FakeApp['screens'] = {};
  const rows: FakeControl[] = posts.map((post, row) => {
    const detail = `/post/${post}`;
    const author = `/user/${post}`;
    const tools = POST_TOOLS[post % POST_TOOLS.length];
    const actions = tools.map<FakeControl>(([label, to], i) => {
      screens[to] = {controls: []};
      // The first two buttons share a coarse grid cell. Different kinds of posts use the same layout.
      const x = 48 + i * 54;
      return {label, to, rect: [x, 174, x + 48, 222]};
    });
    screens[detail] = {controls: [...actions, {label: `Author @writer${post}`, to: author, rect: [40, 70, 180, 126]}]};
    screens[author] = {controls: []};
    const y = 70 + row * 52;
    return {label: `Open article ${post}`, to: detail, rect: [20, y, 380, y + 48]};
  });
  const tabs: FakeControl[] = TABS.map(([label, to], i) => {
    const subpage = `${to}/settings`;
    screens[to] = {controls: [{label: 'Settings', to: subpage}]};
    screens[subpage] = {controls: []};
    return {label, to, rect: [i * 130, 738, (i + 1) * 130, 790]};
  });
  screens['/home'] = {controls: [...rows, ...tabs]};
  return {start: '/home', screens};
}

async function run(seed: number, profile: 'm9-baseline' | 'w10') {
  const driver = new FakeExploreDriver(app(seed), 'fake-1', {seed});
  const plugins = profile === 'w10' ? buildW10PluginSet({driverKind: 'fake', seed, config: {levels: []}}).plugins : undefined;
  const dir = mkdtempSync(path.join(tmpdir(), 'ta-plain-coverage-'));
  try {
    const session = createExploreSession({
      job: {id: 'w10-plain-coverage', input: {}, project: {config: {}}},
      input: mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-000000000001', buildSha256: 'a'.repeat(64),
        strategy: 'rule', authenticate: false, seed}),
      cfg: flutterExplorerConfigSchema.parse({enabled: true, maxSteps: STEPS}), ctx: {}, profile,
      plugins: resolvePlugins(profile, driver, plugins), dir, deviceProfile: 'fake', screen: driver.screen,
      runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: STEPS, maxMinutes: 1, goals: [], creds: {}, initialDisplayMode: '1x-light',
    });
    await runExploreLoop(session);
    assert.equal(session.trace.length, STEPS);
    return session.graph.routes;
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

test('plain w10 reaches the post tools and tabs within the same step budget as m9-baseline', async t => {
  const coverage = await Promise.all(SEEDS.map(async seed => ({seed, baseline: await run(seed, 'm9-baseline'), plain: await run(seed, 'w10')})));
  for (const {seed, baseline, plain} of coverage) t.diagnostic(`seed ${seed}: m9-baseline ${baseline.size}, plain w10 ${plain.size}`);
  const expected = ['/home', '/post/:id', '/user/:id', ...POST_TOOLS.flatMap(tools => tools.map(([, route]) => route)),
    ...TABS.flatMap(([, route]) => [route, `${route}/settings`])];
  for (const {seed, baseline, plain} of coverage) {
    assert.deepEqual(expected.filter(route => !baseline.has(route)), [], `seed ${seed}: baseline fixture calibration`);
    assert.deepEqual(expected.filter(route => !plain.has(route)), [], `seed ${seed}: plain w10 missed routes within ${STEPS} steps`);
  }
});
