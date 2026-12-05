import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {checkAdbCommand} from '../../packages/worker/src/android/broker.ts';
import {bounds, flutterErrorCounts, flutterFrameStats, frameStats, latestAndroidFrame} from '../../packages/worker/src/android/diagnostics.ts';
import {compileFlow} from '../../packages/worker/src/android/flow.ts';
import {matrixOutcomes} from '../../packages/worker/src/engines/flutter/matrix.ts';
import {flutterApkOutput} from '../../packages/worker/src/engines/flutter/build.ts';
import {avdCreate, avdMaxRunning, avdMemoryGate, avdRunningRefusal, avdStart, avdStop, chooseAvdPort, parseAvdName} from '../../packages/worker/src/android/avd.ts';

const dev = 'com.nepolive.nepo_live.dev';
const yaml = (commands: string) => `appId: ${dev}\n---\n${commands}\n`;

test('Flutter can recover a newly assembled profile APK from the exact Gradle variant path', t => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-profile-apk-'));
  t.after(() => fs.rmSync(checkout, {recursive: true, force: true}));
  const apk = path.join(checkout, 'android/app/build/outputs/apk/dev/profile/app-dev-profile.apk');
  fs.mkdirSync(path.dirname(apk), {recursive: true});
  fs.writeFileSync(apk, 'synthetic path control');
  const discovery = {code: 1, stderr: 'Gradle build failed to produce an .apk file.', stdout: ''};
  assert.deepEqual(flutterApkOutput(checkout, 'dev', 'profile', discovery, false), {apk: fs.realpathSync(apk), layout: 'gradle'});
  assert.equal(flutterApkOutput(checkout, 'dev', 'profile', discovery, true), undefined);
  assert.equal(flutterApkOutput(checkout, 'stg', 'profile', discovery, false), undefined);
  assert.equal(flutterApkOutput(checkout, 'dev', 'profile', {...discovery, stderr: 'Compilation failed'}, false), undefined);
  assert.equal(flutterApkOutput(checkout, 'dev', 'profile', {...discovery, code: 143}, false), undefined);
});

test('the ADB emulator console name parses CRLF without accepting console errors', () => {
  assert.equal(parseAvdName('ta-small-phone\r\nOK\r\n'), 'ta-small-phone');
  assert.equal(parseAvdName('KO: invalid request\r\n'), undefined);
});

test('the emulator floor cannot be lowered, rounded up, or disabled by bad configuration', () => {
  const mib = 1024 ** 2;
  for (const configured of [undefined, '', '1', '-100', 'invalid', 'Infinity'])
    assert.deepEqual(avdMemoryGate(2048 * mib - 1, configured), {freeMiB: 2047, needMiB: 2048, allowed: false});
  assert.equal(avdMemoryGate(2048 * mib).allowed, true);
  assert.equal(avdMemoryGate(2048 * mib, '1').allowed, true);
  assert.equal(avdMemoryGate(7000 * mib, '7000.1').allowed, false);
  assert.equal(avdMemoryGate(Number.NaN).allowed, false);
});

test('Android startup compiles nested flows, keyboard keys, and package-specific app links', () => {
  const startup = fs.readFileSync('targets/nepolive/flutter/flows/startup.yaml', 'utf8');
  assert.deepEqual(compileFlow(startup, dev), [{launchApp: {clearState: false}}, {tapOn: 'Skip intro'}, {assertVisible: 'Apply'}]);
  assert.deepEqual(compileFlow(yaml('- pressKey: BACK\n- hideKeyboard\n- openLink: nepolive:/invite'), dev, {
    links: {schemes: ['nepolive'], hosts: []},
  }), [{pressKey: 'BACK'}, {hideKeyboard: true}, {openLink: 'nepolive:/invite'}]);
  const keyboard = 'targets/nepolive/flutter/flows/keyboard.yaml';
  assert.deepEqual(compileFlow(fs.readFileSync(keyboard, 'utf8'), dev, {flowRoot: 'targets/nepolive/flutter/flows'}, keyboard), [
    {launchApp: {clearState: false}}, {tapOn: 'Skip intro'}, {assertVisible: 'Apply'}, {tapOn: {className: 'android.widget.EditText'}},
    {assertKeyboard: 'visible'}, {assertVisible: 'Apply'}, {hideKeyboard: true}, {assertKeyboard: 'hidden'},
    {tapOn: {className: 'android.widget.EditText'}}, {assertKeyboard: 'visible'}, {scroll: 'DOWN'}, {assertKeyboard: 'hidden'},
  ]);
});

