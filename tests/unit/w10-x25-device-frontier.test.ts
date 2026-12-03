/**
 * W10 X2.5/X5.5 — the campaign frontier on the device path.
 *
 * `mobileExploreInputSchema` keeps `input.campaign.frontier` (validated, fail-closed), `frontierExploreOptions` turns it
 * into the core loop's `startRoute` jump and region `fence`, and the real core loop (`explore-core.ts`, fake driver)
 * keeps a fenced explorer in its regions. Without a frontier the run is byte-for-byte the X6.4 golden trace.
 */
import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {campaignSlotFrontierSchema, frontierExploreOptions, routeInRegion} from '../../packages/contracts/src/campaigns.ts';
import {flutterExplorerConfigSchema, mobileExploreInputSchema} from '../../packages/contracts/src/index.ts';
import {createExploreSession, runExploreLoop, type ExploreCoreOptions} from '../../packages/worker/src/engines/flutter/explore-core.ts';
import {resolvePlugins} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {realismApp, traceRun} from '../fixtures/w10-x64-realism-app.ts';

const golden = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/w10-x64-trace-golden.json'), 'utf8')).traces as Record<string, string>;
test.beforeEach(() => mock.timers.enable({apis: ['Date'], now: 1_800_000_000_000}));
test.afterEach(() => mock.timers.reset());

const BASE = {buildJobId: '00000000-0000-4000-8000-000000000025', buildSha256: 'c'.repeat(64)};
/** The `campaign` object exactly as `dispatchCampaign` writes it into a slot's job input. */
const slotCampaign = (frontier: Record<string, unknown>) => ({campaignId: '00000000-0000-4000-8000-0000000000c1', slotId: '00000000-0000-4000-8000-0000000000a1',
  ordinal: 3, arm: null, buildFamily: 'fam', frontier: {regions: ['me'], routes: ['/me', '/me/wallet'], stateIds: ['catalog:/me'], startRoute: '/me', seeded: true, ...frontier}});

test('X2.5 schema: the slot frontier survives the job schema; malformed frontiers are refused', () => {
  const parsed = mobileExploreInputSchema.parse({...BASE, campaign: slotCampaign({})});
  assert.deepEqual(parsed.campaign?.frontier, {regions: ['me'], routes: ['/me', '/me/wallet'], stateIds: ['catalog:/me'], startRoute: '/me', seeded: true});
  assert.equal((parsed.campaign as Record<string, unknown>).ordinal, undefined, 'keys the worker does not read are stripped');
  assert.equal(mobileExploreInputSchema.parse(BASE).campaign, undefined, 'outside campaigns: absent');
  // Every region key the planner produces is accepted.
  for (const r of ['feed', 'feed/post', 'feed/', 'feed#a', 'root', 'unknown', 'catalogue/books']) assert.ok(campaignSlotFrontierSchema.safeParse({regions: [r]}).success, r);
  // Fail-closed: a start route with an argument, wildcard, query, fragment or scheme; a region with whitespace.
  for (const startRoute of ['/shop/:id', '/inbox/*', '/me?x=1', '/me#top', 'https://example.test/', 'me', '/a b'])
    assert.equal(mobileExploreInputSchema.safeParse({...BASE, campaign: slotCampaign({startRoute})}).success, false, startRoute);
  assert.equal(mobileExploreInputSchema.safeParse({...BASE, campaign: slotCampaign({regions: ['a b']})}).success, false);
  assert.equal(mobileExploreInputSchema.safeParse({...BASE, campaign: slotCampaign({regions: Array.from({length: 401}, (_, i) => `r${i}`)})}).success, false);
  assert.equal(mobileExploreInputSchema.safeParse({...BASE, campaign: slotCampaign({seeded: 'yes'})}).success, false);
});

test('X2.5 options: start jump and fence only with a start route; `fence: false` keeps the jump only', () => {
  assert.deepEqual(frontierExploreOptions(undefined), {});
  assert.deepEqual(frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['me'], startRoute: null})), {});
  assert.deepEqual(frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['me'], startRoute: '/me'})), {startRoute: '/me', fence: {regions: ['me']}});
  assert.deepEqual(frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: [], startRoute: '/me'})), {startRoute: '/me'});
  assert.deepEqual(frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['me'], startRoute: '/me', fence: false})), {startRoute: '/me'});
  assert.deepEqual(frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['me'], startRoute: '/me', fenceMaxReturns: 2})), {startRoute: '/me', fence: {regions: ['me'], maxReturns: 2}});
  // `regionOf` names the home route's region `root`.
  assert.equal(routeInRegion('/', 'root'), true);
  assert.equal(routeInRegion('/root/x', 'root'), true);
  assert.equal(routeInRegion('/me', 'root'), false);
});

test('X2.5 core loop: without a frontier the trace is byte-for-byte the X6.4 golden (m9-baseline and w10)', async () => {
  assert.equal((await traceRun({profile: 'm9-baseline'})).json, golden['fake/m9-baseline']);
  assert.equal((await traceRun({profile: 'w10'})).json, golden['fake/w10']);
  // A frontier that yields no options (no start route) is the same run.
  assert.equal((await traceRun({profile: 'w10', extra: frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['me']}))})).json, golden['fake/w10']);
});

