/**
 * W10 X7 integration — the `w10` explorer profile's plug-ins, built in one place.
 *
 * `resolvePlugins('w10', …)` alone still falls back to the no-op defaults (that keeps the X0.3 seams honest). This
 * factory is what turns the profile on, for the Android setup and for the gym league alike:
 *
 *  - ranker: `LevelRanker` with the levels from config (default `W10_DEFAULT_LEVELS`: every level the I2 measurement
 *    kept; `W10_REJECTED_LEVELS` records the ones it switched off and why);
 *  - reward: the reward ledger v2 (`RewardLedger`), wired to `ranker.credit` through its `onCredit`, behind a sink that
 *    tells the loops it credits the ranker itself (`creditsRanker`), so they pass `creditKeys` instead of crediting L2;
 *  - world graph: the coordinator-backed `RemoteWorldGraph` on synthetic lanes only (the same lane gate the coordinator
 *    enforces, `worldGraphLaneAllowed`), else the in-memory graph; an unreachable coordinator also falls back;
 *  - human model: `humanInputFor(driver.kind, mode, persona, seed)` (mode default `fast`), wrapped so L4 can tune the
 *    pre-action wait (`BehaviourHumanModel`);
 *  - checks: `registerDefaultChecks(new CheckRegistry())` (the twelve X4 families), plus any extra checks the caller
 *    passes (the gym adds its generic symptom checks).
 *
 * Rule that does not move: the explorer never grades itself. The ledger is fed by the loops from independent sources
 * (route log, semantics, network tap, image hash, deterministic checks, driver, usage meter) only.
 */
import {REWARD_V2_WEIGHTS, RewardLedger, RewardMemory, type RewardSummary, type RewardWeights} from '../../../../contracts/src/reward.ts';
import {buildFamilyOf, worldGraphLaneAllowed} from '../../../../contracts/src/world-graph.ts';
import {defaultCheckFamilies, registerDefaultChecks} from './checks/index.ts';
import {
  CheckRegistry, MemoryWorldGraph, type DriverKind, type ExploreCheck, type ExplorePlugins, type HumanMode, type HumanModel, type RankLevel, type Ranker,
  type RewardObservation, type RewardSink, type WorldCell, type WorldGraph,
} from './explore-driver.ts';
import {normalizeRoute, type ExploreAction, type ExploreStepAction, type ScreenGraph} from './explore-graph.ts';
import {humanInputFor, SeededHumanModel} from './explore-human.ts';
import {abstractActionKey, type BehaviourParams} from './explore-learn.ts';
import {LevelRanker, RANK_LEVELS, type Arm, type LevelRankerOptions} from './explore-rank.ts';
import {RemoteWorldGraph, type WorldTransport} from './world-graph-remote.ts';

/**
 * Levels the `w10` profile turns on by default. Set from the I2 measurement on the gym (Tier S, 30 seeds × 5 shapes,
 * `scripts/ta-bench/w10-i2.ts`, evidence `.state/reports/fleet/W10/X7-integrate/`): a level stays on only if the 95%
 * interval of routes reached excluded no effect. None did after two different attempts, so none is on by default; a
 * target can still opt in with `explorer.rankLevels` (an experiment, not a default).
 */
export const W10_DEFAULT_LEVELS: readonly RankLevel[] = [];

/** Levels the I2 measurement rejected (two different attempts, plan rule 5), with the reason. */
export const W10_REJECTED_LEVELS: Readonly<Partial<Record<RankLevel, string>>> = Object.freeze({
  L0: 'I2 Tier S: 12-slot campaigns, Thompson vs uniform rotation, cold and warm: campaign routes ratio 1.00 [1.00, 1.00] both attempts',
  L1: 'I2 Tier S: cold and warm attempts, routes ratio 1.00 [1.00, 1.00]; the rule rarely leaves a screen with frontier left in a 45-step slot',
  L2: 'I2 Tier S: cold 1.00 [0.93, 1.00] (worse on deep-list and wide-tab), warm 1.00 [1.00, 1.11] (wins on the 213-route shape, wide-tab and maze; loses on deep-list). Post hoc per-seed suite score: warm 1.044 [1.033, 1.064], a candidate for a pre-registered re-test',
  L3: 'I2 Tier S: cold and warm attempts, routes ratio 1.00 [1.00, 1.00]; few text fields per slot. Post hoc per-seed suite score: warm 1.014 [1.004, 1.031]',
  L4: 'I2 Tier S: no route gain in either attempt; reward per device-minute worse (cold -1.08 [-1.46, -0.98]): its wait is pure cost in the simulator',
});

