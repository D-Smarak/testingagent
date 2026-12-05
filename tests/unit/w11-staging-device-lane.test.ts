import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  FIXTURE_PACKAGE, STAGING_BUILD_MODE, STAGING_DEVICE_LANE_ENGINES, STAGING_FLUTTER_ENGINES, STAGING_TRANSPORT, checkBuildIdentity, checkStagingBuildIdentity,
  fixtureIdentityTransport, isStagingIdentity, parseProject, stagingClearStateRefusal, stagingHttpsOrigin, stagingIdentityFields, stagingLaneDecision,
} from '../../packages/contracts/src/index.ts';
import {root} from '../../packages/worker/src/config.ts';
import {apkImport, importIdentity} from '../../packages/worker/src/engines/flutter/apk-import.ts';
import {mobileExploreRun, stagingExploreRefusal} from '../../packages/worker/src/engines/flutter/explore-android-setup.ts';
import {AndroidExploreDriver, MISSING_BRIDGE_LATCH} from '../../packages/worker/src/engines/flutter/explore-driver-android.ts';
import {flutterTarget} from '../../packages/worker/src/engines/flutter/matrix.ts';
import {mobileFlow} from '../../packages/worker/src/engines/flutter/mobile.ts';

/**
 * W11 (D-36, CONTRACTS.md §4 W11 amendment): the staging device lane. A plain `.stg` build is registered by `apk-import`
 * for a `staging` environment and run by `mobile-explore` against the real staging server, with test accounts, never
 * clearing app data, with no `adb reverse` and no loopback certificate. Everything else stays refused.
 */

const project = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
const STG = 'com.nepolive.nepo_live.stg';
const DEV = 'com.nepolive.nepo_live.dev';
const ORIGIN = 'https://dev.nepolive.com';
const SHA = 'a'.repeat(64);
const stagingEnv = () => {
  const e = project.environments.find((x: any) => x.name === 'staging-live');
  return {name: e.name, kind: 'staging', config: {origin: e.origin, accounts: e.accounts}, safety: e.safety};
};
const job = (over: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-00000000c011', engine: 'mobile-explore', project, target_id: 'nepolive-android-stg', packageName: STG,
  device_id: 'emulator-5556', environment: stagingEnv(), input: {buildJobId: '00000000-0000-4000-8000-00000000b011', buildSha256: SHA, clearState: false, authRole: 'user1'}, ...over,
});

test('lane decision: only staging, only the D-36 engines plus apk-import, only a public https origin, only an allowlisted flavor package', () => {
  const ok = {environmentKind: 'staging', engine: 'mobile-explore', origin: ORIGIN, flavorPackages: [STG], packageName: STG};
  assert.deepEqual(stagingLaneDecision(ok), {allowed: true, origin: ORIGIN});
  assert.deepEqual([...STAGING_DEVICE_LANE_ENGINES].sort(), ['install', 'mobile-explore', 'mobile-flow', 'repro-gate-mobile', 'session-mobile']);
  for (const engine of STAGING_FLUTTER_ENGINES) assert.equal(stagingLaneDecision({...ok, engine}).allowed, true, engine);
  const refused: [string, Partial<typeof ok> & Record<string, unknown>][] = [
    ['local kind', {environmentKind: 'local'}], ['qa kind', {environmentKind: 'qa'}], ['production kind', {environmentKind: 'production'}],
    ['no kind', {environmentKind: undefined as any}], ['name instead of kind', {environmentKind: 'staging-live'}],
    ['flutter-build', {engine: 'flutter-build'}], ['flutter-test', {engine: 'flutter-test'}], ['apk-audit', {engine: 'apk-audit'}],
    ['mobile-scenario', {engine: 'mobile-scenario'}], ['android-profile', {engine: 'android-profile'}], ['no engine', {engine: undefined as any}],
    ['http origin', {origin: 'http://dev.nepolive.com'}], ['loopback https', {origin: 'https://localhost:8443'}], ['127.0.0.1', {origin: 'https://127.0.0.1'}],
    ['ipv6 loopback', {origin: 'https://[::1]:443'}], ['0.0.0.0', {origin: 'https://0.0.0.0'}], ['path', {origin: 'https://dev.nepolive.com/api'}],
    ['credentials', {origin: 'https://u:p@dev.nepolive.com'}], ['query', {origin: 'https://dev.nepolive.com/?x=1'}], ['not a url', {origin: 'nope'}],
    ['production package', {packageName: 'com.nepolive.nepo_live', flavorPackages: [STG, 'com.nepolive.nepo_live']}],
    ['package not a flavor', {packageName: DEV}], ['system package', {packageName: 'com.android.settings', flavorPackages: ['com.android.settings']}],
    ['fixture package', {packageName: FIXTURE_PACKAGE, flavorPackages: [FIXTURE_PACKAGE]}], ['no package', {packageName: undefined as any}],
  ];
  for (const [label, over] of refused) assert.equal(stagingLaneDecision({...ok, ...over} as any).allowed, false, label);
  assert.equal(stagingHttpsOrigin('https://dev.nepolive.com/')?.origin, ORIGIN);
  assert.equal(stagingHttpsOrigin('https://dev.nepolive.com:8443')?.origin, 'https://dev.nepolive.com:8443');
});

