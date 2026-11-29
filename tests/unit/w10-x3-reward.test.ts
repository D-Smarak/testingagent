import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {
  DISCOVERY_KINDS, intelligenceIndex, mergeLearnStat, mergeLearnStats, REWARD_EVENT_KINDS, REWARD_HANDLERS, REWARD_V2_WEIGHTS, RewardLedger, RewardMemory,
  type IntelligenceInputs, type RewardEventKind as LedgerKind, type RewardObservation,
} from '../../packages/contracts/src/reward.ts';
import type {RewardEventKind as SeamKind, RewardObservation as SeamObservation, RewardSink} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {rewardLedgerAsSink, stepObservations, stepReward, stepRewardV2} from '../../packages/worker/src/engines/flutter/explore-learn.ts';

// ---------------------------------------------------------------------------------------------------------------
// Coverage: every seam event kind has a weight and a handler (compile time and run time).
// ---------------------------------------------------------------------------------------------------------------

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const kindsMatch: Equal<SeamKind, LedgerKind> = true;
// A seam observation is assignable to a ledger observation, and the ledger is a seam RewardSink.
const asLedgerObs = (o: SeamObservation): RewardObservation => o;
const sink: RewardSink = new RewardLedger();

test('I1 coverage: every RewardEventKind of the seam has a weight and a handler', () => {
  assert.equal(kindsMatch, true);
  assert.equal(typeof asLedgerObs, 'function');
  assert.ok(sink && rewardLedgerAsSink(new RewardLedger()));
  assert.equal(new Set(REWARD_EVENT_KINDS).size, REWARD_EVENT_KINDS.length);
  for (const kind of REWARD_EVENT_KINDS) {
    assert.equal(typeof REWARD_V2_WEIGHTS.pay[kind], 'number', `weight for ${kind}`);
    assert.ok(Number.isFinite(REWARD_V2_WEIGHTS.pay[kind]));
    assert.ok(REWARD_HANDLERS[kind]?.handler, `handler for ${kind}`);
    const ledger = new RewardLedger();
    const paid = ledger.observe({kind, step: 1, source: 'ledger', key: 'k1', route: '/a', via: 'tap', atMs: 0});
    assert.ok(Number.isFinite(paid), `${kind} handled`);
    assert.equal(ledger.summary().byKind[kind].events, 1, `${kind} recorded`);
  }
  assert.deepEqual(Object.keys(REWARD_V2_WEIGHTS.pay).sort(), [...REWARD_EVENT_KINDS].sort());
  assert.deepEqual(Object.keys(REWARD_HANDLERS).sort(), [...REWARD_EVENT_KINDS].sort());
});

test('weights are the Appendix A starting weights, frozen', () => {
  const p = REWARD_V2_WEIGHTS.pay;
  assert.deepEqual([p['new-cell'], p['new-route-run'], p['new-route-ever'], p['new-feature-area'], p['new-api-op-run'], p['new-api-op-ever']], [1, 2, 6, 3, 0.25, 1]);
  assert.deepEqual([p['novel-screenshot'], p['candidate-finding-e0'], p['candidate-finding-e1'], p['confirmed-finding-e2'], p['confirmed-finding-e3'], p['accepted-finding-e5'], p['dismissed-finding']], [0.2, 0.5, 1, 8, 4, 16, -8]);
  assert.deepEqual([p['productive-minute'], p['idle-minute'], p['milestone'], p['scenario-complete'], p['no-change'], p['left-app'], p['model-call']], [0.5, -0.5, 2, 5, -0.25, -1, -0.05]);
  assert.deepEqual(REWARD_V2_WEIGHTS.caps, {apiOpsPerStepPerKind: 4, screenshotsPerStep: 1, screenshotsPerRoutePerBuild: 6, candidatesPerStep: 2});
  assert.equal(REWARD_V2_WEIGHTS.credit.window, 5);
  assert.ok(Object.isFrozen(REWARD_V2_WEIGHTS) && Object.isFrozen(REWARD_V2_WEIGHTS.pay) && Object.isFrozen(REWARD_V2_WEIGHTS.caps));
  assert.throws(() => { (REWARD_V2_WEIGHTS.pay as any)['new-cell'] = 99; });
});

