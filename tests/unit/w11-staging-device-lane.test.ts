import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PILOT_PACKAGE, STAGING_BUILD_MODE, STAGING_DEVICE_LANE_ENGINES, STAGING_FLUTTER_ENGINES, STAGING_TRANSPORT, checkBuildIdentity, checkStagingBuildIdentity,
  RETIRED_LOOPBACK_HTTP_TRANSPORT, isStagingIdentity, parseProject, stagingClearStateRefusal, stagingHttpsOrigin, stagingIdentityFields, stagingLaneDecision,
  STAGING_COMPOSER_FIELD, stagingTapRefusal, stagingTextEntryRefusal, WORKER_TOOLS, engineToolRequirements, matchesWorkerRequirements, resolveWorkerRequirements, routableWorker,
} from '../../packages/contracts/src/index.ts';
import os from 'node:os';
import {loadWorkerConfig, root} from '../../packages/worker/src/config.ts';
import {workerTools} from '../../packages/worker/src/capabilities.ts';
import {findAapt} from '../../packages/worker/src/engines/install.ts';
import {ENGINES} from '../../packages/worker/src/engines/index.ts';
import {apkImport, importIdentity} from '../../packages/worker/src/engines/flutter/apk-import.ts';
import {mobileExploreRun, stagingExploreRefusal} from '../../packages/worker/src/engines/flutter/explore-android-setup.ts';
import {AndroidExploreDriver, MISSING_BRIDGE_LATCH, parsePlatformNodes} from '../../packages/worker/src/engines/flutter/explore-driver-android.ts';
import {extractBridgeActions, extractPlatformActions, ruleTextForField} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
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
    ['pilot package', {packageName: PILOT_PACKAGE, flavorPackages: [PILOT_PACKAGE]}], ['no package', {packageName: undefined as any}],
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
  const want = {buildSha256: SHA, packageName: STG, origin: ORIGIN, environmentKind: 'staging'};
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
  assert.equal(checkBuildIdentity(synthetic, {buildSha256: SHA, packageName: STG, origin: ORIGIN, environmentKind: 'staging', liveCertificateSha256: cert}).ok, false);
  // D-43: the retired W10 fixture lane's loopback-http identity is refused on every lane, staging and synthetic.
  const retired = {sha256: SHA, packageName: PILOT_PACKAGE, origin: 'http://127.0.0.1:18490', syntheticEnvironmentVerified: true, transport: RETIRED_LOOPBACK_HTTP_TRANSPORT, pinnedSha256: null};
  for (const environmentKind of ['staging', 'local', 'qa'])
    assert.equal(checkBuildIdentity(retired, {buildSha256: SHA, packageName: PILOT_PACKAGE, origin: 'http://127.0.0.1:18490', environmentKind, liveCertificateSha256: cert}).ok, false, `loopback-http on ${environmentKind}`);
  assert.equal(checkBuildIdentity({...retired, pinnedSha256: cert}, {buildSha256: SHA, packageName: PILOT_PACKAGE, origin: 'http://127.0.0.1:18490', environmentKind: 'local', liveCertificateSha256: cert}).ok, false, 'even with a matching pin');

  const staged = {sha256: SHA, packageName: DEV, ...stagingIdentityFields('https://localhost:8443')};
  for (const environmentKind of ['local', 'qa', undefined]) {
    const r = checkBuildIdentity({...staged, pinnedSha256: cert, syntheticEnvironmentVerified: true},
      {buildSha256: SHA, packageName: DEV, origin: 'https://localhost:8443', environmentKind, liveCertificateSha256: cert});
    assert.equal(r.ok, false, `staging identity on ${environmentKind}`);
    assert.match((r as any).reason, /staging build cannot run on a synthetic lane/);
  }
  const httpsId = {sha256: SHA, packageName: DEV, origin: 'https://localhost:8443', syntheticEnvironmentVerified: true, pinnedSha256: cert};
  assert.deepEqual(checkBuildIdentity(httpsId, {buildSha256: SHA, packageName: DEV, origin: 'https://localhost:8443', environmentKind: 'local', liveCertificateSha256: cert}), {ok: true}, 'local rules unchanged');
  for (const id of [httpsId, {...httpsId, ...stagingIdentityFields(ORIGIN), origin: ORIGIN}])
    assert.equal(checkBuildIdentity(id, {buildSha256: SHA, packageName: DEV, origin: id.origin, environmentKind: 'production', liveCertificateSha256: cert}).ok, false, 'production');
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
  assert.equal(stagingExploreRefusal(job(), {...ok, strategy: 'rule'}, target, STG, 'user1'), undefined, 'rule is the staging strategy');
  assert.equal(stagingExploreRefusal(job(), {...ok, unauthPrePassSteps: 0}, target, STG, 'user1'), undefined, 'the default pre-pass (0) runs');
  const cases: [string, any, any, string, string, RegExp][] = [
    ['clearState true', job(), {...ok, clearState: true}, STG, 'user1', /clearState:false/],
    ['fault pass', job(), {...ok, faultProfile: 'http-500'}, STG, 'user1', /fault-injection/],
    ['ai strategy', job(), {...ok, strategy: 'ai'}, STG, 'user1', /Strategy ai does not run on the staging lane/],
    ['pre-sign-in pass', job(), {...ok, unauthPrePassSteps: 5}, STG, 'user1', /pre-sign-in pass does not run on the staging lane/],
    ['fast-check strategy', job(), {...ok, strategy: 'fast-check'}, STG, 'user1', /Strategy fast-check does not run on the staging lane/],
    ['undeclared role', job(), ok, STG, 'userA', /not a test account/],
    ['non-test account ref', job({environment: {...stagingEnv(), config: {origin: ORIGIN, accounts: {user1: 'bao:testingagent/targets/nepolive/staging/real-user'}}}}), ok, STG, 'user1', /not a test account/],
    ['production package', job(), ok, 'com.nepolive.nepo_live', 'user1', /not an allowlisted/],
    ['loopback origin', job({environment: {...stagingEnv(), config: {...stagingEnv().config, origin: 'https://localhost:8443'}}}), ok, STG, 'user1', /public https/],
    ['other engine', job({engine: 'android-profile'}), ok, STG, 'user1', /does not run on the staging device lane/],
  ];
  for (const [label, j, input, pkg, role, re] of cases) assert.match(stagingExploreRefusal(j, input, target, pkg, role) ?? '', re, label);
  // D-38: the prod_phase1 build under the `.dev` package is a flavor of the staging target. A target without that flavor still refuses it.
  assert.equal(stagingExploreRefusal(job(), ok, target, DEV, 'user1'), undefined, 'D-38 flavor');
  const stgOnly = {...target, flavors: {stg: target.flavors.stg}} as typeof target;
  assert.match(stagingExploreRefusal(job(), ok, stgOnly, DEV, 'user1') ?? '', /not a flavor/, 'wrong package');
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
  // Compiled exactly as the explorer does (`new RegExp(cfg.denyActionPattern, 'i')`) and tested against the label the
  // extractors use (bridge: label || hint || identifier; uiautomator: the first of text, content-desc, hint).
  const deny = new RegExp(stg.explorer.denyActionPattern, 'i');
  const denied = ['Follow', 'Unfollow', 'Like', 'Post', 'Publish', 'Upload', 'Go live', 'Go  Live', 'Start live', 'Start Live now', 'Exchange', 'Transfer',
    'Withdraw', 'Share', 'Call', 'Accept', 'Decline', 'Delete', 'Remove', 'Submit', 'Send', 'Send gift', 'Buy now', 'Recharge', 'Top up', 'Place order',
    'Checkout', 'Comment', 'Reply', 'Report', 'Block', 'Gift', 'Invite', 'Pay', 'Payment', 'Purchase', 'FOLLOW', 'Like this reel', 'Post comment',
    // Prefix-matched words (plural and compound labels).
    'Gifts', 'Resend', 'Invites', 'Unblock', 'Payments', 'Reports', 'Buyer protection', 'Recharges', 'Purchases', 'Withdrawals',
    // Controls that ask a real host or user for something.
    'Join', 'Request to join', 'Take a seat', 'Apply', 'Mic', 'Co-host', 'Cohost', 'PK', 'Battle', 'Call'];
  for (const label of denied) assert.match(label, deny, label);
  const allowed = ['Following', 'Followers', 'Likes', 'Liked', 'Posts', 'Comments', 'Replies', 'Home', 'Reels', 'Shop', 'Live', 'Explore',
    'Messages', 'Profile', 'Settings', 'Notifications', 'Search', 'Wallet', 'Orders', 'Uploads'];
  for (const label of allowed) assert.doesNotMatch(label, deny, label);
  for (const step of stg.explorer.authSteps.filter((s: any) => s.kind === 'tap')) assert.doesNotMatch(step.text, new RegExp(stg.explorer.denyActionPattern, 'i'), step.text);
  const env = (parsed.value.environments as any[]).find(e => e.name === 'staging-live');
  assert.equal(env.safety.maxRequestsPerMinute, 60, 'unchanged: the explorer does not read it');
  assert.equal(env.safety.allowClearState, false);
  assert.equal(env.safety.allowMutatingHttp, false);
  assert.ok(env.accounts[stg.explorer.authRole], 'the sign-in role is declared by the environment');
  // D-38: the staging target has exactly two flavors, the `.stg` build and the prod_phase1 build under the `.dev` package.
  assert.deepEqual(Object.values(stg.flavors).map((f: any) => f.packageName), [STG, DEV]);
});

