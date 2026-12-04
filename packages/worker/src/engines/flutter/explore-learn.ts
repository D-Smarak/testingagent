import fs from 'node:fs';
import path from 'node:path';
import {actionRole, normalizeRoute, normalizeTextForHash, type ExploreAction, type ExploreStepAction} from './explore-graph.ts';
import {RewardLedger, type RewardObservation, type RewardRankLevel} from '../../../../contracts/src/reward.ts';
import type {RewardSink} from './explore-driver.ts';

/**
 * Continuous self-learning for the explorer (Android and iOS share this module). Two learners, both persisted
 * across runs as small JSON files under `.state/learn/` (no model calls, no tokens):
 *
 * 1. `ActionValueLearner` ranks candidate actions. It keeps a running mean reward per *abstract* action
 *    (normalized route × control kind × label tokens), so what it learns on one build carries over to the next
 *    even when ids, coordinates and data change. Selection is UCB1 with an optimistic prior for never-seen
 *    actions, so it still explores. Old evidence decays between runs (the app changes).
 *
 * 2. `BehaviourOptimizer` tunes the human-simulation parameters (think time, tap hold, swipe duration, settle
 *    wait). Each parameter is a small discrete bandit; the reward is "the step had an observable effect" minus a
 *    time cost, so it converges to the fastest settings that the app still reacts to reliably (fewer flaky,
 *    wasted steps and less wall-clock per useful step).
 *
 * The reward signal (`stepReward`) is the same for both platforms and is recorded per step in the run evidence.
 */

export type StepOutcome = {
  newState: boolean;
  newRoute: boolean;
  changed: boolean;
  /** Oracle findings first seen on this step (crash, Flutter error, ui-health issue, error text, dead control). */
  newFindings: number;
  /** New distinct API operations seen in the app log or network trace on this step. */
  newApiOps?: number;
  /** The app left the foreground, crashed or needed a relaunch after this step. */
  leftApp?: boolean;
  /** Step wall-clock (ms) — used only by the behaviour optimizer. */
  elapsedMs?: number;
};

/** v1 weights, kept for the iOS path (`explore-ios.ts`) and the v1 tests. The Android path moves to `stepRewardV2`. */
export const REWARD_WEIGHTS = {newState: 1, newRoute: 2, finding: 3, apiOp: 0.5, noChange: -0.25, leftApp: -1} as const;

export function stepReward(o: StepOutcome): number {
  let r = 0;
  if (o.newState) r += REWARD_WEIGHTS.newState;
  if (o.newRoute) r += REWARD_WEIGHTS.newRoute;
  r += REWARD_WEIGHTS.finding * Math.min(3, Math.max(0, o.newFindings));
  r += REWARD_WEIGHTS.apiOp * Math.min(4, Math.max(0, o.newApiOps ?? 0));
  if (!o.changed) r += REWARD_WEIGHTS.noChange;
  if (o.leftApp) r += REWARD_WEIGHTS.leftApp;
  return r;
}

/**
 * v2 step outcome: the v1 flags plus the dedup keys the reward ledger v2 needs. Every extra field is optional; without
 * keys the adapter falls back to per-step keys (v1 semantics: the caller's own `newState`/`newRoute` flags dedup).
 */
export type StepOutcomeV2 = StepOutcome & {
  /** Abstract state id of the screen after the step (`abstractStateHash`). */
  stateId?: string;
  /** Route after the step, from the route log. */
  route?: string;
  /** How the screen was reached; anything but `tap` earns no route reward. */
  via?: RewardObservation['via'];
  /** API operations seen during the step: `METHOD /path/:id` from `pathShape`. */
  apiOps?: string[];
  /** Signatures of check findings that fired on this step (E1 candidates). */
  findingSignatures?: string[];
  /** Perceptual hash of the step's screenshot when the novelty index judged it novel. */
  novelShotHash?: string;
  /** Driver clock after the step. */
  atMs?: number;
};

