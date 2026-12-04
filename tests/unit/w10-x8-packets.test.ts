import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {PacketRun, last4, listFiles, packetVerdict, scrubDir, sha256File} from '../../scripts/x10/evidence.ts';
import {
  FIXTURE_CREATOR_ACCOUNT, FIXTURE_PACKAGE, errorScreenTrigger, fixtureRoutes, hasDeviceGrant, laneRefusal, openPlants, packageRefusal, parseAdbDevices, parseFixtureRoutes, parseGrantRows,
  realismOnlyPlants, routeMatchesPattern, selectDevices, shaMatches, type ErrorScreenTrigger,
} from '../../scripts/x10/policy.ts';
import {PACKETS, errorScreenCheckVerdict, errorScreenVerdict, fixtureSetupStep} from '../../scripts/x10/packets.ts';
import {bundle, runOne} from '../../scripts/x10/packet.ts';
import {fixtureNetworkShaper, recordingProxy} from '../../scripts/x10/harness.ts';
import {startBackend} from '../../scripts/x10/fixture.ts';
import {FakeExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';

const root = path.resolve(import.meta.dirname, '../..');
const head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-x8-packets-'));
test.after(() => fs.rmSync(tmp, {recursive: true, force: true}));

const manifestOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const checksOf = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'checks.json'), 'utf8')) as {id: string; status: string; reason: string; refused?: boolean}[];

function assertManifestComplete(dir: string) {
  const m = manifestOf(dir);
  const listed = new Map<string, string>(m.files.map((f: {path: string; sha256: string}) => [f.path, f.sha256]));
  const onDisk = listFiles(dir).filter(f => f !== 'manifest.json');
  assert.deepEqual([...listed.keys()].sort(), onDisk, 'the manifest lists every file of the run');
  for (const f of onDisk) assert.equal(listed.get(f), sha256File(path.join(dir, f)), `sha256 of ${f}`);
  assert.ok(m.files.some((f: {path: string}) => f.path === 'summary.md') && m.files.some((f: {path: string}) => f.path === 'checks.json'), 'summary.md and checks.json are hashed');
  for (const k of ['packet', 'runId', 'verdict', 'gitSha', 'tools', 'devices', 'timings', 'commands']) assert.ok(k in m, `manifest has ${k}`);
}

test('X8.1: the dry run of every packet works on a host without devices or Flutter and never crashes', async () => {
  for (const p of PACKETS) {
    const r = await runOne(p, {dryRun: true, expectSha: head, outRoot: path.join(tmp, 'dry'), quiet: true});
    const checks = checksOf(r.dir);
    assert.ok(['BLOCKED', 'PLAN'].includes(r.verdict), `${p}: ${r.verdict} ${JSON.stringify(checks.filter(c => c.status === 'FAIL'))}`);
    assert.ok(!checks.some(c => c.id === 'packet.crash'), `${p} ran to the end`);
    assert.ok(checks.every(c => ['PASS', 'FAIL', 'BLOCKED', 'PLAN', 'SKIP'].includes(c.status) && c.reason), `${p}: every check has a status and a named reason`);
    assert.ok(checks.filter(c => c.status === 'BLOCKED').every((c: any) => c.missing), `${p}: every BLOCKED check names the missing step`);
    assert.ok(fs.readFileSync(path.join(r.dir, 'summary.md'), 'utf8').includes(`packet ${p}`));
    assert.equal(manifestOf(r.dir).dryRun, true);
    assertManifestComplete(r.dir);
    if (p !== 'preflight' && p !== 'P7') assert.ok(checks.some(c => c.status === 'PLAN' || c.status === 'BLOCKED'), `${p} prints its plan or a named block`);
  }
});

test('X8.1: capabilities missing at this commit are reported as BLOCKED with the exact piece, not pretended', async () => {
  const r = await runOne('P4', {dryRun: true, expectSha: head, outRoot: path.join(tmp, 'caps'), quiet: true});
  const byId = new Map(checksOf(r.dir).map(c => [c.id, c]));
  const caps = JSON.parse(fs.readFileSync(path.join(r.dir, 'capabilities.json'), 'utf8'));
  if (!caps.scenarioDrivers.includes('android')) assert.equal(byId.get('p4.android-driver')?.reason, 'driver-unavailable');
  if (!caps.fixtureProject) assert.equal(byId.get('p4.coordinator-path')?.reason, 'no-fixture-project');
  const p7 = await runOne('P7', {dryRun: true, expectSha: head, outRoot: path.join(tmp, 'caps'), quiet: true});
  assert.equal(checksOf(p7.dir).find(c => c.id === 'p7.run')?.status, 'BLOCKED');
});

