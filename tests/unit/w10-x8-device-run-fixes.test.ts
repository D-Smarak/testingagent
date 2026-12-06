import test from 'node:test';
import assert from 'node:assert/strict';
import {checkNonNegative, type ScenarioCheck} from '../../packages/contracts/src/index.ts';
import {checkAdbCommand, DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {AndroidExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver-android.ts';
import {extractBridgeActions} from '../../packages/worker/src/engines/flutter/explore-graph.ts';

/**
 * Fixes for the mac-lab device run of 2026-12-03 (W10 packets P0 and P4). Class 0 shapes copied from that evidence.
 * D-43 removed the fixture app, its scenarios and the packet harness: the P0 parity-key tests and the fixture-scenario
 * capture tests went with them; the driver, geometry and merged-label fixes stay tested here on synthetic inputs.
 *  - P0 `p0.parity` trace-diverged: the first `input tap` of run 1 was refused by the broker's focus gate right after
 *    launch, no email was typed, sign-in failed and the whole run took another path.
 *  - P4 `p4.fixture-run` not-3-of-3: the scenario driver never read the display (720x1280 default on a 1080x2400 phone),
 *    and two capture patterns assumed one semantics label per counter where Flutter merges sibling texts.
 */

const PKG = 'internal.testingagent.pilot';

// ---------------------------------------------------------------------------------------------------------------------
// Defect 1 (root cause): the Android driver waits for the focus gate instead of dropping the first input
// ---------------------------------------------------------------------------------------------------------------------

/** adb answers from a table; every command passes the real allowlist; `shell input` runs the (faked) focus gate first. */
class GateBroker extends DeviceBroker {
  calls: string[] = [];
  refusals: number;
  constructor(refusals: number) { super('R58M123ABC', PKG); this.refusals = refusals; }
  override async adb(args: string[]) {
    checkAdbCommand(args, this.pkg);
    if (args[0] === 'shell' && args[1] === 'input') await this.assertFocusedWindow();
    this.calls.push(args.join(' '));
    const out = args.join(' ') === 'shell pidof ' + PKG ? '4321\n' : args.join(' ') === 'shell dumpsys input_method' ? 'mInputShown=false' : '';
    return {code: 0, stdout: out, stderr: ''} as any;
  }
  override async assertForeground() { return undefined as any; }
  override async assertFocusedWindow() {
    if (this.refusals > 0) {
      this.refusals--;
      throw Object.assign(Error('The granted Android package does not own the focused window'), {policyBlocked: true});
    }
  }
}
const driverFor = (b: DeviceBroker) => new AndroidExploreDriver(b, {pkg: PKG, observeMode: 'batched', isEmulator: false, denyRegex: /logout/i, deepLinks: {schemes: [], hosts: []}});
const typeEmail = {kind: 'type' as const, actionId: 'a0', label: 'Email', center: [391, 386] as [number, number], text: 'usera@bench.test'};

test('Android driver: a type refused once by the focus gate (focus not yet settled after launch) is typed after the gate passes', async () => {
  // Two refusals: the field tap once (first attempt), then the gate polls once more before it passes.
  const b = new GateBroker(2);
  const res = await driverFor(b).act(typeEmail, undefined, undefined, {route: '/sign-in', stateId: '/sign-in#x'});
  assert.equal(res.foregroundLost, undefined, JSON.stringify(res));
  assert.equal(res.inputAccepted, true);
  assert.deepEqual(b.calls.filter(c => c.startsWith('shell input')), ['shell input tap 391 386', 'shell input text usera@bench.test']);
});

test('Android driver: a focus gate that never passes still fails closed (no input runs, reported as before)', async () => {
  const b = new GateBroker(Number.POSITIVE_INFINITY);
  const res = await driverFor(b).act(typeEmail, undefined, undefined, {route: '/sign-in', stateId: '/sign-in#x'});
  assert.equal(res.foregroundLost, true);
  assert.deepEqual(b.calls.filter(c => c.startsWith('shell input')), [], 'nothing reached the device');
  const tap = await driverFor(new GateBroker(Number.POSITIVE_INFINITY)).act({kind: 'tap', actionId: 'a1', label: 'Pay', center: [10, 400]}, undefined, undefined, {route: '/x', stateId: 's'});
  assert.equal(tap.foregroundLost, true);
});

// ---------------------------------------------------------------------------------------------------------------------
// Defect 2 (P4): action geometry and merged semantics labels
// ---------------------------------------------------------------------------------------------------------------------

test('P4: on a 1080x2400 phone the default 720x1280 geometry hid on-screen controls; the real display keeps them', () => {
  const node = (id: number, label: string, rect: [number, number, number, number], textField = false) =>
    ({id, label: textField ? '' : label, hint: textField ? label : '', identifier: '', rect, textField, focused: false, button: !textField, enabled: true, obscured: false, tap: !textField});
  const snap = {route: '/shop/product/:productId', devicePixelRatio: 2.75, nodes: [
    node(1, 'Back', [0, 130, 150, 280]),
    node(2, 'Add to cart', [44, 1500, 1036, 1630]),
    node(3, 'Message', [44, 2150, 900, 2280], true),
  ]};
  const labels = (screen: {width: number; height: number}) => extractBridgeActions(snap, screen, /logout/i).actions.map(a => a.label || a.hint);
  assert.deepEqual(labels({width: 720, height: 1280}), ['Back'], 'the P4 failure: labels on screen, no control');
  assert.deepEqual(labels({width: 1080, height: 2400}), ['Back', 'Add to cart', 'Message']);
});

/** Same matching as the orchestrator's `captureUi` (orchestrator.ts): first label the pattern matches, group 1 as a number. */
const capture = (pattern: string, labels: string[]) => {
  const hit = labels.map(l => new RegExp(pattern).exec(l)).find(Boolean);
  return hit ? Number(String(hit[1]).replace(/[,\s]/g, '')) : null;
};

// Labels as a phone exposed them (P4 run 20261203T141413Z-91f0): Flutter merges sibling Texts into one node. D-43 removed
// the fixture scenarios these came from; the merged-label balance pattern is kept here as a synthetic input.
const WALLET = ['Balance\nरु 300', 'Top up', 'History', 'Send a gift', 'Back', 'Wallet'];
const BALANCE = '(?:^|\\n)रु (-?[\\d,]+)(?:\\n|$)';

test('P4 merged labels: a whole-line balance is captured from "Balance\\nरु 300"; pending and history lines never match', () => {
  assert.equal(capture(BALANCE, WALLET), 300);
  assert.equal(capture(BALANCE, ['Balance\nरु 1,250\nPending: रु 50']), 1250);
  assert.equal(capture(BALANCE, ['Pending: रु 50']), null);
  assert.equal(capture(BALANCE, ['Gift to Bikash\n+रु 8']), null);
  // The non-negative check sees the merged balance (an anchored pattern never matched: a vacuous pass).
  const nonNeg = {kind: 'nonNegative', id: 'balances-non-negative', pattern: BALANCE, route: '/me/wallet', captures: []} as unknown as Extract<ScenarioCheck, {kind: 'nonNegative'}>;
  const timeline = (labels: string[]) => ({bob: [{role: 'bob', kind: 'observe' as const, stepIndex: 1, route: '/me/wallet', labels, atMs: 1}]}) as any;
  assert.deepEqual(checkNonNegative(timeline(WALLET), nonNeg), []);
  assert.equal(checkNonNegative(timeline(['Balance\nरु -20']), nonNeg).length, 1, 'a negative merged balance is a finding');
});
