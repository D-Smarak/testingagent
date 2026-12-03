/**
 * W10 X1.1/X1.4 — run one arm on one gym shape for one seed, and score it against the oracle.
 *
 * Scoring uses ground truth (the oracle) and the explorer's findings; the explorer never sees either the oracle or
 * the score. A plant counts as found when it fired in the run and a check reported its symptom on its route.
 */
import {resolvePlugins} from '../engines/flutter/explore-driver.ts';
import {normalizeRoute} from '../engines/flutter/explore-graph.ts';
import {getArm, type GymArm} from './arms.ts';
import {createGym} from './gym-driver.ts';
import {runExploreLoop, type LoopOptions, type LoopResult} from './gym-explore.ts';
import type {GymShape} from './shape-model.ts';


export type Slot = Omit<LoopOptions, 'seed' | 'signal' | 'idle'>;

/** Default slot: 45 steps / 5 minutes (the live mobile slot) with the shape's own sign-in recipe and deny pattern. */
export function defaultSlot(shape: GymShape, overrides: {maxSteps?: number; minutes?: number} = {}): Slot {
  return {
    maxSteps: overrides.maxSteps ?? 45, budgetMs: Math.round((overrides.minutes ?? 5) * 60_000),
    creds: {email: shape.account.email, password: shape.account.password}, bootstrap: shape.slot?.bootstrap ?? [],
    ...(shape.slot?.denyPattern ? {denyPattern: new RegExp(shape.slot.denyPattern, 'i')} : {}),
  };
}

export type GymRunMetrics = {
  shape: string;
  arm: string;
  seed: number;
  steps: number;
  bootstrapSteps: number;
  simMs: number;
  /** Route patterns the app showed (ground truth route log), bootstrap included. */
  routes: number;
  reachableRoutes: number;
  routeShare: number;
  routesPerDeviceHour: number;
  actionsPerMinute: number;
  plantsFired: number;
  plantsFound: number;
  reachablePlants: number;
  findings: number;
  /** Findings that match no fired plant (the gym has no unplanted defects, so these are check false alarms). */
  falseFindings: number;
  apiOps: number;
  relaunches: number;
  leftApp: number;
  noChange: number;
  stopReason: LoopResult['stopReason'];
  foundPlantIds: string[];
  routeList?: string[];
  /** Reward ledger total after `finish()` (0 with the no-op sink) and per simulated device-minute. */
  reward: number;
  rewardPerDeviceMinute: number;
  /** W10 level use (decisions changed), when the arm runs the ledger. */
  levelUse?: LoopResult['levelUse'];
  /** Plain-agent arm only (X7.4): model calls and answer outcomes. */
  plainAgent?: {model: string; promptVersion: string; modelCalls: number; modelLatencyMs: number; answers: NonNullable<LoopResult['plainAgent']>['answers']; reports: number};
};

export async function runGymSlot(opts: {shape: GymShape; arm: GymArm | string; seed: number; slot?: Partial<Slot>; keepRoutes?: boolean}): Promise<GymRunMetrics> {
  const shape = opts.shape;
  const arm = typeof opts.arm === 'string' ? getArm(opts.arm) : opts.arm;
  const ctx = {shape, seed: opts.seed};
  const gym = createGym(shape, opts.seed);
  const plugins = resolvePlugins(arm.profile, gym.driver, arm.plugins?.(ctx) ?? {});
  const slot = {...defaultSlot(shape), ...opts.slot, ...arm.loop?.(ctx)};
  const loop = arm.runLoop ? (p: typeof plugins, o: LoopOptions) => arm.runLoop!(p, o, ctx) : runExploreLoop;
  const res = await loop(plugins, {...slot, seed: opts.seed, idle: (ms) => gym.driver.idle(ms)});
  // The W10 ledger closes its minute clock and credits slot (L1) totals at the end of the slot.
  (plugins.reward as {finish?: () => unknown}).finish?.();
  const reward = plugins.reward.total();
  await gym.driver.close();
  const oracle = gym.oracle;
  const visited = oracle.visitedRoutes();
  const fired = new Set(oracle.firedPlantIds());
  const found: string[] = [];
  const matched = new Set<number>();
  for (const p of shape.plants) {
    if (!fired.has(p.id)) continue;
    const route = normalizeRoute(p.route);
    const i = res.findings.findIndex((f) => f.family === p.symptom && f.route === route);
    if (i >= 0) { found.push(p.id); matched.add(i); }
  }
  const simMs = res.elapsedMs;
  return {
    shape: shape.name, arm: arm.name, seed: opts.seed, steps: res.steps, bootstrapSteps: res.bootstrapSteps, simMs,
    routes: visited.length, reachableRoutes: oracle.reachable.size, routeShare: visited.length / Math.max(1, oracle.reachable.size),
    routesPerDeviceHour: simMs > 0 ? visited.length / (simMs / 3_600_000) : 0,
    actionsPerMinute: simMs > 0 ? (res.steps + res.bootstrapSteps) / (simMs / 60_000) : 0,
    plantsFired: fired.size, plantsFound: found.length, reachablePlants: oracle.reachablePlants.length,
    findings: res.findings.length, falseFindings: res.findings.length - matched.size, apiOps: res.apiOps.length,
    relaunches: res.relaunches, leftApp: res.leftApp, noChange: res.noChange, stopReason: res.stopReason, foundPlantIds: found,
    ...(opts.keepRoutes ? {routeList: visited} : {}),
    reward, rewardPerDeviceMinute: simMs > 0 ? reward / (simMs / 60_000) : 0,
    ...(res.levelUse ? {levelUse: res.levelUse} : {}),
    ...(res.plainAgent ? {plainAgent: {model: res.plainAgent.model, promptVersion: res.plainAgent.promptVersion, modelCalls: res.plainAgent.modelCalls,
      modelLatencyMs: res.plainAgent.modelLatencyMs, answers: res.plainAgent.answers, reports: res.plainAgent.reports}} : {}),
  };
}