test('X8.1: staging-live and production lanes are refused before any host, device or build step', async () => {
  for (const lane of ['staging-live', 'production', 'staging', 'somewhere']) {
    assert.equal(laneRefusal(lane).refused, true, lane);
    for (const p of ['P0', 'P2', 'P3', 'P4', 'P5'] as const) {
      const r = await runOne(p, {dryRun: true, lane, expectSha: head, outRoot: path.join(tmp, 'lane'), quiet: true});
      const checks = checksOf(r.dir);
      assert.equal(r.verdict, 'REFUSED', `${p} on ${lane}`);
      assert.ok(checks.find(c => c.id === 'safety.lane')?.refused);
      assert.ok(!checks.some(c => ['devices', 'tools', 'fixture.build', 'git.sha'].includes(c.id)), 'nothing runs after a refusal');
      assertManifestComplete(r.dir);
    }
  }
  assert.equal(laneRefusal('local').refused, false);
  assert.equal(laneRefusal('qa-clone').refused, false);
});

test('X8.1: target packages must be on the exact allowlist; the production app is prohibited', async () => {
  assert.equal(packageRefusal(FIXTURE_PACKAGE).refused, false);
  assert.equal(packageRefusal('com.nepolive.nepo_live.stg').refused, false);
  assert.equal(packageRefusal('com.nepolive.nepo_live.dev').refused, false);
  const prod = packageRefusal('com.nepolive.nepo_live');
  assert.ok(prod.refused && prod.reason === 'package-prohibited');
  for (const bad of ['com.nepolive.nepo_live.stg ', 'com.nepolive.nepo_live.stg.evil', 'com.android.settings', 'internal.testingagent']) assert.equal(packageRefusal(bad).refused, true, bad);
  for (const pkg of ['com.nepolive.nepo_live', 'com.example.app']) {
    const r = await runOne('P2', {dryRun: true, nepolivePackage: pkg, expectSha: head, outRoot: path.join(tmp, 'pkg'), quiet: true});
    assert.equal(r.verdict, 'REFUSED', pkg);
    assert.ok(checksOf(r.dir).some(c => c.refused && c.id === `safety.package.${pkg}`));
  }
});

test('X8.1: per-device grants are exact (device id and package)', () => {
  const rows = parseGrantRows([{id: 'R58M00001A2B', grants: ['internal.testingagent.pilot']}, {id: 'emulator-5554', grants: []}, {bogus: true}]);
  assert.equal(rows.length, 2);
  assert.equal(hasDeviceGrant(rows, 'R58M00001A2B', FIXTURE_PACKAGE), true);
  assert.equal(hasDeviceGrant(rows, 'R58M00001A2B', 'com.nepolive.nepo_live.stg'), false);
  assert.equal(hasDeviceGrant(rows, 'emulator-5554', FIXTURE_PACKAGE), false);
  assert.equal(hasDeviceGrant(rows, '1A2B', FIXTURE_PACKAGE), false, 'a last-4 selector is never a grant');
});

test('X8.1: serials are truncated to the last 4 characters in every file of a run', () => {
  const serial = 'R58M123456AB';
  const run = new PacketRun({packet: 'P0', outRoot: path.join(tmp, 'serial'), repoRoot: root, dryRun: false, argv: ['P0', '--devices', serial], quiet: true});
  run.devices.push({serial, kind: 'physical', model: 'Pixel_7'});
  run.write('trace.json', {device: serial, note: `adb -s ${serial} reverse`});
  run.write('logs/x.log', `connected ${serial}\n`);
  run.add({id: 'devices', title: 'devices', status: 'PASS', reason: 'ok', detail: serial});
  const {verdict} = run.finish();
  assert.equal(verdict, 'PASS');
  for (const f of listFiles(run.dir)) assert.ok(!fs.readFileSync(path.join(run.dir, f), 'utf8').includes(serial), `${f} has no full serial`);
  assert.equal(manifestOf(run.dir).devices[0].serial, '…56AB');
  assert.equal(last4('emulator-5554'), '…5554');
  assertManifestComplete(run.dir);
  // scrubDir also removes the repository path and the home folder.
  const d = fs.mkdtempSync(path.join(tmp, 'scrub-'));
  fs.writeFileSync(path.join(d, 'a.json'), JSON.stringify({p: path.join(root, 'x'), h: path.join(os.homedir(), 'y')}));
  scrubDir(d, [], root);
  const text = fs.readFileSync(path.join(d, 'a.json'), 'utf8');
  assert.ok(!text.includes(root) && text.includes('<repo>'));
});

