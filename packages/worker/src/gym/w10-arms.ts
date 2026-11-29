/**
 * W10 X7 — league arms built with the same factory the `w10` profile uses on devices (`buildW10PluginSet`).
 *
 *  - `full-stack`: every W10 plug-in at its default (levels `W10_DEFAULT_LEVELS`, fast mode, the twelve X4 check
 *    families plus the gym's generic symptom checks, the reward ledger wired to the ranker);
 *  - `all-levels`: the same with all five levels on, the reference for the per-level ablations;
 *  - `no-l1` … `no-l4`: `all-levels` minus one level (that level falls back to its ablation arm);
 *  - `fast-mode` / `human-mode`: `all-levels` with the human model in each mode (persona `careful`);
 *  - `*-warm`: the same arms starting from pooled statistics learned on disjoint training seeds (the coordinator's
 *    `learn_stats` pooling, the way the levels are meant to run on a fleet) — the second, different I2 attempt.
 *
 * L0 chooses the next *slot* of a campaign, so it is not an arm here: `scripts/ta-bench/w10-i2.ts` measures it with
 * the campaign planner over slots. Simulator results select and reject ideas only (Appendix G).
 */
import type {LearnStat} from '../../../contracts/src/reward.ts';
import {deriveSeed} from '../../../contracts/src/experiment-stats.ts';
import type {HumanMode, RankLevel} from '../engines/flutter/explore-driver.ts';
import {RANK_LEVELS} from '../engines/flutter/explore-rank.ts';
import {buildW10PluginSet, W10_DEFAULT_LEVELS, type W10Config, type W10PluginSet, type W10Tuning} from '../engines/flutter/explore-w10.ts';
import {registerArm, type ArmContext, type GymArm} from './arms.ts';
import {crashCheck, errorScreenCheck, api5xxCheck, stuckSpinnerCheck} from './gym-checks.ts';
import {createGym} from './gym-driver.ts';
import {runExploreLoop, type LoopResult} from './gym-explore.ts';
import {defaultSlot} from './run.ts';
import {resolvePlugins} from '../engines/flutter/explore-driver.ts';
import type {GymShape} from './shape-model.ts';

/**
 * X4 families left out on the gym: `accessibility` measures touch targets in dp and the gym reports boxes in px with no
 * device pixel ratio, so it flags every control (measured: 101 of 101 findings on the 213-route shape, seed 3, before exclusion).
 * Tier F and D run it.
 */
export const GYM_EXCLUDED_FAMILIES: readonly string[] = ['accessibility'];

/** The gym's generic symptom checks (fresh per run: the spinner check keeps state). */
export const gymSymptomChecks = () => [crashCheck, errorScreenCheck, api5xxCheck, stuckSpinnerCheck()];

export type W10ArmSpec = {levels: readonly RankLevel[]; human?: {mode: HumanMode; persona?: string}; tuning?: W10Tuning; warm?: boolean};

/** Plug-ins for one gym run of an arm spec (fresh per run). `learnStats` warm-starts the ranker. */
export function gymW10Plugins(spec: W10ArmSpec, ctx: ArmContext, learnStats?: readonly LearnStat[]): W10PluginSet {
  const config: W10Config = {levels: spec.levels, human: spec.human ?? {mode: 'fast'}, tuning: spec.tuning};
  return buildW10PluginSet({driverKind: 'gym', seed: ctx.seed, config, extraChecks: gymSymptomChecks(), excludeCheckFamilies: GYM_EXCLUDED_FAMILIES,
    learnStats: learnStats ? [...learnStats] : undefined,
    ledger: {runId: `${ctx.shape.name}:${ctx.seed}`, buildId: ctx.shape.name}});
}

// ---------------------------------------------------------------------------------------------------------------
// Warm start: pooled statistics from training seeds (disjoint from evaluation seeds 1..1000).
// ---------------------------------------------------------------------------------------------------------------

export const TRAINING_SEED_BASE = 100_000;
export const DEFAULT_TRAINING_SLOTS = 8;
const poolCache = new Map<string, LearnStat[]>();

const specKey = (spec: W10ArmSpec) => JSON.stringify({l: [...spec.levels].sort(), h: spec.human ?? null, t: spec.tuning ?? null});

/**
 * Pool the statistics of `slots` training runs on a shape, run one after another, each starting from the pool so far
 * (what a coordinator-backed fleet does). Deterministic per (shape, spec, slots); cached.
 */
