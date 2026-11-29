/**
 * W10 X0.5 — statistics for experiments (plan Appendix G).
 *
 * Pure and seeded: the same inputs and seed always give the same interval, so a league table or a scorecard row can be
 * re-derived bit for bit. The locked `experiments.ts` (`decideExperiment`, a bar on point metrics) is not changed;
 * this file decides between two *samples* (one value per seed and arm) with a bootstrap interval.
 *
 * Protocol (Appendix G):
 * - report the median, the ratio of medians and a 95% bootstrap interval (10,000 seeded resamples);
 * - a mechanism wins when the interval excludes no effect;
 * - it is rejected when it does not after two different attempts.
 */

export const DEFAULT_RESAMPLES = 10_000;
export const DEFAULT_LEVEL = 0.95;
export const DEFAULT_STATS_SEED = 0x5eed_0010;

/** mulberry32: a small, fast, well-mixed 32-bit PRNG. Returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Mix a base seed with a string or number salt (FNV-1a over the salt), for independent derived streams. */
export function deriveSeed(seed: number, salt: string | number): number {
  let h = (0x811c9dc5 ^ (seed >>> 0)) >>> 0;
  const s = String(salt);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // final avalanche (murmur3 fmix32)
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

const finite = (values: readonly number[]) => values.filter((v) => Number.isFinite(v));

/** Median of the finite values (mean of the two middle values for even n). Empty ⇒ null. */
export function median(values: readonly number[]): number | null {
  const v = finite(values).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** In-place median of a scratch buffer (no allocation). */
function medianOfBuffer(buf: Float64Array): number {
  buf.sort();
  const mid = buf.length >> 1;
  return buf.length % 2 ? buf[mid] : (buf[mid - 1] + buf[mid]) / 2;
}

/**
 * candidate / baseline. 0/0 is 1 (both arms found nothing: no effect); x/0 for x > 0 is +Infinity.
 * Null when either median is missing.
 */
export function ratio(candidate: number | null, baseline: number | null): number | null {
  if (candidate === null || baseline === null) return null;
  if (baseline === 0) return candidate === 0 ? 1 : candidate > 0 ? Infinity : -Infinity;
  return candidate / baseline;
}

export function ratioOfMedians(candidate: readonly number[], baseline: readonly number[]): number | null {
  return ratio(median(candidate), median(baseline));
}

export function differenceOfMedians(candidate: readonly number[], baseline: readonly number[]): number | null {
  const c = median(candidate), b = median(baseline);
  return c === null || b === null ? null : c - b;
}

export type Interval = {
  /** Point estimate on the original samples. */
  point: number | null;
  lo: number;
  hi: number;
  level: number;
  resamples: number;
  seed: number;
  /** Whether resampling was paired by seed. */
  paired?: boolean;
};

export type BootstrapOptions = {resamples?: number; seed?: number; level?: number};

function percentileInterval(stats: Float64Array, level: number): {lo: number; hi: number} {
  stats.sort();
  const alpha = (1 - level) / 2;
  const n = stats.length;
  const loIdx = Math.min(n - 1, Math.max(0, Math.floor(alpha * n)));
  const hiIdx = Math.min(n - 1, Math.max(0, Math.ceil((1 - alpha) * n) - 1));
  return {lo: stats[loIdx], hi: stats[hiIdx]};
}

function checkOpts(opts: BootstrapOptions) {
  const resamples = opts.resamples ?? DEFAULT_RESAMPLES;
  const level = opts.level ?? DEFAULT_LEVEL;
  const seed = (opts.seed ?? DEFAULT_STATS_SEED) >>> 0;
  if (!Number.isInteger(resamples) || resamples < 100) throw new Error(`resamples must be an integer >= 100 (got ${resamples})`);
  if (!(level > 0 && level < 1)) throw new Error(`level must be in (0, 1) (got ${level})`);
  return {resamples, level, seed};
}

/** Seeded percentile-bootstrap interval of the median of one sample. */
export function bootstrapMedianCI(values: readonly number[], opts: BootstrapOptions = {}): Interval {
  const {resamples, level, seed} = checkOpts(opts);
  const v = finite(values);
  if (!v.length) throw new Error('bootstrapMedianCI needs at least one finite value');
  const rng = mulberry32(seed);
  const buf = new Float64Array(v.length);
  const stats = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < v.length; i++) buf[i] = v[(rng() * v.length) | 0];
    stats[r] = medianOfBuffer(buf);
  }
  return {point: median(v), ...percentileInterval(stats, level), level, resamples, seed};
}

/** One value per seed. Pairing (Appendix G: both arms run the same seeds) is used when both arms have the same seeds. */
export type SeedSample = {seed: number; value: number};

export type TwoSampleEffect = 'ratio' | 'difference';

const effectOf = (effect: TwoSampleEffect, c: number, b: number): number => {
  if (effect === 'difference') return c - b;
  return ratio(c, b) as number;
};