test('staging text entry: composer fields are refused, sign-in and search fields stay allowed', () => {
  const refused = ['Say something...', 'Write a comment', 'Add a comment', 'Add a caption', 'Type something', 'Share a thought', 'Message',
    'Type a message', 'Comment', 'Reply', 'Caption', 'Write a review', 'Description', 'Title', 'Bio', 'Your bio'];
  for (const hint of refused) assert.match(stagingTextEntryRefusal([hint]) ?? '', /skipped on the staging lane/, hint);
  assert.match(stagingTextEntryRefusal([undefined, '', null]) ?? '', /unlabeled field/, 'an unlabeled field fails closed');
  assert.match(stagingTextEntryRefusal(['textField@(10,20)', 'Say something']) ?? '', /composer/, 'any of label, hint, description');
  for (const hint of ['Email', 'Password', 'Email address', 'Search', 'Search messages', 'Search users', 'OTP code', 'Biometric login'])
    assert.equal(stagingTextEntryRefusal([hint]), undefined, hint);
  assert.equal(STAGING_COMPOSER_FIELD.flags.includes('i'), true);
  // The local manifest's sign-in fields (copied to the staging target) are allowed.
  const stg = project.targets.find((t: any) => t.id === 'nepolive-android-stg');
  for (const step of stg.explorer.authSteps.filter((s: any) => s.kind === 'type')) assert.equal(stagingTextEntryRefusal([step.field]), undefined, step.field);
});

