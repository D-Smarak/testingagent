import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {CADENCES, ENGINE_POLICY, enginesForLane, laneOf, parseProject, scheduleSchema} from '../../packages/contracts/src/index.ts';
import {checkAdbCommand} from '../../packages/worker/src/android/broker.ts';
import {usesModels} from '../../apps/coordinator/src/services/scheduler.ts';

test('cadences bound their intervals; schedules reject unknown fields and engines', () => {
  const base = {name: 'smoke', cadence: 'smoke', environment: 'local', jobs: [{engine: 'web'}]};
  assert.equal(scheduleSchema.safeParse({...base, intervalMinutes: 20}).success, true);
  assert.equal(scheduleSchema.safeParse({...base, intervalMinutes: CADENCES.smoke.maxMinutes + 1}).success, false);
  assert.equal(scheduleSchema.safeParse({...base, cadence: 'security', intervalMinutes: 30}).success, false, 'a security sweep cannot run every 30 minutes');
  assert.equal(scheduleSchema.safeParse({...base, intervalMinutes: 20, jobs: [{engine: 'rm-rf'}]}).success, false);
  assert.equal(scheduleSchema.safeParse({...base, intervalMinutes: 20, jobs: [{engine: 'web', shell: 'x'}]}).success, false);
});

test('every engine has exactly one lane; device, source and SDK engines are heavy', () => {
  const all = Object.keys(ENGINE_POLICY);
  assert.deepEqual([...enginesForLane('heavy'), ...enginesForLane('light')].sort(), [...all].sort());
  for (const e of ['mobile-flow', 'maestro', 'repair', 'flutter-build', 'flutter-test', 'api-fuzz', 'apk-audit']) assert.equal(laneOf(e), 'heavy', e);
  for (const e of ['web', 'api-authz', 'diagnose', 'ux-review', 'infra-security', 'load']) assert.equal(laneOf(e), 'light', e);
});

test('the scheduler knows which jobs need models (deferred while the model breaker is open)', () => {
  assert.equal(usesModels({engine: 'diagnose'}), true);
  assert.equal(usesModels({engine: 'web', input: {mode: 'explore'}}), true);
  assert.equal(usesModels({engine: 'web', input: {mode: 'explore', useModel: false}}), false);
  assert.equal(usesModels({engine: 'web'}), false);
  assert.equal(usesModels({engine: 'api-authz'}), false);
});

test('the NepoLive manifest declares valid schedules and a CI suite', () => {
  const p = parseProject(JSON.parse(fs.readFileSync('targets/nepolive/project.json', 'utf8')));
  assert.equal(p.version, 2);
  const v = p.value as any;
  assert.ok(v.schedules.length >= 4);
  assert.ok(v.suites['ci-gate']?.length);
  assert.equal(v.environments[0].healthPath, '/nginx-health');
});

test('the broker allows only the exact arm64 ABI install override', () => {
  const pkg = 'com.nepolive.nepo_live.dev';
  assert.doesNotThrow(() => checkAdbCommand(['install', '-r', '--abi', 'arm64-v8a', '/a.apk'], pkg));
  for (const args of [['install', '--abi', 'x86', '/a.apk'], ['install', '-r', '--abi', '/a.apk'], ['install', '--abi', 'arm64-v8a', '--abi', 'arm64-v8a', '-d', '/a.apk'], ['install', '-d', '/a.apk']])
    assert.throws(() => checkAdbCommand(args, pkg), Error, args.join(' '));
});