/** Translate one step outcome into ledger observations (all from driver-side, independent sources). */
export function stepObservations(step: number, o: StepOutcomeV2, creditKeys?: Partial<Record<RewardRankLevel, string>>): RewardObservation[] {
  const base = {step, creditKeys, atMs: o.atMs};
  const out: RewardObservation[] = [];
  if (o.newState) out.push({...base, kind: 'new-cell', source: 'semantics', key: o.stateId ?? `legacy-step:${step}`});
  if (o.newRoute) out.push({...base, kind: 'new-route-run', source: 'route-log', key: o.route ? normalizeRoute(o.route) : `legacy-step:${step}`, via: o.via ?? 'tap'});
  const sigs = o.findingSignatures ?? Array.from({length: Math.max(0, o.newFindings)}, (_, i) => `legacy-step:${step}:${i}`);
  for (const sig of sigs) out.push({...base, kind: 'candidate-finding-e1', source: 'check', key: sig});
  const ops = o.apiOps ?? Array.from({length: Math.max(0, o.newApiOps ?? 0)}, (_, i) => `legacy-step:${step}:${i}`);
  for (const op of ops) out.push({...base, kind: 'new-api-op-run', source: 'network-tap', key: op});
  if (o.novelShotHash) out.push({...base, kind: 'novel-screenshot', source: 'image-hash', key: o.novelShotHash, route: o.route ? normalizeRoute(o.route) : undefined});
  if (!o.changed) out.push({...base, kind: 'no-change', source: 'driver'});
  if (o.leftApp) out.push({...base, kind: 'left-app', source: 'driver'});
  return out;
}

/**
 * Drop-in v2 replacement for `stepReward`: feeds the step into the ledger (which applies Appendix A's dedup, caps
 * and minute accounting) and returns what this step paid, for `ActionValueLearner.observe`.
 */
export function stepRewardV2(ledger: RewardLedger, step: number, o: StepOutcomeV2, creditKeys?: Partial<Record<RewardRankLevel, string>>): number {
  let r = 0;
  for (const obs of stepObservations(step, o, creditKeys)) r += ledger.observe(obs);
  return Math.round(r * 1e6) / 1e6;
}

/** Compile-time check that the ledger satisfies the explorer seam. */
export const rewardLedgerAsSink = (ledger: RewardLedger): RewardSink => ledger;

/** The extractor's fallback label for a control with no text (`button@(232,1228)`, explore-graph.ts). */
const POSITIONAL_LABEL = /^[a-z]+@\(-?\d+,-?\d+\)$/i;

/** Abstract key for a concrete step: stable across builds, data and coordinates. */
export function abstractActionKey(route: string, step: ExploreStepAction, action?: Pick<ExploreAction, 'kind' | 'label' | 'hint' | 'identifier'>): string {
  const r = normalizeRoute(route);
  if (step.kind === 'tap' || step.kind === 'type' || step.kind === 'long-press' || step.kind === 'double-tap') {
    const raw = action?.identifier || action?.label || action?.hint || step.label || '';
    // A control with no text has only its position: without it every unlabeled icon on a route (e.g. all bottom-nav
    // tabs before their semantics load) shares one key, so one dead icon poisons the rest. Use the same 40 px
    // bucket as the graph's control key (`pos_x_y`).
    const text = !raw || POSITIONAL_LABEL.test(raw.trim())
      ? `pos_${Math.round(step.center[0] / 40)}_${Math.round(step.center[1] / 40)}`
      : normalizeTextForHash(raw).split(' ').slice(0, 4).join(' ');
    return `${r}|${step.kind}|${action?.kind ?? 'tap'}|${text}`;
  }
  if (step.kind === 'scroll' || step.kind === 'swipe') return `${r}|${step.kind}|${step.direction}`;
  return `${r}|${step.kind}`;
}

/** Columns × rows of the coarse screen grid the tiered key uses instead of label text. */
export const TIERED_GRID = {cols: 4, rows: 8} as const;

/**
 * Key for the opt-in `learning: 'tiered'` mode: route × step kind × control kind × rule role × coarse screen cell, with
 * no label text. Content labels (post titles, user names, tags) made every list item an unseen key carrying the
 * optimistic prior, which pulled the plain learner into content graphs (P3 1204); here the n-th post card on a route
 * is one key whatever it says. Non-control steps (scroll, back, relaunch...) keep the plain key.
 */
export function tieredActionKey(route: string, step: ExploreStepAction, action: Pick<ExploreAction, 'kind' | 'value' | 'center' | 'label'> | undefined, screen: {width: number; height: number}): string {
  if (!(step.kind === 'tap' || step.kind === 'type' || step.kind === 'long-press' || step.kind === 'double-tap')) return abstractActionKey(route, step);
  const [x, y] = action?.center ?? step.center;
  const col = Math.min(TIERED_GRID.cols - 1, Math.max(0, Math.floor((x / Math.max(1, screen.width)) * TIERED_GRID.cols)));
  const row = Math.min(TIERED_GRID.rows - 1, Math.max(0, Math.floor((y / Math.max(1, screen.height)) * TIERED_GRID.rows)));
  const role = action ? actionRole(action, screen.height) : 'unknown';
  return `${normalizeRoute(route)}|${step.kind}|${action?.kind ?? 'tap'}|${role}|c${col}r${row}`;
}