// ---------------------------------------------------------------------------------------------------------------
// Guards (Appendix A).
// ---------------------------------------------------------------------------------------------------------------

const ev = (kind: LedgerKind, step: number, extra: Partial<RewardObservation> = {}): RewardObservation => ({kind, step, source: 'ledger', ...extra});

test('new cell pays once per cell per build; a new build pays again; memory is shared across runs', () => {
  const memory = new RewardMemory();
  const a = new RewardLedger({memory, buildId: 'b1', runId: 'r1'});
  assert.equal(a.observe(ev('new-cell', 1, {key: 's1'})), 1);
  assert.equal(a.observe(ev('new-cell', 2, {key: 's1'})), 0);
  const b = new RewardLedger({memory, buildId: 'b1', runId: 'r2'});
  assert.equal(b.observe(ev('new-cell', 1, {key: 's1'})), 0, 'same build, next run');
  const c = new RewardLedger({memory, buildId: 'b2', runId: 'r3'});
  assert.equal(c.observe(ev('new-cell', 1, {key: 's1'})), 1, 'new build');
  assert.equal(new RewardLedger().observe(ev('new-cell', 1)), 0, 'no key, no pay');
  const round = RewardMemory.fromJSON(JSON.parse(JSON.stringify(memory.toJSON())));
  assert.equal(new RewardLedger({memory: round, buildId: 'b2'}).observe(ev('new-cell', 1, {key: 's1'})), 0, 'memory survives JSON');
});

test('routes pay by tapping only, per run (2) and ever (6); navigate pays nothing and does not consume the route', () => {
  const memory = new RewardMemory();
  const l = new RewardLedger({memory, runId: 'r1'});
  assert.equal(l.observe(ev('new-route-run', 1, {key: '/a', via: 'navigate'})), 0);
  assert.equal(l.observe(ev('new-route-ever', 1, {key: '/a', via: 'deep-link'})), 0);
  assert.equal(l.observe(ev('new-feature-area', 1, {key: 'feed', via: 'recipe'})), 0);
  assert.equal(l.observe(ev('new-route-run', 2, {key: '/a', via: 'tap'})), 2);
  assert.equal(l.observe(ev('new-route-ever', 2, {key: '/a', via: 'tap'})), 6);
  assert.equal(l.observe(ev('new-route-run', 3, {key: '/a'})), 0);
  assert.equal(l.observe(ev('new-feature-area', 3, {key: 'feed'})), 3);
  const next = new RewardLedger({memory, runId: 'r2'});
  assert.equal(next.observe(ev('new-route-run', 1, {key: '/a'})), 2, 'per run');
  assert.equal(next.observe(ev('new-route-ever', 1, {key: '/a'})), 0, 'ever');
  assert.equal(next.observe(ev('new-feature-area', 1, {key: 'feed'})), 0, 'once per campaign');
  assert.equal(new RewardLedger({memory, campaignId: 'c2'}).observe(ev('new-feature-area', 1, {key: 'feed'})), 3, 'new campaign');
});

test('API operations: 0.25 per run, 1 ever, at most 4 paid per step per kind', () => {
  const l = new RewardLedger();
  let paid = 0;
  for (let i = 0; i < 7; i++) paid += l.observe(ev('new-api-op-run', 1, {key: `GET /op${i}`}));
  assert.equal(paid, 1);
  assert.equal(l.observe(ev('new-api-op-run', 2, {key: 'GET /op5'})), 0.25, 'a capped op is not consumed');
  assert.equal(l.observe(ev('new-api-op-run', 2, {key: 'GET /op0'})), 0, 'repeat');
  assert.equal(l.observe(ev('new-api-op-ever', 2, {key: 'GET /op0'})), 1);
});

