import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnoseSlot, envSummary, reverseMapped, slotMetric, SLOT_ATTEMPTS, type SlotRowEnv} from '../../scripts/x10/slot-env.ts';
import {ensureFixtureReverse, fixtureReversePresent, type DeviceHandle} from '../../scripts/x10/harness.ts';
import {startBackend} from '../../scripts/x10/fixture.ts';

/**
 * P2 run 20261203T114340Z-c88a: the phone lost the fixture backend mid-packet (adb reverse tcp:18490) and every later
 * slot failed its sign-in on /sign-in, whatever the arm. The packet layer now checks the mapping before each slot,
 * counts backend API requests across it, retries an environment-broken slot once and excludes it by name.
 */

const LIST = (...lines: string[]) => lines.join('\n') + '\n';

test('reverseMapped: only the exact tcp:P tcp:P mapping counts', () => {
  assert.equal(reverseMapped(LIST('UsbFfs tcp:18490 tcp:18490'), 18490), true);
  assert.equal(reverseMapped(LIST('host-19 tcp:8443 tcp:8443', 'host-19 tcp:18490 tcp:18490'), 18490), true);
  assert.equal(reverseMapped('', 18490), false);
  assert.equal(reverseMapped(LIST('UsbFfs tcp:8443 tcp:8443'), 18490), false);
  assert.equal(reverseMapped(LIST('UsbFfs tcp:18490 tcp:9000'), 18490), false, 'mapped to another host port');
});

test('diagnoseSlot: the P2 failure pattern is an environment failure, a clean slot is not', () => {
  // The 8 failing slots: credentials typed, "Sign in" tapped, still on /sign-in, and no request reached the backend.
  assert.deepEqual(diagnoseSlot({authenticate: true, bootstrapSucceeded: false, apiBefore: 120, apiAfter: 120, reverseAfter: true}),
    {environmentFailed: true, reason: 'backend-unreachable', apiRequests: 0});
  // The mapping itself is gone after the slot: broken even when sign-in had worked (m9-baseline seed 3 lost it at ~12:52).
  assert.deepEqual(diagnoseSlot({authenticate: true, bootstrapSucceeded: true, apiBefore: 0, apiAfter: 300, reverseAfter: false}),
    {environmentFailed: true, reason: 'reverse-lost', apiRequests: 300});
  // A clean slot.
  assert.deepEqual(diagnoseSlot({authenticate: true, bootstrapSucceeded: true, apiBefore: 10, apiAfter: 400, reverseAfter: true}),
    {environmentFailed: false, reason: null, apiRequests: 390});
});

test('diagnoseSlot: a sign-in failure the environment does not explain stays a measurement, by name', () => {
  // Requests reached the backend (e.g. wrong credentials, or an arm whose input model mistyped): not excluded.
  const v = diagnoseSlot({authenticate: true, bootstrapSucceeded: false, apiBefore: 5, apiAfter: 7, reverseAfter: true});
  assert.deepEqual(v, {environmentFailed: false, reason: 'sign-in-not-completed', apiRequests: 2});
  // An unreadable counter never turns into an exclusion.
  assert.equal(diagnoseSlot({authenticate: true, bootstrapSucceeded: false, apiBefore: null, apiAfter: 3, reverseAfter: true}).environmentFailed, false);
  assert.equal(diagnoseSlot({authenticate: true, bootstrapSucceeded: false, apiBefore: 3, apiAfter: 3, reverseAfter: null}).reason, 'backend-unreachable');
  // A run without sign-in is not judged on its bootstrap.
  assert.deepEqual(diagnoseSlot({authenticate: false, bootstrapSucceeded: false, apiBefore: 0, apiAfter: 0, reverseAfter: true}),
    {environmentFailed: false, reason: null, apiRequests: 0});
});

test('slotMetric: an environment-failed slot leaves the interval with a named status; others pass unchanged', () => {
  const r = {routes: 4, states: 7, status: 'failed'};
  const out = slotMetric(r, {environmentFailed: true, reason: 'backend-unreachable', apiRequests: 0});
  assert.ok(Number.isNaN(out.routes) && Number.isNaN(out.states));
  assert.equal(out.status, 'excluded: environment (backend-unreachable)');
  assert.deepEqual(slotMetric(r, {environmentFailed: false, reason: 'sign-in-not-completed', apiRequests: 2}), r);
  assert.equal(SLOT_ATTEMPTS, 2, 'one retry, no more');
});

