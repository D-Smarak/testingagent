import assert from 'node:assert/strict';
import {test} from 'node:test';
import {simulatorToBoot} from '../../packages/worker/src/ios/keep.ts';

const runtime = 'com.apple.CoreSimulator.SimRuntime.iOS-27-2';
const simulator = {name: 'ta-iphone', udid: '00000000-0000-0000-0000-000000000001', state: 'Shutdown', isAvailable: true};
const report = (...devices: (typeof simulator)[]) => ({devices: {[runtime]: devices}});

test('iOS keep boots the configured lab simulator with no physical device in inventory', () => {
  assert.equal(simulatorToBoot(report(simulator), 'ta-iphone', 'mac-lab'), simulator.udid);
  assert.equal(simulatorToBoot(report(simulator), 'ta-iphone', 'contabo'), undefined);
  assert.equal(simulatorToBoot(report({...simulator, name: 'iPhone'}), 'iPhone', 'mac-lab'), undefined);
  assert.equal(simulatorToBoot(report({...simulator, isAvailable: false}), 'ta-iphone', 'mac-lab'), undefined);
  assert.equal(simulatorToBoot(report(simulator, simulator), 'ta-iphone', 'mac-lab'), undefined);
});

test('iOS keep leaves running and transitioning simulators alone', () => {
  for (const state of ['Booted', 'Booting', 'Shutting Down']) {
    assert.equal(simulatorToBoot(report({...simulator, state}), 'ta-iphone', 'mac-lab'), undefined);
    assert.equal(simulatorToBoot(report(simulator, {...simulator, name: 'iPhone', state}), 'ta-iphone', 'mac-lab'), undefined);
  }
});
