import test from 'node:test';
import assert from 'node:assert/strict';
import {parseScenario, type Scenario} from '../../packages/contracts/src/index.ts';
import {VirtualClock} from '../../packages/worker/src/engines/scenario/clock.ts';
import {FakeSocialBackend, FakeSocialDriver} from '../../packages/worker/src/engines/scenario/fake-social.ts';
import {DriverRoleRunner} from '../../packages/worker/src/engines/scenario/runner.ts';
import {runScenarioJob, scenarioDriverPlatforms, scenarioSecrets, type ScenarioDriverFactory} from '../../packages/worker/src/engines/scenario/index.ts';
import {
  createAndroidScenarioDriver, originReversePort, registerWorkerScenarioDrivers, resolveAuthText, runAuthSteps, type AndroidScenarioDevice,
} from '../../packages/worker/src/engines/scenario/android-driver.ts';
import {FakeExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';

/** W10 X8: the Android adapter for same-worker `mobile-scenario` runs (fakes only; the device run is packet P4). */

type Log = string[];
/** Wrap any ExploreDriver as the adapter's device: records the adb-level setup calls the adapter makes. */
function fakeDevice(inner: any, log: Log, opts: {reverse?: string; clearCode?: number} = {}): AndroidScenarioDevice {
  return {
    deviceId: inner.deviceId,
    observe: (s?: AbortSignal) => inner.observe(s),
    act: (a: any, t: any, s?: AbortSignal) => inner.act(a, t, s),
    screenshot: () => inner.screenshot(),
    saveScreenshot: async () => undefined,
    navigate: (r: string) => inner.navigate(r),
    relaunch: () => inner.relaunch(),
    ready: async () => { log.push('ready'); return true as any; },
    reverseList: async () => ({code: 0, stdout: opts.reverse ?? '', stderr: ''}),
    reverseAdd: async (p: string) => { log.push('reverse-add ' + p); return {code: 0, stdout: '', stderr: ''}; },
    reverseRemove: async (p: string) => { log.push('reverse-remove ' + p); return {code: 0, stdout: '', stderr: ''}; },
    clearPackage: async () => { log.push('clear'); return {code: opts.clearCode ?? 0, stdout: '', stderr: ''}; },
    launchAndWait: async () => { log.push('launch'); },
    readDisplay: async () => { log.push('display'); return {screen: {width: 1080, height: 2400}}; },
    ensureBridge: async () => undefined,
    close: async () => { log.push('close'); },
  } as unknown as AndroidScenarioDevice;
}

const PKG = 'internal.testingagent.pilot';
const AUTH = [
  {kind: 'waitRoute', route: '/sign-in', timeoutMs: 2000},
  {kind: 'type', field: 'Email', text: '{{email}}', waitMs: 0},
  {kind: 'type', field: 'Password', text: '{{password}}', waitMs: 0},
  {kind: 'hideKeyboard', waitMs: 0},
  {kind: 'tap', text: 'Sign in', waitMs: 0},
] as const;
const fixtureJob = (over: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-0000000000a1', engine: 'mobile-scenario', device_id: 'R1', packageName: PKG,
  project: {targets: [{kind: 'flutter', id: 'pilot', environment: 'local', deepLinks: {schemes: ['tapilot'], hosts: ['open']}, flavors: {},
    explorer: {authSteps: AUTH, authRoutePrefixes: ['/splash', '/sign-in'], denyActionPattern: 'delete|sign out'}}]},
  environment: {name: 'local', kind: 'local', config: {origin: 'http://127.0.0.1:18490'}, safety: {allowClearState: true}},
  input: {},
  ...over,
});
const signInApp = () => new FakeExploreDriver({start: '/sign-in', screens: {
  '/sign-in': {controls: [{label: 'Email', kind: 'textField'}, {label: 'Password', kind: 'textField'}, {label: 'Sign in', to: '/home'}]},
  '/home': {controls: [{label: 'Inbox', to: '/inbox'}]},
  '/inbox': {controls: []},
}}, 'R1');
const role = (id: string, account: string, platform: 'android' | 'ios' = 'android') => ({id, platform, account, device: 'any' as const});

test('X8 worker start registers the Android scenario driver; iOS roles stay cross-worker', () => {
  assert.deepEqual(scenarioDriverPlatforms(), [], 'nothing is registered until the worker registers its adapters');
  registerWorkerScenarioDrivers();
  assert.deepEqual(scenarioDriverPlatforms(), ['android']);
});