test('clearState on staging: only an explicit false passes; other lanes are not affected here', () => {
  assert.equal(stagingClearStateRefusal('staging', false), undefined);
  for (const v of [true, undefined, null, 'false', 0]) assert.match(stagingClearStateRefusal('staging', v) ?? '', /clearState:false/, String(v));
  for (const kind of ['local', 'qa']) assert.equal(stagingClearStateRefusal(kind, true), undefined);
});

test('build identity: a staging identity passes only on staging with matching kind, origin, package and sha256', () => {
  const identity = {...importIdentity({sha256: SHA, bytes: 10, packageName: STG, flavor: 'stg', origin: ORIGIN, pinnedSha256: '', fileName: 'app.apk', abis: ['arm64-v8a'], uploadId: 'u'}),
    ...stagingIdentityFields(ORIGIN)};
  assert.equal(identity.syntheticEnvironmentVerified, false, 'the staging fields override the synthetic flag');
  assert.equal(identity.pinnedSha256, null);
  assert.equal(identity.transport, STAGING_TRANSPORT);
  assert.equal(identity.mode, STAGING_BUILD_MODE, 'never picked by the coordinator\'s buildJobId "latest" (debug/uploaded only)');
  assert.notEqual(identity.mode, 'uploaded');
  assert.equal(isStagingIdentity(identity), true);
  const want = {buildSha256: SHA, packageName: STG, origin: ORIGIN, fixtureLane: false, environmentKind: 'staging'};
  assert.deepEqual(checkBuildIdentity(identity, want), {ok: true});
  assert.deepEqual(checkStagingBuildIdentity(identity, want), {ok: true});
  const cases: [string, Record<string, unknown>, Partial<typeof want>][] = [
    ['another APK', {sha256: 'b'.repeat(64)}, {}],
    ['wrong package', {packageName: DEV}, {}],
    ['wrong package wanted', {}, {packageName: DEV}],
    ['another origin', {origin: 'https://other.nepolive.com'}, {}],
    ['environment origin changed', {}, {origin: 'https://other.nepolive.com'}],
    ['loopback origin on both sides', {origin: 'https://localhost:8443'}, {origin: 'https://localhost:8443'}],
    ['claims synthetic', {syntheticEnvironmentVerified: true}, {}],
    ['synthetic flag missing', {syntheticEnvironmentVerified: undefined}, {}],
    ['carries a pin', {pinnedSha256: 'c'.repeat(64)}, {}],
    ['no staging kind', {environmentKind: undefined}, {}],
    ['fixture transport', {transport: 'loopback-http'}, {}],
  ];
  for (const [label, idOver, wantOver] of cases) assert.equal(checkBuildIdentity({...identity, ...idOver}, {...want, ...wantOver}).ok, false, label);
  assert.equal(checkBuildIdentity(undefined, want).ok, false);
});

