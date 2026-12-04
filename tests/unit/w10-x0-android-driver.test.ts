import test from 'node:test';
import assert from 'node:assert/strict';
import {checkAdbCommand, DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {AndroidExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver-android.ts';

const dev = 'com.nepolive.nepo_live.dev';

/** adb answers from a table; every command still passes the real fail-closed allowlist. */
class FakeBroker extends DeviceBroker {
  calls: string[] = [];
  constructor(private readonly answers: Record<string, {code: number; stdout: string}>) { super('R58M123ABC', dev); }
  override async adb(args: string[]) {
    checkAdbCommand(args, this.pkg);
    this.calls.push(args.join(' '));
    const a = this.answers[args.join(' ')] ?? {code: 0, stdout: ''};
    return {code: a.code, stdout: a.stdout, stderr: ''} as any;
  }
  override async assertForeground() { return undefined as any; }
}

const displays = '  init=1080x2400 420dpi cur=1080x2400\n      InsetsSource id=1 type=statusBars frame=[0,0][1080,128] visible=true';

test('X0.3: the Android driver issues the same allowlisted adb commands explore.ts used to issue', async () => {
  const broker = new FakeBroker({
    'shell dumpsys window displays': {code: 0, stdout: displays},
    ['shell pidof ' + dev]: {code: 0, stdout: '4321\n'},
    'shell dumpsys input_method': {code: 0, stdout: 'mInputShown=false'},
  });
  const driver = new AndroidExploreDriver(broker, {pkg: dev, observeMode: 'batched', isEmulator: false, denyRegex: /logout/i,
    deepLinks: {schemes: ['nepolive'], hosts: ['app']}});
  const display = await driver.readDisplay();
  assert.deepEqual(display, {screen: {width: 1080, height: 2400}, statusBarPx: 128});
  // m9-baseline geometry: the status bar is used for the crop only, never added to the action screen.
  assert.equal(driver.screen.statusBarPx, undefined);

  broker.calls.length = 0;
  const tap = await driver.act({kind: 'tap', actionId: 'a1', label: 'Cart', center: [540, 900]}, undefined, undefined, {route: '/home', stateId: '/home#x'});
  assert.equal(tap.performed, true);
  assert.deepEqual(tap.defects, []);
  assert.ok(broker.calls.includes('shell input tap 540 900'), broker.calls.join('\n'));
  assert.equal(broker.calls.filter(c => c === 'shell pidof ' + dev).length, 2, 'pid before and after (crash detection)');

  broker.calls.length = 0;
  await driver.act({kind: 'back', count: 2}, undefined);
  assert.deepEqual(broker.calls.filter(c => c.includes('keyevent')), ['shell input keyevent KEYCODE_BACK', 'shell input keyevent KEYCODE_BACK']);

  broker.calls.length = 0;
  await driver.act({kind: 'open-link', url: 'https://evil.example/x'}, undefined);
  assert.ok(!broker.calls.some(c => c.includes('am start')), 'off-target deep links are never opened');
  await driver.act({kind: 'open-link', url: 'nepolive://app/cart'}, undefined);
  assert.ok(broker.calls.includes(`shell am start -a android.intent.action.VIEW -d nepolive://app/cart -p ${dev}`));

  assert.equal(await driver.deviceEpochSec({timeout: 5000}), undefined, 'unreadable clock is undefined, not 0');
});

test('X0.3: a vanished pid after an action becomes an app-crash defect from the driver', async () => {
  let pidCalls = 0;
  const broker = new FakeBroker({});
  broker.adb = async (args: string[]) => {
    checkAdbCommand(args, dev);
    if (args.join(' ') === 'shell pidof ' + dev) return {code: 0, stdout: ++pidCalls === 1 ? '4321' : '5555', stderr: ''} as any;
    if (args[0] === 'logcat') return {code: 0, stdout: 'E AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: Process: ' + dev + ', PID: 4321\n', stderr: ''} as any;
    return {code: 0, stdout: '', stderr: ''} as any;
  };
  const driver = new AndroidExploreDriver(broker, {pkg: dev, observeMode: 'batched', isEmulator: true, denyRegex: /x/, deepLinks: {schemes: [], hosts: []}});
  const res = await driver.act({kind: 'tap', actionId: 'a1', label: 'Pay', center: [10, 400]}, undefined, undefined, {route: '/checkout', stateId: 's'});
  assert.equal(res.defects?.[0]?.defectClass, 'app-crash', JSON.stringify(res.defects));
  assert.equal(res.defects?.[0]?.route, '/checkout');
  assert.equal(res.defects?.[0]?.signature, 'crash-after-tap-Pay');
  assert.equal(driver.stats.appCrashes, 1);
});

test('the relaunch action is a real restart, not a re-front of the running task (P3 1204 no-op relaunch loop)', async () => {
  const broker = new FakeBroker({['shell pidof ' + dev]: {code: 0, stdout: '4321\n'}});
  const driver = new AndroidExploreDriver(broker, {pkg: dev, observeMode: 'batched', isEmulator: false, denyRegex: /logout/i,
    deepLinks: {schemes: ['nepolive'], hosts: ['app']}});
  const launches: boolean[] = [];
  driver.launchAndWait = async (forceRestart = false) => { launches.push(forceRestart); };
  const res = await driver.act({kind: 'relaunch'}, undefined);
  assert.equal(res.performed, true);
  assert.deepEqual(launches, [true], 'force-stop + clear task, as relaunch() does');
  assert.deepEqual(res.defects, [], 'the pid change of a deliberate restart is not a crash');
});
