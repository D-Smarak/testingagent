/**
 * W10 X6.4 (pure part) — recorder data format, model fitting and distribution comparison.
 *
 * A recording holds pointer paths and key *timings*, never characters: a key event carries only its kind
 * (`char`, `backspace`, `enter`). Recordings are opt-in and made on synthetic lanes only (`validateRecording`).
 *
 * - `HumanRecorder` builds a recording from the companion's pointer and key callbacks (the Dart side that feeds it
 *   is X6.4's device part, not here).
 * - `simulateRecording` produces the same format from a `SeededHumanModel` on a synthetic screen stream, so
 *   simulated and recorded sessions go through one feature extractor.
 * - `extractFeatures` → six samples: tap offset, inter-key interval, think time, swipe velocity, hesitation and
 *   miss-tap indicators.
 * - `fitHumanModel` fits `HumanParams` to recordings.
 * - `compareDistributions` runs a two-sample Kolmogorov–Smirnov test per feature (bar H5: 5 of 6 agree).
 */
import type {Bounds} from '../../android/diagnostics.ts';
import {BACKSPACE, fittsId, HESITATION_SIGMA, HUMAN_PERSONAS, pointInBox, seededRandom, SeededHumanModel, type HumanParams} from './explore-human.ts';

export const HUMAN_RECORDING_SCHEMA = 'ta.human-recording.v1' as const;

/** Lanes on which recording (and realism) is allowed: synthetic data only. */
export const SYNTHETIC_LANES = ['local', 'qa-clone', 'fixture', 'gym'] as const;
export const isSyntheticLane = (lane: string): boolean => (SYNTHETIC_LANES as readonly string[]).includes(lane);

export type HumanRecordingEvent =
  /** A new screen settled: what there was to read. */
  | {kind: 'screen'; atMs: number; labels: number; textChars?: number}
  /** Touch down/up on a target. `box` is the control the user meant (from semantics at touch-down). */
  | {kind: 'tap'; atMs: number; box: Bounds; at: [number, number]; holdMs: number}
  /** A stroke as `[x, y, dtMs]` points. */
  | {kind: 'swipe'; atMs: number; path: [number, number, number][]}
  /** A key press — kind only, never the character. */
  | {kind: 'key'; atMs: number; key: 'char' | 'backspace' | 'enter'};

export type HumanRecording = {
  schema: typeof HUMAN_RECORDING_SCHEMA;
  id: string;
  source: 'recorder' | 'simulated';
  lane: string;
  platform: string;
  screen: {width: number; height: number};
  durationMs: number;
  events: HumanRecordingEvent[];
};

const KEY_KINDS = new Set(['char', 'backspace', 'enter']);
const EVENT_KEYS: Record<HumanRecordingEvent['kind'], string[]> = {
  screen: ['kind', 'atMs', 'labels', 'textChars'],
  tap: ['kind', 'atMs', 'box', 'at', 'holdMs'],
  swipe: ['kind', 'atMs', 'path'],
  key: ['kind', 'atMs', 'key'],
};

/** Structural check, fail-closed: synthetic lane, known event shapes only, no extra fields (so no text can ride along). */
export function validateRecording(rec: unknown): {ok: true} | {ok: false; errors: string[]} {
  const errors: string[] = [];
  const r = rec as Partial<HumanRecording> | null;
  if (!r || typeof r !== 'object') return {ok: false, errors: ['not an object']};
  if (r.schema !== HUMAN_RECORDING_SCHEMA) errors.push('schema');
  if (typeof r.lane !== 'string' || !isSyntheticLane(r.lane)) errors.push(`lane '${String(r.lane)}' is not synthetic`);
  if (!Array.isArray(r.events)) errors.push('events');
  for (const [i, e] of (Array.isArray(r.events) ? r.events : []).entries()) {
    const allowed = EVENT_KEYS[(e as HumanRecordingEvent)?.kind];
    if (!allowed) { errors.push(`event ${i}: unknown kind`); continue; }
    const extra = Object.keys(e).filter((k) => !allowed.includes(k));
    if (extra.length) errors.push(`event ${i}: unexpected fields ${extra.join(',')}`);
    if (typeof e.atMs !== 'number' || !Number.isFinite(e.atMs)) errors.push(`event ${i}: atMs`);
    if (e.kind === 'key' && !KEY_KINDS.has(e.key)) errors.push(`event ${i}: key kind`);
  }
  return errors.length ? {ok: false, errors} : {ok: true};
}