test('driver: on staging a composer type and every IME submit are skipped with a reason and send nothing to the device', async () => {
  const s = fakeBroker();
  const d = new AndroidExploreDriver(s.broker, {...driverOpts, stagingInputRules: true});
  const field = (label: string, hint = ''): any => ({id: 'a1', controlKey: 'k', kind: 'textField', label, hint, identifier: '', enabled: true, box: {left: 0, top: 0, right: 10, bottom: 10}, center: [5, 5], obscured: false});
  const type = (label: string): any => ({kind: 'type', actionId: 'a1', label, center: [5, 5], text: 'hello'});
  const r1 = await d.act(type('Say something...'), field('Say something...'));
  assert.equal(r1.performed, false);
  assert.match(r1.reason ?? '', /composer/);
  const r2 = await d.act({kind: 'ime-submit', key: 'ENTER'}, undefined);
  assert.equal(r2.performed, false);
  assert.match(r2.reason ?? '', /IME submit/);
  assert.equal((await d.act({kind: 'ime-submit', key: 'SEARCH'}, undefined)).performed, false);
  const r3 = await d.act(type('textField@(5,5)'), field('textField@(5,5)', 'Write a comment'));
  assert.equal(r3.performed, false, 'the hint is checked too');
  assert.deepEqual(s.calls, [], 'nothing reached the device');
  assert.equal(d.stagingSkippedTotal, 4);
  assert.deepEqual(d.stagingSkipped.map(x => x.kind), ['type', 'ime-submit', 'ime-submit', 'type']);
  // Allowed inputs pass the rule (and then run as before).
  // Sign-in data fields: only a manifest sign-in step types into them (first night: the profile form's e-mail fields were typed into).
  assert.equal(d.stagingInputRefusal({...type('Email'), authStep: true}, field('Email')), undefined);
  assert.equal(d.stagingInputRefusal({...type('Password'), authStep: true}, field('Password')), undefined);
  for (const label of ['Email', 'New email address', 'E-mail', 'Password', 'Confirm password']) assert.match(d.stagingInputRefusal(type(label), field(label)) ?? '', /sign-in data field/, label);
  assert.match(d.stagingInputRefusal(type('textField@(5,5)'), field('textField@(5,5)', 'Your email')) ?? '', /sign-in data field/, 'the hint is checked too');
  assert.equal(d.stagingInputRefusal(type('Full name'), field('Full name')), undefined);
  assert.equal(d.stagingInputRefusal(type('Search'), field('Search', 'Search messages')), undefined);
  assert.equal(d.stagingInputRefusal({kind: 'tap', actionId: 'a1', label: 'Message', center: [5, 5]} as any, field('Message')), undefined, 'taps are governed by the deny pattern');
  // Off the staging lane the rule is off.
  const local = new AndroidExploreDriver(fakeBroker().broker, driverOpts);
  assert.equal(local.stagingInputRefusal({kind: 'ime-submit', key: 'ENTER'}, undefined), undefined);
  assert.equal(local.stagingInputRefusal(type('Say something'), field('Say something')), undefined);
});