test('X8.1: device listing and selection by last 4', () => {
  const devs = parseAdbDevices('List of devices attached\nR58M123456AB device usb:1-1 product:x model:SM_A525F device:a52q\nemulator-5554 device product:sdk model:sdk_gphone64_arm64\nZY22ABCD unauthorized usb:1-2\n\n');
  assert.equal(devs.length, 3);
  assert.equal(devs[0].model, 'SM_A525F');
  assert.equal(devs[1].kind, 'emulator');
  assert.deepEqual(selectDevices(devs, []).chosen.map(d => d.serial), ['R58M123456AB', 'emulator-5554'], 'unauthorized devices are never chosen');
  assert.deepEqual(selectDevices(devs, ['56AB']).chosen.map(d => d.serial), ['R58M123456AB']);
  assert.deepEqual(selectDevices(devs, ['ABCD']).unknown, ['ABCD'], 'an unauthorized device is unknown, not chosen');
});

test('X8.1: commit check, verdicts and static fixture inputs', () => {
  assert.equal(shaMatches(head, head.slice(0, 7)), true);
  assert.equal(shaMatches(head, 'deadbee'), head.startsWith('deadbee'));
  assert.equal(shaMatches(head, undefined), false);
  assert.equal(shaMatches(head, 'abc'), false, 'too short');
  assert.equal(packetVerdict([{id: 'a', title: '', status: 'PASS', reason: 'x'}, {id: 'b', title: '', status: 'PLAN', reason: 'x'}]), 'PLAN');
  assert.equal(packetVerdict([{id: 'a', title: '', status: 'BLOCKED', reason: 'x'}, {id: 'b', title: '', status: 'FAIL', reason: 'x'}]), 'FAIL');
  assert.equal(packetVerdict([{id: 'a', title: '', status: 'BLOCKED', reason: 'x', refused: true}, {id: 'b', title: '', status: 'FAIL', reason: 'x'}]), 'REFUSED');
  const routes = fixtureRoutes(root);
  assert.equal(routes.length, 57, 'the fixture declares 57 routes');
  assert.ok(routes.some(r => r.pattern === '/shop/product/:productId' && r.needsExtra));
  assert.ok(routes.some(r => r.pattern === '/me/settings/about' && !r.needsExtra));
  assert.ok(routes.some(r => r.pattern === '/admin/reports' && r.access === 'admin'));
  assert.equal(parseFixtureRoutes('nothing here').length, 0);
  assert.equal(routeMatchesPattern('/shop/product/3', '/shop/product/:productId'), true);
  assert.equal(routeMatchesPattern('/shop/product/3/reviews', '/shop/product/:productId'), false);
  assert.ok(realismOnlyPlants(openPlants(root)).length > 0, 'the open set has realism-only plants');
});

test('X8.1 P1: every open error-screen plant has a trigger recipe; an unknown trigger is BLOCKED by name', () => {
  const plants = openPlants(root).filter(p => p.family === 'error-screens-technical-text' && p.route);
  assert.ok(plants.length >= 2);
  for (const p of plants) {
    const t = errorScreenTrigger(p);
    assert.ok(!('blocked' in t), `${p.id}: ${'blocked' in t ? t.blocked : ''}`);
    assert.equal((t as ErrorScreenTrigger).route, p.route);
  }
  // The cross-device gift plant signs in as the creator after user B's gift; a single-screen plant as user A.
  const gift = plants.map(errorScreenTrigger).find(t => !('blocked' in t) && t.setup.length) as ErrorScreenTrigger;
  assert.equal(gift.signIn, 'creator');
  assert.deepEqual(gift.setup[0], {kind: 'send-gift', as: 'userB', toUserId: FIXTURE_CREATOR_ACCOUNT.userId, giftId: 'rose'});
  const base = {id: 'X', family: 'error-screens-technical-text', side: 'client', route: '/a'};
  assert.match((errorScreenTrigger({...base, trigger: 'Shake the phone twice'}) as {blocked: string}).blocked, /^trigger-not-automated: "Shake the phone twice"/);
  assert.match((errorScreenTrigger({...base, trigger: 'constructor'}) as {blocked: string}).blocked, /^trigger-not-automated/);
  assert.match((errorScreenTrigger({...base, trigger: 'Open the language screen', route: '/p/:id'}) as {blocked: string}).blocked, /^route-needs-argument/);
});

