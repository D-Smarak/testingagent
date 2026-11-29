import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkConservation, checkDelivery, checkExactlyOnce, checkMonotonic, checkNonNegative, checkOfflineCatchUp, checkOrder, checkSingleWinner,
  evaluateScenarioChecks, type ScenarioTimelineEntry, type ScenarioTimelines,
} from '../../packages/contracts/src/index.ts';

/**
 * W10 X5.3 cross-device checks: for each check a clean timeline (no finding), a planted defect (exactly the expected
 * finding) and a decoy (looks like the defect but is specified behaviour: no finding).
 */

const TOK = 'TA-X5-m\\d+';
const send = (atMs: number, text: string): ScenarioTimelineEntry => ({role: 'a', atMs, kind: 'step', action: 'type', typed: text, ok: true});
const seen = (atMs: number, labels: string[], route = '/chat/userA', role = 'b'): ScenarioTimelineEntry => ({role, atMs, kind: 'observe', route, labels});
const tl = (a: ScenarioTimelineEntry[], b: ScenarioTimelineEntry[]): ScenarioTimelines => ({a, b});

const delivery = {kind: 'delivery' as const, id: 'd', sender: 'a', receiver: 'b', tokenPattern: TOK, route: '/chat/*', withinMs: 5000};
test('X5.3 delivery: clean, planted (never arrives / too late), decoy (preview on another route does not count)', () => {
  assert.deepEqual(checkDelivery(tl([send(100, 'TA-X5-m1 hi')], [seen(900, ['TA-X5-m1 hi'])]), delivery), []);
  const lost = checkDelivery(tl([send(100, 'TA-X5-m1 hi'), send(200, 'TA-X5-m2 yo')], [seen(900, ['TA-X5-m1 hi'])]), delivery);
  assert.equal(lost.length, 1);
  assert.match(lost[0].message, /never saw TA-X5-m2/);
  assert.equal(lost[0].signature, 'delivery:d:TA-X5-m2');
  const late = checkDelivery(tl([send(100, 'TA-X5-m1 hi')], [seen(9000, ['TA-X5-m1 hi'])]), delivery);
  assert.match(late[0].message, /8900 ms after/);
  // Decoy: the token in the chats-list preview is not the thread; delivery is judged on the thread route only.
  const preview = checkDelivery(tl([send(100, 'TA-X5-m1 hi')], [seen(500, ['Chat with a: TA-X5-m1 hi'], '/chats-list'), seen(1500, ['TA-X5-m1 hi'])]), delivery);
  assert.deepEqual(preview, []);
  // A token shown before it was sent (stale screen) does not count as delivery.
  assert.equal(checkDelivery(tl([send(1000, 'TA-X5-m1 hi')], [seen(500, ['TA-X5-m1 hi'])]), delivery).length, 1);
});

const order = {kind: 'order' as const, id: 'o', sender: 'a', receiver: 'b', tokenPattern: TOK, route: '/chat/*', newestFirst: false};
test('X5.3 order: clean, planted (thread out of order; arrival inversion), decoy (newest-first lists)', () => {
  const sent = [send(100, 'TA-X5-m1 a'), send(200, 'TA-X5-m2 b'), send(300, 'TA-X5-m3 c')];
  assert.deepEqual(checkOrder(tl(sent, [seen(1000, ['TA-X5-m1 a', 'TA-X5-m2 b', 'TA-X5-m3 c'])]), order), []);
  const swapped = checkOrder(tl(sent, [seen(1000, ['TA-X5-m1 a', 'TA-X5-m3 c', 'TA-X5-m2 b'])]), order);
  assert.equal(swapped.length, 1);
  assert.match(swapped[0].message, /out of send order/);
  const arrival = checkOrder(tl(sent, [seen(500, ['TA-X5-m2 b']), seen(900, ['TA-X5-m1 a', 'TA-X5-m2 b'])]), order);
  assert.ok(arrival.some(f => f.signature === 'order:o:arrival'), JSON.stringify(arrival));
  // Decoy: a feed that is specified newest-first.
  assert.deepEqual(checkOrder(tl(sent, [seen(1000, ['TA-X5-m3 c', 'TA-X5-m2 b', 'TA-X5-m1 a'])]), {...order, newestFirst: true}), []);
});