test('X8 adapter: allowlisted package only, loopback origin mapped once, clear only on request, sign-in, cleanup', async () => {
  const log: Log = [];
  const inner = signInApp();
  const drv = await createAndroidScenarioDriver({role: role('alice', 'userA'), deviceId: 'R1'}, fixtureJob({input: {clearState: true}}), undefined,
    {account: {email: 'usera@bench.test', password: 'bench-usera-1'}}, {device: () => fakeDevice(inner, log), sleep: async () => undefined});
  assert.equal(drv.kind, 'android');
  assert.equal(drv.deviceId, 'R1');
  assert.deepEqual(log, ['ready', 'reverse-add tcp:18490', 'clear', 'launch', 'display']);
  assert.equal(inner.route, '/home', 'signed in through the target authSteps');
  assert.equal(inner.typed.get('/sign-in|Email'), 'usera@bench.test');
  assert.equal(await drv.lifecycle('pause'), false, 'no bridge, no lifecycle (never an OS key)');
  assert.equal(await drv.lifecycle('detach'), false, 'detach is never sent in-app');
  await drv.close();
  assert.deepEqual(log.slice(-2), ['close', 'reverse-remove tcp:18490'], 'only the mapping the adapter added is removed');

  // The production app and unlisted packages are refused before any device call.
  for (const packageName of ['com.nepolive.nepo_live', 'com.example.app']) {
    const l: Log = [];
    await assert.rejects(createAndroidScenarioDriver({role: role('alice', 'userA'), deviceId: 'R1'}, fixtureJob({packageName}), undefined, {}, {device: () => fakeDevice(signInApp(), l)}));
    assert.deepEqual(l, [], `${packageName}: no device side effect`);
  }
  // An existing mapping of the same port to another host port is never rebound.
  const l2: Log = [];
  await assert.rejects(createAndroidScenarioDriver({role: role('alice', 'userA'), deviceId: 'R1'}, fixtureJob(), undefined, {},
    {device: () => fakeDevice(signInApp(), l2, {reverse: 'UsbFfs tcp:18490 tcp:9999'})}), /already mapped/);
  assert.ok(!l2.some(x => x.startsWith('reverse-add')) && l2.includes('close'));
  // The same mapping already present: reused, not removed afterwards; no clear without clearState.
  const l3: Log = [];
  const d3 = await createAndroidScenarioDriver({role: role('alice', 'userA'), deviceId: 'R1'}, fixtureJob(), undefined,
    {account: {email: 'usera@bench.test', password: 'bench-usera-1'}}, {device: () => fakeDevice(signInApp(), l3, {reverse: 'UsbFfs tcp:18490 tcp:18490'}), sleep: async () => undefined});
  await d3.close();
  assert.deepEqual(l3, ['ready', 'launch', 'display', 'close']);
  // A failed sign-in is a named setup failure.
  const l4: Log = [];
  await assert.rejects(createAndroidScenarioDriver({role: role('alice', 'userA'), deviceId: 'R1'}, fixtureJob(), undefined,
    {account: {email: 'usera@bench.test'} as any}, {device: () => fakeDevice(signInApp(), l4), sleep: async () => undefined}), /Sign-in of role alice/);
  assert.ok(l4.includes('reverse-remove tcp:18490'), 'setup failure cleans up the mapping it added');
  await assert.rejects(createAndroidScenarioDriver({role: role('alice', 'userA', 'ios'), deviceId: 'R1'}, fixtureJob(), undefined, {}, {device: () => fakeDevice(signInApp(), [])}), /not an Android role/);
});

test('X8 adapter helpers: loopback ports only, auth placeholders from the role account', async () => {
  assert.equal(originReversePort('http://127.0.0.1:18490'), 18490);
  assert.equal(originReversePort('https://localhost:8443'), 8443);
  assert.equal(originReversePort('https://localhost'), 443);
  assert.equal(originReversePort('https://qa.example.test:9443'), null, 'a non-loopback origin is never reverse-mapped');
  assert.equal(originReversePort(undefined), null);
  assert.deepEqual(resolveAuthText('{{password}}', {password: 'p'}), {text: 'p', secret: true});
  assert.deepEqual(resolveAuthText('{{email}}', {email: 'e@x'}), {text: 'e@x', secret: false});
  assert.equal(resolveAuthText('{{phone}}', {}), null);
  const r = await runAuthSteps(new FakeExploreDriver({start: '/home', screens: {'/home': {controls: []}}}), [{kind: 'tap', text: 'Skip', optional: true, waitMs: 0}], {}, {sleep: async () => undefined});
  assert.deepEqual(r, {ok: true}, 'optional taps are skipped; already past sign-in is success');
});

const TWO = (platformB: 'android' | 'ios' = 'android'): Scenario => parseScenario({
  schema: 'ta-scenario/v1', id: 'two-android', title: 'Two Android phones exchange one message', feature: 'private-messaging', lanes: ['local'],
  roles: [{id: 'alice', platform: 'android', account: 'userA'}, {id: 'bob', platform: platformB, account: 'userB'}],
  steps: {
    alice: [{kind: 'ui', step: {action: 'goto', route: '/chat/userB'}}, {kind: 'barrier', name: 'ready', timeoutMs: 30_000},
      {kind: 'ui', step: {action: 'type', target: {text: 'Message'}, text: 'TA-X8-m1 hi'}}, {kind: 'ui', id: 'send', step: {action: 'tap', target: {text: 'Send'}}}],
    bob: [{kind: 'ui', step: {action: 'goto', route: '/chat/userA'}}, {kind: 'barrier', name: 'ready', timeoutMs: 30_000},
      {kind: 'waitFor', id: 'got', sees: {text: 'TA-X8-m1'}, timeoutMs: 30_000}],
  },
  checks: [{kind: 'delivery', id: 'd', sender: 'alice', receiver: 'bob', tokenPattern: 'TA-X8-m\\d', withinMs: 10_000}],
});

