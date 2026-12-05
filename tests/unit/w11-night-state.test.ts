import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {classify, configMismatch, loadState, newState, plannedSlots, saveState, summarize, type StateConfig} from '../../scripts/w11/night-state.ts';

const config: StateConfig = {hours: 8, devices: ['d1', 'd2'], roles: ['user1', 'host1'], areas: ['a', 'b'], buildJobId: '0'.repeat(36), buildSha256: 'a'.repeat(64), slotMinutes: 30, gapMinutes: 2, hold: 4, project: 'nepolive'};

test('slot count, atomic save and load', () => {
  assert.equal(plannedSlots(8, 30, 2), 15);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11-state-'));
  const file = path.join(dir, 'sub', 's.json');
  assert.equal(loadState(file), undefined);
  const s = newState(config);
  saveState(file, s);
  assert.deepEqual(loadState(file), s);
  assert.equal(fs.existsSync(file + '.tmp'), false);
  fs.writeFileSync(file, '{"nope":1}');
  assert.throws(() => loadState(file), /Cannot read state file/);
  fs.rmSync(dir, {recursive: true});
});

test('a resumed run must be the same campaign (hours may differ)', () => {
  assert.deepEqual(configMismatch(config, {...config, hours: 6}), []);
  assert.deepEqual(configMismatch(config, {...config, devices: ['d1']}), ['devices']);
});

test('classification names the class from the job result', () => {
  assert.deepEqual(classify({status: 'passed'}), {outcome: 'finished', status: 'passed'});
  assert.equal(classify({status: 'blocked', result: {details: {errorClass: 'device-offline'}}}).class, 'device-offline');
  assert.equal(classify({status: 'failed', result: {details: {reason: 'app-crash'}}}).class, 'app-crash');
  assert.equal(classify({status: 'failed', result: {}}).class, 'failed-unclassified');
  assert.equal(classify({status: 'cancelled'}).class, 'cancelled');
});

test('summary: passed, failed and named blocked count; lost, cancelled, interrupted, create-failed, guard-stop, unclassified do not', () => {
  const s = newState({...config, hours: 1, slotMinutes: 30, gapMinutes: 0});
  assert.equal(s.plannedSlots, 2);
  const mk = (slot: number, device: string, outcome: any, cls?: string) => { s.entries[`${slot}:${device}`] = {slot, device, role: 'user1', area: 'a', goal: 'g', persona: 'default', seed: 1, outcome, class: cls}; };
  const run = (...cells: [any, string?][]) => { cells.forEach(([o, c], i) => mk(Math.floor(i / 2), i % 2 ? 'd2' : 'd1', o, c)); return summarize(s); };
  assert.equal(run(['finished'], ['failed', 'failed-unclassified'], ['blocked', 'device-offline'], ['finished']).barMet, true);
  for (const bad of [['lost', 'lost'], ['cancelled', 'cancelled'], ['interrupted', 'interrupted'], ['blocked', 'create-failed'], ['cancelled', 'guard-stop'], ['blocked', 'blocked-unclassified']] as [string, string][]) {
    const r = run(['finished'], bad, bad, bad);
    assert.equal(r.barMet, false, bad.join(':'));
    assert.equal(r.ratio, 0.25);
  }
  const r = run(['finished'], ['failed'], ['blocked', 'device-offline'], ['lost', 'lost']);
  assert.deepEqual([r.planned, r.finished, r.closedWithClass, r.ratio, r.barMet], [4, 2, 1, 0.75, false]);
  assert.equal(r.byClass['blocked:device-offline'], 1);
  assert.equal(r.byClass['lost:lost'], 1);
  assert.equal(classify({status: 'interrupted'}).class, 'interrupted');
});
