import test from 'node:test';
import assert from 'node:assert/strict';
import {AVD_KEEP_BACKOFF_MS, AVD_KEEP_INTERVAL_MS, AvdKeeper, parseAvdKeep} from '../../packages/worker/src/android/avd-keep.ts';
import {avdBootingPid} from '../../packages/worker/src/android/avd.ts';
import {assertHostDiskFloor, diskFloorGiB, diskFloorRefusal, diskGuardedJob} from '../../packages/worker/src/platform/disk.ts';
import {classifyEngineError, exceptionOutcome} from '../../packages/worker/src/shared/error-class.ts';
import {infrastructureBlocked} from '../../packages/contracts/src/index.ts';
import {ENGINES} from '../../packages/worker/src/engines/index.ts';

const GiB = 1024 ** 3;

test('AVD keep-alive parser: mac-lab only, ta-* names, even ports 5554-5584, no duplicates, capped at avdMaxRunning', () => {
  assert.deepEqual(parseAvdKeep(undefined, 'mac-lab'), {entries: [], errors: [], enabled: false});
  const off = parseAvdKeep('ta-small-phone:5554', 'contabo', '2');
  assert.equal(off.enabled, false);
  assert.match(off.errors[0]!, /only on site mac-lab/);
  assert.equal(parseAvdKeep('ta-small-phone:5554', undefined).enabled, false);

  const ok = parseAvdKeep('ta-large-phone:5556, ta-small-phone:5554', 'mac-lab', '2');
  assert.deepEqual(ok.entries, [{name: 'ta-large-phone', port: 5556}, {name: 'ta-small-phone', port: 5554}]);
  assert.deepEqual(ok.errors, []);

  const bad = parseAvdKeep('Pixel_9:5554,ta-a:5555,ta-b:5586,ta-c,ta-d:5558,ta-d:5560,ta-e:5558', 'mac-lab', '4');
  assert.deepEqual(bad.entries, [{name: 'ta-d', port: 5558}]);
  assert.equal(bad.errors.length, 6);
  assert.match(bad.errors.join('\n'), /Pixel_9:5554: AVD name must match/);
  assert.match(bad.errors.join('\n'), /ta-a:5555: port must be an even number/);
  assert.match(bad.errors.join('\n'), /listed twice/);

  // Cap: TESTINGAGENT_AVD_MAX_RUNNING unset = 1 even on mac-lab; the extra entries are dropped with a reason.
  const capped = parseAvdKeep('ta-a:5554,ta-b:5556', 'mac-lab');
  assert.deepEqual(capped.entries, [{name: 'ta-a', port: 5554}]);
  assert.match(capped.errors[0]!, /more entries than TESTINGAGENT_AVD_MAX_RUNNING allows \(1\)/);
});

function fakeKeeper(raw: string, opts: {running?: Map<string, string>; booting?: Set<string>; fail?: (name: string) => string | undefined} = {}) {
  const clock = {t: 1_000_000};
  const running = opts.running ?? new Map<string, string>();
  const starts: [string, number][] = [];
  const log: string[] = [];
  const keeper = new AvdKeeper(parseAvdKeep(raw, 'mac-lab', '2'), {
    running: async () => new Map(running),
    bootingPid: name => opts.booting?.has(name) ? 4242 : undefined,
    start: async (name, port) => {
      starts.push([name, port]);
      const err = opts.fail?.(name);
      if (err) throw Error(err);
      running.set(name, `emulator-${port}`);
      return {serial: `emulator-${port}`};
    },
    now: () => clock.t,
    log: l => log.push(l),
  });
  return {keeper, clock, starts, log, running};
}

test('AVD keep-alive: starts a missing listed AVD on its own port, at most once per 2 minutes, never one that runs', async () => {
  const {keeper, clock, starts, log} = fakeKeeper('ta-large-phone:5556,ta-small-phone:5554', {running: new Map([['ta-small-phone', 'emulator-5554']])});
  await keeper.tick();
  assert.deepEqual(starts, [['ta-large-phone', 5556]]);
  assert.ok(log.some(l => l === 'avd-keep ta-large-phone:5556 not running; starting'));
  assert.ok(log.some(l => l === 'avd-keep ta-large-phone:5556 started ok serial=emulator-5556'));
  clock.t += 30_000;
  assert.equal(keeper.tick(), undefined, 'inside the 2-minute interval nothing runs');
  clock.t += AVD_KEEP_INTERVAL_MS;
  await keeper.tick();
  assert.equal(starts.length, 1, 'both run now: no start');
});