test('Android flows refuse system actions, interpolation, dynamic commands and foreign packages', () => {
  for (const commands of [
    '- pressKey: HOME',
    '- runScript: foreign.js',
    '- runFlow: /tmp/foreign.yaml',
    '- launchApp: {appId: com.nepolive.nepo_live}',
    '- launchApp: {clearState: true}',
    '- openLink: https://example.test/',
    '- tapOn: "${USER_TOKEN}"',
    '- tapOn: &a hello\n- assertVisible: *a',
    '- tapOn: {text: one, text: two}',
  ]) assert.throws(() => compileFlow(yaml(commands), dev), commands);
  assert.throws(() => checkAdbCommand(['shell', 'input', 'keyevent', 'KEYCODE_HOME'], dev));
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'date', '+%s'], dev));
  assert.throws(() => checkAdbCommand(['shell', 'date', '012312002026'], dev));
  assert.doesNotThrow(() => checkAdbCommand(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], dev));
  assert.throws(() => checkAdbCommand(['shell', '-tt', 'uiautomator', 'dump', '/data/local/tmp/window.xml'], dev));
  assert.throws(() => checkAdbCommand(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'nepolive:/invite', '-p', 'com.nepolive.nepo_live'], dev));
});

test('Flutter summaries distinguish missing cases from passing cases and use time-scoped diagnostics', () => {
  const done = 'TA|signin-email|small-phone-360|1|closed';
  const missing = 'TA|signin-phone|small-phone-360|1|closed';
  const output = [{type: 'testStart', test: {id: 1, name: done}},
    {type: 'testDone', testID: 1, result: 'success', hidden: false, skipped: false}]
    .map(event => JSON.stringify(event)).join('\n');
  assert.deepEqual(matrixOutcomes(output, new Set([done, missing])),
    [{name: done, status: 'passed'}, {name: missing, status: 'blocked'}]);
  assert.deepEqual(bounds('[0,800][1080,1220]'), {left: 0, top: 800, right: 1080, bottom: 1220});
  assert.equal(flutterErrorCounts('10.123 RenderFlex overflowed\n21.000 RenderFlex overflowed', 20).overflow, 1);
  assert.deepEqual(frameStats('Flags,IntendedVsync,FrameCompleted\n0,100000000,120000000\n0,120000000,130000000', 0),
    {frames: 2, over16ms: 1, p95Ms: 20});
  assert.equal(latestAndroidFrame('Flags,FrameTimelineVsyncId,IntendedVsync,FrameCompleted\n0,15,120000000,130000000'), 120000000);
  assert.deepEqual(flutterFrameStats('130.222 flutter: TA_FRAME_TIMING_US 100000\n150.225 flutter: TA_FRAME_TIMING_US 8000,18000', 140),
    {frames: 2, over16ms: 1, p95Ms: 18});
});

test('Flutter framework exceptions are counted once, separately from overflow and layout errors', () => {
  const log = [
    '30.0 E/flutter: ══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞════',
    '30.1 E/flutter: Another exception was thrown: Null check operator used on a null value',
    '30.2 E/flutter: ══╡ EXCEPTION CAUGHT BY RENDERING LIBRARY ╞════',
    '30.3 E/flutter: A RenderFlex overflowed by 42 pixels on the bottom.',
    '30.4 E/flutter: Another exception was thrown: A RenderFlex overflowed by 12 pixels on the right.',
    '30.5 E/flutter: Another exception was thrown: RenderBox was not laid out: RenderRepaintBoundary',
    '10.0 E/flutter: ══╡ EXCEPTION CAUGHT BY GESTURE LIBRARY ╞════',
  ].join('\n');
  const counts = flutterErrorCounts(log, 20);
  assert.equal(counts['framework-exception'], 2);
  assert.equal(counts.overflow, 2);
  assert.equal(counts['layout-error'], 1);
});