/** Opt-in recorder. Its key API takes a kind, not a character, so characters cannot enter a recording. */
export class HumanRecorder {
  private readonly events: HumanRecordingEvent[] = [];
  private readonly t0: number;
  constructor(private readonly meta: {id: string; lane: string; platform: string; screen: {width: number; height: number}; optIn: boolean}, private readonly now: () => number = Date.now) {
    if (!meta.optIn) throw new Error('human recorder: opt-in required');
    if (!isSyntheticLane(meta.lane)) throw new Error(`human recorder: lane '${meta.lane}' is not synthetic`);
    this.t0 = now();
  }
  private at() { return this.now() - this.t0; }
  screen(labels: number, textChars?: number) { this.events.push({kind: 'screen', atMs: this.at(), labels, ...(textChars !== undefined ? {textChars} : {})}); }
  tap(box: Bounds, at: [number, number], holdMs: number) { this.events.push({kind: 'tap', atMs: this.at(), box: {...box}, at: [at[0], at[1]], holdMs}); }
  swipe(path: [number, number, number][]) { this.events.push({kind: 'swipe', atMs: this.at(), path: path.map((p) => [p[0], p[1], p[2]] as [number, number, number])}); }
  key(kind: 'char' | 'backspace' | 'enter') {
    if (!KEY_KINDS.has(kind)) throw new Error('human recorder: key kind only');
    this.events.push({kind: 'key', atMs: this.at(), key: kind});
  }
  finish(): HumanRecording {
    return {schema: HUMAN_RECORDING_SCHEMA, id: this.meta.id, source: 'recorder', lane: this.meta.lane, platform: this.meta.platform,
      screen: {...this.meta.screen}, durationMs: this.at(), events: [...this.events]};
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Simulation into the recording format
// ---------------------------------------------------------------------------------------------------------------

export type SimulateOptions = {seed: number; decisions: number; screen?: {width: number; height: number}; lane?: string; id?: string};

/** Drive a `SeededHumanModel` through a seeded synthetic screen stream and record what it does. */
export function simulateRecording(model: SeededHumanModel, opts: SimulateOptions): HumanRecording {
  const screen = opts.screen ?? {width: 1080, height: 2340};
  const rand = seededRandom(opts.seed ^ 0x5bd1e995);
  const between = (lo: number, hi: number) => lo + (hi - lo) * rand();
  const events: HumanRecordingEvent[] = [];
  let t = 0;
  let finger: [number, number] = [screen.width / 2, screen.height * 0.7];
  for (let d = 0; d < opts.decisions; d++) {
    const labels = Math.floor(between(2, 30));
    const textChars = Math.floor(between(0, 400));
    events.push({kind: 'screen', atMs: Math.round(t), labels, textChars});
    const roll = rand();
    if (roll < 0.15) {
      const x = between(screen.width * 0.3, screen.width * 0.7);
      const from: [number, number] = [x, between(screen.height * 0.6, screen.height * 0.8)];
      const to: [number, number] = [x, between(screen.height * 0.25, screen.height * 0.4)];
      t += model.thinkMs({labels, textChars, distancePx: Math.hypot(from[0] - finger[0], from[1] - finger[1]), targetPx: screen.width * 0.5});
      const path = model.swipePath(from, to);
      events.push({kind: 'swipe', atMs: Math.round(t), path});
      t += path.reduce((a, p) => a + p[2], 0);
      finger = to;
      continue;
    }
    const tiny = rand() < 0.2;
    const w = tiny ? between(40, 95) : between(110, 900), h = tiny ? between(40, 95) : between(110, 220);
    const left = between(0, screen.width - w), top = between(screen.height * 0.08, screen.height * 0.92 - h);
    const box = {left: Math.round(left), top: Math.round(top), right: Math.round(left + w), bottom: Math.round(top + h)};
    const center: [number, number] = [Math.round((box.left + box.right) / 2), Math.round((box.top + box.bottom) / 2)];
    t += model.thinkMs({labels, textChars, distancePx: Math.hypot(center[0] - finger[0], center[1] - finger[1]), targetPx: Math.min(w, h)});
    const at = model.tapPoint(box, center);
    const holdMs = model.holdMs();
    events.push({kind: 'tap', atMs: Math.round(t), box, at, holdMs});
    t += holdMs;
    finger = at;
    if (roll > 0.8) {
      // A text field: synthetic letters only, never stored — the recording keeps key kinds.
      const len = Math.floor(between(4, 16));
      const word = Array.from({length: len}, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(rand() * 26)]).join('');
      const plan = model.typingPlan(word);
      plan.chars.forEach((c, i) => {
        t += plan.delaysMs[i];
        events.push({kind: 'key', atMs: Math.round(t), key: c === BACKSPACE ? 'backspace' : 'char'});
      });
    }
  }
  return {schema: HUMAN_RECORDING_SCHEMA, id: opts.id ?? `sim-${opts.seed}`, source: 'simulated', lane: opts.lane ?? 'gym', platform: 'sim', screen, durationMs: Math.round(t), events};
}

// ---------------------------------------------------------------------------------------------------------------
// Features
// ---------------------------------------------------------------------------------------------------------------

export const HUMAN_FEATURES = ['tapOffset', 'interKeyInterval', 'thinkTime', 'swipeVelocity', 'hesitationRate', 'missTapRate'] as const;
export type HumanFeature = typeof HUMAN_FEATURES[number];
export type HumanFeatureSamples = Record<HumanFeature, number[]>;

/** Gaps longer than this end a typing burst (ms). */
const BURST_GAP_MS = 3000;

type Decision = {thinkMs: number; labels: number; textChars: number; distancePx: number; targetPx: number};

function decisions(rec: HumanRecording): Decision[] {
  const out: Decision[] = [];
  let pending: {atMs: number; labels: number; textChars: number} | undefined;
  let finger: [number, number] = [rec.screen.width / 2, rec.screen.height * 0.7];
  for (const e of rec.events) {
    if (e.kind === 'screen') { pending = {atMs: e.atMs, labels: e.labels, textChars: e.textChars ?? 0}; continue; }
    if (e.kind === 'tap' || e.kind === 'swipe') {
      const target: [number, number] = e.kind === 'tap' ? [(e.box.left + e.box.right) / 2, (e.box.top + e.box.bottom) / 2] : [e.path[0][0], e.path[0][1]];
      const targetPx = e.kind === 'tap' ? Math.min(e.box.right - e.box.left, e.box.bottom - e.box.top) : rec.screen.width * 0.5;
      if (pending) out.push({thinkMs: e.atMs - pending.atMs, labels: pending.labels, textChars: pending.textChars, distancePx: Math.hypot(target[0] - finger[0], target[1] - finger[1]), targetPx});
      pending = undefined;
      finger = e.kind === 'tap' ? e.at : [e.path[e.path.length - 1][0], e.path[e.path.length - 1][1]];
    }
  }
  return out;
}

function keyIntervals(rec: HumanRecording): {iki: number[]; beforeCorrection: number[]; chars: number; backspaces: number; corrections: number} {
  const iki: number[] = [], beforeCorrection: number[] = [];
  let prev: HumanRecordingEvent | undefined;
  let chars = 0, backspaces = 0, corrections = 0;
  for (const e of rec.events) {
    if (e.kind === 'key') {
      if (e.key === 'char') chars++;
      if (e.key === 'backspace') backspaces++;
      if (prev?.kind === 'key' && e.atMs - prev.atMs < BURST_GAP_MS) {
        if (e.key === 'char' && prev.key === 'char') iki.push(e.atMs - prev.atMs);
        if (e.key === 'backspace' && prev.key !== 'backspace') beforeCorrection.push(e.atMs - prev.atMs);
      }
      if (e.key === 'backspace' && !(prev?.kind === 'key' && prev.key === 'backspace')) corrections++;
    }
    prev = e;
  }
  return {iki, beforeCorrection, chars, backspaces, corrections};
}

function peakVelocity(path: [number, number, number][]): number | undefined {
  if (path.length < 2) return undefined;
  if (path.length === 2) return Math.hypot(path[1][0] - path[0][0], path[1][1] - path[0][1]) / Math.max(1, path[1][2]);
  const win = Math.min(3, path.length - 1);
  let best = 0;
  for (let i = win; i < path.length; i++) {
    const dist = Math.hypot(path[i][0] - path[i - win][0], path[i][1] - path[i - win][1]);
    let dt = 0;
    for (let k = i - win + 1; k <= i; k++) dt += path[k][2];
    if (dt > 0) best = Math.max(best, dist / dt);
  }
  return best;
}

export const median = (xs: readonly number[]): number => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * The six feature samples over one or more recordings. A decision counts as a hesitation when the think-time model
 * (`fitThinkModel`) flags it. `reference` is the think model to classify with; comparisons pass the recorded side's
 * model so both samples are classified by the same rule.
 */
export function extractFeatures(recordings: readonly HumanRecording[], reference?: ThinkModel): HumanFeatureSamples {
  const out: HumanFeatureSamples = {tapOffset: [], interKeyInterval: [], thinkTime: [], swipeVelocity: [], hesitationRate: [], missTapRate: []};
  for (const rec of recordings) {
    for (const e of rec.events) {
      if (e.kind === 'tap') {
        const w = Math.max(1, e.box.right - e.box.left), h = Math.max(1, e.box.bottom - e.box.top);
        const hit = pointInBox(e.box, e.at);
        out.missTapRate.push(hit ? 0 : 1);
        if (hit) out.tapOffset.push(Math.hypot((e.at[0] - (e.box.left + e.box.right) / 2) / w, (e.at[1] - (e.box.top + e.box.bottom) / 2) / h));
      }
      if (e.kind === 'swipe') { const v = peakVelocity(e.path); if (v !== undefined) out.swipeVelocity.push(v); }
    }
    out.interKeyInterval.push(...keyIntervals(rec).iki);
    out.thinkTime.push(...decisions(rec).map((d) => d.thinkMs));
  }
  const decs = recordings.flatMap(decisions);
  const model = reference ?? fitThinkModel(decs);
  out.hesitationRate = model ? decs.map((d) => (model.flagged(d) ? 1 : 0)) : [];
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Kolmogorov–Smirnov comparison
// ---------------------------------------------------------------------------------------------------------------

/** Two-sample KS statistic D = sup |F₁(x) − F₂(x)|. */
export function ksStatistic(a: readonly number[], b: readonly number[]): number {
  if (!a.length || !b.length) return 1;
  const x = [...a].sort((p, q) => p - q), y = [...b].sort((p, q) => p - q);
  let i = 0, j = 0, d = 0;
  while (i < x.length && j < y.length) {
    const v = Math.min(x[i], y[j]);
    while (i < x.length && x[i] <= v) i++;
    while (j < y.length && y[j] <= v) j++;
    d = Math.max(d, Math.abs(i / x.length - j / y.length));
  }
  return d;
}

/** Large-sample KS critical value c(α)·√((n+m)/(n·m)), c(α) = √(−ln(α/2)/2). */
export function ksCritical(n: number, m: number, alpha = 0.05): number {
  return Math.sqrt(-Math.log(alpha / 2) / 2) * Math.sqrt((n + m) / (n * m));
}

export type FeatureComparison = {feature: HumanFeature; n: number; m: number; d: number; threshold: number; agree: boolean | null; reason?: string};
export type DistributionComparison = {features: FeatureComparison[]; agreeing: number; compared: number; alpha: number; pass: boolean};

/**
 * Per feature, agree when the two-sample KS statistic is at or below the critical value at `alpha` (the test does
 * not reject "same distribution"). A feature with fewer than `minSamples` on either side is not compared
 * (`agree: null`). `pass` is bar H5's rule: at least `required` (default 5) of the six agree.
 */
export function compareDistributions(sim: HumanFeatureSamples | readonly HumanRecording[], recorded: HumanFeatureSamples | readonly HumanRecording[],
  opts: {alpha?: number; minSamples?: number; required?: number} = {}): DistributionComparison {
  const alpha = opts.alpha ?? 0.05, minSamples = opts.minSamples ?? 20, required = opts.required ?? 5;
  const reference = Array.isArray(recorded) ? fitThinkModel((recorded as HumanRecording[]).flatMap(decisions)) : undefined;
  const a = Array.isArray(sim) ? extractFeatures(sim as HumanRecording[], reference) : sim as HumanFeatureSamples;
  const b = Array.isArray(recorded) ? extractFeatures(recorded as HumanRecording[], reference) : recorded as HumanFeatureSamples;
  const features = HUMAN_FEATURES.map((f): FeatureComparison => {
    const n = a[f].length, m = b[f].length;
    if (n < minSamples || m < minSamples) return {feature: f, n, m, d: NaN, threshold: NaN, agree: null, reason: `fewer than ${minSamples} samples`};
    const d = ksStatistic(a[f], b[f]);
    const threshold = ksCritical(n, m, alpha);
    return {feature: f, n, m, d: Number(d.toFixed(4)), threshold: Number(threshold.toFixed(4)), agree: d <= threshold};
  });
  const agreeing = features.filter((f) => f.agree === true).length;
  return {features, agreeing, compared: features.filter((f) => f.agree !== null).length, alpha, pass: agreeing >= required};
}

// ---------------------------------------------------------------------------------------------------------------
// Fitting
// ---------------------------------------------------------------------------------------------------------------

/** Weighted least squares (normal equations, Gaussian elimination); small systems only. */
function wls(rows: number[][], y: number[], w: number[]): number[] {
  const k = rows[0].length;
  const A = Array.from({length: k}, () => new Array(k + 1).fill(0));
  rows.forEach((r, i) => {
    for (let p = 0; p < k; p++) {
      for (let q = 0; q < k; q++) A[p][q] += w[i] * r[p] * r[q];
      A[p][k] += w[i] * r[p] * y[i];
    }
  });
  for (let c = 0; c < k; c++) {
    let piv = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]];
    if (Math.abs(A[c][c]) < 1e-12) return new Array(k).fill(0);
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let q = c; q <= k; q++) A[r][q] -= f * A[c][q];
    }
  }
  return A.map((row, i) => row[k] / A[i][i]);
}

