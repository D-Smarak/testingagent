import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {physicalIOSDevices, readSimulatorReport, simulatorDevices} from '../../packages/worker/src/ios/devices.ts';
import {assertIOSBundleId} from '../../packages/worker/src/ios/policy.ts';
import {redactText} from '../../packages/worker/src/shared/redact.ts';

test('reports only available iOS simulators and distinguishes booted from stopped', () => {
  const simulator = {isAvailable: true, udid: 'simulator-1', state: 'Booted'};
  const result = simulatorDevices({devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [simulator, {...simulator, udid: 'simulator-2', state: 'Shutdown'}, {...simulator, isAvailable: false}],
    'com.apple.CoreSimulator.SimRuntime.tvOS-18-2': [simulator],
  }});
  assert.deepEqual(result.map(item => [item.id, item.platform, item.kind, item.info.status]), [
    ['ios:simulator:simulator-1', 'ios', 'simulator', 'connected'],
    ['ios:simulator:simulator-2', 'ios', 'simulator', 'disconnected'],
  ]);
});

test('reads the simulator JSON before numeric fields are passed through log redaction', async () => {
  const report = {devices: {'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
    {isAvailable: true, udid: 'simulator-1', state: 'Booted', dataPathSize: 4334567890},
  ]}};
  const rawReport = JSON.stringify(report, null, 2);
  const redactedReport = redactText(rawReport);
  assert.throws(() => JSON.parse(redactedReport), SyntaxError);

  let reportFile = '';
  const read = await readSimulatorReport(async (_command, args) => {
    reportFile = args.at(-1)!;
    assert.equal(fs.statSync(path.dirname(reportFile)).mode & 0o777, 0o700);
    fs.writeFileSync(reportFile, rawReport);
    return {code: 0, stdout: redactedReport, stderr: ''};
  });
  assert.equal(simulatorDevices(read)[0]?.info.status, 'connected');
  assert.equal(fs.existsSync(reportFile), false);
});

test('reports only paired physical iOS devices and omits personal names', () => {
  const item = {identifier: 'device-0001', deviceProperties: {name: 'Personal Device'}, hardwareProperties: {
    platform: 'iOS', udid: 'physical-001', marketingName: 'Test phone',
  }, connectionProperties: {pairingState: 'paired', tunnelState: 'connected'}};
  assert.deepEqual(physicalIOSDevices({result: {devices: [item, {...item, connectionProperties: {pairingState: 'unpaired'}}]}}), [{
    id: 'ios:physical:physical-001', platform: 'ios', kind: 'physical', info: {status: 'connected', model: 'Test phone'},
  }]);
});

test('simulators that devicectl also lists are never reported as physical devices', () => {
  const base = {hardwareProperties: {platform: 'iOS', udid: 'C6B280C8-1B08-4658-BB26-660139EE8307'}, connectionProperties: {pairingState: 'paired', tunnelState: 'connected'}};
  assert.deepEqual(physicalIOSDevices({result: {devices: [
    {...base, hardwareProperties: {...base.hardwareProperties, reality: 'virtual'}},
    {...base, hardwareProperties: {...base.hardwareProperties, deviceType: 'iPhone Simulator'}},
  ]}}), []);
  assert.equal(physicalIOSDevices({result: {devices: [{...base, hardwareProperties: {...base.hardwareProperties, reality: 'physical'}}]}}).length, 1);
});

test('local iOS admission requires an exact owner-supplied ID', () => {
  assert.throws(() => assertIOSBundleId('org.example.dev', []));
  assert.throws(() => assertIOSBundleId('org.example.dev.extra', ['org.example.dev']));
  assert.throws(() => assertIOSBundleId('org.example/../dev', ['org.example/../dev']));
  assert.equal(assertIOSBundleId('org.example.dev', ['org.example.dev']), 'org.example.dev');
});
