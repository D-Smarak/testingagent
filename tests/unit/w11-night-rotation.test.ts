import test from 'node:test';
import assert from 'node:assert/strict';
import {assignSlot, DEFAULT_ROLES} from '../../scripts/w11/night-rotation.ts';
import {PERSONAS as CONTRACT_PERSONAS} from '../../scripts/w11/night-rotation.ts';
import {MOBILE_EXPLORE_PERSONAS} from '../../packages/contracts/src/mobile-explore.ts';
import {areasFromManifest} from '../../scripts/w11/night.ts';
import fs from 'node:fs';

const areas = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({id, goal: 'Explore ' + id}));
const cfg = {devices: ['emulator-5556', 'emulator-5558', 'emulator-5560'], roles: DEFAULT_ROLES, areas};

test('personas are exactly the ones the mobile-explore contract accepts', () => {
  assert.deepEqual([...CONTRACT_PERSONAS], [...MOBILE_EXPLORE_PERSONAS]);
});

test('no account is on two devices in one slot, over 200 slots and 2..6 devices', () => {
  for (let d = 2; d <= 6; d++) {
    const c = {...cfg, devices: Array.from({length: d}, (_, i) => 'dev' + i)};
    for (let s = 0; s < 200; s++) {
      const roles = assignSlot(c, s).map(a => a.role);
      assert.equal(new Set(roles).size, roles.length, `slot ${s} with ${d} devices`);
    }
  }
});

test('a device keeps its account for `hold` slots, then changes; every role visits every device', () => {
  const role = (s: number, i: number) => assignSlot(cfg, s)[i]!.role;
  for (let i = 0; i < 3; i++) {
    for (let b = 0; b < 6; b++) {
      for (let k = 1; k < 4; k++) assert.equal(role(b * 4 + k, i), role(b * 4, i));
      assert.notEqual(role((b + 1) * 4, i), role(b * 4, i));
    }
    assert.equal(new Set(Array.from({length: 24}, (_, s) => role(s, i))).size, 6);
  }
  assert.equal(assignSlot({...cfg, hold: 2}, 1)[0]!.role, assignSlot({...cfg, hold: 2}, 0)[0]!.role);
});

test('areas rotate every slot, are distinct per device, and the plan is deterministic', () => {
  for (let s = 0; s < 30; s++) {
    const now = assignSlot(cfg, s), next = assignSlot(cfg, s + 1);
    assert.equal(new Set(now.map(a => a.area)).size, 3);
    now.forEach((a, i) => assert.notEqual(a.area, next[i]!.area));
  }
  assert.deepEqual(assignSlot(cfg, 17), assignSlot(cfg, 17));
  const seeds = new Set(Array.from({length: 50}, (_, s) => assignSlot(cfg, s).map(a => a.seed)).flat());
  assert.equal(seeds.size, 150);
});

test('more devices than roles is refused; areas come from the project manifest', () => {
  assert.throws(() => assignSlot({...cfg, roles: ['user1', 'host1']}, 0), /at least as many roles/);
  const manifest = JSON.parse(fs.readFileSync('targets/nepolive/project.json', 'utf8'));
  const found = areasFromManifest(manifest);
  assert.ok(found.length >= 4);
  assert.ok(found.every(a => a.goal.length >= 4 && a.goal.length <= 240));
  assert.ok(!found.some(a => a.id === 'admin-portal'));
});