test('envSummary: names excluded, kept sign-in failures and retried seeds per arm', () => {
  const env = (o: Partial<SlotRowEnv>): SlotRowEnv => ({bootstrapSucceeded: true, envReason: null, apiRequests: 10, reverseRestored: 0, retriedAfter: [], routesObserved: 7, ...o});
  const s = envSummary({
    'm9-baseline': [{seed: 1, status: 'passed', env: env({})}, {seed: 4, status: 'excluded: environment (backend-unreachable)', env: env({bootstrapSucceeded: false, envReason: 'backend-unreachable', retriedAfter: ['backend-unreachable']})}],
    w10: [{seed: 3, status: 'failed', env: env({bootstrapSucceeded: false, envReason: 'sign-in-not-completed'})}],
    'w10+L2L3': [{seed: 2, status: 'passed', env: env({retriedAfter: ['reverse-lost'], reverseRestored: 1})}],
  });
  assert.match(s, /m9-baseline: excluded seeds 4 \(backend-unreachable\); retried seeds 4/);
  assert.match(s, /w10: sign-in failed \(kept\) seeds 3 \(sign-in-not-completed\)/);
  assert.match(s, /w10\+L2L3: retried seeds 2/);
  assert.equal(envSummary({a: [{seed: 1, status: 'passed', env: env({})}]}), '');
});

/** A device handle whose driver records the reverse calls (no adb). */
function fakeHandle(initial: string[]) {
  const mappings = new Set(initial);
  const calls: string[] = [];
  let failAdd = false;
  const driver = {
    reverseList: async () => ({code: 0, stdout: [...mappings].map(m => `UsbFfs ${m} ${m}`).join('\n')}),
    reverseAdd: async (spec: string) => { calls.push('add ' + spec); if (failAdd) return {code: 1, stdout: ''}; mappings.add(spec); return {code: 0, stdout: ''}; },
    reverseRemove: async (spec: string) => { calls.push('remove ' + spec); mappings.delete(spec); return {code: 0, stdout: ''}; },
  };
  const h = {serial: 'emulator-5554', pkg: 'internal.testingagent.pilot', isEmulator: true, broker: {}, driver, addedReverse: false, port: 18490, close: async () => undefined} as DeviceHandle;
  return {h, mappings, calls, failAdd: () => { failAdd = true; }};
}

test('ensureFixtureReverse: a present mapping is left alone; a lost one is restored and owned', async () => {
  const ok = fakeHandle(['tcp:18490']);
  assert.deepEqual(await ensureFixtureReverse(ok.h), {present: true, restored: false});
  assert.deepEqual(ok.calls, []);
  assert.equal(ok.h.addedReverse, false);

  const lost = fakeHandle([]);
  assert.equal(await fixtureReversePresent(lost.h), false);
  assert.deepEqual(await ensureFixtureReverse(lost.h), {present: false, restored: true});
  assert.deepEqual(lost.calls, ['add tcp:18490']);
  assert.equal(lost.h.addedReverse, true, 'a restored mapping is removed on close');
  assert.equal(await fixtureReversePresent(lost.h), true);
});

test('ensureFixtureReverse: rebind removes and re-adds only the fixture port; a failed restore throws', async () => {
  const f = fakeHandle(['tcp:18490', 'tcp:8443']);
  assert.deepEqual(await ensureFixtureReverse(f.h, {rebind: true}), {present: true, restored: true});
  assert.deepEqual(f.calls, ['remove tcp:18490', 'add tcp:18490']);
  assert.ok(f.mappings.has('tcp:8443'), 'other mappings untouched');

  const bad = fakeHandle([]);
  bad.failAdd();
  await assert.rejects(ensureFixtureReverse(bad.h), /could not be restored/);
});

test('fixture backend: /__stats counts device API requests across a reset; control calls are not counted', async () => {
  const b = await startBackend('clean', 0);
  try {
    const api = async () => (await b.control('/__stats')).api as number;
    const before = await api();
    await b.reset({plants: 'clean'});
    assert.equal(await api(), before, 'reset and stats reads are control calls');
    const r = await fetch(`http://127.0.0.1:${b.port}/api/auth/sign-in`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({email: 'nobody@example.invalid', password: 'x'})});
    await r.arrayBuffer();
    await b.reset({plants: 'clean'});
    assert.equal(await api(), before + 1, 'the sign-in request is counted and survives the per-slot reset');
  } finally {
    await b.close();
  }
});