test('X8.1 P1: the family-7 detector flags each plant\'s own ground-truth signal and nothing on the clean labels', () => {
  const plants = openPlants(root).filter(p => p.family === 'error-screens-technical-text' && p.route);
  for (const p of plants) {
    assert.ok(p.signal?.pattern, `${p.id} has a signal pattern`);
    const planted = errorScreenVerdict(p, {route: p.route!, labels: ['Gifts received', p.signal!.pattern!, '+रु 8']});
    assert.equal(planted.flagged, true, `${p.id} flagged on "${p.signal!.pattern}"`);
    // The bridge's uiHealth alone never shows these (the old probe read only errorScreen / rawErrorText).
    assert.equal(errorScreenVerdict(p, {route: p.route!, labels: [], uiHealth: {errorScreen: false, rawErrorText: []}}).flagged, false);
    // Another plant's text is a family-7 finding but not this plant's signal.
    const other = plants.find(q => q.id !== p.id)!;
    const v = errorScreenVerdict(p, {route: p.route!, labels: [other.signal!.pattern!]});
    assert.equal(v.flagged, false);
    assert.equal(v.findings.length, 1);
  }
  for (const labels of [['Gifts received', 'Rose from Bikash Thapa', '+रु 8'], ['Language', 'English', 'Nepali', 'Nepali shows tab names, titles and all numbers in Nepali.']]) {
    assert.deepEqual(errorScreenVerdict(plants[0], {route: '/x', labels}), {flagged: false, findings: []}, labels.join(' | '));
  }
  // An error screen counts for a plant without a text pattern.
  const screenOnly = {id: 'X', family: 'error-screens-technical-text', side: 'client', route: '/a', signal: {kind: 'error-screen'}};
  assert.equal(errorScreenVerdict(screenOnly, {route: '/a', labels: [], uiHealth: {errorScreen: true}}).flagged, true);
});

test('X8.1 P1: error-screen verdict: PASS, false signal on clean, missed after trigger, BLOCKED by name', () => {
  const ids = ['A', 'B'];
  const ok = (id: string) => ({plant: id, route: '/' + id, signIn: 'userA' as const, setup: []});
  const hit = {flagged: true, findings: ['technical-text/untranslated-key@/a:x'], route: '/a'};
  const quiet = {flagged: false, findings: [], route: '/a'};
  assert.equal(errorScreenCheckVerdict(ids, [ok('A'), ok('B')], {A: hit, B: hit}, {A: quiet, B: quiet}).status, 'PASS');
  const fp = errorScreenCheckVerdict(ids, [ok('A'), ok('B')], {A: hit, B: hit}, {A: quiet, B: {...quiet, findings: ['technical-text/placeholder-leak@/b:x']}});
  assert.deepEqual([fp.status, fp.reason], ['FAIL', 'false-signal-on-clean']);
  const miss = errorScreenCheckVerdict(ids, [ok('A'), ok('B')], {A: hit, B: quiet}, {A: quiet, B: quiet});
  assert.deepEqual([miss.status, miss.reason], ['FAIL', 'not-detected-after-trigger']);
  // A missed plant still fails when its clean side could not be measured.
  assert.equal(errorScreenCheckVerdict(ids, [ok('A'), ok('B')], {A: hit, B: quiet}, {A: quiet, B: {blocked: 'sign-in-failed as userA'}}).status, 'FAIL');
  const noRecipe = errorScreenCheckVerdict(ids, [ok('A'), {plant: 'B', blocked: 'trigger-not-automated: "x"'}], {A: hit}, {A: quiet});
  assert.deepEqual([noRecipe.status, noRecipe.reason], ['BLOCKED', 'trigger-not-performed']);
  assert.match((noRecipe as any).missing, /B trigger-not-automated/);
  const landed = errorScreenCheckVerdict(ids, [ok('A'), ok('B')], {A: hit, B: {blocked: 'trigger-landed-elsewhere: /denied (wanted /b)'}}, {A: quiet, B: quiet});
  assert.equal(landed.status, 'BLOCKED');
  assert.match((landed as any).missing, /B trigger-landed-elsewhere: \/denied/);
});