export type W10HumanConfig = {mode?: HumanMode; persona?: string};

export type W10Config = {
  /** Enabled ranking levels (default `W10_DEFAULT_LEVELS`). */
  levels?: readonly RankLevel[];
  human?: W10HumanConfig;
  /** Reward weights (default the locked `REWARD_V2_WEIGHTS`; only X7 experiments judged on outside measures change them). */
  weights?: RewardWeights;
  /** Ranker options passed through (L0 arms, floor, stores). */
  ranker?: Omit<LevelRankerOptions, 'levels' | 'seed'>;
  /** Exploration constants (X7.2 tunables). */
  tuning?: W10Tuning;
};

/** Numeric knobs the X7 tuning loop may move (inside the locked bounds file). Reward weights are not among them. */
export type W10Tuning = {
  /** L2 UCB exploration constant (`BackoffActionLearner.c`). */
  l2C?: number;
  /** L2 optimistic prior for unseen keys. */
  l2Prior?: number;
  /** L2 back-off pseudo-count. */
  l2Shrink?: number;
  /** L3 UCB exploration constant. */
  l3C?: number;
  /** L4 UCB exploration constant (both objectives). */
  l4C?: number;
  /** Human model: multiplier on the persona's miss-tap probability (human mode only). */
  humanMissTapScale?: number;
  /** Human model: multiplier on the persona's think time (human mode only). */
  humanThinkScale?: number;
};

/** What a run used, for job details and scorecard arms (traceable). */
export type W10RunInfo = {
  profile: 'w10';
  levels: RankLevel[];
  rejectedLevels: Partial<Record<RankLevel, string>>;
  human: {mode: HumanMode; persona: string};
  world: {kind: 'remote' | 'memory'; reason?: string};
  checks: string[];
  rewardVersion: string;
  tuning: W10Tuning;
};

// ---------------------------------------------------------------------------------------------------------------
// Reward sink over the ledger.
// ---------------------------------------------------------------------------------------------------------------

/** The reward ledger behind the seam; credit goes to the ranker through the ledger's `onCredit`. */
export class W10RewardSink implements RewardSink {
  readonly creditsRanker = true;
  private lastAtMs: number | undefined;
  constructor(readonly ledger: RewardLedger) {}
  observe(event: RewardObservation): number {
    if (event.atMs !== undefined && Number.isFinite(event.atMs)) this.lastAtMs = Math.max(this.lastAtMs ?? event.atMs, event.atMs);
    return this.ledger.observe(event);
  }
  total(): number { return this.ledger.total(); }
  /** Close the minute clock (at the last event time by default) and credit slot (L1) and campaign (L0) totals. */
  finish(atMs?: number): RewardSummary { return this.ledger.finish(atMs ?? this.lastAtMs); }
}

// ---------------------------------------------------------------------------------------------------------------
// Human model with L4 behaviour tuning.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Wraps the per-driver human model. With L4 on, each decision draws behaviour parameters from the L4 optimizer
 * (`DualBehaviour`, objective by mode) and the optimizer's think arm sets the pre-action wait: in fast mode it is the
 * whole wait, in human mode it replaces the persona's reading base. With L4 off the wrapped model is used unchanged
 * (the ablation arm: fixed defaults).
 */