const once = {kind: 'exactlyOnce' as const, id: 'x', receiver: 'b', tokenPattern: TOK, route: '/chat/*'};
test('X5.3 exactly once: clean, planted (duplicate bubble), decoys (same token on two routes; seen again on a later screen)', () => {
  assert.deepEqual(checkExactlyOnce(tl([], [seen(1, ['TA-X5-m1 a', 'TA-X5-m2 b'])]), once), []);
  const dup = checkExactlyOnce(tl([], [seen(1, ['TA-X5-m1 a', 'TA-X5-m1 a', 'TA-X5-m2 b'])]), once);
  assert.equal(dup.length, 1);
  assert.match(dup[0].message, /sees TA-X5-m1 2 times/);
  assert.deepEqual(checkExactlyOnce(tl([], [seen(1, ['Chat with a: TA-X5-m1 a'], '/chats-list'), seen(2, ['TA-X5-m1 a'])]), once), []);
  assert.deepEqual(checkExactlyOnce(tl([], [seen(1, ['TA-X5-m1 a']), seen(2, ['TA-X5-m1 a'])]), once), [], 'the same bubble on consecutive screens is one message');
});

const mono = {kind: 'monotonic' as const, id: 'm', observer: 'a', rule: {id: 'dm', routePattern: '/chat*', orderedStates: ['sent', 'delivered', 'read'], severity: 'P1' as const, title: 'DM status never regresses'}};
test('X5.3 status never goes backwards (monotonicRules): clean, planted (read -> sent echo), decoy (separate visits)', () => {
  const view = (atMs: number, label: string, route = '/chat/userB') => seen(atMs, [label], route, 'a');
  assert.deepEqual(checkMonotonic({a: [view(1, 'm1 · sent'), view(2, 'm1 · delivered'), view(3, 'm1 · read')]}, mono), []);
  const regress = checkMonotonic({a: [view(1, 'm1 · delivered'), view(2, 'm1 · read'), view(3, 'm1 · sent')]}, mono);
  assert.equal(regress.length, 1);
  assert.match(regress[0].message, /regressed from "read".*back to "sent"/);
  // Decoy: leaving the chat resets continuity; a new message on a later visit may start at "sent".
  assert.deepEqual(checkMonotonic({a: [view(1, 'm1 · read'), view(2, 'Home', '/home'), view(3, 'm2 · sent')]}, mono), []);
});

const capture = (role: string, name: string, value: number, atMs = 1): ScenarioTimelineEntry => ({role, atMs, kind: 'capture', name, value});
test('X5.3 counters and balances conserved: clean, planted (double credit; lost follow), decoy (documented fee within tolerance)', () => {
  const gift = {kind: 'conservation' as const, id: 'g', terms: [{before: 'a0', after: 'a1', coefficient: 1}, {before: 'b0', after: 'b1', coefficient: 1}], expectedSum: 0, tolerance: 0};
  const t = (a1: number, b1: number) => ({a: [capture('a', 'a0', 100), capture('a', 'a1', a1)], b: [capture('b', 'b0', 50), capture('b', 'b1', b1)]});
  assert.deepEqual(checkConservation(t(90, 60), gift), []);
  const dbl = checkConservation(t(90, 70), gift);
  assert.equal(dbl.length, 1);
  assert.equal(dbl[0].severity, 'critical');
  assert.match(dbl[0].message, /Σ = 10, expected 0/);
  const follow = {kind: 'conservation' as const, id: 'f', terms: [{before: 'a0', after: 'a1', coefficient: 1}], expectedSum: 1, tolerance: 0};
  assert.equal(checkConservation({a: [capture('a', 'a0', 3), capture('a', 'a1', 3)]}, follow).length, 1);
  // Decoy: a documented 1-unit platform fee, declared as tolerance, is not a conservation failure.
  assert.deepEqual(checkConservation(t(90, 59), {...gift, tolerance: 1}), []);
  assert.match(checkConservation({a: [capture('a', 'a0', 3)]}, follow)[0].message, /cannot be judged/);
});

test('X5.3 non-negative stock and balances: clean, planted (negative on screen; negative capture), decoy (a minus sign in text that is not the number)', () => {
  const c = {kind: 'nonNegative' as const, id: 'n', pattern: 'Stock: (-?\\d+)', captures: [] as string[]};
  assert.deepEqual(checkNonNegative({a: [seen(1, ['Stock: 1'], '/shop', 'a'), seen(2, ['Stock: 0'], '/shop', 'a')]}, c), []);
  const neg = checkNonNegative({a: [seen(1, ['Stock: 0'], '/shop', 'a')], b: [seen(2, ['Stock: -1'], '/shop')]}, c);
  assert.equal(neg.length, 1);
  assert.deepEqual(neg[0].roles, ['b']);
  assert.equal(checkNonNegative({a: [capture('a', 'stock-after', -1)]}, {...c, captures: ['stock-after']}).length, 1);
  assert.deepEqual(checkNonNegative({a: [seen(1, ['Stock: 3 - limited offer'], '/shop', 'a')]}, c), []);
});