test('X8.1 P1: a trigger\'s backend step (user B sends the creator a gift) runs against the real fixture server', async () => {
  const b = await startBackend('clean', 0);
  try {
    await fixtureSetupStep(b, {kind: 'send-gift', as: 'userB', toUserId: FIXTURE_CREATOR_ACCOUNT.userId, giftId: 'rose'});
    const signIn = await fetch(`http://127.0.0.1:${b.port}/api/auth/sign-in`, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({email: FIXTURE_CREATOR_ACCOUNT.email, password: FIXTURE_CREATOR_ACCOUNT.password})}).then(r => r.json()) as any;
    const gifts = await fetch(`http://127.0.0.1:${b.port}/api/creator/gifts`, {headers: {Authorization: `Bearer ${signIn.token}`}}).then(r => r.json()) as any;
    assert.equal(gifts.items.length, 1);
    assert.equal(gifts.items[0].giftName, 'Rose');
    await assert.rejects(fixtureSetupStep(b, {kind: 'send-gift', as: 'userB', toUserId: 'u-nobody', giftId: 'rose'}), /HTTP 404/);
  } finally { await b.close(); }
});

test('X8.1: packet sources never name the held-out file or a plant id', () => {
  for (const f of fs.readdirSync(path.join(root, 'scripts/x10'))) {
    const src = fs.readFileSync(path.join(root, 'scripts/x10', f), 'utf8');
    assert.ok(!src.includes('ground-truth.heldout'), `${f} never opens the held-out ground truth`);
    assert.ok(!/TBM-\d\d/.test(src), `${f} names no plant id (plants come from the open ground truth at run time)`);
  }
});

test('X8.1: recording proxy and fixture network shaper', async () => {
  const fake = new FakeExploreDriver({start: '/a', screens: {'/a': {controls: [{label: 'Go', to: '/b'}]}, '/b': {controls: []}}});
  const {proxy, rec} = recordingProxy(fake);
  await proxy.observe();
  await proxy.navigate?.('/b');
  await proxy.observe();
  assert.deepEqual(rec.navigations.map(n => n.route), ['/b']);
  assert.deepEqual(rec.observedRoutes, ['/a', '/b']);
  assert.equal(proxy.kind, 'fake');

  const b = await startBackend('clean', 0);
  try {
    const shaper = fixtureNetworkShaper(b.control);
    await shaper.setProfile('slow');
    assert.equal((await b.control('/__faults')).mode, 'slow');
    await shaper.failNext({method: 'MUTATING', pathShape: '/api/orders/{id}'}, 500, 2);
    const f = await b.control('/__faults');
    assert.deepEqual([f.mode, f.match, f.method, f.status, f.times], ['error', '/api/orders/', 'POST', 500, 2]);
    await shaper.reset();
    assert.equal((await b.control('/__faults')).mode, 'none');
  } finally {
    await b.close();
  }
});

test('X8.1: bundle tars every run and prints a sha256 that matches the tarball', async () => {
  const out = path.join(tmp, 'bundle', 'packets');
  await runOne('P7', {dryRun: true, expectSha: head, outRoot: out, quiet: true});
  await runOne('P4', {dryRun: true, expectSha: head, outRoot: out, quiet: true});
  const b = await bundle(out, {quiet: true});
  assert.equal(b.runs, 2);
  assert.equal(sha256File(b.tarball), b.sha256);
  assert.ok(fs.readFileSync(b.tarball + '.sha256', 'utf8').startsWith(b.sha256));
  const listing = execFileSync('tar', ['-tzf', b.tarball], {encoding: 'utf8'});
  assert.ok(/P7\/[^/]+\/manifest\.json/.test(listing) && /P4\/[^/]+\/summary\.md/.test(listing));
});