test('X8 same-worker run on two Android devices: each role gets its own bound device and the job package', async () => {
  const clock = new VirtualClock();
  const backend = new FakeSocialBackend(['userA', 'userB'], {});
  const made: {role: string; deviceId: string; pkg: string; account?: string}[] = [];
  const logs = new Map<string, Log>();
  const android: ScenarioDriverFactory = (b, job, signal, ctx) => createAndroidScenarioDriver(b, job, signal, ctx, {
    sleep: async () => undefined,
    device: (serial, pkg) => {
      made.push({role: b.role.id, deviceId: serial, pkg, account: ctx?.account?.email});
      const log: Log = [];
      logs.set(serial, log);
      return fakeDevice(new FakeSocialDriver(serial, b.role.account, backend, clock), log);
    },
  });
  const input = {scenario: TWO(), devices: [{role: 'alice', deviceId: 'R1'}, {role: 'bob', deviceId: 'R2'}]};
  const out = await runScenarioJob(fixtureJob({input}), undefined, {}, {
    clock, pollMs: 200, drivers: new Map([['android', android]]),
    accounts: {userA: {email: 'usera@bench.test', password: 'a'}, userB: {email: 'userb@bench.test', password: 'b'}},
  });
  assert.ok('result' in out, JSON.stringify(out));
  assert.equal(out.result.verdict, 'passed', out.result.summary);
  assert.deepEqual(made.sort((a, b) => a.role.localeCompare(b.role)), [
    {role: 'alice', deviceId: 'R1', pkg: PKG, account: 'usera@bench.test'},
    {role: 'bob', deviceId: 'R2', pkg: PKG, account: 'userb@bench.test'},
  ]);
  assert.deepEqual(out.result.roles.map(r => [r.role, r.deviceId, r.kind]), [['alice', 'R1', 'android'], ['bob', 'R2', 'android']]);
  for (const serial of ['R1', 'R2']) assert.equal(logs.get(serial)!.at(-1), 'reverse-remove tcp:18490', `${serial} cleaned up`);

  // An iOS role has no adapter on this worker: blocked, named, before any device is touched.
  const iosRun = await runScenarioJob(fixtureJob({input: {scenario: TWO('ios'), devices: [{role: 'alice', deviceId: 'R1'}, {role: 'bob', deviceId: 'SIM1'}]}}), undefined, {},
    {drivers: new Map([['android', android]]), accounts: {}});
  assert.ok('blocked' in iosRun && (iosRun.blocked.details as any).errorClass === 'driver-unavailable' && (iosRun.blocked.details as any).platforms[0] === 'ios');
  // clearState needs the environment's permission.
  const noClear = await runScenarioJob(fixtureJob({input: {...input, clearState: true}, environment: {name: 'local', kind: 'local', config: {}, safety: {}}}), undefined, {}, {drivers: new Map([['android', android]]), accounts: {}});
  assert.ok('blocked' in noClear && (noClear.blocked.details as any).errorClass === 'clear-state-disabled');
  // A device setup failure is a named block, not a crash.
  const failing: ScenarioDriverFactory = async () => { throw Error('Granted app did not reach foreground after launch'); };
  const setup = await runScenarioJob(fixtureJob({input}), undefined, {}, {drivers: new Map([['android', failing]]), accounts: {}});
  assert.ok('blocked' in setup && (setup.blocked.details as any).errorClass === 'driver-setup-failed' && /foreground/.test(setup.blocked.summary));
});

test('X8 runner: {{secret:<account>.<field>}} resolves only for the scenario accounts, typed as a secret, never recorded', async () => {
  const fake = new FakeExploreDriver({start: '/sign-in', screens: {'/sign-in': {controls: [{label: 'Email', kind: 'textField'}]}}}, 'R1');
  const secrets = scenarioSecrets([role('alice', 'userA')], {userA: {email: 'usera@bench.test'}, admin: {email: 'admin@bench.test'}});
  const r = new DriverRoleRunner('alice', fake, new VirtualClock(), {secrets});
  const ok = await r.runStep({action: 'type', target: {text: 'Email'}, text: '{{secret:userA.email}}'});
  assert.equal(ok.ok, true);
  assert.equal(ok.typed, undefined, 'a credential never reaches the timeline');
  assert.equal(fake.typed.get('/sign-in|Email'), 'usera@bench.test');
  const other = await r.runStep({action: 'type', target: {text: 'Email'}, text: '{{secret:admin.email}}'});
  assert.deepEqual([other.ok, other.unsupported], [false, true], 'an account no scenario role signs in is never resolved');
  const missing = await r.runStep({action: 'type', target: {text: 'Email'}, text: '{{secret:userA.phone}}'});
  assert.deepEqual([missing.ok, missing.unsupported], [false, true]);
  const none = new DriverRoleRunner('alice', fake, new VirtualClock());
  assert.equal((await none.runStep({action: 'type', target: {text: 'Email'}, text: '{{secret:userA.email}}'})).unsupported, true, 'no resolver: unsupported as before');
});