test('build identity: a synthetic identity is refused on staging, a staging identity on local/qa, and production refuses both', () => {
  const cert = 'c'.repeat(64);
  const synthetic = {sha256: SHA, packageName: STG, origin: ORIGIN, syntheticEnvironmentVerified: true, pinnedSha256: cert};
  assert.equal(checkBuildIdentity(synthetic, {buildSha256: SHA, packageName: STG, origin: ORIGIN, fixtureLane: false, environmentKind: 'staging', liveCertificateSha256: cert}).ok, false);
  const fixture = {sha256: SHA, packageName: FIXTURE_PACKAGE, origin: 'http://127.0.0.1:18490', syntheticEnvironmentVerified: true, ...fixtureIdentityTransport()};
  assert.equal(checkBuildIdentity(fixture, {buildSha256: SHA, packageName: FIXTURE_PACKAGE, origin: 'http://127.0.0.1:18490', fixtureLane: true, environmentKind: 'staging'}).ok, false);

  const staged = {sha256: SHA, packageName: DEV, origin: 'https://localhost:8443', ...stagingIdentityFields('https://localhost:8443')};
  for (const environmentKind of ['local', 'qa', undefined]) {
    const r = checkBuildIdentity({...staged, pinnedSha256: cert, syntheticEnvironmentVerified: true},
      {buildSha256: SHA, packageName: DEV, origin: 'https://localhost:8443', fixtureLane: false, environmentKind, liveCertificateSha256: cert});
    assert.equal(r.ok, false, `staging identity on ${environmentKind}`);
    assert.match((r as any).reason, /staging build cannot run on a synthetic lane/);
  }
  const httpsId = {sha256: SHA, packageName: DEV, origin: 'https://localhost:8443', syntheticEnvironmentVerified: true, pinnedSha256: cert};
  assert.deepEqual(checkBuildIdentity(httpsId, {buildSha256: SHA, packageName: DEV, origin: 'https://localhost:8443', fixtureLane: false, environmentKind: 'local', liveCertificateSha256: cert}), {ok: true}, 'local rules unchanged');
  for (const id of [httpsId, {...httpsId, ...stagingIdentityFields(ORIGIN), origin: ORIGIN}])
    assert.equal(checkBuildIdentity(id, {buildSha256: SHA, packageName: DEV, origin: id.origin, fixtureLane: false, environmentKind: 'production', liveCertificateSha256: cert}).ok, false, 'production');
});

test('flutterTarget: staging resolves for apk-import and the D-36 device engines only; production and other engines stay refused', () => {
  const base = job();
  assert.equal(flutterTarget(base).id, 'nepolive-android-stg');
  for (const engine of STAGING_FLUTTER_ENGINES) assert.equal(flutterTarget({...base, engine}).id, 'nepolive-android-stg', engine);
  for (const engine of ['flutter-build', 'flutter-test', 'apk-audit', 'mobile-scenario', 'android-profile', 'repair', undefined])
    assert.throws(() => flutterTarget({...base, engine}), /require a local environment/, String(engine));
  for (const kind of ['production', 'staging-live', undefined])
    assert.throws(() => flutterTarget({...base, environment: {...base.environment, kind}}), /require a local environment/, String(kind));
  // The local Android target is unchanged.
  const local = {...base, target_id: null, engine: 'flutter-build', environment: {name: 'local', kind: 'local', config: {origin: 'https://localhost:8443'}}};
  assert.equal(flutterTarget(local).id, 'nepolive-android');
});

