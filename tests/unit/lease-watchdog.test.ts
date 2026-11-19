import test from 'node:test';
import assert from 'node:assert/strict';
import {LeaseExpiredError, LeaseGuard, startWatchdog} from '../../packages/worker/src/lease.ts';
import {DeviceBroker} from '../../packages/worker/src/android/broker.ts';

test('deadline = request send time + lease − margin, and only moves forward', () => {
  let now = 0;
  const guard = new LeaseGuard(0, 90, 15_000, () => now);
  now = 74_999;
  assert.equal(guard.valid(), true);
  now = 75_001;
  assert.equal(guard.valid(), false);
  assert.throws(() => guard.assertValid(), LeaseExpiredError);
  guard.renewed(60_000, 90); // heartbeat sent at 60s succeeded
  assert.equal(guard.valid(), true);
  guard.renewed(10_000, 90); // a slow, older response must not shorten the deadline
  now = 134_999;
  assert.equal(guard.valid(), true);
  now = 135_001;
  assert.equal(guard.valid(), false);
});

test('partitioned worker: no successful heartbeat ⇒ watchdog aborts before the coordinator lease ends', () => {
  let now = 0, tick: () => void = () => {};
  const guard = new LeaseGuard(0, 90, 15_000, () => now);
  const controller = new AbortController();
  const stop = startWatchdog(guard, controller, 1000, {setInterval: ((fn: () => void) => ((tick = fn), 1)) as any, clearInterval: (() => {}) as any});
  for (now = 0; now <= 90_000; now += 1000) {
    tick();
    if (controller.signal.aborted) break;
  }
  stop();
  assert.equal(controller.signal.aborted, true);
  assert.ok(controller.signal.reason instanceof LeaseExpiredError);
  assert.ok(now <= 76_000 && now < 90_000, `aborted at ${now} ms, before the 90 s coordinator lease`);
});

test('device side effects are refused after the local deadline (no adb process is started)', async () => {
  let now = 0;
  const guard = new LeaseGuard(0, 90, 15_000, () => now);
  const broker = new DeviceBroker('serial-under-test', 'com.nepolive.nepo_live.dev', guard);
  now = 80_000;
  await assert.rejects(() => broker.adb(['shell', 'am', 'force-stop', 'com.nepolive.nepo_live.dev']), LeaseExpiredError);
});