test('routing: apk-import needs the androidSdk tool on fleet workers; nothing else does; standalone workers unchanged', () => {
  assert.ok((WORKER_TOOLS as readonly string[]).includes('androidSdk'));
  assert.deepEqual(engineToolRequirements('apk-import'), ['androidSdk']);
  for (const [name, e] of ENGINES) {
    const declared = WORKER_TOOLS.filter(t => (e.manifest.requires as Record<string, boolean>)[t]);
    assert.equal(declared.includes('androidSdk'), name === 'apk-import', name);
  }
  const req = resolveWorkerRequirements({engine: 'apk-import', environment: {kind: 'staging', config: {origin: ORIGIN}}} as any);
  assert.deepEqual(req.tools, ['androidSdk']);
  const siteNoTool = routableWorker('contabo-1', {engines: ['apk-import', 'web'], platform: 'linux', site: 'contabo', tools: ['containerEngine', 'modelGateway']});
  const siteWithTool = routableWorker('mac-1', {engines: ['apk-import', 'mobile-explore'], platform: 'darwin', site: 'mac-lab', tools: ['modelGateway', 'androidSdk']});
  const standalone = routableWorker('solo', {engines: ['apk-import'], platform: 'linux', tools: ['modelGateway']});
  assert.equal(matchesWorkerRequirements(siteNoTool, req), false, 'a site worker without the tool never leases apk-import');
  assert.equal(matchesWorkerRequirements(siteWithTool, req), true);
  assert.equal(matchesWorkerRequirements(standalone, req), true, 'a worker without a site is not routed by tools');
});

