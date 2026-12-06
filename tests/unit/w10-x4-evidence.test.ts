import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {deriveSeed} from '../../packages/contracts/src/experiment-stats.ts';
import {levelFor} from '../../packages/contracts/src/finding-rank.ts';
import {registerDefaultChecks} from '../../packages/worker/src/engines/flutter/checks/index.ts';
import {CheckRegistry, resolvePlugins, type ExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {
  DEFAULT_EVIDENCE_CONFIG, FindingRecorder, credsSecretResolver, findingCards, levelHistogram, levelReportFindings, promoteByReplay, recipeToHumanSteps,
  replayOnce, resolveEvidenceConfig, type CleanRoom, type LadderFinding,
} from '../../packages/worker/src/engines/flutter/finding-evidence.ts';
import {createGym} from '../../packages/worker/src/gym/gym-driver.ts';
import {runExploreLoop} from '../../packages/worker/src/gym/gym-explore.ts';
import {gymDefaultChecks} from '../../packages/worker/src/gym/gym-checks.ts';
import {DEFAULT_TIMING, GYM_SHAPE_VERSION, type GymShape} from '../../packages/worker/src/gym/shape-model.ts';
// ---- Fake app: a deterministic planted bug, a flaky crash, a decoy, and a clean screen -------------------------------

const FAKE_APP: FakeApp = {start: '/home', screens: {
  '/home': {controls: [{label: 'Orders', to: '/orders'}, {label: 'Status', to: '/status'}, {label: 'Lucky', crashP: 0.5}, {label: 'Help', to: '/help'}]},
  // Planted: the Flutter error screen on /orders (deterministic: every visit).
  '/orders': {controls: [], errorScreen: true},
  // Decoy (specified behaviour in the synthetic requirements): the literal word "null" is the product's name here.
  '/status': {controls: [], text: ['Status: null']},
  // Clean: a validation hint the technical-text family must not flag.
  '/help': {controls: [], text: ['Error: enter 6 digits']},
}};

/** A synthetic ground truth for the fake app (never the fixture's): one plant, one decoy. */
const FAKE_TRUTH = {
  plants: [{id: 'FAKE-P1', family: 'error-screens-technical-text', route: '/orders'}],
  decoys: [{id: 'FAKE-D1', route: '/status', requirement: 'the plan is literally named "null"'}],
};

const fakeChecks = () => registerDefaultChecks(new CheckRegistry(), ['technical-text']);

/** Explore the fake app with the driver-agnostic gym loop, the recorder wrapped around driver and checks. */
async function exploreFake(seed: number, config = {}) {
  const raw = new FakeExploreDriver(FAKE_APP, 'fake-1', {screenshots: true, seed});
  const recorder = new FindingRecorder({config});
  const driver = recorder.wrapDriver(raw);
  const plugins = resolvePlugins('w10', driver, {checks: recorder.wrapChecks(fakeChecks())});
  const res = await runExploreLoop(plugins, {maxSteps: 20, budgetMs: 10 * 60_000, seed});
  await recorder.flush();
  return {recorder, res, raw};
}

/** Clean room for the fake: a fresh instance per attempt (its own seeded PRNG). */
const fakeCleanRoom = (base: number): CleanRoom & {opened: number} => ({
  name: 'fake: fresh instance', opened: 0,
  async restore(attempt) { this.opened++; return new FakeExploreDriver(FAKE_APP, 'fake-1', {screenshots: true, seed: deriveSeed(base, `replay:${attempt}`)}); },
});

/** A seed whose exploration saw the flaky crash (the Lucky tap crashed in the run). */
async function seedWithCrash(): Promise<{seed: number; run: Awaited<ReturnType<typeof exploreFake>>}> {
  for (let seed = 1; seed < 200; seed++) {
    const run = await exploreFake(seed);
    if (run.recorder.findings().some(f => f.family === 'app-crash')) return {seed, run};
  }
  throw Error('no seed crashed');
}

test('X4.2: levels at first sight — E1 needs a screenshot or a log; a one-signal finding stays E0', async () => {
  const {run} = await seedWithCrash();
  const byFamily = (fam: string, route: string) => run.recorder.findings().find(f => f.family === fam && f.route === route);
  const planted = byFamily('technical-text', '/orders');
  const decoy = byFamily('technical-text', '/status');
  const crash = run.recorder.findings().find(f => f.family === 'app-crash');
  assert.ok(planted && decoy && crash, run.recorder.findings().map(f => f.signature).join(' | '));
  assert.equal(planted.level, 'E1', 'check + evidence screenshot');
  assert.ok(planted.screenshotRefs.length === 1 && planted.evidence.some(e => e.kind === 'signal' && e.source === 'screenshot'));
  assert.equal(crash.level, 'E1', 'driver defect + crash log (the classifier report)');
  assert.equal(crash.screenshotRefs.length, 0, 'a crash with its log needs no screenshot');
  assert.ok(!run.recorder.findings().some(f => f.route === '/help'), 'the validation hint is not flagged');
  assert.deepEqual(planted.recipe!.map(s => s.op), ['act'], 'recipe: the one tap from the clean start');
  assert.deepEqual(recipeToHumanSteps(planted.recipe!), ['Start from a clean install and launch the app', 'Tap "Orders"']);
  // Without screenshots the same check finding is one signal only: E0, and it is never replayed.
  const blind = new FindingRecorder();
  const d = blind.wrapDriver(new FakeExploreDriver(FAKE_APP, 'fake-1', {screenshots: false}));
  await runExploreLoop(resolvePlugins('w10', d, {checks: blind.wrapChecks(fakeChecks())}), {maxSteps: 8, budgetMs: 600_000, seed: 1});
  await blind.flush();
  const e0 = blind.findings().find(f => f.route === '/orders')!;
  assert.equal(e0.level, 'E0');
  const r = await promoteByReplay(blind.findings(), {cleanRoom: fakeCleanRoom(1), checks: fakeChecks});
  assert.equal(r.budget.replaysRun, 0);
  assert.ok(r.budget.skipped.every(s => /below E1/.test(s.reason)), JSON.stringify(r.budget.skipped));
  assert.equal(levelFor({evidence: e0.evidence}), 'E0', 'the level is the contract\'s, recomputed from evidence');
});

test('X4.2 fake driver: a deterministic planted bug reaches E2 (3 of 3), a flaky one stays E1', async () => {
  const {seed, run} = await seedWithCrash();
  const room = fakeCleanRoom(seed);
  const r = await promoteByReplay(run.recorder.findings(), {cleanRoom: room, checks: fakeChecks});
  const planted = r.findings.find(f => f.route === '/orders')!;
  const crash = r.findings.find(f => f.family === 'app-crash')!;
  assert.equal(planted.level, 'E2');
  assert.deepEqual({runs: planted.replay!.runs, reproduced: planted.replay!.reproduced, modelCalls: planted.replay!.modelCalls}, {runs: 3, reproduced: 3, modelCalls: 0});
  assert.ok(planted.evidence.some(e => e.kind === 'clean-room-replay' && e.runs === 3 && e.reproduced === 3 && e.modelCalls === 0));
  assert.equal(crash.level, 'E1', `flaky crash replay ${JSON.stringify(crash.replay)}`);
  assert.ok(crash.replay && crash.replay.reproduced < crash.replay.runs, 'the flaky crash failed a replay');
  assert.ok(crash.replay.runs <= 3);
  // Cards: one per cluster at E2+, each with the 3-of-3 flag; the flaky crash is searchable, not a card.
  const {cards, searchable} = findingCards(r.findings);
  const keys = cards.map(c => c.clusterId);
  assert.equal(new Set(keys).size, keys.length, 'one card per cluster');
  assert.ok(cards.length >= 2, 'the planted bug and the decoy both reproduce');
  assert.ok(cards.every(c => c.replays3of3 && c.level === 'E2' && c.steps.length > 0 && c.filmstrip.length > 0 && c.replayRef), JSON.stringify(cards[0]));
  assert.ok(searchable.some(i => i.family === 'app-crash'));
  assert.deepEqual(levelHistogram(r.findings).E2, cards.length);
});

test('X4.2: a decoy that reproduces 3 of 3 reaches E2 like the plant (it costs precision); the flaky crash stays E1', async () => {
  // D-43 removed the frozen fixture matcher (scripts/ta-bench/suite-cd.ts); the ladder outcome it scored is asserted directly.
  const {seed, run} = await seedWithCrash();
  const r = await promoteByReplay(run.recorder.findings(), {cleanRoom: fakeCleanRoom(seed), checks: fakeChecks});
  const e2Routes = new Set(r.findings.filter(f => f.level === 'E2').map(f => f.route));
  assert.ok(e2Routes.has(FAKE_TRUTH.plants[0].route), 'the planted bug reaches E2');
  assert.ok(e2Routes.has(FAKE_TRUTH.decoys[0].route), 'the decoy reproduced 3 of 3: at E2 it is a false alarm');
  const e2OnTruth = [...e2Routes].filter(route => FAKE_TRUTH.plants.some(p => p.route === route));
  assert.equal(e2OnTruth.length / e2Routes.size, 0.5, 'precision at E2: one plant, one decoy');
  const crash = r.findings.find(f => f.family === 'app-crash');
  assert.ok(crash && crash.level !== 'E2', 'the flaky crash is not confirmed');
});

test('X4.2: the replay budget is respected (clusters per run, replays per cluster, early stop, clamps)', async () => {
  assert.deepEqual(resolveEvidenceConfig({replaysPerCluster: 1}).replaysPerCluster, 3, 'E2 means 3 of 3: fewer replays are refused');
  assert.equal(resolveEvidenceConfig({replaysPerCluster: 99}).replaysPerCluster, 10);
  assert.equal(resolveEvidenceConfig({maxClusters: -1}).maxClusters, 0);
  assert.equal(DEFAULT_EVIDENCE_CONFIG.replaysPerCluster, 3);
  // Five deterministic error screens: five clusters at E1.
  const app: FakeApp = {start: '/h', screens: {'/h': {controls: [1, 2, 3, 4, 5].map(i => ({label: `Go ${i}`, to: `/e${i}`}))}}};
  for (const i of [1, 2, 3, 4, 5]) app.screens[`/e${i}`] = {controls: [], errorScreen: true};
  const recorder = new FindingRecorder();
  const driver = recorder.wrapDriver(new FakeExploreDriver(app, 'fake-1', {screenshots: true}));
  await runExploreLoop(resolvePlugins('w10', driver, {checks: recorder.wrapChecks(fakeChecks())}), {maxSteps: 30, budgetMs: 600_000, seed: 3});
  await recorder.flush();
  const found = recorder.findings();
  assert.equal(found.filter(f => f.level === 'E1').length, 5, found.map(f => `${f.route}:${f.level}`).join(' '));
  let opened = 0;
  const room: CleanRoom = {name: 'fake', async restore() { opened++; return new FakeExploreDriver(app, 'fake-1', {screenshots: true}); }};
  const r = await promoteByReplay(found, {cleanRoom: room, checks: fakeChecks, config: {maxClusters: 2}});
  assert.equal(r.budget.clustersReplayed, 2);
  assert.equal(r.budget.replaysRun, 6, '2 clusters × 3 replays');
  assert.equal(opened, 6, 'one clean restore per replay');
  assert.equal(r.budget.skipped.filter(s => /maxClusters 2/.test(s.reason)).length, 3);
  assert.equal(r.findings.filter(f => f.level === 'E2').length, 2);
  assert.equal(r.findings.filter(f => f.replay).length, 2, 'clusters beyond the budget are never replayed');
  // Early stop: a cluster that fails its first replay costs one replay, not three.
  const broken: CleanRoom = {name: 'fake: build without the screens', async restore() { opened++; return new FakeExploreDriver({start: '/h', screens: {'/h': {controls: []}}}); }};
  const fresh: LadderFinding[] = found.map(f => ({...f, evidence: f.evidence.filter(e => e.kind !== 'clean-room-replay'), replay: undefined, level: 'E1' as const}));
  const r2 = await promoteByReplay(fresh, {cleanRoom: broken, checks: fakeChecks, config: {maxClusters: 5}});
  assert.equal(r2.budget.replaysRun, 5, 'five clusters, one failed replay each');
  assert.ok(r2.findings.every(f => f.level === 'E1' && f.replay!.runs === 1 && f.replay!.reproduced === 0));
  assert.ok(r2.clusters.every(c => /control not located/.test(c.attempts[0].reason)));
  // maxClusters 0 switches the replay off.
  const r3 = await promoteByReplay(fresh.map(f => ({...f, replay: undefined, evidence: f.evidence.filter(e => e.kind !== 'clean-room-replay')})), {cleanRoom: room, checks: fakeChecks, config: {maxClusters: 0}});
  assert.equal(r3.budget.replaysRun, 0);
});

test('X4.2: replay re-locates controls by key, resolves secrets at replay time and never stores them', async () => {
  const app: FakeApp = {start: '/sign-in', screens: {
    '/sign-in': {controls: [{label: 'Email', kind: 'textField'}, {label: 'Password', kind: 'textField'}, {label: 'Sign in', to: '/home'}]},
    '/home': {controls: [{label: 'Boom', crash: true}]},
  }};
  const recorder = new FindingRecorder();
  const driver = recorder.wrapDriver(new FakeExploreDriver(app));
  const creds = {email: 'a@bench.test', password: 'bench-secret-1'};
  await runExploreLoop(resolvePlugins('w10', driver, {checks: recorder.wrapChecks(new CheckRegistry())}), {maxSteps: 6, budgetMs: 600_000, seed: 1, creds,
    bootstrap: [{kind: 'type', field: 'Email', text: '{{email}}'}, {kind: 'type', field: 'Password', text: '{{password}}'}, {kind: 'tap', text: 'Sign in'}]});
  const crash = recorder.findings().find(f => f.family === 'app-crash')!;
  assert.ok(crash, recorder.findings().map(f => f.signature).join(' '));
  assert.ok(!JSON.stringify(crash.recipe).includes('bench-secret-1') && !JSON.stringify(crash.recipe).includes('a@bench.test'), 'no secret in the recipe');
  assert.ok(crash.recipe!.some(s => s.op === 'act' && s.secretField === 'Password'));
  const typed: string[] = [];
  class Spy extends FakeExploreDriver { override async act(...a: Parameters<FakeExploreDriver['act']>) { if (a[0].kind === 'type') typed.push(a[0].text); return super.act(...a); } }
  const ok = await replayOnce(new Spy(app), crash, {checks: () => new CheckRegistry(), secret: credsSecretResolver(creds)});
  assert.equal(ok.reproduced, true, ok.reason);
  assert.deepEqual(typed, ['a@bench.test', 'bench-secret-1'], 'secrets typed from the resolver at replay time');
  const noSecret = await replayOnce(new FakeExploreDriver(app), crash, {checks: () => new CheckRegistry()});
  assert.equal(noSecret.reproduced, false);
  assert.match(noSecret.reason, /secret/);
});

test('X4.2: a finding on the launch screen has an empty recipe and still replays (restore, observe)', async () => {
  const app: FakeApp = {start: '/start', screens: {'/start': {controls: [{label: 'Next', to: '/n'}], errorScreen: true}, '/n': {controls: []}}};
  const recorder = new FindingRecorder();
  const driver = recorder.wrapDriver(new FakeExploreDriver(app, 'fake-1', {screenshots: true}));
  await runExploreLoop(resolvePlugins('w10', driver, {checks: recorder.wrapChecks(fakeChecks())}), {maxSteps: 4, budgetMs: 600_000, seed: 1});
  await recorder.flush();
  const f = recorder.findings().find(x => x.route === '/start')!;
  assert.deepEqual([f.recipe, f.level], [[], 'E1']);
  const r = await promoteByReplay(recorder.findings(), {cleanRoom: {name: 'fake', async restore() { return new FakeExploreDriver(app, 'fake-1', {screenshots: true}); }}, checks: fakeChecks});
  assert.equal(r.findings.find(x => x.route === '/start')!.level, 'E2');
});

test('X4.2: report findings the recorder did not see are levelled from what they carry and never replayed', () => {
  const recorded: LadderFinding[] = [];
  const out = levelReportFindings([
    {probe: {surface: 'android', location: '/a', defectClass: 'ui-health'}, signature: 'ui-health:/a', title: 'Spinner stuck', severity: 'P2', status: 'failed', evidenceRefs: ['shot-1.png']},
    {probe: {surface: 'android', location: '/b', defectClass: 'ui-health'}, signature: 'ui-health:/b', title: 'Clipped text', severity: 'P3', status: 'failed'},
    {probe: {surface: 'android', location: '/c', defectClass: 'app-crash'}, signature: 'crash-after-tap', title: 'Crash', severity: 'P1', status: 'failed'},
    {signature: 'passed', status: 'passed'},
  ], recorded, 'device-0001');
  assert.deepEqual(out.map(f => f.level), ['E1', 'E0', 'E0'], 'screenshot ref → E1; one signal → E0; a crash assertion without the driver record is one log signal');
  assert.ok(out.every(f => f.recipe === null && f.origin === 'report'));
});

// ---- Gym: the same ladder through the gym driver -----------------------------------------------------------------------

/** A tiny gym shape: a planted error screen behind a deterministic path, a planted crash behind a flaky door. */
const SHAPE: GymShape = {
  name: 'x42-mini', version: GYM_SHAPE_VERSION, seed: 0, description: 'X4.2 unit shape', screen: {width: 1080, height: 2400},
  start: '/home', signedInStart: '/home', account: {email: 'a@bench.test', password: 'bench-pass-1', role: 'user'},
  routes: [
    {pattern: '/home', title: 'Home', controls: [
      {key: 'profile', kind: 'button', label: 'Profile', band: 'mid', effect: {type: 'nav', to: '/profile'}},
      {key: 'door', kind: 'button', label: 'Lucky door', band: 'mid', effect: {type: 'nav', to: '/lucky'}, flakyP: 0.6},
    ]},
    {pattern: '/profile', title: 'Profile', controls: [{key: 'save', kind: 'button', label: 'Save', band: 'mid', effect: {type: 'dead'}}]},
    {pattern: '/lucky', title: 'Lucky', controls: [{key: 'open', kind: 'button', label: 'Open', band: 'mid', effect: {type: 'dead'}}]},
  ],
  plants: [
    {id: 'G-ERR', route: '/profile', trigger: [{control: 'save'}], symptom: 'error-screen', note: 'deterministic'},
    {id: 'G-CRASH', route: '/lucky', trigger: [{control: 'open'}], symptom: 'crash', note: 'behind a flaky door'},
  ],
  timing: DEFAULT_TIMING,
};

async function exploreGym(seed: number) {
  const gym = createGym(SHAPE, seed);
  const recorder = new FindingRecorder();
  const driver = recorder.wrapDriver(gym.driver as ExploreDriver);
  await runExploreLoop(resolvePlugins('w10', driver, {checks: recorder.wrapChecks(gymDefaultChecks())}), {maxSteps: 40, budgetMs: 30 * 60_000, seed});
  await recorder.flush();
  return recorder;
}

test('X4.2 gym driver: the deterministic plant reaches E2, the one behind a flaky door stays E1, within budget', async () => {
  let recorder: FindingRecorder | undefined, seed = 0;
  for (seed = 1; seed < 200; seed++) {
    recorder = await exploreGym(seed);
    if (recorder.findings().some(f => f.family === 'crash') && recorder.findings().some(f => f.family === 'error-screen')) break;
  }
  assert.ok(recorder && seed < 200, 'a seed reaches both plants');
  const before = recorder.findings();
  assert.ok(before.every(f => f.level === 'E1'), before.map(f => `${f.family}:${f.level}`).join(' '));
  const gyms: {close(): Promise<void>}[] = [];
  const room: CleanRoom = {
    name: 'gym: fresh instance',
    async restore(attempt) { const g = createGym(SHAPE, deriveSeed(seed, `replay:${attempt}`)); gyms.push(g.driver); return g.driver; },
    async release(d) { await d.close(); },
  };
  const r = await promoteByReplay(before, {cleanRoom: room, checks: gymDefaultChecks, config: {maxClusters: 8}});
  const err = r.findings.find(f => f.family === 'error-screen')!;
  const crash = r.findings.find(f => f.family === 'crash')!;
  assert.equal(err.level, 'E2', JSON.stringify(err.replay));
  assert.deepEqual([err.replay!.runs, err.replay!.reproduced], [3, 3]);
  assert.equal(crash.level, 'E1', JSON.stringify(crash.replay));
  assert.ok(crash.replay!.reproduced < crash.replay!.runs);
  assert.equal(r.budget.replaysRun, err.replay!.runs + crash.replay!.runs, 'every replay accounted for');
  assert.equal(gyms.length, r.budget.replaysRun, 'one fresh gym per replay');
  const {cards} = findingCards(r.findings);
  assert.deepEqual(cards.map(c => [c.family, c.level, c.replays3of3]), [['error-screen', 'E2', true]]);
});

