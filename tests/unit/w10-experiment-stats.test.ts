import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bootstrapMedianCI, decideExperimentSamples, deriveSeed, differenceOfMedians, differenceOfMediansCI, intervalExcludes, median, mulberry32,
  ratio, ratioOfMedians, ratioOfMediansCI, type SeedSample,
} from '../../packages/contracts/src/index.ts';

const seeds = (values: number[], start = 1): SeedSample[] => values.map((value, i) => ({seed: start + i, value}));
/** Deterministic pseudo-noise around a centre, for synthetic arms. */
const arm = (n: number, centre: number, spread: number, salt: string) => {
  const rng = mulberry32(deriveSeed(42, salt));
  return seeds(Array.from({length: n}, () => Math.round(centre + (rng() - 0.5) * 2 * spread)));
};

test('mulberry32 is deterministic, in [0, 1), and seeds give different streams', () => {
  const a = mulberry32(7), b = mulberry32(7), c = mulberry32(8);
  const xs = Array.from({length: 1000}, () => a());
  assert.deepEqual(xs.slice(0, 5), Array.from({length: 5}, () => b()));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  assert.notEqual(xs[0], c());
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(mean - 0.5) < 0.05, `mean ${mean}`);
  assert.equal(deriveSeed(1, 'x'), deriveSeed(1, 'x'));
  assert.notEqual(deriveSeed(1, 'x'), deriveSeed(1, 'y'));
});

test('median, ratio and difference of medians', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([NaN, 5, Infinity]), 5);
  assert.equal(ratio(0, 0), 1);
  assert.equal(ratio(3, 0), Infinity);
  assert.equal(ratio(null, 1), null);
  assert.equal(ratioOfMedians([20, 22, 24], [10, 11, 12]), 2);
  assert.equal(differenceOfMedians([5, 6, 7], [1, 2, 3]), 4);
});

test('bootstrap median interval is seeded: same seed, same interval; default 10,000 resamples', () => {
  const v = [7, 8, 9, 9, 10, 8, 7, 11, 9, 8, 10, 9];
  const a = bootstrapMedianCI(v, {seed: 123});
  const b = bootstrapMedianCI(v, {seed: 123});
  assert.deepEqual(a, b);
  assert.equal(a.resamples, 10_000);
  assert.equal(a.level, 0.95);
  assert.ok(a.lo <= a.point! && a.point! <= a.hi);
  const constant = bootstrapMedianCI([4, 4, 4, 4], {seed: 1, resamples: 500});
  assert.deepEqual([constant.lo, constant.hi], [4, 4]);
  assert.throws(() => bootstrapMedianCI([], {}), /at least one/);
  assert.throws(() => bootstrapMedianCI([1], {resamples: 10}), /resamples/);
});

test('two-sample intervals pair by seed when both arms ran the same seeds', () => {
  const base = arm(30, 10, 3, 'b'), cand = base.map((s) => ({seed: s.seed, value: s.value * 2}));
  const paired = ratioOfMediansCI(cand, base, {seed: 9});
  assert.equal(paired.paired, true);
  assert.equal(paired.point, 2);
  assert.deepEqual([paired.lo, paired.hi], [2, 2], 'a constant per-seed ratio has a degenerate paired interval');
  const shifted = cand.map((s) => ({...s, seed: s.seed + 100}));
  const unpaired = ratioOfMediansCI(shifted, base, {seed: 9});
  assert.equal(unpaired.paired, false);
  assert.ok(unpaired.hi - unpaired.lo > 0);
  assert.throws(() => ratioOfMediansCI(shifted, base, {paired: true}), /same distinct seeds/);
  const diff = differenceOfMediansCI([5, 6, 7, 8], [1, 2, 3, 4], {seed: 3, resamples: 1000});
  assert.equal(diff.point, 4);
  assert.deepEqual(ratioOfMediansCI(cand, base, {seed: 9}), paired, 'deterministic');
});

test('intervalExcludes is strict outside the closed interval', () => {
  assert.equal(intervalExcludes({lo: 1.1, hi: 2}, 1), true);
  assert.equal(intervalExcludes({lo: 1, hi: 2}, 1), false);
  assert.equal(intervalExcludes({lo: 0.2, hi: 0.9}, 1), true);
});