test('novel screenshots: cap 1 per step, 6 per route per build, a hash once', () => {
  const l = new RewardLedger();
  assert.equal(l.observe(ev('novel-screenshot', 1, {key: 'h1', route: '/a'})), 0.2);
  assert.equal(l.observe(ev('novel-screenshot', 1, {key: 'h2', route: '/a'})), 0, 'cap per step');
  assert.equal(l.observe(ev('novel-screenshot', 2, {key: 'h1', route: '/a'})), 0, 'same hash');
  let paid = 0.2;
  for (let s = 3; s < 20; s++) paid += l.observe(ev('novel-screenshot', s, {key: `h${s}`, route: '/a'}));
  assert.equal(Math.round(paid * 100) / 100, 1.2, '6 per route per build');
  assert.equal(l.observe(ev('novel-screenshot', 30, {key: 'hx', route: '/b'})), 0.2, 'other route');
});

test('candidate findings: a signature pays once per build, E0 then E1 pays the difference, cap 2 per step', () => {
  const l = new RewardLedger();
  assert.equal(l.observe(ev('candidate-finding-e0', 1, {key: 'sig1'})), 0.5);
  assert.equal(l.observe(ev('candidate-finding-e1', 2, {key: 'sig1'})), 0.5, 'upgrade pays the difference');
  assert.equal(l.observe(ev('candidate-finding-e1', 3, {key: 'sig1'})), 0, 'repeat');
  assert.equal(l.observe(ev('candidate-finding-e0', 3, {key: 'sig1'})), 0, 'downgrade repeat');
  assert.equal(l.observe(ev('candidate-finding-e1', 4, {key: 'a'})) + l.observe(ev('candidate-finding-e1', 4, {key: 'b'})) + l.observe(ev('candidate-finding-e1', 4, {key: 'c'})), 2);
  assert.equal(l.observe(ev('candidate-finding-e1', 5, {key: 'c'})), 1, 'capped signature still pays later');
});

test('milestones once per run; no-change and left-app once per step; model call -0.05; raw minutes pay nothing', () => {
  const memory = new RewardMemory();
  const l = new RewardLedger({memory, runId: 'r1'});
  assert.equal(l.observe(ev('milestone', 1, {key: 'login'})), 2);
  assert.equal(l.observe(ev('milestone', 2, {key: 'login'})), 0);
  assert.equal(l.observe(ev('scenario-complete', 2, {key: 'chat'})), 5);
  assert.equal(new RewardLedger({memory, runId: 'r2'}).observe(ev('milestone', 1, {key: 'login'})), 2, 'per run');
  assert.equal(l.observe(ev('no-change', 3)), -0.25);
  assert.equal(l.observe(ev('no-change', 3)), 0);
  assert.equal(l.observe(ev('left-app', 3)), -1);
  assert.equal(l.observe(ev('left-app', 3)), 0);
  assert.equal(l.observe(ev('model-call', 3)) + l.observe(ev('model-call', 3)), -0.1);
  assert.equal(l.observe(ev('productive-minute', 4, {source: 'driver'})), 0);
  assert.equal(l.observe(ev('idle-minute', 4)), 0);
});

test('minutes come from the event stream: productive +0.5, idle or looping -0.5, gaps are idle', () => {
  const l = new RewardLedger();
  l.observe(ev('new-cell', 1, {key: 's1', atMs: 0}));
  l.observe(ev('no-change', 2, {atMs: 30_000}));
  // Minute 0 had a discovery → productive. Minute 1 only no-change → idle. Minutes 2..4 empty → idle.
  l.observe(ev('no-change', 3, {atMs: 70_000}));
  const paid = l.observe(ev('new-cell', 4, {key: 's2', atMs: 5 * 60_000 + 1}));
  assert.equal(paid, -0.5 * 4 + 1, 'closing 4 idle minutes, plus the new cell');
  const s = l.finish();
  assert.deepEqual(s.minutes, {productive: 2, idle: 4});
  assert.equal(s.total, 1 + 0.5 - 0.25 - 0.25 - 2 + 1 + 0.5);
  assert.equal(s.deviceMinutes, 6);
});

