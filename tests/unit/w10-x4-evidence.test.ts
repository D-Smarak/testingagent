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
import {scoreSuiteCD, extractFindings, type GroundTruthSet} from '../../scripts/ta-bench/suite-cd.ts';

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
const FAKE_TRUTH: GroundTruthSet = {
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

test('X4.2: decoys and false alarms at E2+ count against precision (frozen matcher); flaky E1 findings are not scored', async () => {
  const {seed, run} = await seedWithCrash();
  const r = await promoteByReplay(run.recorder.findings(), {cleanRoom: fakeCleanRoom(seed), checks: fakeChecks});
  const docs = [{findings: r.findings.map(f => ({family: f.family, route: f.route, signature: f.signature, level: f.level}))}];
  const s = scoreSuiteCD({open: FAKE_TRUTH, findings: docs.flatMap(d => extractFindings(d, 'fake')), suite: 'CD', minLevel: 'E2'});
  assert.equal(s.found, 1, 'the planted bug is found at E2');
  assert.equal(s.decoyHits, 1, 'the decoy reproduced 3 of 3 and is a false alarm');
  assert.equal(s.precision, 0.5);
  assert.ok(s.belowLevel >= 1, 'the flaky crash (E1) is listed, not scored');
  assert.equal(s.findings.find(m => m.rawFamily === 'app-crash')?.outcome, 'below-level');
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

// ---- Direct harness (packets): the real core loop on a fake device, levels and cards in the outcome -------------------

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x42-'));
test.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

function fakeHandle(app: FakeApp) {
  class FakeAndroid extends FakeExploreDriver {
    stats = {foregroundRecoveries: 0, appCrashes: 0};
    observeStats = {samples: [] as number[], rpc: 0, batched: 0, imeFromBridge: 0};
    pids = new Set(['123']);
    currentPid = '123';
    clears = 0;
    async install() { return {code: 0, stdout: 'Success', stderr: ''}; }
    async readDisplay() { return {screen: this.screen}; }
    async clearPackage() { this.clears++; this.stack = [app.start]; this.typed.clear(); return {code: 0, stdout: '', stderr: ''}; }
    async deviceEpochSec() { return Math.floor(Date.now() / 1000); }
    async gfxFramestats() { return {stdout: ''}; }
    async launchAndWait() {}
    async refreshPids() { return '123'; }
    async epochAppLog() { return {code: 0, stdout: '', stderr: ''}; }
    async gone() { return false; }
  }
  const driver = new FakeAndroid(app, 'fake-serial-0042', {screenshots: true});
  const broker = {serial: 'fake-serial-0042', pkg: 'internal.testingagent.pilot', stats: {}, adb: async () => ({code: 1, stdout: '', stderr: ''})};
  return {serial: 'fake-serial-0042', pkg: 'internal.testingagent.pilot', isEmulator: false, broker, driver, addedReverse: false, close: async () => {}};
}

test('X4.2 harness: w10 slot levels its findings, replays on clean restores (clear + cold launch), emits cards', async () => {
  const {exploreOnce} = await import('../../scripts/x10/harness.ts');
  const app: FakeApp = {start: '/sign-in', screens: {
    '/sign-in': {controls: [{label: 'Email', kind: 'textField'}, {label: 'Password', kind: 'textField'}, {label: 'Sign in', to: '/home'}]},
    '/home': {controls: [{label: 'Orders', to: '/orders'}, {label: 'Me', to: '/me'}]},
    '/orders': {controls: [], errorScreen: true},
    '/me': {controls: []},
  }};
  const apk = path.join(tmp, 'fake.apk');
  fs.writeFileSync(apk, 'not an apk');
  const h = fakeHandle(app);
  const out = await exploreOnce(h as any, {apk, profile: 'w10', strategy: 'rule', seed: 1, maxSteps: 12, maxMinutes: 1, learning: false, targetId: 'x42-unit',
    creds: {email: 'usera@bench.test', password: 'bench-usera-1'}, authenticate: true, outDir: path.join(tmp, 'h-w10')});
  assert.equal(out.reportError, undefined);
  assert.equal(out.evidence.replay, 'run', out.evidence.error);
  const err = out.findings.find(f => f.probe.defectClass === 'technical-text' && f.probe.location === '/orders');
  assert.ok(err, out.findings.map(f => `${f.probe.defectClass}@${f.probe.location}:${f.level}`).join(' '));
  assert.equal(err.level, 'E2', JSON.stringify(err));
  assert.deepEqual(err.replay, {runs: 3, reproduced: 3, modelCalls: 0, cleanRoom: 'android: clear the granted package, cold launch'});
  assert.ok(h.driver.clears >= 4, 'run start + one clear per replay');
  const cards = out.evidence.cards as {level: string; replays3of3: boolean; devices: string[]}[];
  assert.ok(cards.length >= 1 && cards.every(c => c.replays3of3));
  assert.ok(cards.every(c => c.devices.every(d => d === 'device-0042')), 'cards name the device by its last 4 only');
  const replays = path.join(tmp, 'h-w10', 'replays');
  assert.ok(fs.readdirSync(replays).length >= 1, 'quarantined replay files written');
  const replayText = fs.readdirSync(replays).map(f => fs.readFileSync(path.join(replays, f), 'utf8')).join('\n');
  assert.ok(!replayText.includes('bench-usera-1') && !replayText.includes('usera@bench.test'), 'no secret in a replay file');
  // The frozen matcher reads the level: the E2 error screen is scored at E2.
  const scored = scoreSuiteCD({open: {plants: [{id: 'H-1', family: 'error-screens-technical-text', route: '/orders'}]}, findings: extractFindings({findings: out.findings}), minLevel: 'E2'});
  assert.equal(scored.found, 1);
  // The baseline arm keeps its frozen plug-ins: no check family, so no technical-text finding; replay off on request.
  const base = await exploreOnce(fakeHandle(app) as any, {apk, profile: 'm9-baseline', strategy: 'rule', seed: 1, maxSteps: 12, maxMinutes: 1, learning: false,
    targetId: 'x42-unit', creds: {email: 'usera@bench.test', password: 'bench-usera-1'}, authenticate: true, outDir: path.join(tmp, 'h-base'), evidence: false});
  assert.equal(base.evidence.replay, 'off');
  assert.ok(!base.findings.some(f => f.probe.defectClass === 'technical-text'));
  assert.ok(base.findings.every(f => /^E[01]$/.test(f.level)), 'without the replay nothing reaches E2');
});

// ---- Final scoring script: levels, cards, open set; the held-out set only by explicit flag, counts only ---------------

test('X4.2 score script: open-set scoring by level; held-out mode refuses without a pinned file and prints no plant detail', async () => {
  const {main, heldOutCounts, renderHeldOut} = await import('../../scripts/x10/score.ts');
  const dir = path.join(tmp, 'score-in', 'w10', 'seed-1');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'outcome.json'), JSON.stringify({
    findings: [{probe: {surface: 'android', location: '/nowhere', defectClass: 'technical-text'}, signature: 'technical-text/error-screen@/nowhere', level: 'E2'},
      {probe: {surface: 'android', location: '/x', defectClass: 'app-crash'}, signature: 'crash-after-tap-x', level: 'E1'}],
    evidence: {cards: [{clusterId: 'c1:1', level: 'E2', replays3of3: true}]},
  }));
  const errs: string[] = [];
  const code = await main(['--findings', path.join(tmp, 'score-in'), '--out', path.join(tmp, 'score-out')], {log: () => {}, err: s => errs.push(s)});
  assert.equal(code, 0, errs.join('\n'));
  const summary = JSON.parse(fs.readFileSync(path.join(tmp, 'score-out', 'score.json'), 'utf8'));
  assert.deepEqual(summary.levels, {E0: 0, E1: 1, E2: 1, E3: 0, E4: 0, E5: 0});
  assert.deepEqual([summary.cards.cards, summary.cards.replays3of3], [1, 1]);
  assert.equal(summary.open.falseAlarms, 1, 'the E2 finding on no plant is a false alarm');
  assert.equal(summary.open.belowLevel, 1);
  // Held-out mode: a file that is not the pinned one is refused before it is parsed; no lock, nothing printed about plants.
  const fakeHeld = path.join(tmp, 'not-the-sealed-set.json');
  fs.writeFileSync(fakeHeld, JSON.stringify({plants: [{id: 'SECRET-PLANT', family: 'lifecycle', route: '/secret-route'}]}));
  const lock = path.join(tmp, 'lock.json');
  const logs2: string[] = [], errs2: string[] = [];
  const refused = await main(['--score-heldout', fakeHeld, '--findings', path.join(tmp, 'score-in'), '--lock', lock, '--out', path.join(tmp, 'held-out')], {log: s => logs2.push(s), err: s => errs2.push(s)});
  assert.equal(refused, 3);
  assert.match(errs2.join('\n'), /REFUSED: held-out file sha256/);
  assert.ok(!fs.existsSync(lock) && !fs.existsSync(path.join(tmp, 'held-out')));
  assert.ok(![...logs2, ...errs2].join('\n').match(/SECRET-PLANT|secret-route|lifecycle/));
  assert.equal(await main(['--score-heldout', '--findings', path.join(tmp, 'score-in')], {log: () => {}, err: () => {}}), 2, 'the flag needs a path');
  // The counts view drops every plant detail.
  const r = scoreSuiteCD({open: {plants: []}, heldOut: {plants: [{id: 'SECRET-PLANT', family: 'lifecycle', route: '/secret-route'}], decoys: [{id: 'SECRET-DECOY', route: '/d'}]},
    findings: [{key: 'k', source: 's', rawFamily: 'lifecycle', family: 'lifecycle', route: '/secret-route', signature: 'k', level: 'E2'}], suite: 'CD', minLevel: 'E2'});
  const counts = heldOutCounts(r);
  assert.deepEqual(Object.keys(counts).sort(), ['b1', 'falseAlarms', 'found', 'minLevel', 'plants', 'precision', 'scoredFindings', 'set', 'truePositives']);
  assert.ok(!/SECRET|secret-route|lifecycle/.test(JSON.stringify(counts) + renderHeldOut(counts)));
  assert.equal(counts.found, 1);
  assert.equal(counts.b1, 'not met', '1 found is below the bar of 10');
});