type Stat = {n: number; mean: number; last: number};
type LearnFile = {schemaVersion: 1; runs: number; updatedAt: string; actions: Record<string, Stat>; behaviour: Record<string, Record<string, Stat>>};

const empty = (): LearnFile => ({schemaVersion: 1, runs: 0, updatedAt: new Date(0).toISOString(), actions: {}, behaviour: {}});

export class LearnStore {
  data: LearnFile;
  constructor(readonly file: string, opts: {decay?: number} = {}) {
    let loaded: LearnFile = empty();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed?.schemaVersion === 1) loaded = parsed;
    } catch {}
    // Between runs, shrink the evidence count (not the mean) so old beliefs can be overturned quickly.
    const decay = opts.decay ?? 0.8;
    for (const s of Object.values(loaded.actions)) s.n = Math.min(s.n * decay, 50);
    for (const p of Object.values(loaded.behaviour)) for (const s of Object.values(p)) s.n = Math.min(s.n * decay, 50);
    loaded.runs++;
    this.data = loaded;
  }
  /** A store that is never read from or written to disk (simulator runs, tests, coordinator-backed stats). */
  static inMemory(): LearnStore { return new LearnStore(''); }
  save() {
    if (!this.file) return;
    this.data.updatedAt = new Date().toISOString();
    // Bound the file: keep the 4000 most-evidenced action keys.
    const entries = Object.entries(this.data.actions);
    if (entries.length > 4000) this.data.actions = Object.fromEntries(entries.sort((a, b) => b[1].n - a[1].n).slice(0, 4000));
    fs.mkdirSync(path.dirname(this.file), {recursive: true});
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data) + '\n');
    fs.renameSync(tmp, this.file);
  }
}

function update(stat: Stat | undefined, reward: number): Stat {
  const s = stat ?? {n: 0, mean: 0, last: 0};
  s.n += 1;
  s.mean += (reward - s.mean) / s.n;
  s.last = reward;
  return s;
}

export class ActionValueLearner {
  /** Optimistic prior for unseen abstract actions (≈ "probably reveals a new state"). */
  prior = 1.2;
  c = 0.9;
  private steps = 0;
  constructor(private readonly store: LearnStore) {}

  value(key: string): {mean: number; n: number} {
    const s = this.store.data.actions[key];
    return s ? {mean: s.mean, n: s.n} : {mean: this.prior, n: 0};
  }

  /** UCB1 score; never-seen keys get the prior plus the full exploration bonus. */
  score(key: string): number {
    const {mean, n} = this.value(key);
    const total = Math.max(2, this.steps + Object.keys(this.store.data.actions).length);
    return mean + this.c * Math.sqrt(Math.log(total) / (n + 1));
  }

  /** Pick the best candidate by score; ties keep the incoming (rule) order, so the rule policy is the tiebreaker. */
  rank<T>(candidates: T[], keyOf: (c: T) => string): {best?: T; scores: {key: string; score: number}[]} {
    const scored = candidates.map((c, i) => ({c, i, key: keyOf(c), score: this.score(keyOf(c))}));
    scored.sort((a, b) => b.score - a.score || a.i - b.i);
    return {best: scored[0]?.c, scores: scored.slice(0, 8).map(s => ({key: s.key, score: Number(s.score.toFixed(3))}))};
  }

  observe(key: string, reward: number) {
    this.steps++;
    this.store.data.actions[key] = update(this.store.data.actions[key], reward);
  }
}

/** Human-simulation parameters, each a discrete set of arms. Values are ms. */
export const BEHAVIOUR_ARMS: Readonly<Record<'thinkMs' | 'tapHoldMs' | 'swipeMs' | 'settleMs', readonly number[]>> = {
  thinkMs: [250, 600, 1100, 1800],
  tapHoldMs: [45, 80, 130],
  swipeMs: [180, 320, 520],
  settleMs: [350, 700, 1200],
};
export type BehaviourParams = Record<keyof typeof BEHAVIOUR_ARMS, number>;