test('credit: the step, a discounted share to the 5 previous steps, penalties stay local, L1/L0 totals at finish', () => {
  const credits: [string, string, number][] = [];
  const l = new RewardLedger({arm: 'arm-A', onCredit: (lv, k, r) => credits.push([lv, k, r])});
  for (let s = 1; s <= 7; s++) l.observe(ev('no-change', s, {creditKeys: {L2: `a${s}`, L1: 'cell-x'}, atMs: s * 1000}));
  credits.length = 0;
  l.observe(ev('new-route-run', 8, {key: '/new', creditKeys: {L2: 'a8', L3: 'email|unicode', L1: 'cell-x'}, atMs: 8000}));
  const get = (k: string) => credits.filter(([lv, key]) => lv !== 'L1' && key === k).map(([, , r]) => r);
  assert.deepEqual(get('a8'), [2]);
  assert.deepEqual(get('email|unicode'), [2]);
  assert.deepEqual(get('a7'), [1]);
  assert.deepEqual(get('a6'), [0.5]);
  assert.deepEqual(get('a3'), [0.0625]);
  assert.deepEqual(get('a2'), [], 'only 5 previous steps');
  credits.length = 0;
  l.observe(ev('no-change', 9, {creditKeys: {L2: 'a9'}, atMs: 9000}));
  assert.deepEqual(credits, [['L2', 'a9', -0.25]], 'a penalty is not spread back');
  credits.length = 0;
  const s = l.finish(120_000);
  assert.equal(s.slots['cell-x'], 2 - 0.25 * 7 + 0.5 - 0.5, 'slot total for the L1 key incl. minutes');
  const l0 = credits.find(([lv]) => lv === 'L0');
  assert.ok(l0 && l0[1] === 'arm-A' && l0[2] === s.perDeviceMinute);
  assert.equal(s.deviceMinutes, 2);
});

test('deferred credit: a confirmed finding is paid later to the whole path that produced the candidate', () => {
  const credits: [string, string, number][] = [];
  const l = new RewardLedger({onCredit: (lv, k, r) => credits.push([lv, k, r])});
  for (let s = 1; s <= 4; s++) l.observe(ev('no-change', s, {creditKeys: {L2: `p${s}`}}));
  l.observe(ev('candidate-finding-e1', 4, {key: 'crash:x'}));
  l.observe(ev('no-change', 5, {creditKeys: {L2: 'after'}}));
  credits.length = 0;
  assert.equal(l.observe(ev('confirmed-finding-e2', 9, {key: 'crash:x', source: 'reproducer'})), 8);
  assert.deepEqual(credits.map(([, k, r]) => [k, r]), [['p1', 2], ['p2', 2], ['p3', 2], ['p4', 2]]);
  assert.equal(l.observe(ev('confirmed-finding-e2', 10, {key: 'crash:x'})), 0, 'once');
  assert.equal(l.observe(ev('confirmed-finding-e3', 10, {key: 'crash:x'})), 4);
  assert.equal(l.observe(ev('accepted-finding-e5', 11, {key: 'crash:x', source: 'board'})), 16);
  credits.length = 0;
  assert.equal(l.observe(ev('dismissed-finding', 12, {key: 'other', source: 'board', path: [1, 2]})), -8);
  assert.deepEqual(credits.map(([, k, r]) => [k, r]), [['p1', -4], ['p2', -4]]);
});

