/**
 * W10 X6.2 — human model v1, and X6.1 (shared part) — `humanInputFor()`, the human model for every driver.
 *
 * Implements the `HumanModel` seam of `explore-driver.ts` in two modes:
 *
 * - `fast`  — the seam's `fixedHumanModel` (realism level RL1): exact centres, zero think time, no typos. Today's
 *             `BehaviourOptimizer` tunes towards speed; fast mode keeps that objective available unchanged.
 * - `human` — a seeded motor model (RL2). Every random draw comes from one seeded generator, so the same seed and
 *             the same call sequence give the same taps, delays and typing plans.
 *
 * Model (starting constants; X6.4 `fitHumanModel` refits them from recorded sessions):
 *
 * - Pointing time, Fitts' law (Shannon form): MT = a + b · log2(D/W + 1). D = distance to the target centre, W =
 *   target width along the approach (smaller box side), both in px. Defaults a = 120 ms, b = 150 ms/bit, inside the
 *   range reported for finger pointing on touchscreens (MacKenzie 1992; Bi, Li & Zhai 2013, "FFitts law").
 * - Reading time: readBase + perLabel · min(labels, 24) + perChar · min(textChars, 600), multiplied by a
 *   mean-one log-normal jitter (σ = thinkSigma).
 * - Hesitation: with probability hesitationProb a decision gets an extra log-normal pause (median hesitationMs,
 *   σ = HESITATION_SIGMA). Pauses are set a few times longer than a typical decision so recordings can identify them.
 * - Tap offset: 2-D Gaussian around the centre, σ = tapSigmaFrac × box side, plus a persona bias (one-thumb). The
 *   point is clipped into the box. A miss-tap (probability missTapProb) lands outside the box when the target is
 *   tiny (smaller side < tinyTargetPx), and on the outer edge ring inside the box otherwise.
 * - Typing: per character, inter-key intervals ~ log-normal (median ikiMedianMs, σ ikiSigma; Palin et al. 2019 report
 *   a mean IKI of about 240 ms on phones). Typos are adjacent-key confusions on a QWERTY layout (ASCII letters and
 *   digits only); the typist notices after 0–2 more characters, pauses, backspaces and retypes. A plan always
 *   resolves to the intended text (`applyTypingPlan`). Characters are never logged: `typingSummary` reports only
 *   counts and timings.
 * - Swipes: minimum-jerk position profile s(τ) = 10τ³ − 15τ⁴ + 6τ⁵ (Flash & Hogan 1985) along a slightly curved path
 *   with perpendicular jitter; duration from the persona's fling speed. Points are `[x, y, dtMs]`, dt being the
 *   delay since the previous point (what the companion's `ext.testingagent.swipe` replays).
 * - Impatience: when a control has not reacted after impatienceTimeoutMs, the user taps it again (rage taps).
 *
 * Personas are frozen parameter sets (`HUMAN_PERSONAS`).
 */
import type {Bounds} from '../../android/diagnostics.ts';
import {fixedHumanModel, type DriverKind, type HumanMode, type HumanModel} from './explore-driver.ts';
import {BEHAVIOUR_ARMS, type BehaviourParams} from './explore-learn.ts';

// ---------------------------------------------------------------------------------------------------------------
// Seeded randomness
// ---------------------------------------------------------------------------------------------------------------

export type Rand = () => number;