const mad = (xs: number[]) => { const m = median(xs); return median(xs.map((x) => Math.abs(x - m))); };
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const sd = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, xs.length - 1)); };

export type ThinkModel = {
  /** Regression coefficients on [1, labels, textChars, Fitts ID] for the median of an undisturbed decision. */
  beta: number[];
  /** Log-space σ of an undisturbed decision. */
  sigma: number;
  hesitationProb: number;
  hesitationMs: number;
  /** A decision is flagged as a hesitation when log(think / median prediction) exceeds this. */
  flagCut: number;
  /** Whether this decision is flagged as a hesitation under this model. */
  flagged(d: Decision): boolean;
};

const quantile = (xs: readonly number[], q: number): number => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = Math.min(s.length - 1, Math.max(0, q * (s.length - 1)));
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
};

const thinkRow = (d: Decision) => [1, Math.min(24, d.labels), Math.min(600, d.textChars), fittsId(d.distancePx, d.targetPx)];

/**
 * Think-time model fitted in two stages.
 *
 * 1. Undisturbed decisions: think = med · exp(σZ), med linear in [1, labels, textChars, Fitts ID]. Median regression
 *    by IRLS (robust to hesitation outliers), then repeated with the flagged decisions removed; σ from the MAD of the
 *    remaining log residuals, corrected for the truncation. A decision is flagged when its log residual exceeds
 *    `FLAG_SIGMAS` σ.
 * 2. Hesitations (think = undisturbed + H, H log-normal with median hesitationMs, σ = HESITATION_SIGMA) are not
 *    separable decision by decision, so their rate and size are fitted by indirect inference: a seeded grid search
 *    for the (rate, median) whose simulated flagged share and flagged median residual match the recorded ones,
 *    using the recorded decisions' own covariates.
 *
 * Returns undefined below 30 decisions.
 */