test('mobile-explore on staging: engine-side refusals (clearState, fault pass, account role, lane) before any device command', () => {
  const target = flutterTarget(job());
  const ok = {clearState: false, faultProfile: 'none' as const};
  assert.equal(stagingExploreRefusal(job(), ok, target, STG, 'user1'), undefined);
  for (const role of ['user2', 'host1', 'host2', 'seller1', 'seller2']) assert.equal(stagingExploreRefusal(job(), ok, target, STG, role), undefined, role);
  const cases: [string, any, any, string, string, RegExp][] = [
    ['clearState true', job(), {...ok, clearState: true}, STG, 'user1', /clearState:false/],
    ['fault pass', job(), {...ok, faultProfile: 'http-500'}, STG, 'user1', /fault-injection/],
    ['undeclared role', job(), ok, STG, 'userA', /not a test account/],
    ['non-test account ref', job({environment: {...stagingEnv(), config: {origin: ORIGIN, accounts: {user1: 'bao:testingagent/targets/nepolive/staging/real-user'}}}}), ok, STG, 'user1', /not a test account/],
    ['wrong package', job(), ok, DEV, 'user1', /not a flavor/],
    ['production package', job(), ok, 'com.nepolive.nepo_live', 'user1', /not an allowlisted/],
    ['loopback origin', job({environment: {...stagingEnv(), config: {...stagingEnv().config, origin: 'https://localhost:8443'}}}), ok, STG, 'user1', /public https/],
    ['other engine', job({engine: 'android-profile'}), ok, STG, 'user1', /does not run on the staging device lane/],
  ];
  for (const [label, j, input, pkg, role, re] of cases) assert.match(stagingExploreRefusal(j, input, target, pkg, role) ?? '', re, label);
});

test('mobile-explore on staging: an omitted or true clearState is blocked, and a missing staging build is blocked, all before the device', async () => {
  const noDevice = {...job(), device_id: 'emulator-5556'};
  for (const input of [{buildJobId: job().input.buildJobId, buildSha256: SHA, authRole: 'user1'}, {...job().input, clearState: true}]) {
    const r: any = await mobileExploreRun({...noDevice, input}, undefined, {});
    assert.equal(r.status, 'blocked');
    assert.match(r.summary, /clearState:false/);
  }
  const r: any = await mobileExploreRun(noDevice, undefined, {});
  assert.equal(r.status, 'blocked');
  assert.match(r.summary, /build identity or package does not match/);
});

test('mobile-flow does not run on the staging lane yet', async () => {
  const r: any = await mobileFlow({...job(), engine: 'mobile-flow', input: {buildJobId: job().input.buildJobId, buildSha256: SHA}});
  assert.equal(r.status, 'blocked');
  assert.match(r.summary, /staging lane/);
});

test('apk-import on staging: a staging environment without a public https origin is refused before any download; production never resolves', async () => {
  const input = {uploadId: '00000000-0000-4000-8000-0000000000b2', sha256: 'e'.repeat(64), size: 1024, fileName: 'app.apk'};
  for (const origin of ['http://dev.nepolive.com', 'https://localhost:8443', 'https://dev.nepolive.com/api']) {
    const r = await apkImport({...job({engine: 'apk-import', input}), environment: {...stagingEnv(), config: {origin}}});
    assert.equal(r.status, 'blocked', origin);
    assert.match(r.summary, /no public https:\/\/ origin/, origin);
  }
  const prod = await apkImport({...job({engine: 'apk-import', input}), environment: {...stagingEnv(), kind: 'production'}});
  assert.equal(prod.status, 'blocked');
  assert.match(prod.summary, /local environment/);
});

function fakeBroker() {
  const calls: string[][] = [];
  return {calls, broker: {serial: 'emulator-5556', adb: async (args: string[]) => { calls.push(args); return {code: 0, stdout: '', stderr: ''}; }} as any};
}
const driverOpts = {pkg: STG, observeMode: 'batched' as const, isEmulator: true, denyRegex: /x/, deepLinks: {schemes: [], hosts: []}};