export async function trainingPool(shape: GymShape, spec: W10ArmSpec, slots = DEFAULT_TRAINING_SLOTS): Promise<LearnStat[]> {
  const key = `${shape.name}|${specKey(spec)}|${slots}`;
  const hit = poolCache.get(key);
  if (hit) return hit;
  let pool: LearnStat[] = [];
  for (let i = 0; i < slots; i++) {
    const seed = TRAINING_SEED_BASE + deriveSeed(i, shape.name) % 100_000;
    const set = gymW10Plugins(spec, {shape, seed}, pool);
    const gym = createGym(shape, seed);
    await runExploreLoop(resolvePlugins('w10', gym.driver, set.plugins), {...defaultSlot(shape), seed, idle: (ms) => gym.driver.idle(ms)});
    set.reward.finish();
    await gym.driver.close();
    // Deltas of this run on top of what it imported; merge into the pool (counts add, means weighted).
    const deltas = set.ranker.exportLearnStats();
    const m = new Map(pool.map((s) => [`${s.level}|${s.key}`, s]));
    for (const d of deltas) {
      const k = `${d.level}|${d.key}`;
      const prev = m.get(k);
      m.set(k, prev ? {level: d.level, key: d.key, n: prev.n + d.n, mean: (prev.n * prev.mean + d.n * d.mean) / Math.max(1e-9, prev.n + d.n)} : {...d});
    }
    pool = [...m.values()];
  }
  poolCache.set(key, pool);
  return pool;
}

// ---------------------------------------------------------------------------------------------------------------
// Arms.
// ---------------------------------------------------------------------------------------------------------------

/** Warm arms need an async pool before the run: the league calls `prepare` once per (shape) before its seeds. */
export type PreparedArm = GymArm & {spec: W10ArmSpec; prepare?: (shape: GymShape) => Promise<void>};
const pools = new Map<string, LearnStat[]>();

export function w10Arm(name: string, spec: W10ArmSpec, description: string, mechanism: string): PreparedArm {
  const arm: PreparedArm = {
    name, profile: 'w10', description, mechanism, spec,
    plugins: (ctx) => gymW10Plugins(spec, ctx, spec.warm ? pools.get(`${ctx.shape.name}|${specKey(spec)}`) : undefined).plugins,
    ...(spec.warm ? {prepare: async (shape: GymShape) => { pools.set(`${shape.name}|${specKey(spec)}`, await trainingPool(shape, spec)); }} : {}),
  };
  return arm;
}

const ALL = RANK_LEVELS;
const without = (l: RankLevel) => ALL.filter((x) => x !== l);

export const W10_ARMS: PreparedArm[] = [
  w10Arm('full-stack', {levels: W10_DEFAULT_LEVELS}, `All W10 plug-ins at their defaults (levels ${W10_DEFAULT_LEVELS.join(',') || 'none'}; fast mode; X4 + gym checks; ledger → ranker).`, 'full stack'),
  w10Arm('all-levels', {levels: ALL}, 'Full stack with all five ranking levels on (I2 reference).', 'L0-L4'),
  ...(['L1', 'L2', 'L3', 'L4'] as const).map((l) => w10Arm(`no-${l.toLowerCase()}`, {levels: without(l)}, `all-levels without ${l} (its ablation arm).`, l)),
  w10Arm('fast-mode', {levels: ALL, human: {mode: 'fast'}}, 'all-levels, human model in fast mode (exact centre, no think time).', 'human model'),
  w10Arm('human-mode', {levels: ALL, human: {mode: 'human', persona: 'careful'}}, 'all-levels, human model in human mode (persona careful).', 'human model'),
  w10Arm('all-levels-warm', {levels: ALL, warm: true}, 'all-levels starting from statistics pooled over 8 training slots (disjoint seeds).', 'L0-L4 warm'),
  ...(['L1', 'L2', 'L3', 'L4'] as const).map((l) => w10Arm(`no-${l.toLowerCase()}-warm`, {levels: without(l), warm: true}, `all-levels-warm without ${l}.`, `${l} warm`)),
];

let registered = false;
/** Register the W10 arms in the league registry (idempotent). */
export function registerW10Arms(): PreparedArm[] {
  if (!registered) { for (const a of W10_ARMS) registerArm(a, {replace: true}); registered = true; }
  return W10_ARMS;
}
registerW10Arms();

export type {LoopResult};