function samePairs(candidate: readonly SeedSample[], baseline: readonly SeedSample[]): {c: number[]; b: number[]} | undefined {
  if (candidate.length !== baseline.length || !candidate.length) return undefined;
  const bySeed = new Map<number, number>();
  for (const s of baseline) {
    if (bySeed.has(s.seed)) return undefined;
    bySeed.set(s.seed, s.value);
  }
  const c: number[] = [], b: number[] = [];
  const seen = new Set<number>();
  for (const s of candidate) {
    if (seen.has(s.seed) || !bySeed.has(s.seed)) return undefined;
    seen.add(s.seed);
    c.push(s.value);
    b.push(bySeed.get(s.seed)!);
  }
  if (c.some((x) => !Number.isFinite(x)) || b.some((x) => !Number.isFinite(x))) return undefined;
  return {c, b};
}

/**
 * Seeded bootstrap interval of an effect between two arms: ratio of medians or difference of medians.
 * Accepts plain arrays (resampled independently) or `SeedSample[]` (resampled as pairs when the seed sets match).
 */
export function twoSampleCI(candidate: readonly number[] | readonly SeedSample[], baseline: readonly number[] | readonly SeedSample[],
  effect: TwoSampleEffect, opts: BootstrapOptions & {paired?: boolean} = {}): Interval {
  const {resamples, level, seed} = checkOpts(opts);
  const asSamples = (x: readonly number[] | readonly SeedSample[]): SeedSample[] | undefined =>
    x.length && typeof x[0] === 'object' ? (x as SeedSample[]) : undefined;
  const cs = asSamples(candidate), bs = asSamples(baseline);
  const values = (x: readonly number[] | readonly SeedSample[]) => finite(asSamples(x)?.map((s) => s.value) ?? (x as number[]));
  const pairs = opts.paired !== false && cs && bs ? samePairs(cs, bs) : undefined;
  if (opts.paired === true && !pairs) throw new Error('paired=true needs both arms to have the same distinct seeds');
  const c = pairs?.c ?? values(candidate);
  const b = pairs?.b ?? values(baseline);
  if (!c.length || !b.length) throw new Error('twoSampleCI needs at least one finite value per arm');
  const rng = mulberry32(seed);
  const cb = new Float64Array(c.length), bb = new Float64Array(b.length);
  const stats = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    if (pairs) {
      for (let i = 0; i < c.length; i++) { const j = (rng() * c.length) | 0; cb[i] = c[j]; bb[i] = b[j]; }
    } else {
      for (let i = 0; i < c.length; i++) cb[i] = c[(rng() * c.length) | 0];
      for (let i = 0; i < b.length; i++) bb[i] = b[(rng() * b.length) | 0];
    }
    stats[r] = effectOf(effect, medianOfBuffer(cb), medianOfBuffer(bb));
  }
  const point = effect === 'ratio' ? ratioOfMedians(c, b) : differenceOfMedians(c, b);
  return {point, ...percentileInterval(stats, level), level, resamples, seed, paired: Boolean(pairs)};
}

export const ratioOfMediansCI = (candidate: readonly number[] | readonly SeedSample[], baseline: readonly number[] | readonly SeedSample[], opts?: BootstrapOptions & {paired?: boolean}) =>
  twoSampleCI(candidate, baseline, 'ratio', opts);
export const differenceOfMediansCI = (candidate: readonly number[] | readonly SeedSample[], baseline: readonly number[] | readonly SeedSample[], opts?: BootstrapOptions & {paired?: boolean}) =>
  twoSampleCI(candidate, baseline, 'difference', opts);

/** True when `value` lies strictly outside the closed interval [lo, hi]. */
export function intervalExcludes(ci: Pick<Interval, 'lo' | 'hi'>, value: number): boolean {
  return value < ci.lo || value > ci.hi;
}

/** The "no effect" value of an effect: 1 for a ratio, 0 for a difference. */
export const noEffect = (effect: TwoSampleEffect) => (effect === 'ratio' ? 1 : 0);

// ---------------------------------------------------------------------------------------------------------------
// decideExperimentSamples — win / reject / inconclusive per Appendix G.
// ---------------------------------------------------------------------------------------------------------------

export type SampleBar = {
  metric: string;
  better: 'higher' | 'lower';
  effect: TwoSampleEffect;
  /**
   * The interval must lie entirely beyond this value, on the better side. Default: no effect (1 for a ratio, 0 for a
   * difference). A bar such as "2 times the routes" sets `threshold: 2` with `effect: 'ratio'`.
   */
  threshold?: number;
};

export type SampleAttempt = {
  /** A *different* attempt (another mechanism variant, not a re-run of the same one). Ids must be unique. */
  attemptId: string;
  baseline: SeedSample[];
  candidate: SeedSample[];
};