export class BehaviourOptimizer {
  c = 0.6;
  private pulls = 0;
  /**
   * `objective` replaces the default reward (fast mode: effect minus time) — used by the L4 human-mode objective.
   */
  constructor(private readonly store: LearnStore, private readonly rand: () => number = Math.random, private readonly objective?: (params: BehaviourParams, o: StepOutcome) => number) {}

  private arms(param: keyof typeof BEHAVIOUR_ARMS) {
    return (this.store.data.behaviour[param] ??= {});
  }

  /** UCB per parameter; unseen arms are tried first in a random order (so no parameter is fixed by the default). */
  choose(): BehaviourParams {
    this.pulls++;
    const out = {} as BehaviourParams;
    for (const param of Object.keys(BEHAVIOUR_ARMS) as (keyof typeof BEHAVIOUR_ARMS)[]) {
      const stats = this.arms(param);
      const values = BEHAVIOUR_ARMS[param];
      const unseen = values.filter(v => !stats[String(v)] || stats[String(v)].n < 1);
      if (unseen.length) { out[param] = unseen[Math.floor(this.rand() * unseen.length)]; continue; }
      const total = Object.values(stats).reduce((a, s) => a + s.n, 0);
      let best = values[0], bestScore = -Infinity;
      for (const v of values) {
        const s = stats[String(v)];
        const score = s.mean + this.c * Math.sqrt(Math.log(Math.max(2, total)) / s.n);
        if (score > bestScore) { bestScore = score; best = v; }
      }
      out[param] = best;
    }
    return out;
  }

  /** Reward: effect (1/0) plus a small bonus for new states, minus time spent (per 4 s). */
  observe(params: BehaviourParams, o: StepOutcome, which: (keyof typeof BEHAVIOUR_ARMS)[] = Object.keys(BEHAVIOUR_ARMS) as any) {
    const reward = this.objective ? this.objective(params, o) : (o.changed ? 1 : 0) + (o.newState ? 0.3 : 0) - (o.leftApp ? 1 : 0) - (o.elapsedMs ?? 0) / 4000;
    for (const param of which) {
      const stats = this.arms(param);
      stats[String(params[param])] = update(stats[String(params[param])], reward);
    }
  }

  /** Current best (exploit-only) parameters, for reports. */
  best(): Partial<BehaviourParams> {
    const out: Partial<BehaviourParams> = {};
    for (const param of Object.keys(BEHAVIOUR_ARMS) as (keyof typeof BEHAVIOUR_ARMS)[]) {
      const stats = Object.entries(this.arms(param)).filter(([, s]) => s.n >= 1);
      if (stats.length) out[param] = Number(stats.sort((a, b) => b[1].mean - a[1].mean)[0][0]);
    }
    return out;
  }
}

/** Human-like pointer geometry: jittered tap point inside the target box, eased curved swipe paths. */
export function humanTapPoint(box: {left: number; top: number; right: number; bottom: number}, center: [number, number], rand: () => number = Math.random): [number, number] {
  const w = Math.max(1, box.right - box.left), h = Math.max(1, box.bottom - box.top);
  const gauss = () => (rand() + rand() + rand() - 1.5) / 1.5; // ≈ N(0, 0.33²), bounded to ±1
  const x = Math.min(box.right - 2, Math.max(box.left + 2, center[0] + gauss() * w * 0.18));
  const y = Math.min(box.bottom - 2, Math.max(box.top + 2, center[1] + gauss() * h * 0.18));
  return [Math.round(x), Math.round(y)];
}

export function humanSwipePath(from: [number, number], to: [number, number], durationMs: number, rand: () => number = Math.random): [number, number, number][] {
  const steps = Math.max(6, Math.min(30, Math.round(durationMs / 16)));
  const bend = (rand() - 0.5) * 0.12 * Math.hypot(to[0] - from[0], to[1] - from[1]);
  const nx = -(to[1] - from[1]), ny = to[0] - from[0];
  const len = Math.hypot(nx, ny) || 1;
  const points: [number, number, number][] = [[from[0], from[1], 0]];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // ease-in-out
    const arc = Math.sin(Math.PI * t) * bend;
    points.push([from[0] + (to[0] - from[0]) * e + (nx / len) * arc, from[1] + (to[1] - from[1]) * e + (ny / len) * arc, durationMs / steps]);
  }
  return points;
}