test('driver: on the staging lane clearPackage refuses without any adb call; elsewhere it still clears the granted package', async () => {
  const s = fakeBroker();
  await assert.rejects(new AndroidExploreDriver(s.broker, {...driverOpts, allowClearState: false}).clearPackage(), /refused/);
  assert.deepEqual(s.calls, []);
  const l = fakeBroker();
  await new AndroidExploreDriver(l.broker, driverOpts).clearPackage();
  assert.deepEqual(l.calls, [['shell', 'pm', 'clear', STG]]);
});

test('driver: a build without the bridge latches to the uiautomator fallback on the staging lane only', async () => {
  const notRegistered = 'The TestingAgent bridge extensions are not registered in this build';
  const s = fakeBroker();
  const staging = new AndroidExploreDriver(s.broker, {...driverOpts, latchMissingBridge: true});
  staging.noteMissingBridge(notRegistered);
  assert.equal(staging.bridgeMissing, MISSING_BRIDGE_LATCH <= 1);
  staging.noteMissingBridge('VM service connection timed out');
  staging.noteMissingBridge(notRegistered);
  assert.equal(staging.bridgeMissing, false, 'a transient failure resets the streak');
  for (let i = 0; i < MISSING_BRIDGE_LATCH; i++) staging.noteMissingBridge('The app did not announce a Dart VM service (release build, or the bridge overlay is missing)');
  assert.equal(staging.bridgeMissing, true);
  assert.equal(await staging.ensureBridge(10_000), undefined);
  assert.deepEqual(s.calls, [], 'a latched driver probes nothing');
  const local = new AndroidExploreDriver(fakeBroker().broker, driverOpts);
  for (let i = 0; i < 5; i++) local.noteMissingBridge(notRegistered);
  assert.equal(local.bridgeMissing, false, 'local builds keep retrying');
});

test('manifest: nepolive-android-stg explores staging-live with w10, human mode, return by recipe, user1 and the local e-mail login', () => {
  const parsed = parseProject(project);
  assert.equal(parsed.version, 2);
  const targets = parsed.value.targets as any[];
  const stg = targets.find(t => t.id === 'nepolive-android-stg');
  const local = targets.find(t => t.kind === 'flutter' && t.environment === 'local');
  assert.equal(stg.environment, 'staging-live');
  assert.equal(stg.explorer.enabled, true);
  assert.equal(stg.explorer.profile, 'w10');
  assert.deepEqual(stg.explorer.human, {mode: 'human', persona: 'careful'});
  assert.equal(stg.explorer.returnByRecipe, true);
  assert.equal(stg.explorer.authRole, 'user1');
  assert.deepEqual(stg.explorer.authSteps, local.explorer.authSteps);
  // Nothing that writes to the server from the worker or puts staging data into git.
  assert.equal(stg.explorer.memoryFile, undefined);
  assert.equal(stg.explorer.mailpitUrl, undefined);
  assert.deepEqual(stg.explorer.oracles, []);
  assert.deepEqual(stg.explorer.missions, []);
  assert.equal(stg.explorer.learning, false);
  for (const label of ['Send', 'Send gift', 'Buy now', 'Recharge', 'Comment', 'Report', 'Go live', 'Withdraw']) assert.match(label, new RegExp(stg.explorer.denyActionPattern, 'i'), label);
  for (const step of stg.explorer.authSteps.filter((s: any) => s.kind === 'tap')) assert.doesNotMatch(step.text, new RegExp(stg.explorer.denyActionPattern, 'i'), step.text);
  const env = (parsed.value.environments as any[]).find(e => e.name === 'staging-live');
  assert.equal(env.safety.maxRequestsPerMinute, 120);
  assert.equal(env.safety.allowClearState, false);
  assert.equal(env.safety.allowMutatingHttp, false);
  assert.ok(env.accounts[stg.explorer.authRole], 'the sign-in role is declared by the environment');
  assert.deepEqual(Object.values(stg.flavors).map((f: any) => f.packageName), [STG]);
});