const off = {kind: 'offlineCatchUp' as const, id: 'oc', sender: 'a', receiver: 'b', tokenPattern: TOK, offlineAt: {role: 'b', step: 'away'}, onlineAt: {role: 'b', step: 'back'}, route: '/chat/*', withinMs: 5000};
const life = (atMs: number, step: string): ScenarioTimelineEntry => ({role: 'b', atMs, kind: 'lifecycle', stepId: step, ok: true});
test('X5.3 offline catch-up: clean, planted (one dropped; duplicated after return; out of order), decoy (arrives late but inside T)', () => {
  const sent = [send(150, 'TA-X5-m1 a'), send(200, 'TA-X5-m2 b'), send(250, 'TA-X5-m3 c')];
  const b = (labels: string[], at = 1200) => [life(100, 'away'), life(1000, 'back'), seen(at, labels)];
  assert.deepEqual(checkOfflineCatchUp(tl(sent, b(['TA-X5-m1 a', 'TA-X5-m2 b', 'TA-X5-m3 c'])), off), []);
  const dropped = checkOfflineCatchUp(tl(sent, b(['TA-X5-m1 a', 'TA-X5-m3 c'])), off);
  assert.deepEqual(dropped.map(f => f.signature), ['offlineCatchUp:oc:TA-X5-m2']);
  assert.ok(checkOfflineCatchUp(tl(sent, b(['TA-X5-m1 a', 'TA-X5-m2 b', 'TA-X5-m2 b', 'TA-X5-m3 c'])), off).some(f => f.signature.includes('dup:')));
  assert.ok(checkOfflineCatchUp(tl(sent, b(['TA-X5-m2 b', 'TA-X5-m1 a', 'TA-X5-m3 c'])), off).some(f => f.signature.endsWith(':order')));
  // Decoy: catching up 4.9 s after returning is within the declared 5 s.
  assert.deepEqual(checkOfflineCatchUp(tl(sent, b(['TA-X5-m1 a', 'TA-X5-m2 b', 'TA-X5-m3 c'], 5900)), off), []);
  // A message sent before going away is not part of the catch-up set.
  assert.deepEqual(checkOfflineCatchUp(tl([send(50, 'TA-X5-m0 z'), ...sent], b(['TA-X5-m1 a', 'TA-X5-m2 b', 'TA-X5-m3 c'])), off), []);
});

const race = {kind: 'singleWinner' as const, id: 'w', buyers: [{role: 'a', step: 'buy'}, {role: 'b', step: 'buy2'}], successText: 'Order confirmed', failureText: 'Sold out', withinMs: 5000};
test('X5.3 two buyers and one item: clean (one success, one refusal), planted (two successes; silent loser), decoy (refusal is not a bug)', () => {
  const buy = (role: string, step: string, outcome: string): ScenarioTimelineEntry[] => [{role, atMs: 100, kind: 'step', stepId: step, action: 'tap', ok: true}, seen(200, [outcome], '/shop', role)];
  assert.deepEqual(checkSingleWinner({a: buy('a', 'buy', 'Order confirmed'), b: buy('b', 'buy2', 'Sold out')}, race), []);
  const both = checkSingleWinner({a: buy('a', 'buy', 'Order confirmed'), b: buy('b', 'buy2', 'Order confirmed')}, race);
  assert.equal(both.length, 1);
  assert.equal(both[0].severity, 'critical');
  assert.match(both[0].message, /2 buyers saw "Order confirmed"/);
  const silent = checkSingleWinner({a: buy('a', 'buy', 'Order confirmed'), b: buy('b', 'buy2', 'Spinner')}, race);
  assert.deepEqual(silent.map(f => f.signature), ['singleWinner:w:silent:b']);
  assert.match(checkSingleWinner({a: buy('a', 'buy', 'Sold out'), b: buy('b', 'buy2', 'Sold out')}, race)[0].message, /No buyer/);
});

test('X5.3 evaluateScenarioChecks runs every declared check and reports pass/fail per check', () => {
  const t = tl([send(100, 'TA-X5-m1 hi')], [seen(900, ['TA-X5-m1 hi', 'TA-X5-m1 hi'])]);
  const r = evaluateScenarioChecks({checks: [delivery, once]}, t);
  assert.deepEqual(r.map(c => [c.checkId, c.passed]), [['d', true], ['x', false]]);
});