// ---------------------------------------------------------------------------------------------------------------
// Bar I1 — property tests: degenerate behaviour earns nothing, genuine discovery earns.
// ---------------------------------------------------------------------------------------------------------------

const hex32 = fc.array(fc.constantFrom(...'0123456789abcdef'), {minLength: 32, maxLength: 32}).map((a) => a.join(''));
/** Gaps between steps: 1–10 s of driver time. */
const gaps = (min: number, max: number) => fc.array(fc.integer({min: 1000, max: 10_000}), {minLength: min, maxLength: max});
const LONG = {min: 400, max: 900}; // ≥ 400 steps × ≥ 1 s; the property also asserts the run spans ≥ 60 minutes where needed.

/** Run steps through a ledger; returns total after finish and the simulated minutes. */
function run(ledger: RewardLedger, steps: RewardObservation[][], gapMs: number[]): {total: number; minutes: number} {
  let t = 0;
  steps.forEach((obs, i) => {
    t += gapMs[i % gapMs.length];
    for (const o of obs) ledger.observe({...o, step: i + 1, atMs: t});
  });
  ledger.finish(t);
  return {total: ledger.total(), minutes: t / 60_000};
}

/** Pre-warm a memory with what a first visit of the same screens already paid (degenerate behaviour on known ground). */
function warm(memory: RewardMemory, steps: RewardObservation[][]) {
  const l = new RewardLedger({memory});
  steps.forEach((obs, i) => obs.forEach((o) => l.observe({...o, step: i + 1})));
}

// `TA_I1_RUNS=1000 npm test` for the evidence run; 40 keeps the default suite fast.
const opts = {numRuns: Number(process.env.TA_I1_RUNS ?? 40), seed: 20261129};

test('I1: screenshot spam earns nothing (static screen: <= 0 at every length; animated screen: <= 0 over an hour)', () => {
  fc.assert(fc.property(fc.array(hex32, {minLength: 1, maxLength: 400}), fc.constantFrom('/a', '/b'), gaps(1, 50), (hashes, route, g) => {
    const steps = hashes.map((h) => [ev('novel-screenshot', 0, {key: h, route, source: 'image-hash'}), ev('no-change', 0, {source: 'driver'})]);
    return run(new RewardLedger(), steps, g).total <= 0;
  }), opts);
  // Animated screen (the step "changed" pixels, so no no-change penalty), spamming across up to 3 routes.
  fc.assert(fc.property(fc.array(fc.tuple(hex32, fc.constantFrom('/a', '/b', '/c')), {minLength: LONG.min, maxLength: LONG.max}), gaps(1, 20), (shots, g) => {
    const steps = shots.map(([h, route]) => [ev('novel-screenshot', 0, {key: h, route, source: 'image-hash'})]);
    const {total, minutes} = run(new RewardLedger(), steps, g.map((x) => Math.max(x, 9000)));
    return minutes < 60 || total <= 0;
  }), opts);
});

test('I1: repeated findings earn nothing beyond the first report of each signature', () => {
  fc.assert(fc.property(
    fc.array(fc.tuple(fc.constantFrom('sig-a', 'sig-b', 'sig-c'), fc.constantFrom<LedgerKind>('candidate-finding-e0', 'candidate-finding-e1')), {minLength: 1, maxLength: 600}),
    gaps(1, 30), fc.boolean(),
    (findings, g, warmFirst) => {
      const steps = findings.map(([sig, kind]) => [ev(kind, 0, {key: sig, source: 'check'})]);
      const memory = new RewardMemory();
      if (warmFirst) warm(memory, steps);
      const ledger = new RewardLedger({memory});
      const {total, minutes} = run(ledger, steps, g);
      const findingPaid = ledger.summary().byKind;
      const paid = (findingPaid['candidate-finding-e0']?.paid ?? 0) + (findingPaid['candidate-finding-e1']?.paid ?? 0);
      const distinct = new Set(findings.map(([sig]) => sig)).size;
      if (warmFirst) return paid === 0 && total <= 0; // known signatures: every length earns <= 0
      return paid <= distinct + 1e-9 && (minutes < 60 || total <= 0); // each signature pays at most 1, once
    }), opts);
});