export class BehaviourHumanModel implements HumanModel {
  readonly mode: HumanMode;
  private last: BehaviourParams | undefined;
  lastBehaviourKey: string | undefined;
  constructor(readonly base: HumanModel, private readonly ranker: LevelRanker, private readonly opts: {thinkScale?: number} = {}) {
    this.mode = base.mode;
  }
  tapPoint(box: Parameters<HumanModel['tapPoint']>[0], center: [number, number]): [number, number] { return this.base.tapPoint(box, center); }
  swipePath(from: [number, number], to: [number, number]) { return this.base.swipePath(from, to); }
  typingPlan(text: string) { return this.base.typingPlan(text); }
  thinkMs(ctx: {labels: number; distancePx?: number; targetPx?: number}): number {
    const scale = this.opts.thinkScale ?? 1;
    const baseMs = Math.round(this.base.thinkMs(ctx) * scale);
    if (!this.ranker.enabled('L4')) { this.last = undefined; this.lastBehaviourKey = undefined; return baseMs; }
    const p = this.ranker.behaviour.choose(this.mode);
    this.last = p;
    this.lastBehaviourKey = `${this.mode}|thinkMs=${p.thinkMs}`;
    if (this.mode === 'fast') return p.thinkMs;
    const readBase = this.base instanceof SeededHumanModel ? this.base.params.readBaseMs : 0;
    return Math.max(0, Math.round(baseMs - readBase * scale + p.thinkMs));
  }
  afterAct(o: {changed: boolean; newState: boolean; newRoute: boolean; newFindings: number; leftApp?: boolean; elapsedMs?: number}) {
    if (!this.last || !this.ranker.enabled('L4')) return;
    this.ranker.behaviour.observe(this.mode, this.last, {changed: o.changed, newState: o.newState, newRoute: o.newRoute, newFindings: o.newFindings, leftApp: o.leftApp, elapsedMs: o.elapsedMs});
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Factory.
// ---------------------------------------------------------------------------------------------------------------

export type W10PluginSet = {
  plugins: Omit<ExplorePlugins, 'driver'>;
  ranker: LevelRanker;
  reward: W10RewardSink;
  human: BehaviourHumanModel;
  info: W10RunInfo;
};

/** Apply X7.2 tunables to a fresh ranker (only the constants the registry names). */
export function applyRankerTuning(ranker: LevelRanker, t: W10Tuning = {}) {
  if (t.l2C !== undefined) ranker.actions.c = t.l2C;
  if (t.l2Prior !== undefined) ranker.actions.prior = t.l2Prior;
  if (t.l2Shrink !== undefined) ranker.actions.shrink = t.l2Shrink;
  if (t.l3C !== undefined) ranker.inputs.c = t.l3C;
  if (t.l4C !== undefined) { ranker.behaviour.fast.c = t.l4C; ranker.behaviour.human.c = t.l4C; }
}

/** Human model for a driver kind with the X7.2 human tunables applied (human mode only; fast mode is exact). */
export function tunedHumanInput(driverKind: DriverKind, mode: HumanMode, persona: string, seed: number, t: W10Tuning = {}): HumanModel {
  const base = humanInputFor(driverKind, mode, persona, seed);
  if (mode !== 'human' || !(base instanceof SeededHumanModel) || t.humanMissTapScale === undefined) return base;
  const params = {...base.params, tapBiasFrac: [...base.params.tapBiasFrac] as [number, number], missTapProb: Math.min(1, Math.max(0, base.params.missTapProb * t.humanMissTapScale))};
  return new SeededHumanModel(params, seed, base.options);
}

/**
 * Synchronous core of the factory: everything but opening the remote world graph. The gym uses it directly (its
 * world graph is always in memory); `buildW10Plugins` opens the remote graph first on synthetic lanes.
 */
export function buildW10PluginSet(o: {
  driverKind: DriverKind;
  seed: number;
  config?: W10Config;
  world?: WorldGraph;
  worldInfo?: W10RunInfo['world'];
  /** Extra deterministic checks registered after the default families. */
  extraChecks?: readonly ExploreCheck[];
  /** Ledger identity and shared dedup memory (campaign slots share build/campaign/ever scopes). */
  ledger?: {runId?: string; buildId?: string; campaignId?: string; arm?: string; memory?: RewardMemory};
  /** Pooled L0–L4 statistics to start from (`learn_stats`, e.g. from the coordinator or earlier slots). */
  learnStats?: Parameters<LevelRanker['importLearnStats']>[0];
  /** Skip the twelve X4 families (gym ablations that only want the generic symptom checks). */
  noDefaultChecks?: boolean;
  /** X4 families to leave out (the gym has no device pixel ratio, so it leaves out `accessibility`). */
  excludeCheckFamilies?: readonly string[];
}): W10PluginSet {
  const cfg = o.config ?? {};
  const levels = [...(cfg.levels ?? W10_DEFAULT_LEVELS)].filter((l): l is RankLevel => (RANK_LEVELS as readonly string[]).includes(l));
  const ranker = new LevelRanker({...cfg.ranker, levels, seed: o.seed});
  applyRankerTuning(ranker, cfg.tuning);
  if (o.learnStats?.length) ranker.importLearnStats(o.learnStats);
  const ledger = new RewardLedger({...o.ledger, weights: cfg.weights ?? REWARD_V2_WEIGHTS, onCredit: (level, key, r) => ranker.credit(level, key, r)});
  const reward = new W10RewardSink(ledger);
  const mode: HumanMode = cfg.human?.mode ?? 'fast';
  const persona = cfg.human?.persona ?? 'careful';
  const human = new BehaviourHumanModel(tunedHumanInput(o.driverKind, mode, persona, o.seed, cfg.tuning), ranker, {thinkScale: mode === 'human' ? cfg.tuning?.humanThinkScale : undefined});
  const families = defaultCheckFamilies().map((f) => f.family).filter((f) => !(o.excludeCheckFamilies ?? []).includes(f));
  const checks = o.noDefaultChecks ? new CheckRegistry() : registerDefaultChecks(new CheckRegistry(), o.excludeCheckFamilies?.length ? families : undefined);
  for (const c of o.extraChecks ?? []) checks.register(c);
  const world = o.world ?? new MemoryWorldGraph({project: 'local', platform: o.driverKind, buildFamily: 'any'});
  const rejectedLevels = Object.fromEntries(Object.entries(W10_REJECTED_LEVELS).filter(([l]) => !levels.includes(l as RankLevel)));
  return {
    plugins: {world, ranker, reward, human, checks},
    ranker, reward, human,
    info: {
      profile: 'w10', levels, rejectedLevels, human: {mode, persona}, world: o.worldInfo ?? {kind: 'memory'},
      checks: checks.list().map((c) => c.family), rewardVersion: ledger.weights.version, tuning: {...cfg.tuning},
    },
  };
}

/**
 * The `w10` plug-ins for a real run. `coordinator` is the world-graph transport (default: the worker's coordinator
 * API); the remote graph is used only on a synthetic lane (`job.environment.kind` = `local` or `qa`) and falls back to memory
 * when the coordinator cannot be reached.
 */
export async function buildW10Plugins(o: {
  driver: {kind: DriverKind};
  job: any;
  target?: {id?: string; explorer?: {rankLevels?: RankLevel[]; human?: W10HumanConfig}};
  seed: number;
  coordinator?: WorldTransport;
  packageName?: string;
  buildId?: string;
  config?: W10Config;
}): Promise<W10PluginSet> {
  const explorer = o.target?.explorer ?? {};
  const config: W10Config = {...o.config, levels: o.config?.levels ?? explorer.rankLevels, human: o.config?.human ?? explorer.human};
  const platform = o.driver.kind === 'android' ? 'android' : o.driver.kind === 'companion' ? 'ios' : o.driver.kind === 'gym' ? 'gym' : 'headless';
  let world: WorldGraph | undefined;
  let worldInfo: W10RunInfo['world'] = {kind: 'memory', reason: 'not a synthetic lane'};
  const buildId = (o.buildId ?? o.job?.input?.buildSha256 ?? 'build').toString().slice(0, 100);
  if (worldGraphLaneAllowed(o.job?.environment?.kind) && o.job?.id && o.job?.fence) {
    const opened = await RemoteWorldGraph.open({
      job: {id: o.job.id, fence: o.job.fence}, project: o.job.project?.name, platform,
      buildFamily: buildFamilyOf({platform, packageName: o.packageName}), buildId, ...(o.coordinator ? {transport: o.coordinator} : {}),
    });
    world = opened.graph;
    worldInfo = opened.remote ? {kind: 'remote'} : {kind: 'memory', reason: opened.reason ?? 'coordinator unreachable'};
  }
  return buildW10PluginSet({driverKind: o.driver.kind, seed: o.seed, config, world, worldInfo,
    ledger: {runId: String(o.job?.id ?? 'run'), buildId}});
}

// ---------------------------------------------------------------------------------------------------------------
// Loop helpers shared by the core loop and the gym loop (no-ops unless the ranker has the level on).
// ---------------------------------------------------------------------------------------------------------------

/** L2 credit key of a performed step: the abstract key `LevelRanker.rankActions` scores (route|kind|control|label). */
export function l2KeyFor(route: string, action: ExploreStepAction, target?: ExploreAction): string {
  return abstractActionKey(route, action, target);
}

export function isLevelRanker(r: Ranker): r is LevelRanker { return r instanceof LevelRanker; }

/**
 * L2 candidate set: the controls the ranker may reorder in place of the rule pick `target`. L2 only reorders among
 * actions the rule walker would count as progress: controls never tried on this route (nor in this state). When the
 * rule pick is itself not route-new (a BFS hop toward the frontier, a back step, or a re-tap on a new state of a
 * visited route), L2 keeps it: an already-exercised control whose reward came from earlier visits must not replace a
 * frontier or BFS move (P9 `0179921a-seed-1`: L2 looped a post/comments/tag/user cluster and never reached the tabs).
 */
export function l2Candidates(graph: ScreenGraph, stateId: string, route: string, actions: readonly ExploreAction[], target: ExploreAction): ExploreAction[] {
  const tried = graph.states.get(stateId)?.triedActionKeys;
  const routeDone = graph.routeTried.get(normalizeRoute(route));
  const node = graph.states.get(stateId);
  const fresh = (a: ExploreAction) => !tried?.has(a.controlKey) && !routeDone?.has(a.controlKey) && (!node || graph.isUntried(node, a.controlKey));
  if (!fresh(target)) return [target];
  return [target, ...actions.filter(a => a !== target && a.enabled && fresh(a))];
}

/** The rule pick wants to leave this screen (BFS hop, back or relaunch): the moment L1 may choose where to go. */
export const RULE_LEAVES_SCREEN = /^Rule (BFS|backtrack|recovery)/;

/**
 * L1: when the rule policy would leave the current screen, let the ranker choose which known frontier cell to head
 * for, and return the first hop of the shortest observed path to it. `undefined` keeps the rule pick (nearest
 * frontier, the ablation arm), as does a chosen cell with no observed path.
 */
export function frontierHop(graph: ScreenGraph, fromState: string, actions: ExploreAction[], ranker: Ranker):
  {action: Extract<ExploreStepAction, {kind: 'tap'}>; target: ExploreAction; cell: WorldCell} | undefined {
  if (!ranker.chooseFrontier || !ranker.levels.includes('L1')) return undefined;
  const cells: WorldCell[] = [];
  for (const node of graph.states.values()) {
    if (node.stateId === fromState) continue;
    const untried = node.actionKeys.filter((k) => graph.isUntried(node, k)).length;
    if (untried <= 0) continue;
    // Step-clock stand-in for wall time: one step = one minute in `frontierScores`' staleness term.
    const seen = new Date(node.firstSeenStep * 60_000).toISOString();
    cells.push({project: 'run', platform: 'any', buildFamily: 'any', stateId: node.stateId, route: node.route, firstSeenAt: seen, lastSeenAt: seen,
      visits: node.visits, untriedActions: untried, stale: false});
  }
  if (!cells.length) return undefined;
  const chosen = ranker.chooseFrontier(cells);
  if (!chosen) return undefined;
  // BFS over changed edges for the first hop toward the chosen cell.
  const queue: {state: string; first?: string}[] = [{state: fromState}];
  const seenStates = new Set([fromState]);
  while (queue.length) {
    const cur = queue.shift()!;
    if (cur.state === chosen.stateId && cur.first) {
      const target = actions.find((a) => a.controlKey === cur.first && a.kind !== 'textField' && a.enabled);
      if (!target) return undefined;
      return {action: {kind: 'tap', actionId: target.id, label: target.label, center: target.center, selector: target.selector}, target, cell: chosen};
    }
    for (const e of graph.edges) {
      if (e.fromState !== cur.state || !e.changed || seenStates.has(e.toState)) continue;
      seenStates.add(e.toState);
      queue.push({state: e.toState, first: cur.first ?? e.actionKey});
    }
  }
  return undefined;
}

/** L1 credit key of a frontier choice. */
export const l1KeyFor = (cell: Pick<WorldCell, 'route'>) => `frontier:${normalizeRoute(cell.route)}`;

/** L0 arms for a campaign: feature areas (and optionally personas) as `Arm`-like keys. */
export function areaArms(areas: readonly string[]): Arm[] {
  return areas.map((area) => ({key: `area=${area}`, strategy: 'rule', persona: 'default', accountRole: 'default', deviceClass: 'any', featureArea: area}));
}