/** mulberry32: small, fast, seedable; good enough for simulation (not for secrets). */
export function seededRandom(seed: number): Rand {
  let s = (Math.floor(seed) >>> 0) || 0x9e3779b9;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal by Box–Muller. */
export function gaussian(rand: Rand): number {
  let u = 0;
  while (u <= 1e-12) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/** Log-normal draw with the given median and log-space σ. */
export function logNormal(rand: Rand, median: number, sigma: number): number {
  return median * Math.exp(sigma * gaussian(rand));
}

/** Log-normal multiplier with mean 1 (so linear fits of the deterministic part stay unbiased). */
export function meanOneJitter(rand: Rand, sigma: number): number {
  return Math.exp(sigma * gaussian(rand) - (sigma * sigma) / 2);
}

// ---------------------------------------------------------------------------------------------------------------
// Parameters and personas
// ---------------------------------------------------------------------------------------------------------------

export type HumanParams = {
  /** Fitts intercept (ms). */
  fittsA: number;
  /** Fitts slope (ms per bit). */
  fittsB: number;
  /** Reading: fixed orientation cost (ms). */
  readBaseMs: number;
  /** Reading: per visible label (ms), up to 24 labels. */
  readPerLabelMs: number;
  /** Reading: per character of visible text (ms), up to 600 characters. */
  readPerCharMs: number;
  /** Log-space σ of the mean-one think-time jitter. */
  thinkSigma: number;
  /** Probability of an extra hesitation pause per decision. */
  hesitationProb: number;
  /** Median hesitation pause (ms). */
  hesitationMs: number;
  /** Tap offset σ as a fraction of the box side. */
  tapSigmaFrac: number;
  /** Constant tap bias as a fraction of the box side ([+x right, +y down]); one-thumb users drift to the thumb. */
  tapBiasFrac: [number, number];
  /** Miss-tap probability per tap. */
  missTapProb: number;
  /** A target whose smaller side is below this (px) is tiny: a miss lands outside it. */
  tinyTargetPx: number;
  /** How far outside a tiny box a miss can land (px). */
  missReachPx: number;
  /** Median tap hold (ms). */
  holdMs: number;
  /** Median inter-key interval (ms). */
  ikiMedianMs: number;
  /** Log-space σ of the inter-key interval. */
  ikiSigma: number;
  /** Probability per typeable character of an adjacent-key typo. */
  typoRate: number;
  /** Median pause before correcting a typo (ms). */
  correctionPauseMs: number;
  /** Median swipe / fling duration for a 1000 px stroke (ms); scales with √distance. */
  swipeMsPer1000Px: number;
  /** Perpendicular jitter of swipe points (px, σ). */
  swipeJitterPx: number;
  /** A control that has not reacted after this long gets tapped again (ms). */
  impatienceTimeoutMs: number;
  /** Extra taps on a slow control once impatient. */
  rageTaps: number;
};

/** Log-space σ of a hesitation pause. */
export const HESITATION_SIGMA = 0.4;

export const HUMAN_PERSONA_NAMES = ['careful', 'hurried', 'elderly', 'power-user', 'one-thumb'] as const;
export type HumanPersona = typeof HUMAN_PERSONA_NAMES[number];

const base: HumanParams = Object.freeze({
  fittsA: 120, fittsB: 150,
  readBaseMs: 350, readPerLabelMs: 60, readPerCharMs: 2, thinkSigma: 0.3,
  hesitationProb: 0.08, hesitationMs: 3500,
  tapSigmaFrac: 0.12, tapBiasFrac: [0, 0] as [number, number], missTapProb: 0.02, tinyTargetPx: 100, missReachPx: 24, holdMs: 85,
  ikiMedianMs: 240, ikiSigma: 0.35, typoRate: 0.03, correctionPauseMs: 450,
  swipeMsPer1000Px: 380, swipeJitterPx: 2.5,
  impatienceTimeoutMs: 2500, rageTaps: 2,
}) as HumanParams;

const persona = (p: Partial<HumanParams>): Readonly<HumanParams> => Object.freeze({...base, ...p, tapBiasFrac: Object.freeze([...(p.tapBiasFrac ?? base.tapBiasFrac)]) as [number, number]});

/** Frozen persona table. Values are starting points; X6.4 calibrates them against recorded sessions. */
export const HUMAN_PERSONAS: Readonly<Record<HumanPersona, Readonly<HumanParams>>> = Object.freeze({
  careful: persona({readPerLabelMs: 80, readPerCharMs: 3, hesitationProb: 0.12, hesitationMs: 4000, tapSigmaFrac: 0.09, missTapProb: 0.01, ikiMedianMs: 300, typoRate: 0.015, swipeMsPer1000Px: 480, impatienceTimeoutMs: 5000, rageTaps: 1}),
  hurried: persona({fittsA: 90, fittsB: 120, readBaseMs: 180, readPerLabelMs: 30, readPerCharMs: 1, hesitationProb: 0.04, hesitationMs: 2200, tapSigmaFrac: 0.17, missTapProb: 0.05, holdMs: 60, ikiMedianMs: 170, typoRate: 0.06, correctionPauseMs: 300, swipeMsPer1000Px: 230, swipeJitterPx: 4, impatienceTimeoutMs: 1200, rageTaps: 3}),
  elderly: persona({fittsA: 220, fittsB: 260, readBaseMs: 700, readPerLabelMs: 120, readPerCharMs: 5, thinkSigma: 0.35, hesitationProb: 0.2, hesitationMs: 6000, tapSigmaFrac: 0.16, missTapProb: 0.06, missReachPx: 36, holdMs: 140, ikiMedianMs: 520, ikiSigma: 0.45, typoRate: 0.05, correctionPauseMs: 900, swipeMsPer1000Px: 650, swipeJitterPx: 5, impatienceTimeoutMs: 6000, rageTaps: 1}),
  'power-user': persona({fittsA: 80, fittsB: 100, readBaseMs: 150, readPerLabelMs: 20, readPerCharMs: 0.6, thinkSigma: 0.25, hesitationProb: 0.03, hesitationMs: 1800, tapSigmaFrac: 0.1, missTapProb: 0.01, holdMs: 55, ikiMedianMs: 140, ikiSigma: 0.3, typoRate: 0.02, correctionPauseMs: 220, swipeMsPer1000Px: 200, impatienceTimeoutMs: 1500, rageTaps: 2}),
  'one-thumb': persona({fittsB: 190, tapSigmaFrac: 0.15, tapBiasFrac: [0.08, 0.1], missTapProb: 0.04, ikiMedianMs: 330, typoRate: 0.045, swipeMsPer1000Px: 420, swipeJitterPx: 4}),
});

export function personaParams(name: string | undefined): Readonly<HumanParams> {
  if (!name) return HUMAN_PERSONAS.careful;
  const p = (HUMAN_PERSONAS as Record<string, Readonly<HumanParams>>)[name];
  if (!p) throw new Error(`unknown human persona '${name}' (known: ${HUMAN_PERSONA_NAMES.join(', ')})`);
  return p;
}

// ---------------------------------------------------------------------------------------------------------------
// Typing support
// ---------------------------------------------------------------------------------------------------------------

/** Backspace in a typing plan's `chars`. */
export const BACKSPACE = '\b';

const QWERTY_ROWS = ['1234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const KEY_POS = new Map<string, [number, number]>();
QWERTY_ROWS.forEach((row, r) => [...row].forEach((ch, c) => KEY_POS.set(ch, [r, c + r * 0.5])));

/** Keys physically next to `ch` on a QWERTY phone keyboard (same case as `ch`); empty for non-ASCII. */
export function adjacentKeys(ch: string): string[] {
  const lower = ch.toLowerCase();
  const pos = KEY_POS.get(lower);
  if (!pos) return [];
  const out: string[] = [];
  for (const [k, [r, c]] of KEY_POS) {
    if (k === lower) continue;
    if (Math.abs(r - pos[0]) <= 1 && Math.abs(c - pos[1]) <= 1.01) out.push(ch === lower ? k : k.toUpperCase());
  }
  return out;
}

/** Text a plan produces when replayed key by key (`\b` deletes one code point). */
export function applyTypingPlan(chars: readonly string[]): string {
  const out: string[] = [];
  for (const c of chars) {
    if (c === BACKSPACE) out.pop(); else out.push(c);
  }
  return out.join('');
}

export type TypingSummary = {keys: number; typed: number; backspaces: number; corrections: number; totalMs: number; meanIkiMs: number};

/** Loggable view of a typing plan: counts and timings only, never characters. */
export function typingSummary(plan: {chars: readonly string[]; delaysMs: readonly number[]}): TypingSummary {
  let backspaces = 0, corrections = 0, prevBack = false;
  for (const c of plan.chars) {
    const back = c === BACKSPACE;
    if (back) { backspaces++; if (!prevBack) corrections++; }
    prevBack = back;
  }
  const totalMs = plan.delaysMs.reduce((a, b) => a + b, 0);
  return {keys: plan.chars.length, typed: plan.chars.length - backspaces, backspaces, corrections, totalMs: Math.round(totalMs),
    meanIkiMs: plan.chars.length ? Math.round(totalMs / plan.chars.length) : 0};
}

// ---------------------------------------------------------------------------------------------------------------
// The seeded human model
// ---------------------------------------------------------------------------------------------------------------

export type HumanModelOptions = {
  /** The driver can deliver a pointer path; otherwise swipes collapse to a straight stroke (adb, XCUITest). */
  pointerPaths?: boolean;
  /** Swipe durations the driver accepts (adb broker allowlist); the stroke duration snaps to the nearest one. */
  swipeDurationsMs?: readonly number[];
  /** The driver can press backspace; otherwise typing plans carry no typos (timing stays human). */
  backspace?: boolean;
};

export type ThinkContext = {labels: number; distancePx?: number; targetPx?: number; textChars?: number};

/** Fitts' law index of difficulty (bits), Shannon form. */
export function fittsId(distancePx: number, targetPx: number): number {
  return Math.log2(Math.max(0, distancePx) / Math.max(1, targetPx) + 1);
}

export class SeededHumanModel implements HumanModel {
  readonly mode: HumanMode = 'human';
  readonly params: Readonly<HumanParams>;
  private readonly rand: Rand;
  /** Decisions that drew a hesitation (for reports; never characters). */
  hesitations = 0;
  decisions = 0;

  constructor(params: Readonly<HumanParams>, seed: number, readonly options: HumanModelOptions = {}) {
    this.params = params;
    this.rand = seededRandom(seed);
  }

  /** Deterministic part of the pointing time (ms). */
  pointingMs(distancePx: number, targetPx: number): number {
    return this.params.fittsA + this.params.fittsB * fittsId(distancePx, targetPx);
  }

  /** Deterministic part of the reading time (ms). */
  readingMs(labels: number, textChars = 0): number {
    const p = this.params;
    return p.readBaseMs + p.readPerLabelMs * Math.min(24, Math.max(0, labels)) + p.readPerCharMs * Math.min(600, Math.max(0, textChars));
  }

  /** Deterministic part of a decision's delay: reading plus pointing (no jitter, no hesitation). */
  expectedThinkMs(ctx: ThinkContext): number {
    const pointing = ctx.distancePx !== undefined && ctx.targetPx !== undefined ? this.pointingMs(ctx.distancePx, ctx.targetPx) : this.params.fittsA;
    return this.readingMs(ctx.labels, ctx.textChars) + pointing;
  }

  thinkMs(ctx: ThinkContext): number {
    this.decisions++;
    let ms = this.expectedThinkMs(ctx) * meanOneJitter(this.rand, this.params.thinkSigma);
    if (this.rand() < this.params.hesitationProb) {
      this.hesitations++;
      ms += logNormal(this.rand, this.params.hesitationMs, HESITATION_SIGMA);
    }
    return Math.round(ms);
  }

  tapPoint(box: Bounds, center: [number, number]): [number, number] {
    const p = this.params;
    const w = Math.max(1, box.right - box.left), h = Math.max(1, box.bottom - box.top);
    const tiny = Math.min(w, h) < p.tinyTargetPx;
    if (this.rand() < p.missTapProb) {
      if (tiny) {
        // Outside the box, beside a random edge, within missReachPx.
        const edge = Math.floor(this.rand() * 4);
        const out = 1 + this.rand() * (p.missReachPx - 1);
        const along = this.rand();
        const x = edge === 0 ? box.left - out : edge === 1 ? box.right + out : box.left + along * w;
        const y = edge === 2 ? box.top - out : edge === 3 ? box.bottom + out : box.top + along * h;
        return [Math.round(x), Math.round(y)];
      }
      // Edge ring inside the box (outer 15%).
      const angle = 2 * Math.PI * this.rand();
      const r = 0.85 + 0.15 * this.rand();
      return clipInto(box, [center[0] + Math.cos(angle) * r * (w / 2), center[1] + Math.sin(angle) * r * (h / 2)]);
    }
    const x = center[0] + (p.tapBiasFrac[0] + gaussian(this.rand) * p.tapSigmaFrac) * w;
    const y = center[1] + (p.tapBiasFrac[1] + gaussian(this.rand) * p.tapSigmaFrac) * h;
    return clipInto(box, [x, y]);
  }

  /** Tap hold (ms). */
  holdMs(): number {
    return Math.round(Math.max(30, logNormal(this.rand, this.params.holdMs, 0.25)));
  }

  /** Stroke duration (ms) for a swipe of this length. */
  swipeDurationMs(distancePx: number): number {
    const raw = this.params.swipeMsPer1000Px * Math.sqrt(Math.max(50, distancePx) / 1000) * meanOneJitter(this.rand, 0.2);
    const allowed = this.options.swipeDurationsMs;
    if (!allowed?.length) return Math.round(Math.max(80, raw));
    return allowed.reduce((best, d) => (Math.abs(d - raw) < Math.abs(best - raw) ? d : best), allowed[0]);
  }

  swipePath(from: [number, number], to: [number, number]): [number, number, number][] {
    const dx = to[0] - from[0], dy = to[1] - from[1];
    const dist = Math.hypot(dx, dy);
    const duration = this.swipeDurationMs(dist);
    if (this.options.pointerPaths === false) return [[from[0], from[1], 0], [to[0], to[1], duration]];
    const steps = Math.max(8, Math.min(60, Math.round(duration / 12)));
    const len = dist || 1;
    const nx = -dy / len, ny = dx / len;
    const bend = gaussian(this.rand) * 0.04 * dist;
    const points: [number, number, number][] = [[from[0], from[1], 0]];
    for (let i = 1; i <= steps; i++) {
      const tau = i / steps;
      const s = minimumJerk(tau);
      const arc = Math.sin(Math.PI * s) * bend;
      const jitter = i === steps ? 0 : gaussian(this.rand) * this.params.swipeJitterPx;
      points.push([from[0] + dx * s + nx * (arc + jitter), from[1] + dy * s + ny * (arc + jitter), duration / steps]);
    }
    return points;
  }

  typingPlan(text: string): {chars: string[]; delaysMs: number[]} {
    const p = this.params;
    const intended = [...text];
    const chars: string[] = [];
    const delaysMs: number[] = [];
    const key = (c: string, extra = 0) => { chars.push(c); delaysMs.push(Math.round(logNormal(this.rand, p.ikiMedianMs, p.ikiSigma) + extra)); };
    const typos = this.options.backspace !== false;
    let i = 0;
    while (i < intended.length) {
      const ch = intended[i];
      const neighbours = typos ? adjacentKeys(ch) : [];
      if (neighbours.length && this.rand() < p.typoRate) {
        // Wrong key, then 0–2 more correct characters before noticing; pause; backspace them all; continue.
        key(neighbours[Math.floor(this.rand() * neighbours.length)]);
        const more = Math.min(intended.length - i - 1, Math.floor(this.rand() * 3));
        for (let k = 1; k <= more; k++) key(intended[i + k]);
        for (let k = 0; k <= more; k++) key(BACKSPACE, k === 0 ? logNormal(this.rand, p.correctionPauseMs, 0.3) : 0);
      }
      key(ch);
      i++;
    }
    return {chars, delaysMs};
  }

  /** Impatience on a slow control: extra taps once the wait passes the timeout, with their intervals (ms). */
  impatience(waitedMs: number): {extraTaps: number; intervalsMs: number[]} {
    if (waitedMs < this.params.impatienceTimeoutMs) return {extraTaps: 0, intervalsMs: []};
    const intervalsMs = Array.from({length: this.params.rageTaps}, () => Math.round(Math.max(60, logNormal(this.rand, 180, 0.3))));
    return {extraTaps: this.params.rageTaps, intervalsMs};
  }
}

/** Minimum-jerk position profile on τ ∈ [0, 1]. Peak velocity is 1.875 × mean velocity, at τ = 0.5. */
export function minimumJerk(tau: number): number {
  const t = Math.min(1, Math.max(0, tau));
  return t * t * t * (10 - 15 * t + 6 * t * t);
}

function clipInto(box: Bounds, [x, y]: [number, number]): [number, number] {
  const m = Math.min(2, Math.floor((box.right - box.left) / 4), Math.floor((box.bottom - box.top) / 4));
  return [Math.round(Math.min(box.right - m, Math.max(box.left + m, x))), Math.round(Math.min(box.bottom - m, Math.max(box.top + m, y)))];
}

/** True when the point lies inside the box (edges included). */
export function pointInBox(box: Bounds, [x, y]: [number, number]): boolean {
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

// ---------------------------------------------------------------------------------------------------------------
// X6.1 — one human model for every driver
// ---------------------------------------------------------------------------------------------------------------

/**
 * What each driver's input path can deliver, today. Android goes through the locked `DeviceBroker`: `input tap`,
 * `input swipe` with durations 350/650/750 ms only, and keyevents BACK/ENTER/TAB/SEARCH (no DEL, so no backspace);
 * its Flutter-drawn targets may also go through the companion. The companion (`ext.testingagent.tap/swipe` +
 * `enterText`) replays full pointer paths with real timestamps, but `enterText` only inserts, so no backspace.
 * The black-box driver uses OS input like Android. The gym and the fake driver simulate everything.
 *
 * The iOS explorer (`packages/worker/src/ios/explore-ios.ts`) still calls `humanTapPoint`/`humanSwipePath` directly;
 * moving it behind this seam is a `cross-path:mac-lab` change, not made here.
 */
export const HUMAN_DRIVER_CAPS: Readonly<Record<DriverKind, Readonly<Required<Pick<HumanModelOptions, 'pointerPaths' | 'backspace'>> & {swipeDurationsMs?: readonly number[]}>>> = Object.freeze({
  android: Object.freeze({pointerPaths: false, backspace: false, swipeDurationsMs: Object.freeze([350, 650, 750])}),
  companion: Object.freeze({pointerPaths: true, backspace: false}),
  'black-box': Object.freeze({pointerPaths: false, backspace: false, swipeDurationsMs: Object.freeze([350, 650, 750])}),
  gym: Object.freeze({pointerPaths: true, backspace: true}),
  fake: Object.freeze({pointerPaths: true, backspace: true}),
});

/**
 * The human model for a driver. Fast mode returns the seam's `fixedHumanModel` itself (bit-for-bit RL1 parity with
 * the `m9-baseline` profile). Human mode returns a `SeededHumanModel` for the persona, shaped to what the driver's
 * input path can deliver.
 */
export function humanInputFor(driverKind: DriverKind, mode: HumanMode, personaName: string = 'careful', seed = 1): HumanModel {
  if (mode === 'fast') return fixedHumanModel;
  const caps = HUMAN_DRIVER_CAPS[driverKind];
  if (!caps) throw new Error(`unknown driver kind '${driverKind}'`);
  return new SeededHumanModel(personaParams(personaName), seed, {pointerPaths: caps.pointerPaths, backspace: caps.backspace, swipeDurationsMs: caps.swipeDurationsMs});
}

/**
 * L4 behaviour tuning behind the seam: apply a `BehaviourOptimizer` choice to a persona. The optimizer's think arm
 * becomes the reading base, its swipe arm the stroke speed and its hold arm the median hold. Settle time stays a
 * driver concern.
 */
export function paramsWithBehaviour(params: Readonly<HumanParams>, choice: Partial<BehaviourParams>): Readonly<HumanParams> {
  const pick = (k: keyof typeof BEHAVIOUR_ARMS, v: number | undefined) => (v !== undefined && BEHAVIOUR_ARMS[k].includes(v) ? v : undefined);
  const think = pick('thinkMs', choice.thinkMs), hold = pick('tapHoldMs', choice.tapHoldMs), swipe = pick('swipeMs', choice.swipeMs);
  return Object.freeze({
    ...params,
    tapBiasFrac: [...params.tapBiasFrac] as [number, number],
    ...(think !== undefined ? {readBaseMs: think} : {}),
    ...(hold !== undefined ? {holdMs: hold} : {}),
    // A 600 px stroke (a typical scroll) takes the optimizer's swipe duration.
    ...(swipe !== undefined ? {swipeMsPer1000Px: swipe / Math.sqrt(0.6)} : {}),
  });
}