export const FLAG_SIGMAS = 2.5;

export function fitThinkModel(decs: readonly Decision[]): ThinkModel | undefined {
  if (decs.length < 30) return undefined;
  const rows = decs.map(thinkRow);
  const y = decs.map((d) => Math.max(1, d.thinkMs));
  const dot = (r: number[], b: number[]) => r.reduce((a, v, k) => a + v * b[k], 0);
  const irls = (idx: number[]) => {
    const R = idx.map((i) => rows[i]), Y = idx.map((i) => y[i]);
    let b = wls(R, Y, Y.map(() => 1));
    for (let it = 0; it < 25; it++) b = wls(R, Y, R.map((r, k) => 1 / Math.max(1, Math.abs(Y[k] - dot(r, b)))));
    return b;
  };
  let keep = y.map((_, i) => i);
  let beta = irls(keep);
  let sigma = 0.3, cut = Infinity;
  for (let round = 0; round < 4; round++) {
    const res = y.map((v, i) => Math.log(v / Math.max(1, dot(rows[i], beta))));
    // MAD of a normal truncated at +FLAG_SIGMAS σ above is ≈ 0.99 of the untruncated MAD; ignore the difference.
    sigma = Math.max(0.05, 1.4826 * mad(keep.map((i) => res[i])));
    cut = median(keep.map((i) => res[i])) + FLAG_SIGMAS * sigma;
    keep = y.map((_, i) => i).filter((i) => res[i] <= cut);
    beta = irls(keep);
  }
  const med = rows.map((r) => Math.max(1, dot(r, beta)));
  const res = y.map((v, i) => Math.log(v / med[i]));
  const flaggedObs = res.filter((r) => r > cut);
  const shareObs = flaggedObs.length / y.length;
  const sizeObs = flaggedObs.length ? median(flaggedObs) : cut;

  // Indirect inference for the hesitation rate and size.
  let best = {p: 0, h: 1000, loss: Infinity};
  const rand = seededRandom(0x1f2e3d);
  const z = y.map(() => [gauss(rand), gauss(rand), rand()]);
  for (let pi = 0; pi <= 40; pi++) {
    const pc = pi * 0.01;
    for (let hi = 0; hi <= 30; hi++) {
      const hc = 300 * Math.pow(1.13, hi);
      let flagged = 0;
      const sizes: number[] = [];
      for (let i = 0; i < y.length; i++) {
        let t = med[i] * Math.exp(sigma * z[i][0]);
        if (z[i][2] < pc) t += hc * Math.exp(HESITATION_SIGMA * z[i][1]);
        const r = Math.log(t / med[i]);
        if (r > cut) { flagged++; sizes.push(r); }
      }
      const share = flagged / y.length;
      const size = sizes.length ? median(sizes) : cut;
      const loss = ((share - shareObs) / 0.01) ** 2 + ((size - sizeObs) / 0.1) ** 2;
      if (loss < best.loss) best = {p: pc, h: hc, loss};
    }
  }
  const finalCut = cut;
  return {beta, sigma, hesitationProb: best.p, hesitationMs: best.h, flagCut: finalCut,
    flagged: (d) => Math.log(Math.max(1, d.thinkMs) / Math.max(1, dot(thinkRow(d), beta))) > finalCut};
}

