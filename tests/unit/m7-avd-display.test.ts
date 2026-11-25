import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {state} from '../../packages/worker/src/config.ts';
import {DeviceBroker, checkAdbCommand} from '../../packages/worker/src/android/broker.ts';
import {
  applyAvdDisplay, checkAvdDisplayCommand, displayVariant, reconcileAvdDisplay, resolveDisplayOverride, restoreAvdDisplay, verifyTaAvd,
} from '../../packages/worker/src/android/avd-display.ts';

const PKG = 'com.nepolive.nepo_live.dev';

test('the generic broker path still refuses every global display/settings command', () => {
  for (const args of [['shell', 'settings', 'put', 'system', 'font_scale', '2.0'], ['shell', 'cmd', 'uimode', 'night', 'yes'], ['shell', 'settings', 'get', 'system', 'font_scale'],
    ['shell', 'wm', 'size', '100x100'], ['shell', 'getprop', 'ro.serialno']])
    assert.throws(() => checkAdbCommand(args, PKG), /refused/, args.join(' '));
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'getprop', 'ro.boot.qemu'], PKG));
});

test('only the exact display commands are allowed on the dedicated path', () => {
  assert.doesNotThrow(() => checkAvdDisplayCommand(['shell', 'settings', 'put', 'system', 'font_scale', '2.0']));
  assert.doesNotThrow(() => checkAvdDisplayCommand(['shell', 'cmd', 'uimode', 'night', 'no']));
  for (const args of [['shell', 'settings', 'put', 'system', 'font_scale', '9'], ['shell', 'settings', 'put', 'global', 'adb_enabled', '0'],
    ['shell', 'settings', 'put', 'system', 'font_scale', '2.0;reboot'], ['shell', 'cmd', 'uimode', 'car', 'yes']])
    assert.throws(() => checkAvdDisplayCommand(args), /refused/);
});

test('physical phones are hard-blocked before any adb call', async () => {
  const broker = new DeviceBroker('RZCX40W6JWE', PKG);
  await assert.rejects(broker.runAvdDisplayCommand(['shell', 'settings', 'get', 'system', 'font_scale']), (e: any) => e.policyBlocked === true);
});

test('identity: non-ta AVD names and devices without the qemu property are refused', async () => {
  const fake = (name: string, qemu: string) => ({serial: 'emulator-5554', adb: async (args: string[]) =>
    args[0] === 'emu' ? {code: 0, stdout: name + '\nOK\n'} : {code: 0, stdout: args[2] === 'ro.boot.qemu' ? qemu + '\n' : '\n'}});
  assert.equal(await verifyTaAvd(fake('ta-small-phone', '1')), 'ta-small-phone');
  await assert.rejects(verifyTaAvd(fake('Pixel_9_API_35', '1')), (e: any) => e.policyBlocked);
  await assert.rejects(verifyTaAvd(fake('ta-small-phone', '0')), (e: any) => e.policyBlocked);
  await assert.rejects(verifyTaAvd({serial: '192.168.1.5:5555', adb: async () => ({code: 0, stdout: 'ta-x'})}), (e: any) => e.policyBlocked);
});

function fakeAvd() {
  const s = {font: '1.0', night: 'no'};
  const calls: string[][] = [];
  return {s, calls, runner: {serial: 'emulator-5554', runAvdDisplayCommand: async (args: string[]) => {
    checkAvdDisplayCommand(args);
    calls.push(args);
    if (args[1] === 'settings' && args[2] === 'get') return {code: 0, stdout: s.font + '\n'};
    if (args[1] === 'settings' && args[2] === 'put') return (s.font = args[5]), {code: 0, stdout: ''};
    if (args.length === 4) return {code: 0, stdout: `Night mode: ${s.night}\n`};
    return (s.night = args[4]), {code: 0, stdout: `Night mode: ${args[4]}\n`};
  }}};
}

test('apply snapshots prior values into a marker, then restore puts them back exactly', async () => {
  const avd = 'ta-m7-unit-test';
  const marker = path.join(state, 'avd-display', avd + '.json');
  const {s, runner} = fakeAvd();
  try {
    const applied = await applyAvdDisplay(runner, avd, {fontScale: '2.0', night: true}, 'job-1');
    assert.deepEqual(applied.applied, {fontScale: '2.0', night: 'yes'});
    assert.deepEqual(applied.prior, {fontScale: '1.0', night: 'no'});
    assert.equal(applied.variant, '@2x-dark');
    assert.ok(fs.existsSync(marker), 'marker written before/while overrides are active');
    assert.deepEqual(await restoreAvdDisplay(runner, avd), {fontScale: '1.0', night: 'no'});
    assert.deepEqual(s, {font: '1.0', night: 'no'});
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(marker, {force: true});
  }
});

test('crash recovery: a leftover marker is restored before the next run applies anything', async () => {
  const avd = 'ta-m7-unit-crash';
  const marker = path.join(state, 'avd-display', avd + '.json');
  const {s, runner} = fakeAvd();
  try {
    await applyAvdDisplay(runner, avd, {fontScale: '1.5'}, 'job-crashed'); // never restored: simulated worker crash
    assert.equal(s.font, '1.5');
    assert.deepEqual(await reconcileAvdDisplay(runner, avd), {fontScale: '1.0', night: 'no'});
    assert.equal(s.font, '1.0');
  } finally {
    fs.rmSync(marker, {force: true});
  }
});

test('persona defaults: only unicode-a11y gets overrides; off and explicit inputs are honoured', () => {
  assert.deepEqual(resolveDisplayOverride(undefined, 'unicode-a11y'), {fontScale: '2.0', night: true});
  assert.equal(resolveDisplayOverride(undefined, 'default'), undefined);
  assert.equal(resolveDisplayOverride('off', 'unicode-a11y'), undefined);
  assert.deepEqual(resolveDisplayOverride({fontScale: '1.3'}, 'default'), {fontScale: '1.3'});
  assert.equal(resolveDisplayOverride({fontScale: '7'}, 'default'), undefined, 'invalid values fail closed to no override');
  assert.equal(displayVariant({fontScale: '1.3'}), '@1.3x');
});