test('worker: androidSdk is reported only when the configured SDK (or PATH) has aapt/aapt2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-w11-sdk-'));
  try {
    const file = path.join(dir, 'worker-config.json');
    fs.writeFileSync(file, JSON.stringify({site: 'mac-lab'}));
    const sdk = path.join(dir, 'sdk');
    const cfg = {...loadWorkerConfig(file, {}), flutterSdks: {}, androidSdk: sdk};
    const none = () => undefined;
    assert.deepEqual(workerTools(cfg, none), ['modelGateway'], 'no SDK directory');
    fs.mkdirSync(path.join(sdk, 'build-tools', '35.0.0'), {recursive: true});
    assert.deepEqual(workerTools(cfg, none), ['modelGateway'], 'build-tools without aapt');
    fs.writeFileSync(path.join(sdk, 'build-tools', '35.0.0', 'aapt2'), '');
    assert.equal(findAapt(sdk, none), path.join(sdk, 'build-tools', '35.0.0', 'aapt2'));
    assert.deepEqual(workerTools(cfg, none), ['modelGateway', 'androidSdk']);
    const onPath = (name: string) => (name === 'aapt2' ? path.join(dir, 'bin', 'aapt2') : undefined);
    assert.deepEqual(workerTools({...cfg, androidSdk: path.join(dir, 'missing')}, onPath), ['modelGateway', 'androidSdk'], 'aapt2 on PATH');
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// A uiautomator dump as the Android fallback reads it (Flutter app, no TestingAgent bridge).
const node = (attrs: Record<string, string>) => '<node ' + Object.entries({index: '0', package: STG, focused: 'false', ...attrs}).map(([k, v]) => `${k}="${v}"`).join(' ') + ' />';
const dump = (...nodes: string[]) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${nodes.join('')}</hierarchy>`;
const SCREEN = {width: 1080, height: 2400};
const stagingDriver = () => { const b = fakeBroker(); return {calls: b.calls, d: new AndroidExploreDriver(b.broker, {...driverOpts, stagingInputRules: true})}; };
const typeInto = (a: any): any => ({kind: 'type', actionId: a.id, label: a.label, center: a.center, text: 'hello'});
const tapOn = (a: any): any => ({kind: 'tap', actionId: a.id, label: a.label, center: a.center});

test('uiautomator path: typing into an unlabeled or composer EditText is refused; search and sign-in fields are allowed', async () => {
  const xml = dump(
    node({class: 'android.widget.EditText', text: '', 'content-desc': '', bounds: '[100,2100][820,2220]'}),
    node({class: 'android.widget.EditText', text: '', 'content-desc': '', hint: 'Say something…', bounds: '[100,1800][820,1900]'}),
    node({class: 'android.widget.EditText', text: 'Search', bounds: '[100,200][980,300]'}),
    node({class: 'android.widget.EditText', text: '', hint: 'Email', bounds: '[100,900][980,1000]'}),
    node({class: 'android.widget.EditText', text: '', 'content-desc': 'Password', bounds: '[100,1100][980,1200]'}),
  );
  const nodes = parsePlatformNodes(xml, STG);
  assert.equal(nodes.length, 5);
  const actions = extractPlatformActions(nodes, SCREEN, /x^/);
  const [unlabeled, composer, search, email, password] = actions;
  assert.match(unlabeled.label, /^textField@\(\d+,\d+\)$/, 'the extractor still synthesizes a label for the graph');
  assert.equal(unlabeled.unlabeled, true, '… and marks it as not a real label');
  assert.equal(composer.unlabeled, undefined);
  const {d, calls} = stagingDriver();
  assert.match(d.stagingInputRefusal(typeInto(unlabeled), unlabeled) ?? '', /unlabeled field/);
  assert.match(d.stagingInputRefusal(typeInto(composer), composer) ?? '', /composer/);
  assert.equal(d.stagingInputRefusal(typeInto(search), search), undefined, search.label);
  // Sign-in fields: allowed for a manifest sign-in step, refused for any other text entry (2026-12-05).
  for (const ok of [email, password]) {
    assert.equal(d.stagingInputRefusal({...typeInto(ok), authStep: true}, ok), undefined, ok.label);
    assert.match(d.stagingInputRefusal(typeInto(ok), ok) ?? '', /sign-in data field/, ok.label);
  }
  const r = await d.act(typeInto(unlabeled), unlabeled);
  assert.equal(r.performed, false);
  assert.deepEqual(calls, []);
  assert.equal(d.stagingSkips.typing, 1);
  // Even without the flag, a synthesized label is not taken for a real one.
  assert.match(d.stagingInputRefusal(typeInto(unlabeled), {...unlabeled, unlabeled: undefined}) ?? '', /unlabeled field/);
});

test('uiautomator path: icon-only buttons are not tapped on staging; labelled controls and tabs are; back and scroll unaffected', async () => {
  const xml = dump(
    node({class: 'android.widget.Button', text: '', 'content-desc': '', bounds: '[900,1500][1040,1640]'}),
    node({class: 'android.widget.Button', text: '', 'content-desc': '', bounds: '[900,1700][1040,1840]'}),
    node({class: 'android.view.View', text: '', 'content-desc': 'Following', clickable: 'true', bounds: '[100,300][400,380]'}),
    node({class: 'android.view.View', text: '', 'content-desc': 'Profile', clickable: 'true', bounds: '[860,2250][1040,2380]'}),
    node({class: 'android.view.View', text: 'TA M1 product', bounds: '[100,600][980,760]'}),
    node({class: 'android.widget.Button', text: '', 'resource-id': 'com.nepolive.nepo_live.stg:id/menu', bounds: '[20,100][140,220]'}),
  );
  const actions = extractPlatformActions(parsePlatformNodes(xml, STG), SCREEN, /x^/);
  const icons = actions.filter(a => a.unlabeled);
  assert.equal(icons.length, 2);
  for (const a of icons) assert.match(a.label, /^button@\(\d+,\d+\)$/);
  const {d, calls} = stagingDriver();
  for (const a of icons) {
    const r = await d.act(tapOn(a), a);
    assert.equal(r.performed, false);
    assert.match(r.reason ?? '', /unlabeled \(icon-only\) control/);
  }
  assert.deepEqual(calls, [], 'no tap reached the device');
  assert.equal(d.stagingSkips.taps, 2);
  assert.equal(d.stagingSkips.typing, 0);
  assert.equal(d.stagingSkips.tapSamples.length, 2);
  for (const a of actions.filter(x => !x.unlabeled)) assert.equal(d.stagingInputRefusal(tapOn(a), a), undefined, a.label);
  assert.match(d.stagingInputRefusal({kind: 'long-press', actionId: icons[0].id, label: icons[0].label, center: icons[0].center} as any, icons[0]) ?? '', /icon-only/);
  assert.match(d.stagingInputRefusal(tapOn(icons[0]), undefined) ?? '', /no located control/);
  for (const a of [{kind: 'back', count: 1}, {kind: 'scroll', direction: 'DOWN'}, {kind: 'swipe', direction: 'LEFT'}, {kind: 'hide-keyboard'}] as any[])
    assert.equal(d.stagingInputRefusal(a, undefined), undefined, a.kind);
  // Off staging nothing changes.
  const local = new AndroidExploreDriver(fakeBroker().broker, driverOpts);
  assert.equal(local.stagingInputRefusal(tapOn(icons[0]), icons[0]), undefined);
});

test('bridge path: a semantics node with no label, hint or identifier is marked unlabeled too', () => {
  const snap: any = {route: '/feed', devicePixelRatio: 2, nodes: [
    {id: 1, rect: [900, 1500, 1040, 1640], enabled: true, button: true, label: '', hint: '', identifier: ''},
    {id: 2, rect: [100, 300, 400, 380], enabled: true, button: true, label: 'Following'},
  ]};
  const {actions} = extractBridgeActions(snap, SCREEN, /x^/);
  assert.equal(actions.length, 2);
  assert.equal(actions[0].unlabeled, true);
  assert.match(actions[0].label, /^button@\(\d+,\d+\)$/);
  assert.equal(actions[1].unlabeled, undefined);
  assert.equal(stagingTapRefusal(actions[1]), undefined);
  assert.match(stagingTapRefusal(actions[0]) ?? '', /icon-only/);
});

test('staging text entry: phone-number fields are refused (no SMS to strangers); OTP, e-mail, password and search are allowed', async () => {
  for (const hint of ['Phone number', 'Mobile number', 'Contact number', 'Enter your phone', 'Phone', 'Mobile No.', 'phone_input', 'Contact no'])
    assert.match(stagingTextEntryRefusal([hint]) ?? '', /phone-number field/, hint);
  assert.match(stagingTextEntryRefusal(['textField@(1,2)', '', 'Enter your phone']) ?? '', /phone-number field/, 'hint or identifier');
  assert.match(stagingTextEntryRefusal(['Search', 'Phone number']) ?? '', /phone-number field/, 'checked before the search exemption');
  for (const hint of ['Verification code', 'Email', 'Password', 'Search', 'OTP', 'Enter the 6-digit code', 'Email or phone'])
    assert.equal(stagingTextEntryRefusal([hint]), undefined, hint);
  // Through a uiautomator dump: the phone field is skipped and counted as typing.
  const xml = dump(node({class: 'android.widget.EditText', text: '', hint: 'Enter your phone', bounds: '[100,900][980,1000]'}),
    node({class: 'android.widget.EditText', text: '', hint: 'Verification code', bounds: '[100,1100][980,1200]'}));
  const [phone, otp] = extractPlatformActions(parsePlatformNodes(xml, STG), SCREEN, /x^/);
  const {d, calls} = stagingDriver();
  const r = await d.act(typeInto(phone), phone);
  assert.equal(r.performed, false);
  assert.match(r.reason ?? '', /phone-number field/);
  assert.deepEqual(calls, []);
  assert.equal(d.stagingSkips.typing, 1);
  assert.equal(d.stagingSkips.taps, 0);
  assert.equal(d.stagingInputRefusal(typeInto(otp), otp), undefined);
});

test('staging text entry: every field the rule walker would fill with its phone sample is refused (by construction)', () => {
  const labels = ['Phone', 'Mobile', 'Contact', 'Emergency contact', 'Contact number', 'Cell', 'Email', 'Email or phone', 'Password', 'Search', 'Verification code'];
  const field = (label: string): any => ({id: 'a1', controlKey: 'k', kind: 'textField', label, hint: '', identifier: '', enabled: true, box: {left: 0, top: 0, right: 10, bottom: 10}, center: [5, 5], obscured: false});
  // Staging test accounts carry no phone, so the walker would type its made-up sample.
  const phoneSample = ruleTextForField(field('Phone'), {step: 1}).text;
  let phoneFields = 0;
  for (const label of labels) {
    const typed = ruleTextForField(field(label), {email: 'user1@example.invalid', password: 'x', step: 1});
    if (typed.text === phoneSample) {
      phoneFields++;
      assert.match(stagingTextEntryRefusal([label]) ?? '', /phone-number field/, label);
    }
  }
  assert.equal(phoneFields, 5, 'Phone, Mobile, Contact, Emergency contact, Contact number');
  for (const label of ['Contact', 'Emergency contact', 'Cell']) assert.match(stagingTextEntryRefusal([label]) ?? '', /phone-number field/, label);
  for (const label of ['Email', 'Email or phone', 'Password', 'Search', 'Verification code']) assert.equal(stagingTextEntryRefusal([label]), undefined, label);
});

// ---- W11: sign-in on a form whose fields carry no label (Flutter read through uiautomator) ----
import {bootstrapTypeTarget} from '../../packages/worker/src/engines/flutter/explore-bootstrap.ts';
import {mobileBootstrapStepSchema} from '../../packages/contracts/src/index.ts';

test('sign-in steps: a field is chosen by label first, by position only on the anchored form', () => {
  const act = (kind: string, label: string, extra: object = {}) => ({id: label, controlKey: label, kind, label, hint: '', identifier: '', obscured: false, focused: false, enabled: true,
    box: {left: 0, top: 0, right: 10, bottom: 10}, center: [5, 5], ...extra}) as any;
  const f0 = act('textField', 'textField@(496,1431)', {unlabeled: true}), f1 = act('textField', 'textField@(496,1700)', {unlabeled: true});
  const form = [act('button', 'Back'), f0, f1, act('button', 'Sign In'), act('button', 'Sign Up')];
  const options = [act('textField', 'textField@(496,1431)', {unlabeled: true}), act('button', 'Apply'), act('tap', 'Sign in with Google'), act('button', 'Email Login')];
  const email = mobileBootstrapStepSchema.parse({kind: 'type', field: 'Email', index: 0, whenVisible: 'Sign In', text: '{{email}}'}) as any;
  const password = mobileBootstrapStepSchema.parse({kind: 'type', field: 'Password', index: 1, whenVisible: 'Sign In', text: '{{password}}'}) as any;
  assert.deepEqual([bootstrapTypeTarget(form, email).match, bootstrapTypeTarget(form, email).byIndex], [f0, true]);
  assert.deepEqual([bootstrapTypeTarget(form, password).match, bootstrapTypeTarget(form, password).byIndex], [f1, true]);
  // The options screen has a text field (an invitation code) and "Sign in with Google", but no control named exactly "Sign In": nothing is typed there.
  assert.deepEqual(bootstrapTypeTarget(options, email), {byIndex: true, reason: 'anchor-missing'});
  assert.deepEqual(bootstrapTypeTarget([act('button', 'Sign In'), f0], password), {byIndex: true, reason: 'no-field'});
  // A labelled field wins and is not marked as positional (the bridge build, and every labelled form).
  const labelled = [act('textField', 'Email'), act('textField', 'Password'), act('button', 'Sign In')];
  assert.deepEqual([bootstrapTypeTarget(labelled, password).match?.label, bootstrapTypeTarget(labelled, password).byIndex], ['Password', false]);
  // Without `index` the old behaviour stands: no label match, no typing.
  assert.deepEqual(bootstrapTypeTarget(form, mobileBootstrapStepSchema.parse({kind: 'type', field: 'Email', text: 'x'}) as any), {byIndex: false, reason: 'no-field'});
  assert.throws(() => mobileBootstrapStepSchema.parse({kind: 'type', field: 'Email', index: 0, text: 'x'}), /whenVisible/);
});

test('staging lane: only a positional sign-in step may type into an unlabeled text field', () => {
  const {d} = stagingDriver();
  const unlabeled = {id: 'f', controlKey: 'textField:pos', kind: 'textField', label: 'textField@(496,1431)', hint: '', identifier: '', unlabeled: true, center: [496, 1431]} as any;
  const type = (extra: object = {}) => ({kind: 'type', actionId: 'f', label: unlabeled.label, center: [496, 1431], text: 'x', ...extra}) as any;
  assert.match(d.stagingInputRefusal(type(), unlabeled) ?? '', /unlabeled field/, 'the explorer itself still never types into an unlabeled field');
  assert.equal(d.stagingInputRefusal(type({authStep: true}), unlabeled), undefined);
  assert.match(d.stagingInputRefusal(type({authStep: true}), {...unlabeled, kind: 'button'}) ?? '', /unlabeled field/, 'only a text field');
  const phone = {...unlabeled, unlabeled: undefined, label: 'Phone number'};
  assert.match(d.stagingInputRefusal(type({authStep: true, label: 'Phone number'}), phone) ?? '', /phone-number field/, 'a labelled phone field stays refused');
  assert.match(d.stagingInputRefusal({kind: 'tap', actionId: 'f', label: unlabeled.label, center: [1, 1], authStep: true} as any, unlabeled) ?? '', /unlabeled/, 'taps are not affected');
});

import {bootstrapTapTarget, signedInWithoutRoute, signedOutMarkers} from '../../packages/worker/src/engines/flutter/explore-bootstrap.ts';

test('sign-in steps: a tap takes the exact label before a label that only contains the text', () => {
  const a = (label: string) => ({id: label, label, kind: 'button'}) as any;
  const form = [a('Sign in with Email'), a('Back'), a('Sign In'), a('Sign Up')];
  assert.equal(bootstrapTapTarget(form, 'Sign In')?.label, 'Sign In', 'second proof run: the heading was tapped instead of the button');
  assert.equal(bootstrapTapTarget([a('Sign in with Email')], 'Sign In')?.label, 'Sign in with Email', 'contains still works when nothing is exact');
  assert.equal(bootstrapTapTarget(form, 'Next'), undefined);
});

test('sign-in verdict without a readable route: the manifest sign-in controls decide', () => {
  const stg = ((parseProject(project).value as any).targets as any[]).find((t: any) => t.id === 'nepolive-android-stg');
  const steps = stg.explorer.authSteps.map((s: any) => mobileBootstrapStepSchema.parse(s));
  assert.deepEqual(signedOutMarkers(steps).sort(), ['email login', 'sign in', 'skip intro']);
  const a = (label: string, kind = 'button') => ({id: label, label, kind}) as any;
  assert.equal(signedInWithoutRoute([a('Home'), a('Live'), a('Profile')], steps), true, 'a screen with controls and none of the sign-in ones');
  assert.equal(signedInWithoutRoute([a('Guest Login'), a('Phone Login'), a('Email Login')], steps), false, 'the sign-in options screen');
  assert.equal(signedInWithoutRoute([a('Back'), a('Sign In'), a('Sign Up')], steps), false, 'the form');
  assert.equal(signedInWithoutRoute([a('Skip intro'), a('Next')], steps), false, 'the intro');
  assert.equal(signedInWithoutRoute([], steps), false, 'a blank screen is not a sign-in');
  assert.equal(signedInWithoutRoute([a('Sign in with Email'), a('Home')], steps), true, 'markers are exact labels');
  // Steps without anchors give no opinion: the route rule stays as it was.
  assert.equal(signedInWithoutRoute([a('Home'), a('Live')], [mobileBootstrapStepSchema.parse({kind: 'tap', text: 'Sign In'})]), undefined);
  // Signed-out entry points are not explored on staging.
  const deny = new RegExp(stg.explorer.denyActionPattern, 'i');
  for (const label of ['Guest Login', 'Sign Up', 'Sign up with Email', 'Phone Login', 'Forgot password?', 'Register']) assert.match(label, deny, label);
  // First night (2026-12-05): a tap on a person's row in a followers list sent a follow call, and the explorer loaded
  // other accounts' profiles 443 times in two hours. Rows of people ("@handle · ID n"), counted follower lists and the
  // creator-profile shortcut are not tapped on staging; the bare "Followers"/"Following" tabs stay allowed.
  for (const label of ['Test Person \u2642 27 5 @test.person \u00b7 ID 65', '@someone \u00b7 ID 7', '9 Followers', '1 Follower', '12 Following', 'Open creator profile']) assert.match(label, deny, label);
  for (const label of ['Followers', 'Following', 'ID', '@mention in a caption', 'Profile', '9 Posts']) assert.doesNotMatch(label, deny, label);
  // Same night: from a profile the explorer opened a chat and typed into its "Message" field (nothing was sent), and it
  // typed into the e-mail fields of the account's own profile form. A chat with a person is not opened from the
  // explorer, and controls that change or verify the account's sign-in data are not tapped. The "Messages" tab stays.
  for (const label of ['Message', 'Verify', 'Verify email', 'Change email', 'Update Password', 'Change phone']) assert.match(label, deny, label);
  for (const label of ['Messages', 'Requests', 'Chats', 'Edit profile', 'Verified']) assert.doesNotMatch(label, deny, label);
  // A control whose whole label is a number says nothing about what it does: on a person's profile two such taps
  // ("8", then "3") started a private conversation (2026-12-05 17:46Z). Treated like an icon-only control: not tapped.
  for (const label of ['8', '3', ' 12 ']) assert.match(label, deny, label);
  for (const label of ['8 Posts', 'Level 3', '3 seconds', 'Top 10']) assert.doesNotMatch(label, deny, label);
  // First run with the bridge (2026-12-05): the create-live screen was opened (it showed an error; nothing started).
  for (const label of ['Like', 'Unlike', 'Start', 'Start Streaming', 'Start countdown', 'Go Live', 'Stream']) assert.match(label, deny, label);
  for (const label of ['Live', 'LIVE', 'Reels', 'Profile', 'Chats', 'Favourites', 'Recent', 'My sounds', '0 Likes']) assert.doesNotMatch(label, deny, label);
  for (const step of steps.filter((s: any) => s.kind === 'tap')) assert.doesNotMatch(step.text, deny, step.text);
});

test('driver: on the staging lane a tap and a type step touch the exact centre of the chosen control; elsewhere the human-model point is kept', async () => {
  const name: any = {id: 'a1', controlKey: 'k1', kind: 'tap', label: 'creator_name', hint: '', identifier: '', enabled: true, box: {left: 20, top: 100, right: 280, bottom: 160}, center: [150, 130]};
  const search: any = {id: 'a2', controlKey: 'k2', kind: 'textField', label: 'Search', hint: 'Search', identifier: '', enabled: true, box: {left: 20, top: 200, right: 700, bottom: 280}, center: [258, 240], obscured: false};
  // What the human input model hands the driver: the same step, aimed 30 px off the centre.
  const off = (a: any, kind: 'tap' | 'type') => ({kind, actionId: a.id, label: a.label, center: [a.center[0] + 30, a.center[1] + 30], ...(kind === 'type' ? {text: 'hello'} : {})}) as any;
  const tapsOf = (calls: string[][]) => calls.filter(c => c[0] === 'shell' && c[1] === 'input' && c[2] === 'tap').map(c => [Number(c[3]), Number(c[4])]);
  for (const [target, kind] of [[name, 'tap'], [search, 'type']] as const) {
    const staging = stagingDriver();
    await staging.d.act(off(target, kind), target).catch(() => undefined);
    assert.deepEqual(tapsOf(staging.calls)[0], target.center, `staging ${kind}: the touch goes to the centre`);
    const b = fakeBroker();
    await new AndroidExploreDriver(b.broker, driverOpts).act(off(target, kind), target).catch(() => undefined);
    assert.deepEqual(tapsOf(b.calls)[0], [target.center[0] + 30, target.center[1] + 30], `off staging ${kind}: the point is not changed`);
  }
});

test('driver: on the staging lane a tap is skipped when a forbidden control of the same snapshot would take the touch', async () => {
  const {d, calls} = stagingDriver();
  const row: any = {id: 'a1', controlKey: 'k1', kind: 'tap', label: 'Some row', hint: '', identifier: '', enabled: true, box: {left: 0, top: 500, right: 720, bottom: 620}, center: [360, 560]};
  // A text-less button of the same snapshot that sits on the row's centre (what a bridge snapshot would have set).
  (d as any).stagingForbidden = [{left: 320, top: 530, right: 400, bottom: 590}];
  const r = await d.act(tapOn(row), row);
  assert.equal(r.performed, false);
  assert.match(r.reason ?? '', /tap point lies on a control that is not tapped on the staging lane/);
  assert.deepEqual(calls, [], 'no tap reached the device');
  assert.equal(d.stagingSkips.taps, 1);
});