function gauss(rand: () => number): number {
  let u = 0;
  while (u <= 1e-12) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

export type HumanFit = {
  params: HumanParams;
  /** Samples behind each fitted group. */
  samples: {decisions: number; taps: number; tinyTaps: number; keys: number; swipes: number};
  /** Parameters kept from the prior because the recordings cannot identify them. */
  keptFromPrior: (keyof HumanParams)[];
};

/**
 * Fit human-model parameters to recordings.
 *
 * - Think time: robust (median) regression by IRLS of think on [1, labels, textChars, Fitts ID], then a mean-one
 *   correction exp(σ²/2) with σ from the MAD of the log residuals. Hesitations are the decisions whose log residual
 *   exceeds 3σ (rate and median excess). Fitts' a and the reading base are not separately identifiable from
 *   think times: a is kept from the prior and the rest of the intercept goes to readBaseMs.
 * - Tap offset: median (bias) and 1.4826·MAD (σ) of the box-normalised offsets of in-box taps on normal targets.
 * - Miss-taps: share of taps outside the box on tiny targets.
 * - Typing: log-normal MLE of char→char intervals; typo rate = correction episodes per net character;
 *   correction pause = median delay before a correction minus the IKI median.
 * - Swipes: median duration normalised to a 1000 px stroke.
 */
export function fitHumanModel(recordings: readonly HumanRecording[], prior: Readonly<HumanParams> = HUMAN_PERSONAS.careful): HumanFit {
  const kept: (keyof HumanParams)[] = ['fittsA', 'tinyTargetPx', 'missReachPx', 'swipeJitterPx', 'impatienceTimeoutMs', 'rageTaps'];
  const p: HumanParams = {...prior, tapBiasFrac: [...prior.tapBiasFrac] as [number, number]};
  const decs = recordings.flatMap(decisions);

  // Think time.
  const think = fitThinkModel(decs);
  if (think) {
    // The model's jitter is mean-one: mean = median · exp(σ²/2).
    const corr = Math.exp((think.sigma * think.sigma) / 2);
    p.thinkSigma = think.sigma;
    p.readPerLabelMs = think.beta[1] * corr;
    p.readPerCharMs = think.beta[2] * corr;
    p.fittsB = think.beta[3] * corr;
    p.readBaseMs = think.beta[0] * corr - p.fittsA;
    p.hesitationProb = think.hesitationProb;
    p.hesitationMs = think.hesitationMs;
  } else kept.push('readBaseMs', 'readPerLabelMs', 'readPerCharMs', 'fittsB', 'thinkSigma', 'hesitationProb', 'hesitationMs');

  // Taps.
  const taps = recordings.flatMap((r) => r.events.filter((e): e is Extract<HumanRecordingEvent, {kind: 'tap'}> => e.kind === 'tap'));
  const side = (b: Bounds) => Math.min(b.right - b.left, b.bottom - b.top);
  const normal = taps.filter((t) => side(t.box) >= p.tinyTargetPx && pointInBox(t.box, t.at));
  const tiny = taps.filter((t) => side(t.box) < p.tinyTargetPx);
  if (normal.length >= 30) {
    const dx = normal.map((t) => (t.at[0] - (t.box.left + t.box.right) / 2) / Math.max(1, t.box.right - t.box.left));
    const dy = normal.map((t) => (t.at[1] - (t.box.top + t.box.bottom) / 2) / Math.max(1, t.box.bottom - t.box.top));
    p.tapBiasFrac = [median(dx), median(dy)];
    p.tapSigmaFrac = 1.4826 * (mad(dx) + mad(dy)) / 2;
    p.holdMs = median(taps.map((t) => t.holdMs));
  } else kept.push('tapBiasFrac', 'tapSigmaFrac', 'holdMs');
  if (tiny.length >= 30) p.missTapProb = tiny.filter((t) => !pointInBox(t.box, t.at)).length / tiny.length;
  else kept.push('missTapProb');

  // Typing.
  const keys = recordings.map(keyIntervals);
  const iki = keys.flatMap((k) => k.iki);
  if (iki.length >= 30) {
    const logs = iki.map((v) => Math.log(Math.max(1, v)));
    p.ikiMedianMs = Math.exp(mean(logs));
    p.ikiSigma = sd(logs);
    const net = keys.reduce((a, k) => a + k.chars - k.backspaces, 0);
    p.typoRate = net > 0 ? keys.reduce((a, k) => a + k.corrections, 0) / net : p.typoRate;
    const before = keys.flatMap((k) => k.beforeCorrection);
    if (before.length >= 5) p.correctionPauseMs = Math.max(0, median(before) - p.ikiMedianMs);
    else kept.push('correctionPauseMs');
  } else kept.push('ikiMedianMs', 'ikiSigma', 'typoRate', 'correctionPauseMs');

  // Swipes.
  const swipes = recordings.flatMap((r) => r.events.filter((e): e is Extract<HumanRecordingEvent, {kind: 'swipe'}> => e.kind === 'swipe'));
  if (swipes.length >= 10) {
    const norm = swipes.map((s) => {
      const a = s.path[0], b = s.path[s.path.length - 1];
      const dur = s.path.reduce((acc, q) => acc + q[2], 0);
      return dur / Math.sqrt(Math.max(50, Math.hypot(b[0] - a[0], b[1] - a[1])) / 1000);
    });
    // The duration jitter is mean-one log-normal (σ 0.2): its median is exp(−0.02).
    p.swipeMsPer1000Px = median(norm) * Math.exp(0.02);
  } else kept.push('swipeMsPer1000Px');

  return {params: p, samples: {decisions: decs.length, taps: taps.length, tinyTaps: tiny.length, keys: iki.length, swipes: swipes.length}, keptFromPrior: [...new Set(kept)]};
}

/** Convenience: features of a model simulated with the same synthetic screen stream (for H5 comparisons). */
export function simulatedFeatures(params: Readonly<HumanParams>, seed: number, decisions: number, sessions = 1): HumanFeatureSamples {
  const recs = Array.from({length: sessions}, (_, i) => simulateRecording(new SeededHumanModel(params, seed + i * 7919), {seed: seed + i * 104729, decisions}));
  return extractFeatures(recs);
}