test('X2.5 core loop: a fenced explorer starts on its route and stays in its regions', async () => {
  const outside = (routes: string[]) => routes.filter(r => !routeInRegion(r, 'shop')).length;
  const opts = frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['shop'], startRoute: '/shop'}));
  for (const profile of ['m9-baseline', 'w10'] as const) {
    const fenced = await traceRun({profile, maxSteps: 30, extra: opts});
    const free = await traceRun({profile, maxSteps: 30});
    const freeStartOnly = await traceRun({profile, maxSteps: 30, extra: {startRoute: '/shop'}});
    const loopTrace = (r: typeof fenced) => r.session.trace;
    // The first explore step starts on /shop.
    assert.equal(loopTrace(fenced)[0].fromRoute, '/shop', profile);
    // Every step starts inside the region: leaving it is followed by a jump back (not a trace step).
    assert.ok(loopTrace(fenced).every(t => routeInRegion(t.fromRoute, 'shop')), `${profile}: ${loopTrace(fenced).map(t => t.fromRoute)}`);
    assert.ok(outside(loopTrace(fenced).map(t => t.fromRoute)) < outside(loopTrace(freeStartOnly).map(t => t.fromRoute)), profile);
    assert.notEqual(fenced.json, free.json);
  }
});

/** `traceRun`, keeping the loop result (its `frontier` summary becomes the report's `details.campaignFrontier`). */
async function loopRun(driver: FakeExploreDriver, extra: Record<string, unknown>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x25-'));
  try {
    const input = mobileExploreInputSchema.parse({...BASE, strategy: 'rule', authenticate: false, seed: 7});
    const cfg = flutterExplorerConfigSchema.parse({enabled: true, maxSteps: 30, maxMinutes: 2});
    const s = createExploreSession({job: {id: 'w10-x25', input: {}, project: {config: {}}}, input, cfg, ctx: {}, profile: 'w10', plugins: resolvePlugins('w10', driver, {}),
      dir, deviceProfile: 'fake-400x800dp', screen: driver.screen, runStartMs: Date.now(), deadline: Date.now() + 60_000, maxSteps: 30, maxMinutes: 2,
      goals: [], creds: {}, initialDisplayMode: '1x-light', ...extra} as ExploreCoreOptions);
    return {loop: await runExploreLoop(s), trace: s.trace};
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

test('X2.5 core loop: the fence reports its returns, and lifts when a jump fails or the cap is reached', async () => {
  const fenced = await loopRun(new FakeExploreDriver(realismApp, 'fake-x64'), frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['shop'], startRoute: '/shop'})));
  const f = fenced.loop.frontier!;
  assert.equal(f.startRoute, '/shop');
  assert.equal(f.startReached, true);
  assert.equal(f.fenced, true);
  assert.ok(f.fenceReturns > 0);
  assert.equal(f.fenceLifted, null);
  assert.equal(f.returns.length, f.fenceReturns);
  assert.ok(f.returns.every(r => !routeInRegion(r.fromRoute, 'shop')), 'every return came from outside the region');
  assert.equal((await loopRun(new FakeExploreDriver(realismApp, 'fake-x64'), {})).loop.frontier, undefined, 'no frontier: no summary');

  // The cap: after two returns the fence lifts, and later steps may leave /shop.
  const capped = await loopRun(new FakeExploreDriver(realismApp, 'fake-x64'), frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['shop'], startRoute: '/shop', fenceMaxReturns: 2})));
  assert.equal(capped.loop.frontier!.fenceReturns, 2);
  assert.equal(capped.loop.frontier!.fenceLifted, 'max-returns');
  assert.ok(capped.trace.some(t => !routeInRegion(t.fromRoute, 'shop')));

  // A start route the app cannot reach: no jump, so the fence never turns on (the run is the start-less run).
  class NoNav extends FakeExploreDriver { override async navigate(route: string) { return {navigated: false, route, error: 'no bridge'}; } }
  const opts = frontierExploreOptions(campaignSlotFrontierSchema.parse({regions: ['shop'], startRoute: '/shop'}));
  const noNav = await traceRun({profile: 'w10', maxSteps: 30, driver: new NoNav(realismApp, 'fake-x64'), extra: opts});
  assert.equal(noNav.json, (await traceRun({profile: 'w10', maxSteps: 30, driver: new NoNav(realismApp, 'fake-x64')})).json);

  // The first jump works, every later one fails: the fence lifts at the first failed return.
  class OneNav extends FakeExploreDriver {
    calls = 0;
    override async navigate(route: string) { return ++this.calls === 1 ? super.navigate(route) : {navigated: false, route, error: 'bridge gone'}; }
  }
  const one = new OneNav(realismApp, 'fake-x64');
  const lifted = await loopRun(one, opts);
  assert.equal(one.calls, 2, 'one start jump, one failed return, then no more jumps');
  assert.equal(lifted.loop.frontier!.fenceLifted, 'jump-failed');
  assert.equal(lifted.loop.frontier!.fenceReturns, 0);
});