test('the broker refuses to install an APK whose manifest package is not the granted package', async () => {
  const {DeviceBroker, apkPackageReader} = await import('../../packages/worker/src/android/broker.ts');
  const original = apkPackageReader.read;
  apkPackageReader.read = async () => 'com.nepolive.nepo_live';
  try {
    const broker = new DeviceBroker('serial-that-does-not-exist', dev);
    await assert.rejects(() => broker.adb(['install', '-r', '/tmp/prod.apk']), (e: any) => e.deviceCommandRefused === true && e.policyBlocked === true);
    apkPackageReader.read = async () => undefined;
    await assert.rejects(() => broker.adb(['install', '-r', '/tmp/unknown.apk']), /not the granted package/);
    await assert.rejects(() => new DeviceBroker('serial', null).adb(['install', '-r', '/tmp/x.apk']), /not the granted package/);
  } finally {
    apkPackageReader.read = original;
  }
});

test('AVD max-running is 1 unless mac-lab opts in, hard ceiling 4', () => {
  assert.equal(avdMaxRunning('mac-lab').max, 1);
  assert.equal(avdMaxRunning('mac-lab', '3').max, 3);
  assert.equal(avdMaxRunning('mac-lab', '9').max, 4);
  for (const bad of ['0', '-1', 'x', '']) assert.equal(avdMaxRunning('mac-lab', bad).max, 1);
  for (const site of [undefined, 'contabo', 'fedora-lab', 'gcp-obs']) assert.equal(avdMaxRunning(site, '3').max, 1);
  assert.equal(avdRunningRefusal([], 'contabo'), undefined);
  assert.equal(avdRunningRefusal(['ta-a'], undefined), 'Another emulator is running (ta-a); stop it first');
  assert.match(avdRunningRefusal(['ta-a'], 'contabo', '3')!, /only on site mac-lab \(D-36\)/);
  assert.equal(avdRunningRefusal(['ta-a'], 'mac-lab', '2'), undefined);
  assert.match(avdRunningRefusal(['ta-a', 'ta-b'], 'mac-lab', '2')!, /limit 2/);
});

test('AVD ports: even 5554-5584, first free, never a used one', () => {
  assert.equal(chooseAvdPort(new Set()), 5554);
  assert.equal(chooseAvdPort(new Set([5554, 5555])), 5556);
  assert.equal(chooseAvdPort(new Set([5555])), 5556);
  assert.equal(chooseAvdPort(new Set(), 5558), 5558);
  for (const bad of [5555, 5552, 5586, 80]) assert.throws(() => chooseAvdPort(new Set(), bad), /even number/);
  assert.throws(() => chooseAvdPort(new Set([5556]), 5556), /in use/);
  assert.throws(() => chooseAvdPort(new Set([5557]), 5556), /in use/);
  const all = new Set<number>();
  for (let p = 5554; p <= 5585; p++) all.add(p);
  assert.throws(() => chooseAvdPort(all), /No free emulator port/);
});

test('AVD create validates the profile and the optional ta-<suffix> name before touching the SDK', async () => {
  await assert.rejects(avdCreate('ta-nope'), /Unknown AVD profile/);
  for (const bad of ['small', 'ta-', 'ta-UPPER', 'ta-x y', 'Pixel_9', 'ta-' + 'a'.repeat(41)])
    await assert.rejects(avdCreate('ta-small-phone', bad), /must match/, bad);
  await assert.rejects(avdStart('Pixel_9'), /Only ta-\* AVDs/);
  await assert.rejects(avdStop('Pixel_9'), /Only ta-\* AVDs/);
});
