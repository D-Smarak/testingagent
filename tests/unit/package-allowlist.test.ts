import test from 'node:test';
import assert from 'node:assert/strict';
import {ANDROID_PACKAGE_ALLOWLIST, isAllowlistedPackage, assertAllowlistedPackage, PACKAGE_DENIED_MESSAGE} from '../../packages/contracts/src/index.ts';
import {assertPackage} from '../../packages/worker/src/engines.ts';
import {checkAdbCommand, DeviceBroker} from '../../packages/worker/src/android/broker.ts';

const DENIED = [
  'com.nepolive.nepo_live', 'com.android.settings', 'com.android.launcher3', 'com.google.android.apps.nexuslauncher',
  'com.nepolive.nepo_live.dev.evil', 'com.nepolive.nepo_live.devx', 'com.nepolive.nepo_live.stgx', 'COM.NEPOLIVE.NEPO_LIVE.DEV',
  ' com.nepolive.nepo_live.dev', 'com.nepolive.nepo_live.dev ', 'com.nepolive.nepo_live.dеv' /* Cyrillic е */, 'internal.testingagent.pilot.other', '', 'android',
];

test('exactly the three owner-approved packages are allowlisted', () => {
  assert.deepEqual([...ANDROID_PACKAGE_ALLOWLIST], ['internal.testingagent.pilot', 'com.nepolive.nepo_live.dev', 'com.nepolive.nepo_live.stg']);
  for (const pkg of ANDROID_PACKAGE_ALLOWLIST) {
    assert.equal(isAllowlistedPackage(pkg), true);
    assert.doesNotThrow(() => assertPackage(pkg));
  }
});

test('production app, system packages, launchers and lookalikes are rejected', () => {
  for (const pkg of DENIED) {
    assert.equal(isAllowlistedPackage(pkg), false, pkg);
    assert.throws(() => assertAllowlistedPackage(pkg), new RegExp(PACKAGE_DENIED_MESSAGE.slice(0, 30)));
    assert.throws(() => new DeviceBroker('serial-1', pkg));
  }
  for (const value of [undefined, null, 42, {}]) assert.equal(isAllowlistedPackage(value), false);
});

test('device broker allows only package-scoped and read-only adb commands', () => {
  const pkg = 'com.nepolive.nepo_live.dev';
  const allowed = [
    ['get-state'], ['exec-out', 'screencap', '-p'], ['shell', 'dumpsys', 'battery'], ['shell', 'pidof', pkg],
    ['logcat', '--pid=123', '-d', '-t', '200'], ['reverse', 'tcp:18088', 'tcp:18088'], ['reverse', '--remove', 'tcp:18088'],
    ['install', '-r', '-t', '-g', '/tmp/app.apk'], ['shell', 'am', 'start', '-n', pkg + '/com.nepolive.nepo_live.MainActivity'],
    ['shell', 'am', 'force-stop', pkg], ['shell', 'pm', 'clear', pkg], ['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats'],
    ['shell', 'cmd', 'package', 'resolve-activity', '--brief', '-c', 'android.intent.category.LAUNCHER', pkg],
  ];
  for (const args of allowed) assert.doesNotThrow(() => checkAdbCommand(args, pkg), args.join(' '));
  const refused = [
    ['shell', 'settings', 'put', 'system', 'font_scale', '1.3'], ['shell', 'wm', 'size', '1080x1920'], ['shell', 'svc', 'wifi', 'disable'],
    ['reboot'], ['shell', 'reboot'], ['logcat', '-c'], ['logcat', '--clear'], ['logcat', '-G', '16M', '-d'], ['logcat', '--pid=1'],
    ['shell', 'pm', 'clear', 'com.android.chrome'], ['shell', 'pm', 'clear', 'com.nepolive.nepo_live'], ['uninstall', pkg], ['shell', 'pm', 'uninstall', 'com.whatsapp'],
    ['shell', 'am', 'start', '-n', 'com.android.settings/.Settings'], ['shell', 'input', 'keyevent', '3'], ['reverse', '--remove-all'],
    ['install', '-d', '/tmp/app.apk'], ['shell', 'dumpsys', 'gfxinfo', 'com.android.systemui', 'reset'], ['shell', 'am', 'force-stop', 'com.android.chrome'], ['shell', 'sh', '-c', 'id'],
  ];
  for (const args of refused) assert.throws(() => checkAdbCommand(args, pkg), /Device command refused/, args.join(' '));
});
