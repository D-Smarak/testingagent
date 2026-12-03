/**
 * W10 X1.4 — arm registry for the gym league.
 *
 * An arm is a named way of filling the explorer's plug-ins. `m9-baseline` is the frozen baseline. Later tracks add
 * `full-stack` and one ablation per mechanism by calling `registerArm()` from their own module (and listing that
 * module in `scripts/ta-bench/league.ts --arms-module`), without editing the league.
 */
import {deriveSeed, mulberry32} from '../../../contracts/src/experiment-stats.ts';
import type {ExplorePlugins, ExplorerProfile, Ranker} from '../engines/flutter/explore-driver.ts';
import {gymDefaultChecks} from './gym-checks.ts';
import type {LoopOptions, LoopResult} from './gym-explore.ts';
import type {GymShape} from './shape-model.ts';

export type ArmContext = {shape: GymShape; seed: number};

export type GymArm = {
  name: string;
  profile: ExplorerProfile;
  description: string;
  /** Which mechanism this arm adds or removes (for ablation tables). */
  mechanism?: string;
  /** Plug-ins for this run; missing ones fall back to the profile's defaults. Must be fresh per run. */
  plugins?: (ctx: ArmContext) => Partial<Omit<ExplorePlugins, 'driver'>>;
  /** Overrides of the slot's loop options (e.g. a different input sample set). */
  loop?: (ctx: ArmContext) => Partial<LoopOptions>;
  /** Reference arms (sanity checks) are reported but not counted as candidates. */
  reference?: boolean;
  /** Called once per shape before its seeds run (e.g. a warm-start pool learned on disjoint training seeds). */
  prepare?: (shape: GymShape) => Promise<void>;
  /**
   * Replaces the rule loop (`runExploreLoop`) for arms that are a different explorer, not a different plug-in set
   * (X7.4: the plain agent). It gets the same driver, checks, slot budget and sign-in recipe, and returns the same
   * result shape, so the run is scored by the same oracle matcher.
   */
  runLoop?: (plugins: ExplorePlugins, opts: LoopOptions, ctx: ArmContext) => Promise<LoopResult>;
};

const registry = new Map<string, GymArm>();

export function registerArm(arm: GymArm, opts: {replace?: boolean} = {}): GymArm {
  if (!/^[a-z0-9][a-z0-9._:-]{1,63}$/.test(arm.name)) throw new Error(`arm name "${arm.name}" must be lowercase [a-z0-9._:-]`);
  if (registry.has(arm.name) && !opts.replace) throw new Error(`arm "${arm.name}" is already registered`);
  registry.set(arm.name, arm);
  return arm;
}
export function getArm(name: string): GymArm {
  const arm = registry.get(name);
  if (!arm) throw new Error(`unknown arm "${name}" (registered: ${[...registry.keys()].join(', ')})`);
  return arm;
}
export const listArms = (): GymArm[] => [...registry.values()];

/** A seeded L2 ranker that shuffles candidates: a reference arm that shows the league can tell arms apart. */
export function shuffleRanker(seed: number): Ranker {
  const rng = mulberry32(deriveSeed(seed, 'shuffle-l2'));
  return {
    levels: ['L2'],
    rankActions: (_ctx, candidates) => {
      const xs = [...candidates];
      for (let i = xs.length - 1; i > 0; i--) { const j = (rng() * (i + 1)) | 0; [xs[i], xs[j]] = [xs[j], xs[i]]; }
      return xs;
    },
    credit: () => {},
  };
}

export const BASELINE_ARM = 'm9-baseline';

registerArm({
  name: BASELINE_ARM, profile: 'm9-baseline', mechanism: 'none',
  description: 'Frozen baseline: rule policy, map/learning/realism off; generic gym checks only.',
  plugins: () => ({checks: gymDefaultChecks()}),
});
registerArm({
  name: 'w10-defaults', profile: 'w10', mechanism: 'none', reference: true,
  description: 'A/A check: the w10 profile with every plug-in at its no-op default; must not differ from the baseline.',
  plugins: () => ({checks: gymDefaultChecks()}),
});
registerArm({
  name: 'shuffle-l2', profile: 'w10', mechanism: 'L2 random order', reference: true,
  description: 'Reference: L2 shuffles the untried controls instead of rule priority (no learning).',
  plugins: ({seed}) => ({checks: gymDefaultChecks(), ranker: shuffleRanker(seed)}),
});
