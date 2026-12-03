/**
 * W10 X0.3 — the explorer's seams.
 *
 * The core exploration loop talks to the world only through the five plug-ins below. Each has a no-op default,
 * so the loop behaves exactly like the frozen `m9-baseline` profile when a plug-in is absent. Parallel W10 tracks
 * (simulator, ranking levels, reward ledger, human model, world graph, check families) add files that implement
 * these interfaces; they do not edit the core loop.
 *
 * Rule that does not move: the explorer never grades itself. A `RewardSink` and the check registry receive
 * independent observations (route log, backend traffic, deterministic checks, clean-room replay); nothing here
 * lets a model decide that a finding is real.
 */
import {DEFAULT_EXPLORER_PROFILE, EXPLORER_PROFILES, type ExplorerProfile} from '../../../../contracts/src/index.ts';
import type {Bounds} from '../../android/diagnostics.ts';
import type {BridgeUiHealth} from '../../android/flutter-bridge.ts';
import type {DoubledLabelFinding, ExploreAction, ExploreStepAction, ScreenSize, SmallTouchTargetFinding, UnlabeledInteractiveFinding} from './explore-graph.ts';
import type {RecipeStep} from '../../../../contracts/src/world-graph.ts';

/** Explorer profiles. `m9-baseline` keeps today's behaviour runnable: map, learning and realism off. Defined in the job contract (X0.1). */
export {EXPLORER_PROFILES};
export type {ExplorerProfile};

