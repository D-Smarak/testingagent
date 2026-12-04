import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {checkNonNegative, validateScenario, type ScenarioCheck} from '../../packages/contracts/src/index.ts';
import {checkAdbCommand, DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {AndroidExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver-android.ts';
import {extractBridgeActions} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {p0ParityVerdict, parityKey} from '../../scripts/x10/packets.ts';

/**
 * Fixes for the mac-lab device run of 2026-12-03 (W10 packets P0 and P4). Class 0 shapes copied from that evidence.
 *  - P0 `p0.parity` trace-diverged: the first `input tap` of run 1 was refused by the broker's focus gate right after
 *    launch, no email was typed, sign-in failed and the whole run took another path.
 *  - P4 `p4.fixture-run` not-3-of-3: the scenario driver never read the display (720x1280 default on a 1080x2400 phone),
 *    and two capture patterns assumed one semantics label per counter where Flutter merges sibling texts.
 */

const root = path.resolve(import.meta.dirname, '../..');
const PKG = 'internal.testingagent.pilot';

// ---------------------------------------------------------------------------------------------------------------------
// Defect 1 (P0): parity key and verdict
// ---------------------------------------------------------------------------------------------------------------------

type Step = {step: number; source: string; from: string; to: string; action: string; changed: boolean};
const boot = (changedEmail: boolean): Step[] => [
  {step: 1, source: 'bootstrap', from: '/sign-in', to: '/sign-in', action: 'type:Email', changed: changedEmail},
  {step: 2, source: 'bootstrap', from: '/sign-in', to: '/sign-in', action: 'type:Password', changed: !changedEmail},
  {step: 3, source: 'bootstrap', from: '/sign-in', to: '/sign-in', action: 'hide-keyboard', changed: true},
  {step: 4, source: 'bootstrap', from: '/sign-in', to: '/home', action: 'tap:Sign in', changed: true},
  {step: 5, source: 'rule', from: '/home', to: '/discover/tag/:tag', action: 'tap:#shop', changed: true},
];
const run = (trace: Step[], bootstrapSucceeded = true) => ({trace, bootstrapSucceeded, tapRoutes: ['/discover/tag/:tag', '/home']});

test('P0 parity: the key compares source, routes and action, not the timing-dependent changed flag', () => {
  assert.equal(parityKey(boot(true)[0]), 'bootstrap|/sign-in|type:Email|/sign-in');
  // Same actions and routes; only the keyboard-timing `changed` flags differ: identical.
  assert.deepEqual(p0ParityVerdict([run(boot(false)), run(boot(true))]), {status: 'PASS', reason: 'identical', detail: '5 steps, 2 routes'});
});

test('P0 parity still fails on a different action or a different route (S1 is not weakened)', () => {
  const otherAction = boot(true).map(s => s.step === 5 ? {...s, action: 'tap:#food'} : s);
  const v1 = p0ParityVerdict([run(boot(true)), run(otherAction)]);
  assert.equal(v1.status, 'FAIL');
  assert.equal(v1.reason, 'trace-diverged');
  assert.match(v1.detail!, /step 5: "rule\|\/home\|tap:#shop\|\/discover\/tag\/:tag" vs "rule\|\/home\|tap:#food\|/);
  const otherRoute = boot(true).map(s => s.step === 5 ? {...s, to: '/shop'} : s);
  assert.equal(p0ParityVerdict([run(boot(true)), run(otherRoute)]).reason, 'trace-diverged');
  const shorter = boot(true).slice(0, 4);
  assert.match(p0ParityVerdict([run(boot(true)), run(shorter)]).detail!, /step 5: .* vs "∅" \(5 \/ 4 steps\)/);
});

test('P0 parity names a failed sign-in bootstrap instead of comparing an unexplored run', () => {
  // The 2026-12-03 shape: run 1 never left /sign-in.
  const stuck = boot(false).map(s => ({...s, to: '/sign-in'}));
  const v = p0ParityVerdict([run(stuck, false), run(boot(true))]);
  assert.equal(v.status, 'FAIL');
  assert.equal(v.reason, 'bootstrap-diverged');
  assert.match(v.detail!, /run-1/);
  assert.equal(p0ParityVerdict([run(stuck, false), run(stuck, false)]).reason, 'bootstrap-failed', 'two failed sign-ins are not parity');
});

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

const scenario = (id: string) => {
  const v = validateScenario(JSON.parse(fs.readFileSync(path.join(root, `fixtures/ta-bench-mobile/scenarios/${id}.json`), 'utf8')));
  assert.ok(v.ok, id);
  return v.scenario;
};
/** Same matching as the orchestrator's `captureUi` (orchestrator.ts): first label the pattern matches, group 1 as a number. */
const capture = (pattern: string, labels: string[]) => {
  const hit = labels.map(l => new RegExp(pattern).exec(l)).find(Boolean);
  return hit ? Number(String(hit[1]).replace(/[,\s]/g, '')) : null;
};
const capturePatterns = (id: string) => Object.values(scenario(id).steps).flat().flatMap((s: any) => s.kind === 'captureUi' ? [{name: s.name as string, pattern: s.pattern as string}] : []);

// Labels as the phone exposed them (P4 run 20261203T141413Z-91f0): Flutter merges sibling Texts into one node.
const PROFILE = ['AG', 'Asha Gurung', 'Pokhara', 'Tea, trails and photos.', '1 following\n5 posts', '3 followers', 'Back', 'Asha Gurung'];
const WALLET = ['Balance\nरु 300', 'Top up', 'History', 'Send a gift', 'Back', 'Wallet'];

test('P4 tbm-follow-counts: following and followers are captured from the merged profile labels, one line each', () => {
  const ps = capturePatterns('tbm-follow-counts');
  assert.ok(ps.length >= 6);
  for (const p of ps) assert.equal(capture(p.pattern, PROFILE), p.name.includes('following') ? 1 : 3, p.name);
  // Still whole-line: the number must be the entire line, so "5 posts" or a bio mentioning followers never matches.
  const following = ps.find(p => p.name.includes('following'))!.pattern;
  assert.equal(capture(following, ['1 following and 5 posts']), null);
  assert.equal(capture(following, ['Follow to see their posts.']), null);
  assert.equal(capture(following, ['12 following']), 12, 'a label of its own still matches');
});

test('P4 tbm-gift-wallet: the balance is captured from "Balance\\nरु 300"; pending and history lines never match', () => {
  const s = scenario('tbm-gift-wallet');
  const ps = capturePatterns('tbm-gift-wallet');
  assert.equal(ps.length, 4);
  for (const p of ps) assert.equal(capture(p.pattern, WALLET), 300, p.name);
  const pat = ps[0].pattern;
  assert.equal(capture(pat, ['Balance\nरु 1,250\nPending: रु 50']), 1250);
  assert.equal(capture(pat, ['Pending: रु 50']), null);
  assert.equal(capture(pat, ['Gift to Bikash\n+रु 8']), null);
  // The non-negative check now sees the merged balance (before, its anchored pattern never matched: a vacuous pass).
  const nonNeg = s.checks.find(c => c.kind === 'nonNegative') as Extract<ScenarioCheck, {kind: 'nonNegative'}>;
  const timeline = (labels: string[]) => ({bob: [{role: 'bob', kind: 'observe' as const, stepIndex: 1, route: '/me/wallet', labels, atMs: 1}]}) as any;
  assert.deepEqual(checkNonNegative(timeline(WALLET), {...nonNeg, captures: []}), []);
  assert.equal(checkNonNegative(timeline(['Balance\nरु -20']), {...nonNeg, captures: []}).length, 1, 'a negative merged balance is a finding');
});