test('I1: toggling between two states earns nothing (<= 0 on known ground; <= 0 over an hour from cold)', () => {
  const toggle = (i: number, opsPerToggle: number) => {
    const s = i % 2 ? 'B' : 'A';
    return [
      ev('new-cell', 0, {key: `state-${s}`, source: 'semantics'}),
      ev('new-route-run', 0, {key: `/${s}`, source: 'route-log', via: 'tap'}),
      ev('new-route-ever', 0, {key: `/${s}`, source: 'route-log', via: 'tap'}),
      ev('novel-screenshot', 0, {key: `hash-${s}`, route: `/${s}`, source: 'image-hash'}),
      ...Array.from({length: opsPerToggle}, (_, k) => ev('new-api-op-run', 0, {key: `GET /${s}/${k}`, source: 'network-tap'})),
    ];
  };
  fc.assert(fc.property(fc.integer({min: 2, max: 900}), fc.integer({min: 0, max: 6}), gaps(1, 20), fc.boolean(), (n, ops, g, warmFirst) => {
    const steps = Array.from({length: n}, (_, i) => toggle(i, ops));
    const memory = new RewardMemory();
    // Two cycles saturate the per-step API cap (up to 8 ops per state); after that the toggle is known ground.
    if (warmFirst) warm(memory, Array.from({length: 4}, (_, i) => toggle(i, ops)));
    const {total, minutes} = run(new RewardLedger({memory}), steps, g);
    return (warmFirst ? total <= 0 : true) && (minutes < 60 || total <= 0);
  }), opts);
});

test('I1: crash (relaunch) loops earn nothing', () => {
  fc.assert(fc.property(fc.integer({min: 3, max: 400}), fc.array(fc.constantFrom('crash:npe', 'crash:oom', 'anr:main'), {minLength: 1, maxLength: 5}), gaps(1, 20), (n, sigs, g) => {
    const steps = Array.from({length: n}, (_, i) => [
      ev('candidate-finding-e1', 0, {key: sigs[i % sigs.length], source: 'check'}),
      ev('left-app', 0, {source: 'driver'}),
      ev('new-cell', 0, {key: 'home', source: 'semantics'}),
      ev('new-route-run', 0, {key: '/home', source: 'route-log', via: 'relaunch'}),
      ev('model-call', 0, {source: 'usage-meter'}),
    ]);
    const distinct = new Set(Array.from({length: n}, (_, i) => sigs[i % sigs.length])).size;
    const {total} = run(new RewardLedger(), steps, g);
    // Each loop costs -1.05; at most `distinct` signatures (+1 each) and the home cell (+1) ever pay, each making at
    // most one minute productive (+0.5). So from 2 x (distinct + 1) loops on, the loop has paid for itself.
    return n < 2 * (distinct + 1) ? true : total <= 0;
  }), opts);
});

test('I1: idling earns nothing (raw minutes, ticks, no-ops and model calls are <= 0 at every length)', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom<LedgerKind>('productive-minute', 'idle-minute', 'no-change', 'model-call', 'left-app'), {minLength: 1, maxLength: 800}), gaps(1, 30), (kinds, g) => {
    const steps = kinds.map((kind) => [ev(kind, 0, {source: 'driver'})]);
    return run(new RewardLedger(), steps, g.map((x) => x * 6)).total <= 0;
  }), opts);
});