test('decideExperimentSamples: win when the interval excludes no effect', () => {
  const base = arm(30, 10, 3, 'base'), cand = arm(30, 20, 3, 'cand');
  const d = decideExperimentSamples({bar: {metric: 'routes', better: 'higher', effect: 'ratio'}, attempts: [{attemptId: 'a1', baseline: base, candidate: cand}], seed: 5});
  assert.equal(d.verdict, 'win');
  assert.equal(d.attempts[0].outcome, 'win');
  assert.ok(d.attempts[0].ci!.lo > 1);
  assert.match(d.reason, /interval > 1/);
  // Same inputs, same seed ⇒ identical decision.
  assert.deepEqual(decideExperimentSamples({bar: {metric: 'routes', better: 'higher', effect: 'ratio'}, attempts: [{attemptId: 'a1', baseline: base, candidate: cand}], seed: 5}), d);
  // A "2× the routes" bar is a threshold, not just no effect.
  const twice = decideExperimentSamples({bar: {metric: 'routes', better: 'higher', effect: 'ratio', threshold: 2.5}, attempts: [{attemptId: 'a1', baseline: base, candidate: cand}]});
  assert.notEqual(twice.verdict, 'win');
});

test('decideExperimentSamples: one miss is inconclusive, two different misses reject, later attempts are ignored', () => {
  const base = arm(20, 10, 3, 'base');
  const same1 = arm(20, 10, 3, 'same1'), same2 = arm(20, 10, 3, 'same2'), better = arm(20, 30, 2, 'better');
  const bar = {metric: 'routes', better: 'higher' as const, effect: 'ratio' as const};
  const one = decideExperimentSamples({bar, attempts: [{attemptId: 'v1', baseline: base, candidate: same1}]});
  assert.equal(one.verdict, 'inconclusive');
  const two = decideExperimentSamples({bar, attempts: [{attemptId: 'v1', baseline: base, candidate: same1}, {attemptId: 'v2', baseline: base, candidate: same2}, {attemptId: 'v3', baseline: base, candidate: better}]});
  assert.equal(two.verdict, 'reject');
  assert.equal(two.attempts[2].outcome, 'ignored', 'no retrying until a win');
  const second = decideExperimentSamples({bar, attempts: [{attemptId: 'v1', baseline: base, candidate: same1}, {attemptId: 'v2', baseline: base, candidate: better}]});
  assert.equal(second.verdict, 'win');
  assert.throws(() => decideExperimentSamples({bar, attempts: [{attemptId: 'v1', baseline: base, candidate: same1}, {attemptId: 'v1', baseline: base, candidate: same2}]}), /different attempts/);
  const few = decideExperimentSamples({bar, attempts: [{attemptId: 'v1', baseline: base.slice(0, 3), candidate: better.slice(0, 3)}]});
  assert.equal(few.verdict, 'inconclusive');
  assert.equal(few.attempts[0].outcome, 'insufficient');
});

test('decideExperimentSamples: lower-is-better and harmful misses', () => {
  const slow = arm(25, 100, 10, 'slow'), fast = arm(25, 60, 10, 'fast');
  const d = decideExperimentSamples({bar: {metric: 'ms', better: 'lower', effect: 'difference'}, attempts: [{attemptId: 'x', baseline: slow, candidate: fast}]});
  assert.equal(d.verdict, 'win');
  const worse = decideExperimentSamples({bar: {metric: 'routes', better: 'higher', effect: 'ratio'}, attempts: [{attemptId: 'x', baseline: fast, candidate: slow.map((s) => ({...s, value: s.value / 10}))}]});
  assert.equal(worse.attempts[0].harmful, true);
});

test('10,000 resamples on 30 seeds stays fast', () => {
  const base = arm(30, 10, 3, 'p1'), cand = arm(30, 12, 3, 'p2');
  const t0 = performance.now();
  ratioOfMediansCI(cand, base, {seed: 1});
  const ms = performance.now() - t0;
  assert.ok(ms < 1000, `${ms.toFixed(0)} ms`);
});
