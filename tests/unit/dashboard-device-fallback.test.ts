import assert from 'node:assert/strict';
import {test} from 'node:test';
import {connectedAndroidDevices, parseDeviceInfo, pickAndroidDevice} from '../../apps/dashboard/src/api.ts';

const phone = {id: 'lab-phone', platform: 'android', kind: 'physical', info: {status: 'connected'}};
const emulator = {id: 'emulator-5554', platform: 'android', kind: 'emulator', avd_name: 'ta-small-phone', info: {status: 'connected'}};

test('dashboard picks the owned emulator when the previously selected phone disconnects', () => {
  const disconnected = {...phone, info: {status: 'disconnected'}};
  const candidates = connectedAndroidDevices([disconnected, emulator,
    {...emulator, id: 'emulator-5556', avd_name: 'personal-avd'},
    {id: 'ios:simulator:fixture', platform: 'ios', kind: 'simulator', info: {status: 'connected'}},
  ]);
  assert.deepEqual(candidates, [emulator]);
  assert.equal(pickAndroidDevice(candidates, disconnected.id), emulator);
  assert.equal(parseDeviceInfo(emulator).title, 'ta-small-phone (Emulator)');
});

test('dashboard preserves live choices and physical priority, and excludes stale heartbeats', () => {
  const staleTime = new Date(Date.now() - 120_000).toISOString();
  const candidates = connectedAndroidDevices([emulator, phone, {...phone, id: 'stale', last_seen: staleTime}]);
  assert.equal(pickAndroidDevice(candidates, ''), phone);
  assert.equal(pickAndroidDevice(candidates, emulator.id), emulator);
  assert.equal(pickAndroidDevice(candidates, '', true), emulator);
  assert.equal(pickAndroidDevice([], phone.id), undefined);
});