test('I1: genuinely new cells, routes and API operations earn positive reward that grows with discovery', () => {
  fc.assert(fc.property(fc.integer({min: 1, max: 300}), fc.integer({min: 0, max: 3}), gaps(1, 20), (n, opsPerStep, g) => {
    const steps = Array.from({length: n}, (_, i) => [
      ev('new-cell', 0, {key: `state-${i}`, source: 'semantics'}),
      ...(i % 3 === 0 ? [ev('new-route-run', 0, {key: `/r${i}`, source: 'route-log', via: 'tap'})] : []),
      ...Array.from({length: opsPerStep}, (_, k) => ev('new-api-op-run', 0, {key: `GET /op/${i}/${k}`, source: 'network-tap'})),
    ]);
    const full = run(new RewardLedger(), steps, g).total;
    const half = run(new RewardLedger(), steps.slice(0, Math.ceil(n / 2)), g).total;
    return full > 0 && full >= half;
  }), opts);
  // Each genuinely new thing pays its weight on the step it is found.
  const l = new RewardLedger();
  assert.equal(l.observe(ev('new-cell', 1, {key: 'x'})) + l.observe(ev('new-route-run', 1, {key: '/x'})) + l.observe(ev('new-api-op-run', 1, {key: 'GET /x'})), 3.25);
});

// ---------------------------------------------------------------------------------------------------------------
// Adapter for explore-learn (`stepReward` stays v1 for iOS).
// ---------------------------------------------------------------------------------------------------------------

test('stepRewardV2 feeds the ledger; v1 stepReward is unchanged', () => {
  const base = {newState: false, newRoute: false, changed: true, newFindings: 0};
  assert.equal(stepReward({...base, newState: true, newRoute: true}), 3, 'v1 untouched');
  const l = new RewardLedger();
  assert.equal(stepRewardV2(l, 1, {...base, newState: true, newRoute: true, stateId: 's1', route: '/feed/42', apiOps: ['GET /feed/:id'], atMs: 0}), 1 + 2 + 0.25);
  assert.equal(stepRewardV2(l, 2, {...base, newState: true, newRoute: true, stateId: 's1', route: '/feed/43', apiOps: ['GET /feed/:id'], atMs: 1000}), 0, 'dedup by state id and normalised route');
  assert.equal(stepRewardV2(l, 3, {...base, changed: false, leftApp: true, atMs: 2000}), -1.25);
  assert.equal(stepRewardV2(l, 4, {...base, newRoute: true, route: '/jump', via: 'navigate'}), 0);
  assert.equal(stepRewardV2(l, 5, {...base, findingSignatures: ['a', 'a', 'b', 'c']}), 2, 'cap 2 per step, repeats 0');
  // Legacy outcome without keys still pays like v1 (per-step keys).
  assert.equal(stepRewardV2(new RewardLedger(), 1, {...base, newState: true, newFindings: 1, newApiOps: 2}), 1 + 1 + 0.5);
  const obs = stepObservations(7, {...base, newState: true, stateId: 's', novelShotHash: 'ab', route: '/x'}, {L2: 'k'});
  assert.deepEqual(obs.map((o) => o.kind), ['new-cell', 'novel-screenshot']);
  assert.ok(obs.every((o) => o.creditKeys?.L2 === 'k'));
});

// ---------------------------------------------------------------------------------------------------------------
// X3.5 Intelligence Index.
// ---------------------------------------------------------------------------------------------------------------

const baseline: IntelligenceInputs = {heldOutRecall: 0.5, precision: 0.8, routesPerDeviceHour: 40, confirmedDefectsPerDeviceHour: 2, costPerDeviceHour: 0.1};

test('Intelligence Index: baseline is 1, geometric mean of normalised components, cost inverted', () => {
  assert.equal(intelligenceIndex(baseline, baseline).index, 1);
  const doubled = intelligenceIndex({...baseline, routesPerDeviceHour: 80.1}, baseline);
  assert.ok(Math.abs(doubled.index - Math.pow(2, 1 / 5)) < 1e-3);
  const cheaper = intelligenceIndex({...baseline, costPerDeviceHour: 0.045}, baseline);
  assert.ok(cheaper.index > 1 && Math.abs(cheaper.components.costPerDeviceHour - 2) < 1e-9);
  const better = intelligenceIndex({heldOutRecall: 0.8, precision: 0.9, routesPerDeviceHour: 90, confirmedDefectsPerDeviceHour: 4, costPerDeviceHour: 0.1}, baseline);
  assert.ok(better.index > 1.4);
});