test('AVD keep-alive: never while that AVD is booting, never two passes at once', async () => {
  const {keeper, starts, log} = fakeKeeper('ta-small-phone:5554', {booting: new Set(['ta-small-phone'])});
  await keeper.tick();
  assert.deepEqual(starts, []);
  assert.match(log[0]!, /emulator process is alive \(booting\); no start/);

  let release: (() => void) | undefined;
  const slow = new AvdKeeper(parseAvdKeep('ta-a:5554', 'mac-lab'), {
    running: async () => new Map(), bootingPid: () => undefined, log: () => {}, now: () => 0,
    start: () => new Promise(res => { release = () => res({}); }),
  }, 0);
  const first = slow.tick();
  assert.ok(first);
  assert.equal(slow.tick(), undefined, 'a boot in flight blocks the next pass even with interval 0');
  while (!release) await new Promise(r => setImmediate(r));
  assert.equal(slow.tick(), undefined, 'still blocked while the boot runs');
  const r1 = release;
  release = undefined;
  r1();
  await first;
  const next = slow.tick();
  assert.ok(next, 'the next pass may run once the boot ended');
  while (!release) await new Promise(r => setImmediate(r));
  (release as () => void)();
  await next;
});

test('AVD keep-alive back-off: 3 failed starts within 30 minutes stop tries for 30 minutes', async () => {
  const {keeper, clock, starts, log} = fakeKeeper('ta-small-phone:5554', {fail: () => 'Refusing to boot ta-small-phone: 900 MiB available, 2048 MiB required'});
  for (let i = 0; i < 3; i++) { await keeper.tick(); clock.t += AVD_KEEP_INTERVAL_MS; }
  assert.equal(starts.length, 3);
  assert.match(log.at(-1)!, /start failed: Refusing to boot.*3 failures within 30 min, no further start for 30 min/);
  for (let i = 0; i < 10; i++) { await keeper.tick(); clock.t += AVD_KEEP_INTERVAL_MS; }
  assert.equal(starts.length, 3, 'backed off');
  clock.t += AVD_KEEP_BACKOFF_MS;
  await keeper.tick();
  assert.equal(starts.length, 4, 'tries again after the back-off');

  // Failures spread wider than 30 minutes never trigger the back-off.
  const spread = fakeKeeper('ta-small-phone:5554', {fail: () => 'x'});
  for (let i = 0; i < 6; i++) { await spread.keeper.tick(); spread.clock.t += 16 * 60_000; }
  assert.equal(spread.starts.length, 6);
});

test('AVD keep-alive disabled (no entries / other site) does nothing', async () => {
  let called = false;
  const k = new AvdKeeper(parseAvdKeep('ta-a:5554', 'contabo', '2'), {running: async () => { called = true; return new Map(); }, bootingPid: () => undefined,
    start: async () => { called = true; return {}; }, now: () => 0, log: () => {}});
  assert.equal(k.tick(), undefined);
  assert.equal(called, false);
});

test('avdBootingPid: no pid file or a dead pid is not booting', () => {
  assert.equal(avdBootingPid('ta-never-started-xyz'), undefined);
});

test('host disk floor: 10 GiB default on mac-lab, unset elsewhere, env overrides; blocked with errorClass host-disk-low', () => {
  assert.equal(diskFloorGiB('mac-lab'), 10);
  assert.equal(diskFloorGiB('contabo'), undefined);
  assert.equal(diskFloorGiB(undefined), undefined);
  assert.equal(diskFloorGiB('contabo', '25'), 25);
  assert.equal(diskFloorGiB('mac-lab', 'x'), 10, 'invalid value falls back to the site default');
  assert.equal(diskFloorGiB('mac-lab', '0'), 10);
  assert.equal(diskFloorRefusal(11 * GiB, 10, '/s'), undefined);
  assert.equal(diskFloorRefusal(10 * GiB, 10, '/s'), undefined);
  assert.equal(diskFloorRefusal(1, undefined, '/s'), undefined);
  assert.equal(diskFloorRefusal(9.44 * GiB, 10, '/Users/x/.state'), 'Host disk low: 9.4 GiB free on the volume of /Users/x/.state, 10 GiB required (TESTINGAGENT_MIN_FREE_DISK_GIB); job not run, nothing deleted');

  assert.doesNotThrow(() => assertHostDiskFloor('/s', 'contabo', undefined, () => 0));
  assert.doesNotThrow(() => assertHostDiskFloor('/s', 'mac-lab', undefined, () => 50 * GiB));
  let err: any;
  try { assertHostDiskFloor('/s', 'mac-lab', undefined, () => 3 * GiB); } catch (e) { err = e; }
  assert.equal(err?.errorClass, 'host-disk-low');
  assert.equal(classifyEngineError(err), 'host-disk-low');
  assert.deepEqual(exceptionOutcome(err, false), {status: 'blocked', errorClass: 'host-disk-low'});
  assert.equal(infrastructureBlocked({status: 'blocked', details: {errorClass: 'host-disk-low'}}), true);
});

test('host disk floor guards the device-class Flutter engines (mobile-explore at least), not browser or API engines', () => {
  const guarded: string[] = [...ENGINES.values()].filter(e => diskGuardedJob(e.manifest)).map(e => e.manifest.name);
  assert.ok(guarded.includes('mobile-explore'));
  assert.ok(guarded.includes('mobile-flow'));
  for (const name of ['web', 'api-oracles', 'maestro', 'install']) assert.equal(guarded.includes(name), false, name);
});