export type AttemptOutcome = {
  attemptId: string;
  nBaseline: number;
  nCandidate: number;
  baselineMedian: number | null;
  candidateMedian: number | null;
  point: number | null;
  ci: Interval | null;
  /** win: interval beyond the threshold on the better side; miss: it is not; insufficient: too few samples to count. */
  outcome: 'win' | 'miss' | 'insufficient' | 'ignored';
  /** The interval lies entirely on the worse side of no effect (a miss that also shows harm). */
  harmful?: boolean;
  note?: string;
};

export type SampleDecision = {
  verdict: 'win' | 'reject' | 'inconclusive';
  bar: Required<Pick<SampleBar, 'metric' | 'better' | 'effect'>> & {threshold: number};
  attempts: AttemptOutcome[];
  reason: string;
};

/**
 * Decide an experiment from per-seed samples.
 * - Attempts are judged in order. The first attempt whose interval lies beyond the threshold on the better side ⇒ `win`.
 * - Two counted attempts that both miss ⇒ `reject` (the mechanism is switched off and logged as rejected).
 * - One counted miss, or attempts with fewer than `minSamples` seeds per arm ⇒ `inconclusive`.
 * - Attempts after the decision is reached are reported as `ignored`: retrying until a win is not allowed.
 * Each attempt resamples with a seed derived from `seed` and its attemptId, so results do not depend on attempt order.
 */
export function decideExperimentSamples(input: {bar: SampleBar; attempts: SampleAttempt[]; minSamples?: number} & BootstrapOptions): SampleDecision {
  const {bar} = input;
  const threshold = bar.threshold ?? noEffect(bar.effect);
  const minSamples = input.minSamples ?? 5;
  const ids = new Set<string>();
  for (const a of input.attempts) {
    if (ids.has(a.attemptId)) throw new Error(`attempt ids must be different attempts; "${a.attemptId}" appears twice`);
    ids.add(a.attemptId);
  }
  const baseSeed = (input.seed ?? DEFAULT_STATS_SEED) >>> 0;
  const outcomes: AttemptOutcome[] = [];
  let verdict: SampleDecision['verdict'] = 'inconclusive';
  let misses = 0;
  let decided = false;
  for (const a of input.attempts) {
    const bVals = a.baseline.map((s) => s.value), cVals = a.candidate.map((s) => s.value);
    const base: Omit<AttemptOutcome, 'outcome' | 'ci' | 'point'> = {
      attemptId: a.attemptId, nBaseline: finite(bVals).length, nCandidate: finite(cVals).length,
      baselineMedian: median(bVals), candidateMedian: median(cVals),
    };
    if (decided) { outcomes.push({...base, point: null, ci: null, outcome: 'ignored', note: 'decision already reached'}); continue; }
    if (base.nBaseline < minSamples || base.nCandidate < minSamples) {
      outcomes.push({...base, point: null, ci: null, outcome: 'insufficient', note: `needs >= ${minSamples} seeds per arm`});
      continue;
    }
    const ci = twoSampleCI(a.candidate, a.baseline, bar.effect, {resamples: input.resamples, level: input.level, seed: deriveSeed(baseSeed, a.attemptId)});
    const win = bar.better === 'higher' ? ci.lo > threshold : ci.hi < threshold;
    const none = noEffect(bar.effect);
    const harmful = bar.better === 'higher' ? ci.hi < none : ci.lo > none;
    outcomes.push({...base, point: ci.point, ci, outcome: win ? 'win' : 'miss', ...(harmful ? {harmful: true} : {})});
    if (win) { verdict = 'win'; decided = true; }
    else if (++misses >= 2) { verdict = 'reject'; decided = true; }
  }
  const fmt = (x: number) => (Number.isFinite(x) ? Number(x.toFixed(4)).toString() : String(x));
  const counted = outcomes.filter((o) => o.outcome === 'win' || o.outcome === 'miss');
  const last = counted.at(-1);
  const where = last?.ci ? ` (${last.attemptId}: ${bar.effect} ${last.point === null ? 'n/a' : fmt(last.point)}, ${Math.round((last.ci.level) * 100)}% CI [${fmt(last.ci.lo)}, ${fmt(last.ci.hi)}])` : '';
  const side = bar.better === 'higher' ? '>' : '<';
  const reason = verdict === 'win'
    ? `interval ${side} ${threshold} on ${bar.metric}${where}`
    : verdict === 'reject'
      ? `two different attempts did not exclude ${threshold} on ${bar.metric}${where}`
      : counted.length
        ? `one attempt did not exclude ${threshold} on ${bar.metric}; a second, different attempt is needed${where}`
        : `no attempt with >= ${minSamples} seeds per arm on ${bar.metric}`;
  return {verdict, bar: {metric: bar.metric, better: bar.better, effect: bar.effect, threshold}, attempts: outcomes, reason};
}