/** X0.1: the profile a job runs: job input `explorerProfile`, else target `explorer.profile`, else `m9-baseline`. */
export function resolveExplorerProfile(jobInput?: {explorerProfile?: ExplorerProfile}, targetConfig?: {profile?: ExplorerProfile}): ExplorerProfile {
  return jobInput?.explorerProfile ?? targetConfig?.profile ?? DEFAULT_EXPLORER_PROFILE;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Driver: how the loop observes and acts on one device (Android bridge+adb, iOS/headless companion, black box,
//    or the `ta-gym` simulator).
// ---------------------------------------------------------------------------------------------------------------

export type DriverKind = 'android' | 'companion' | 'black-box' | 'gym' | 'fake';

/** One observation of the current screen, in the shape every driver can produce. */
export type DriverObservation = {
  /** Route reported by the app (route log / bridge); null when the driver cannot know it (black box). */
  route: string | null;
  /** Stable abstract state id for this screen (same id ⇔ same cell). */
  stateId: string;
  /** Actionable controls on the screen. */
  actions: ExploreAction[];
  /** Visible text labels (for checks; never secrets: drivers redact obscured fields). */
  labels: string[];
  /** Whether the app under test is in the foreground. */
  foreground: boolean;
  /** Whether the soft keyboard is shown. */
  keyboardShown?: boolean;
  /** Driver-reported UI health signals (error screen, spinners, clipped text...). */
  uiHealth?: {errorScreen?: boolean; spinners?: number; clippedText?: number; brokenImages?: number; rawErrorText?: string[]};
  /** Logical screen size. */
  screen: ScreenSize;
  /** Monotonic driver clock in ms (simulated time in the gym). */
  atMs: number;
  // --- Optional detail (X0.3, added compatibly). Drivers that cannot produce it leave it out. ---
  /** Accessibility findings extracted with the actions, and the route they were extracted on. */
  accessibility?: {route: string; smallTouchTargets: SmallTouchTargetFinding[]; unlabeledButtons: UnlabeledInteractiveFinding[];
    doubledLabels: DoubledLabelFinding[]; unlabeledInteractive: number; occludedByImeCount: number};
  /** Full render-tree health snapshot taken with this observation (batched bridges), when available. */
  healthSnapshot?: BridgeUiHealth;
  /** The driver can answer `uiHealth()` for this screen. */
  healthProbe?: boolean;
  /** The app entered this route with an argument object a plain `navigate(route)` cannot rebuild. */
  routeHasExtra?: boolean;
};

/** A deterministic, driver-observed defect raised while acting (crash, ANR, keyboard occlusion...). */
export type DriverDefect = {defectClass: string; severity: 'P0' | 'P1' | 'P2' | 'P3'; route: string; signature: string; title: string; evidenceRef?: string};

/** Screen the loop believed was showing when it asked the driver to act. */
export type DriverActContext = {route: string; stateId: string};

/** Called by a driver to capture an evidence screenshot mid-action; returns the artifact name. */
export type EvidenceShooter = (label: string, meta: {route?: string; stateId?: string; imeShown?: boolean}) => Promise<string | undefined>;

/** A persisted screenshot artifact (same shape as the worker's `evidence()` record). */
export type SavedScreenshot = {name: string; path: string; mime: string; sha256: string; size: number};

/** What happened as a direct result of one action, as the driver saw it. */
export type DriverActResult = {
  /** The driver accepted and performed the action. */
  performed: boolean;
  /** Which input path performed it. */
  inputVia?: 'bridge' | 'os' | 'sim';
  reason?: string;
  /** API operations (method + path shape, never headers/bodies) observed during the action. */
  apiOps?: {method: string; pathShape: string; status: number; ms: number}[];
  /** The app crashed, exited or lost the foreground during the action. */
  leftApp?: boolean;
  /** Wall-clock (or simulated) time the action took including settle. */
  elapsedMs: number;
  // --- Optional detail (X0.3, added compatibly). ---
  /** Driver-observed defects, in the order they were seen. */
  defects?: DriverDefect[];
  /** Text entry: whether the field accepted the typed value. */
  inputAccepted?: boolean;
  /** Keyboard state measured during the action (e.g. after focusing a field). */
  keyboardShown?: boolean;
  /** The app lost the foreground during the action (recovered by the driver). */
  foregroundLost?: boolean;
  /** The driver could not bring the app back; the loop must stop. */
  stop?: boolean;
};

export type DriverScreenshot = {ok: boolean; png?: Buffer; route?: string | null; width?: number; height?: number; reason?: string};

export interface ExploreDriver {
  readonly kind: DriverKind;
  /** Device/instance id (serial, simulator udid, gym seed id). */
  readonly deviceId: string;
  observe(signal?: AbortSignal): Promise<DriverObservation>;
  act(step: ExploreStepAction, target: ExploreAction | undefined, signal?: AbortSignal, ctx?: DriverActContext): Promise<DriverActResult>;
  screenshot(signal?: AbortSignal): Promise<DriverScreenshot>;
  /** Persist a privacy-safe screenshot into `dir` (e.g. status bar cropped on physical phones). Absent: the loop writes `screenshot()`. */
  saveScreenshot?(dir: string, name: string, signal?: AbortSignal): Promise<SavedScreenshot | undefined>;
  /** Render-tree health for the last observed screen (`DriverObservation.healthProbe`). */
  uiHealth?(signal?: AbortSignal): Promise<BridgeUiHealth | undefined>;
  /** Set by the loop: lets the driver take an evidence screenshot mid-action (counted in the loop's shot budget). */
  evidenceShooter?: EvidenceShooter;
  /** Jump straight to a route (pays nothing in the reward ledger; used by return-by-recipe fallbacks and passes). */
  navigate?(route: string, signal?: AbortSignal): Promise<{navigated: boolean; route: string | null; error?: string}>;
  /** Relaunch the app under test (own package only). */
  relaunch(signal?: AbortSignal): Promise<void>;
  /** In-app lifecycle signal (realism catalogue class A); real OS presses only where the safety class allows. */
  lifecycle?(event: 'pause' | 'resume' | 'inactive' | 'detach', signal?: AbortSignal): Promise<boolean>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// 2. World graph: cells, edges and recipes kept across runs (X2.1). Default: in-memory, forgotten after the run.
// ---------------------------------------------------------------------------------------------------------------

export type WorldCellKey = {project: string; platform: string; buildFamily: string; stateId: string};
export type WorldCell = WorldCellKey & {route: string | null; firstSeenAt: string; lastSeenAt: string; visits: number; untriedActions: number; stale: boolean};
export type WorldEdge = {fromState: string; toState: string; actionKey: string; count: number; changed: boolean};
/** Shortest replayable path to a cell, as flow v2-style steps addressed by role/position, not data text. */
export type WorldRecipe = {
  stateId: string; steps: ExploreStepAction[]; verifiedAt?: string; successRate?: number;
  /** X2.2: the same path as role/list-position steps (`world-recipes.ts`), replayable on a changed feed. */
  addressed?: RecipeStep[];
  route?: string | null;
};

export interface WorldGraph {
  /** Called once per observed screen. Returns whether the cell is new for this build. */
  recordCell(cell: {stateId: string; route: string | null; untriedActions: number}): {newForBuild: boolean; newEver: boolean};
  recordEdge(edge: Omit<WorldEdge, 'count'>): void;
  recordRecipe(recipe: WorldRecipe): void;
  /** Known cells with untried actions, for the frontier ranker (L1). */
  frontier(limit?: number): WorldCell[];
  recipeTo(stateId: string): WorldRecipe | undefined;
  /** Persist (no-op for the in-memory default). */
  flush(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Ranker: five levels (X3.3). The loop only asks L2 (action) and L3 (input) per step; L0/L1 are asked by the
//    campaign planner and the return-by-recipe logic; L4 by the human model.
// ---------------------------------------------------------------------------------------------------------------

export type RankLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';

export type RankContext = {route: string; stateId: string; step: number; seed: number};

export interface Ranker {
  /** L2: order candidate actions (best first). Default keeps the incoming (rule) order. */
  rankActions(ctx: RankContext, candidates: ExploreAction[]): ExploreAction[];
  /** L3: choose the input class/text for a field; undefined = caller's default (`ruleTextForField`). */
  chooseInput?(ctx: RankContext, field: ExploreAction): {inputClass: string; text: string} | undefined;
  /** L1: choose which known cell to return to; undefined = nearest frontier. */
  chooseFrontier?(cells: WorldCell[]): WorldCell | undefined;
  /** Credit a reward to the keys that made a decision (per level). */
  credit(level: RankLevel, key: string, reward: number): void;
  /** Which levels are enabled (for ablation reports). */
  readonly levels: readonly RankLevel[];
}

// ---------------------------------------------------------------------------------------------------------------
// 4. Reward sink: the reward ledger v2 (X3.1). Receives independent observations only.
// ---------------------------------------------------------------------------------------------------------------

export type RewardEventKind =
  | 'new-cell' | 'new-route-run' | 'new-route-ever' | 'new-feature-area' | 'new-api-op-run' | 'new-api-op-ever'
  | 'novel-screenshot' | 'candidate-finding-e0' | 'candidate-finding-e1' | 'confirmed-finding-e2' | 'confirmed-finding-e3'
  | 'accepted-finding-e5' | 'dismissed-finding' | 'productive-minute' | 'idle-minute' | 'milestone' | 'scenario-complete'
  | 'no-change' | 'left-app' | 'model-call';

export type RewardObservation = {
  kind: RewardEventKind;
  step: number;
  /** Where the evidence came from — never the explorer's own opinion. */
  source: 'route-log' | 'semantics' | 'network-tap' | 'backend-log' | 'image-hash' | 'check' | 'reproducer' | 'board' | 'ledger' | 'driver' | 'usage-meter' | 'scenario';
  /** Dedup key (route, op shape, finding signature, image hash bucket...). */
  key?: string;
  /** Ranking keys per level that should receive credit. */
  creditKeys?: Partial<Record<RankLevel, string>>;
  // --- Optional detail (W10 X7 integration, added compatibly; the reward ledger reads them). ---
  /** Driver clock (ms) of the event; drives the ledger's productive/idle minute accounting. */
  atMs?: number;
  /** How the screen was reached; only `tap` earns route rewards. */
  via?: 'tap' | 'navigate' | 'recipe' | 'relaunch' | 'deep-link';
  /** Route the event belongs to (screenshot caps per route). */
  route?: string;
};

export interface RewardSink {
  observe(event: RewardObservation): number;
  /** Total reward so far in this run. */
  total(): number;
  /**
   * The sink forwards credit to the ranker itself (the W10 reward ledger wired to `Ranker.credit`). Loops then pass
   * `creditKeys` on every event and do not call `ranker.credit` directly. Absent: the loop credits L2 itself.
   */
  readonly creditsRanker?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// 5. Human model (X6): where to touch, how long to wait, how to type.
// ---------------------------------------------------------------------------------------------------------------

export type HumanMode = 'fast' | 'human';

export interface HumanModel {
  readonly mode: HumanMode;
  /** Tap point inside a control's box (may miss-tap outside it in human mode). */
  tapPoint(box: Bounds, center: [number, number]): [number, number];
  /** Swipe path as [x, y, tMs] points. */
  swipePath(from: [number, number], to: [number, number]): [number, number, number][];
  /** Delay before acting on a freshly observed screen (reading/pointing time). */
  thinkMs(ctx: {labels: number; distancePx?: number; targetPx?: number}): number;
  /** Per-character typing plan (typos with corrections in human mode). Never logs characters. */
  typingPlan(text: string): {chars: string[]; delaysMs: number[]};
  // --- Optional (W10 X7 integration): L4 behaviour tuning behind the human model. ---
  /** Ranking key of the behaviour chosen at the last `thinkMs` (credited by the reward ledger at level L4). */
  readonly lastBehaviourKey?: string;
  /** What the step that followed the last `thinkMs` achieved (feeds the L4 behaviour optimizer). */
  afterAct?(outcome: {changed: boolean; newState: boolean; newRoute: boolean; newFindings: number; leftApp?: boolean; elapsedMs?: number}): void;
}

// ---------------------------------------------------------------------------------------------------------------
// 6. Check registry (X4.2): independent, deterministic detectors. They see observations, never the explorer state.
// ---------------------------------------------------------------------------------------------------------------

export type CheckFinding = {family: string; signature: string; severity: 'critical' | 'high' | 'medium' | 'low'; message: string; route: string | null; step: number};

export interface ExploreCheck {
  readonly family: string;
  onObservation?(obs: DriverObservation, step: number): CheckFinding[];
  onAct?(step: ExploreStepAction, result: DriverActResult, before: DriverObservation, after: DriverObservation, index: number): CheckFinding[];
}

export class CheckRegistry {
  private readonly checks: ExploreCheck[] = [];
  register(check: ExploreCheck): this { this.checks.push(check); return this; }
  list(): readonly ExploreCheck[] { return this.checks; }
  observation(obs: DriverObservation, step: number): CheckFinding[] {
    return this.checks.flatMap((c) => c.onObservation?.(obs, step) ?? []);
  }
  act(step: ExploreStepAction, result: DriverActResult, before: DriverObservation, after: DriverObservation, index: number): CheckFinding[] {
    return this.checks.flatMap((c) => c.onAct?.(step, result, before, after, index) ?? []);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// No-op defaults (the `m9-baseline` behaviour).
// ---------------------------------------------------------------------------------------------------------------

export class MemoryWorldGraph implements WorldGraph {
  private readonly cells = new Map<string, WorldCell>();
  private readonly edges = new Map<string, WorldEdge>();
  private readonly recipes = new Map<string, WorldRecipe>();
  constructor(private readonly key: Omit<WorldCellKey, 'stateId'> = {project: 'local', platform: 'any', buildFamily: 'any'}) {}
  recordCell(cell: {stateId: string; route: string | null; untriedActions: number}) {
    const now = new Date().toISOString();
    const prev = this.cells.get(cell.stateId);
    if (prev) { prev.visits += 1; prev.lastSeenAt = now; prev.untriedActions = cell.untriedActions; prev.stale = false; return {newForBuild: false, newEver: false}; }
    this.cells.set(cell.stateId, {...this.key, stateId: cell.stateId, route: cell.route, firstSeenAt: now, lastSeenAt: now, visits: 1, untriedActions: cell.untriedActions, stale: false});
    return {newForBuild: true, newEver: true};
  }
  recordEdge(edge: Omit<WorldEdge, 'count'>) {
    const k = `${edge.fromState}|${edge.actionKey}|${edge.toState}`;
    const prev = this.edges.get(k);
    if (prev) prev.count += 1; else this.edges.set(k, {...edge, count: 1});
  }
  recordRecipe(recipe: WorldRecipe) {
    const prev = this.recipes.get(recipe.stateId);
    if (!prev || recipe.steps.length < prev.steps.length) this.recipes.set(recipe.stateId, recipe);
  }
  frontier(limit = 20) {
    return [...this.cells.values()].filter((c) => c.untriedActions > 0).sort((a, b) => b.untriedActions - a.untriedActions).slice(0, limit);
  }
  recipeTo(stateId: string) { return this.recipes.get(stateId); }
  async flush() {}
}

export const ruleOrderRanker: Ranker = {
  levels: [],
  rankActions: (_ctx, candidates) => candidates,
  credit: () => {},
};

export class NullRewardSink implements RewardSink {
  observe(): number { return 0; }
  total(): number { return 0; }
}

/** Fixed-timing, exact-centre human model (realism level RL1). */
export const fixedHumanModel: HumanModel = {
  mode: 'fast',
  tapPoint: (_box, center) => center,
  swipePath: (from, to) => [[from[0], from[1], 0], [to[0], to[1], 300]],
  thinkMs: () => 0,
  typingPlan: (text) => ({chars: [...text], delaysMs: [...text].map(() => 0)}),
};

export type ExplorePlugins = {
  driver: ExploreDriver;
  world: WorldGraph;
  ranker: Ranker;
  reward: RewardSink;
  human: HumanModel;
  checks: CheckRegistry;
};

/** Fill missing plug-ins with the no-op defaults. `m9-baseline` ignores everything but the driver. */
export function resolvePlugins(profile: ExplorerProfile, driver: ExploreDriver, partial: Partial<Omit<ExplorePlugins, 'driver'>> = {}): ExplorePlugins {
  if (profile === 'm9-baseline') {
    return {driver, world: new MemoryWorldGraph(), ranker: ruleOrderRanker, reward: new NullRewardSink(), human: fixedHumanModel, checks: partial.checks ?? new CheckRegistry()};
  }
  return {
    driver,
    world: partial.world ?? new MemoryWorldGraph(),
    ranker: partial.ranker ?? ruleOrderRanker,
    reward: partial.reward ?? new NullRewardSink(),
    human: partial.human ?? fixedHumanModel,
    checks: partial.checks ?? new CheckRegistry(),
  };
}