/** A fake device handle: the fake driver plus the Android-only calls the harness makes (no adb, no device). */
function fakeHandle(signInWorks: boolean) {
  const app = {start: '/sign-in', screens: {
    '/sign-in': {controls: [{label: 'Email', kind: 'textField' as const}, {label: 'Password', kind: 'textField' as const}, {label: 'Sign in', ...(signInWorks ? {to: '/home'} : {})}]},
    '/home': {controls: [{label: 'Shop', to: '/shop'}, {label: 'Me', to: '/me'}]},
    '/shop': {controls: [{label: 'Product', to: '/shop/product/1'}]},
    '/shop/product/1': {controls: [], routeHasExtra: true},
    '/me': {controls: [{label: 'Settings', to: '/me/settings'}]},
    '/me/settings': {controls: []},
  }};
  class FakeAndroid extends FakeExploreDriver {
    stats = {foregroundRecoveries: 0, appCrashes: 0};
    observeStats = {samples: [] as number[], rpc: 0, batched: 0, imeFromBridge: 0};
    pids = new Set(['123']);
    currentPid = '123';
    async install() { return {code: 0, stdout: 'Success', stderr: ''}; }
    async readDisplay() { return {screen: this.screen}; }
    async clearPackage() { this.stack = [app.start]; return {code: 0, stdout: '', stderr: ''}; }
    async deviceEpochSec() { return Math.floor(Date.now() / 1000); }
    async gfxFramestats() { return {stdout: ''}; }
    async launchAndWait() {}
    async refreshPids() { return '123'; }
    async epochAppLog() { return {code: 0, stdout: '', stderr: ''}; }
    async gone() { return false; }
  }
  const driver = new FakeAndroid(app, 'fake-1', {screenshots: true});
  const broker = {serial: 'fake-1', pkg: FIXTURE_PACKAGE, stats: {}, adb: async () => ({code: 1, stdout: '', stderr: ''})};
  return {serial: 'fake-1', pkg: FIXTURE_PACKAGE, isEmulator: false, broker, driver, addedReverse: false, close: async () => {}};
}

test('X8.1: the direct harness runs the real core loop, passes and report (fake device); a failed sign-in is blocked', async () => {
  const {exploreOnce} = await import('../../scripts/x10/harness.ts');
  const apk = path.join(tmp, 'fake.apk');
  fs.writeFileSync(apk, 'not an apk');
  const opts = (dir: string) => ({apk, profile: 'm9-baseline' as const, strategy: 'rule' as const, seed: 1, maxSteps: 12, maxMinutes: 1, learning: false, targetId: 'x10-unit',
    creds: {email: 'usera@bench.test', password: 'bench-usera-1'}, authenticate: true, outDir: path.join(tmp, dir)});
  const ok = await exploreOnce(fakeHandle(true) as any, opts('h-ok'));
  assert.equal(ok.reportError, undefined, 'passes and report run on the harness context');
  assert.equal(ok.status, 'passed');
  assert.equal(ok.bootstrapSucceeded, true);
  assert.ok(ok.tapRoutes.includes('/me/settings'), ok.tapRoutes.join(' '));
  const a = ok.trace.map(t => `${t.from}|${t.action}|${t.to}`);
  const again = await exploreOnce(fakeHandle(true) as any, opts('h-ok2'));
  assert.deepEqual(again.trace.map(t => `${t.from}|${t.action}|${t.to}`), a, 'P0 parity: same seed, same trace');
  const failed = await exploreOnce(fakeHandle(false) as any, opts('h-fail'));
  assert.equal(failed.status, 'blocked', failed.summary);
  assert.equal(failed.bootstrapSucceeded, false);
});

test('X7.5: the direct harness builds the w10 plug-ins for profile w10 (ledger v2, levels, tuning values), not the baseline no-ops', async () => {
  const {exploreOnce} = await import('../../scripts/x10/harness.ts');
  const apk = path.join(tmp, 'fake-w10.apk');
  fs.writeFileSync(apk, 'not an apk');
  const base = {apk, strategy: 'rule' as const, seed: 3, maxSteps: 12, maxMinutes: 1, learning: false, targetId: 'x10-unit',
    creds: {email: 'usera@bench.test', password: 'bench-usera-1'}, authenticate: true};
  const w = await exploreOnce(fakeHandle(true) as any, {...base, profile: 'w10' as const, rankLevels: ['L2', 'L3'], human: {mode: 'fast' as const}, tuning: {l2C: 1.2}, outDir: path.join(tmp, 'h-w10')});
  // The X4 check families run in w10 and may report on the fake app (status failed); the run itself is not blocked.
  assert.notEqual(w.status, 'blocked', w.summary);
  assert.equal(w.bootstrapSucceeded, true);
  assert.ok(w.reward && w.reward.total > 0 && (w.reward.byKind['new-cell']?.events ?? 0) > 0, `the w10 run pays the ledger: ${JSON.stringify(w.reward)}`);
  assert.deepEqual((w.w10Info as any)?.levels, ['L2', 'L3']);
  assert.equal((w.w10Info as any)?.tuning?.l2C, 1.2, 'the tuning values reach the plug-ins');
  const b = await exploreOnce(fakeHandle(true) as any, {...base, profile: 'm9-baseline' as const, outDir: path.join(tmp, 'h-m9')});
  assert.equal(b.reward, undefined, 'm9-baseline keeps the frozen no-op plug-ins');
  assert.equal(b.w10Info, undefined);
});
