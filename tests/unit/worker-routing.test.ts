import test from 'node:test';
import assert from 'node:assert/strict';
import {matchesWorkerRequirements} from '../../packages/contracts/src/worker-routing.ts';

const linux = {id: 'linux-worker', platform: 'linux', workspaces: ['app'], site: 'lab', devicePlatforms: ['android']};
const mac = {id: 'mac-worker', platform: 'darwin', workspaces: ['app-ios'], site: 'studio', devicePlatforms: ['ios']};
const phone = {id: 'phone', workerId: mac.id, platform: 'ios' as const, connected: true};

test('routes only to workers satisfying every declared platform, workspace and site requirement', () => {
  assert.equal(matchesWorkerRequirements(linux, {requiredPlatform: 'android', requiredWorkspace: 'app', site: 'lab'}), true);
  assert.equal(matchesWorkerRequirements(mac, {requiredPlatform: 'ios', requiredWorkspace: 'app-ios', site: 'studio'}), true);
  assert.equal(matchesWorkerRequirements(mac, {requiredPlatform: 'darwin'}), true);
  assert.equal(matchesWorkerRequirements(linux, {requiredPlatform: 'darwin'}), false);
  assert.equal(matchesWorkerRequirements(mac, {requiredPlatform: 'ios', requiredWorkspace: 'app'}), false);
  assert.equal(matchesWorkerRequirements(mac, {requiredPlatform: 'ios', site: 'lab'}), false);
  assert.equal(matchesWorkerRequirements({id: 'legacy'}, {}), true);
  assert.equal(matchesWorkerRequirements({id: 'legacy'}, {requiredPlatform: 'ios'}), false);
});

test('a requested device must be connected, match the mobile platform, and belong to the worker', () => {
  const need = {requiredPlatform: 'ios' as const, deviceId: 'phone'};
  assert.equal(matchesWorkerRequirements(mac, need, phone), true);
  for (const device of [undefined, {...phone, id: 'other'}, {...phone, workerId: linux.id},
    {...phone, connected: false}, {...phone, platform: 'android' as const}]) {
    assert.equal(matchesWorkerRequirements(mac, need, device), false);
  }
});
