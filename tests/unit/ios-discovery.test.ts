import test from 'node:test';
import assert from 'node:assert/strict';
import {physicalIOSDevices, simulatorDevices} from '../../packages/worker/src/ios/devices.ts';
import {assertIOSBundleId} from '../../packages/worker/src/ios/policy.ts';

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