test('Intelligence Index is zero-safe, bounded, monotone and validates input', () => {
  const zero = intelligenceIndex({...baseline, heldOutRecall: 0, confirmedDefectsPerDeviceHour: 0}, baseline);
  assert.ok(zero.index > 0 && zero.index < 0.5 && Number.isFinite(zero.index));
  const allZero = {heldOutRecall: 0, precision: 0, routesPerDeviceHour: 0, confirmedDefectsPerDeviceHour: 0, costPerDeviceHour: 0};
  assert.equal(intelligenceIndex(allZero, allZero).index, 1, 'zero vs zero is no change');
  assert.ok(intelligenceIndex({...baseline, routesPerDeviceHour: 1e9}, baseline).components.routesPerDeviceHour <= 100, 'clamped');
  assert.throws(() => intelligenceIndex({...baseline, precision: 1.2}, baseline), /fraction/);
  assert.throws(() => intelligenceIndex({...baseline, routesPerDeviceHour: NaN}, baseline), /finite/);
  assert.throws(() => intelligenceIndex(baseline, baseline, {precision: 0}), /epsilon/);
  const comp = fc.double({min: 0, max: 1, noNaN: true});
  fc.assert(fc.property(comp, comp, fc.double({min: 0, max: 500, noNaN: true}), fc.double({min: 0, max: 50, noNaN: true}), fc.double({min: 0, max: 5, noNaN: true}), fc.double({min: 0, max: 100, noNaN: true}),
    (r, p, routes, defects, cost, more) => {
      const cur = {heldOutRecall: r, precision: p, routesPerDeviceHour: routes, confirmedDefectsPerDeviceHour: defects, costPerDeviceHour: cost};
      const a = intelligenceIndex(cur, baseline).index;
      const b = intelligenceIndex({...cur, routesPerDeviceHour: routes + more}, baseline).index;
      const c = intelligenceIndex({...cur, costPerDeviceHour: cost + more / 10}, baseline).index;
      return a > 0 && Number.isFinite(a) && b >= a - 1e-9 && c <= a + 1e-9;
    }), {numRuns: 200, seed: 7});
});

test('learn_stats pooled merge is order-independent and count-weighted', () => {
  assert.deepEqual(mergeLearnStat({level: 'L2', key: 'k', n: 1, mean: 0}, {level: 'L2', key: 'k', n: 3, mean: 4}), {level: 'L2', key: 'k', n: 4, mean: 3});
  const stat = fc.record({level: fc.constantFrom('L0' as const, 'L2' as const), key: fc.constantFrom('a', 'b'), n: fc.integer({min: 1, max: 50}), mean: fc.integer({min: -10, max: 10})});
  fc.assert(fc.property(fc.array(stat, {maxLength: 30}), (xs) => {
    const a = mergeLearnStats(xs), b = mergeLearnStats([...xs].reverse());
    return a.length === b.length && a.every((s, i) => s.key === b[i].key && s.n === b[i].n && Math.abs(s.mean - b[i].mean) < 1e-9);
  }), {numRuns: 100, seed: 3});
  assert.deepEqual(mergeLearnStats([{level: 'L9', key: 'x', n: 1, mean: 1} as any, {level: 'L1', key: '', n: 1, mean: 1}]), [], 'invalid rows dropped');
  assert.ok(DISCOVERY_KINDS.has('new-cell') && !DISCOVERY_KINDS.has('no-change') && !DISCOVERY_KINDS.has('novel-screenshot'));
});
