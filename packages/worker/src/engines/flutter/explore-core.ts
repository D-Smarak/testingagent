/**
 * W10 X0.3/X0.4 — the mobile explorer's core loop, driver-neutral.
 *
 * The loop observes and acts only through `ExplorePlugins` (driver, world graph, ranker, reward sink, human model,
 * check registry; `explore-driver.ts`). In the `m9-baseline` profile the plug-ins are the no-op defaults, so the loop
 * behaves exactly like the pre-W10 explorer: rule order, no world-graph persistence, no reward, exact-centre taps.
 * Moved from `explore.ts` (`observe`, `performAction`, `runBootstrap`, unauthenticated pre-pass and the three arms).
 */
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {
  formatFeatureContext,
  type Assertion,
  type CapturedScreen,
  type ExplorerProfile,
  type FlutterExplorerConfig,
  type MobileBootstrapStep,
  type MobileExploreInput,
} from '../../../../contracts/src/index.ts';
import type {BridgeUiHealth} from '../../android/flutter-bridge.ts';
import {availableMemoryBytes} from '../../platform/memory.ts';
import {evidence, state, stepEvent} from '../../runtime.ts';
import type {EngineContext} from '../types.ts';
import {MobileAiPlanner, buildSetOfMarkImage, resolvePlaceholders, shouldConsultAi, shouldUseSetOfMark, type AiPlannedStep, type ExploreCreds} from './explore-ai.ts';
import {routeInRegion} from '../../../../contracts/src/campaigns.ts';
import {NoveltyIndex, perceptualHash} from '../../../../contracts/src/reward-signals.ts';
import type {RewardSummary} from '../../../../contracts/src/reward.ts';
import type {CheckFinding, DriverActResult, DriverObservation, ExploreDriver, ExplorePlugins, RankLevel, RewardObservation, SavedScreenshot} from './explore-driver.ts';
import {runFastCheckWalk, type WalkerSnapshot} from './explore-fastcheck.ts';
import {
  ScreenGraph,
  actionPriority,
  normalizeRoute,
  routePatternMatches,
  type DoubledLabelFinding,
  type ExploreAction,
  type ExploreStepAction,
  type ExploreStepRecord,
  type ScreenSize,
  type SmallTouchTargetFinding,
  type UnlabeledInteractiveFinding,
  ruleTextForField,
} from './explore-graph.ts';
import {abstractActionKey, ActionValueLearner, LearnStore, stepReward, tieredActionKey} from './explore-learn.ts';
import {M7Explore, parseM7Input, systemOnePlan} from './explore-m7.ts';
import {DecisionCardCollector, type StepTimingRecord, type UiHealthSnapshotEntry, type VisitedRouteSnapshot} from './explore-oracles.ts';
import {shotRoute, stepsToScreen} from './explore-report.ts';
import {captureTargetMemorySnapshot, sliceTargetMemory} from './memory-reflect.ts';
import type {NavGraph} from '../../../../contracts/src/route-unlockers.ts';
import {planRouteUnlockers} from '../../../../contracts/src/route-unlockers.ts';
import {annotateStep, buildRecipes, replayRecipe, type AddressedRecord} from './world-recipes.ts';
import {GoalSteer, type GoalCoverage} from './explore-goals.ts';
import {FeatureTracker} from './explore-features.ts';
import {CarryOver, collectRun, coordinatorExploreMemory, learnedLine, type CarryOverSummary, type ExploreMemoryStore} from './explore-memory.ts';
import {frontierHop, l1KeyFor, l2Candidates, l2KeyFor, RULE_LEAVES_SCREEN, W10RewardSink} from './explore-w10.ts';
import {RealismScheduler, realismDeviceFor, realismOff, realismSleepFor, resolveRealismConfig, withLifecycle, type RealismLoopSummary} from './explore-realism.ts';
import type {RealismDevice, RealismEnv} from './realism/index.ts';
import {bootstrapTapTarget, bootstrapTypeTarget, signedInWithoutRoute} from './explore-bootstrap.ts';

const slug = (s: string) => s.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'root';
export {slug as exploreSlug};

export type ExploreSnapshot = WalkerSnapshot & {rawLabels: string[]};
export type PerformActionResult = {after: ExploreSnapshot; changed: boolean; defects: string[]; stop?: boolean};
export type MaybeSnapMeta = {route?: string; stateId?: string; imeShown?: boolean; displayMode?: string};

export type ExploreCoreOptions = {
  job: any;
  input: MobileExploreInput;
  cfg: FlutterExplorerConfig;
  ctx: EngineContext;
  signal?: AbortSignal;
  profile: ExplorerProfile;
  plugins: ExplorePlugins;
  /** Evidence directory for screenshots. */
  dir: string;
  deviceProfile: string;
  /** Action geometry (the driver's screen). */
  screen: ScreenSize;
  runStartMs: number;
  deadline: number;
  maxSteps: number;
  maxMinutes: number;
  goals: string[];
  creds: ExploreCreds;
  /** Display mode the run starts in (M7 display variant, else `1x-light`). */
  initialDisplayMode: string;
  /** Target id used to name the C6 learner store (`learn/<target>-android.json`). */
  targetId?: string;
  /** D-43: learner store name for a W10 arm (`<target>-<tag>`); default `targetId`. */
  learnerStore?: string;
  /** Store override for driver-neutral runs. Coordinator jobs use the private artifact store by default. */
  explorationMemory?: ExploreMemoryStore;
  /** Host memory (MiB) sampled when the run started (default: now). */
  memStartMiB?: number;
  /**
   * Re-prepare the app before the authenticated bootstrap after an unauthenticated pre-pass. The Android setup
   * clears the granted package and re-applies its permissions before a cold launch; default: `driver.relaunch()`.
   */
  resetForAuth?: () => Promise<void>;
  /**
   * W10 X6.4: screen to jump to after the sign-in bootstrap, before exploring (packet P5's paired realism arms start on
   * the plant's screen). A `driver.navigate` jump, not an exploration step: it is not in the trace and pays nothing.
   */
  startRoute?: string;
  /**
   * W10 X2.5/X5.5 campaign fence (from a slot's `input.campaign.frontier`, same rule as the gym loop): after the
   * `startRoute` jump, a step that leaves every region (`feed`, `feed/post`, `feed/`, `root`) is followed by a jump
   * back to `startRoute`, and the control that led out is not offered again while the fence holds. The jump is a
   * `driver.navigate`, not a trace step. The fence lifts when a jump fails or after `maxReturns` jumps (default 1000).
   * Main loop only (`rule` and `ai` arms; `fast-check` walks unfenced).
   */
  fence?: {regions: readonly string[]; maxReturns?: number};
  /** W11 Y1.2: the app's navigation graph (from its Dart sources), for the route-unlocker fallback of `explorer.returnByRecipe`. */
  navGraph?: NavGraph;
  /**
   * W10 X6.4: what realism cases may use on this device (`explorer.realism` turns them on; `m9-baseline` never).
   * Without a device context the scheduler stays off (fail-closed), except on the simulated gym.
   */
  realism?: {
    /** Lane and physical/virtual: the catalogue gate refuses non-synthetic lanes and class C on physical devices. */
    device: RealismDevice;
    /** In-app lifecycle signal when the driver has none of its own (Android: the bridge extension). */
    lifecycle?: ExploreDriver['lifecycle'];
    /** Optional controls (class D network shaper, display overrides, keyboard, OS controls on emulators only…). */
    env?: Omit<Partial<RealismEnv>, 'device' | 'driver' | 'human' | 'signal'>;
  };
};

type RouteAccessibilityBucket = {
  route: string;
  smallTouchTargets: Map<string, SmallTouchTargetFinding>;
  unlabeledButtons: Map<string, UnlabeledInteractiveFinding>;
  doubledLabels: Map<string, DoubledLabelFinding>;
};

const CHECK_SEVERITY: Record<CheckFinding['severity'], Assertion['severity']> = {critical: 'P0', high: 'P1', medium: 'P2', low: 'P3'};

/** Shared, mutable state of one exploration run, read by the passes and the report after the loop. */
export type ExploreSession = ReturnType<typeof createExploreSession>;

export function createExploreSession(o: ExploreCoreOptions) {
  const {driver, world, ranker, reward, human, checks} = o.plugins;
  const {signal, dir, deviceProfile, job} = o;

  const memStartMiB = o.memStartMiB ?? Math.round(availableMemoryBytes() / 1024 / 1024);
  const store = o.profile === 'w10' && o.cfg.carryOver !== false
    ? o.explorationMemory ?? (job?.fence && o.targetId ? coordinatorExploreMemory(job, signal) : undefined)
    : undefined;
  const carry = store ? {store, view: new CarryOver(), loaded: false} : undefined;
  const s = {
    options: o,
    driver,
    graph: new ScreenGraph({
      templateSaturation: o.profile !== 'm9-baseline',
      ...(carry ? {
        deprioritize: (route, key, slot) => carry.view.exhausted(route, key, slot),
        preferredHop: (route, keys, reached) => carry.view.targetHop(route, keys, reached),
      } : {}),
    }),
    /** W11 exploration memory (`w10` only; undefined when off). */
    carry,
    /** D-43: the product feature catalogue's tracker (only with `input.featureBrief`). */
    features: FeatureTracker.from(o.input?.featureBrief),
    carrySummary: undefined as CarryOverSummary | undefined,
    trace: [] as ExploreStepRecord[],
    visitedRoutes: new Map<string, VisitedRouteSnapshot>(),
    decisionCards: new DecisionCardCollector(),
    stepAssertions: [] as Assertion[],
    stepDefectKeys: new Set<string>(),
    triedLinks: new Set<string>(),
    shots: [] as SavedScreenshot[],
    capturedScreens: [] as CapturedScreen[],
    uiHealthSnapshots: [] as UiHealthSnapshotEntry[],
    uiHealthAuditedStates: new Set<string>(),
    stepTimings: [] as StepTimingRecord[],
    accessibilityByRoute: new Map<string, RouteAccessibilityBucket>(),
    counters: {smallTouchTargetsSeen: 0, unlabeledInteractiveMax: 0, doubledLabelsSeen: 0, occludedByImeSkipped: 0},
    activeDisplayMode: o.initialDisplayMode,
    shotsTaken: 0,
    maxShots: 14,
    /** X0.2: the route on display at the last observation (screenshots without route metadata pair with it). */
    lastObservedScreenRoute: undefined as string | undefined,
    /** X0.2: routes the app entered with a go_router `extra` argument object (never jumped to by a plain `go`). */
    routesWithArgs: new Set<string>(),
    stopExploration: false,
    memory: {startMiB: memStartMiB, minMiB: memStartMiB},
    /** W10 plug-in accounting (all zero in `m9-baseline`). */
    w10: {rewardTotal: 0, newCells: 0, checkFindings: 0, apiOps: 0, novelShots: 0, modelCalls: 0, l1Hops: 0, l2Overrides: 0, l3Inputs: 0, recipeReturns: 0, recipeReturnFails: 0,
      summary: undefined as RewardSummary | undefined},
    /** W11 Y1.2: addressed copy of the trace (only with `explorer.returnByRecipe` on the `w10` profile), the source of the recipes. */
    addressed: [] as AddressedRecord[],
    /** W10: the trace index the current action will get (reward events of one step share it). */
    rewardStep: 0,
    /** W10: ranking keys of the step in flight (passed on every reward event when the sink credits the ranker). */
    stepKeys: {} as Partial<Record<RankLevel, string>>,
    /** The last driver observation (for check-registry `onAct`). */
    lastObservation: undefined as DriverObservation | undefined,
    /** W10 X6.4: realism cases fired from the loop (absent scheduler: realism off; `m9-baseline` always). */
    realism: {scheduler: undefined as RealismScheduler | undefined, off: undefined as RealismLoopSummary | undefined},
    realismTurn: async (_cur: ExploreSnapshot): Promise<ExploreSnapshot | undefined> => undefined,
    realismSummary: (): RealismLoopSummary => realismOff('not started'),
    sampleMem() {
      const cur = Math.round(availableMemoryBytes() / 1024 / 1024);
      if (Number.isFinite(cur) && cur > 0 && cur < s.memory.minMiB) s.memory.minMiB = cur;
      return cur;
    },
    recordAccessibility,
    addStepDefect,
    maybeSnap,
    observe,
    performAction,
    setNextKeys: (_keys: {L1?: string; L3?: string}) => {},
    modelCalls: (_n: number) => {},
    finishReward: () => {},
  };

  function recordAccessibility(
    route: string,
    extracted: {smallTouchTargets: SmallTouchTargetFinding[]; unlabeledButtons: UnlabeledInteractiveFinding[]; doubledLabels: DoubledLabelFinding[]},
  ) {
    const norm = normalizeRoute(route);
    let bucket = s.accessibilityByRoute.get(norm);
    if (!bucket) {
      bucket = {route: norm, smallTouchTargets: new Map(), unlabeledButtons: new Map(), doubledLabels: new Map()};
      s.accessibilityByRoute.set(norm, bucket);
    }
    for (const t of extracted.smallTouchTargets) {
      bucket.smallTouchTargets.set(`${t.label}|${t.widthDp}x${t.heightDp}`, t);
    }
    for (const u of extracted.unlabeledButtons) {
      bucket.unlabeledButtons.set(`${u.kind}|${Math.round(u.center[0] / 8)}|${Math.round(u.center[1] / 8)}`, u);
    }
    for (const d of extracted.doubledLabels) {
      bucket.doubledLabels.set(d.label.toLowerCase(), d);
    }
    s.counters.doubledLabelsSeen = Math.max(s.counters.doubledLabelsSeen, extracted.doubledLabels.length);
  }

  function addStepDefect(defectClass: string, severity: 'P0' | 'P1' | 'P2' | 'P3', route: string, signature: string, title: string, shotName?: string) {
    const key = `${defectClass}|${route}|${signature}`;
    if (s.stepDefectKeys.has(key)) return;
    s.stepDefectKeys.add(key);
    s.stepAssertions.push({
      probe: {surface: 'android', location: route, deviceProfile, defectClass},
      status: 'failed',
      severity,
      signature,
      title: title.slice(0, 240),
      ...(shotName ? {evidenceRefs: [shotName]} : {}),
      // Y4.1: the time the run saw it, so the host-side log join reads only the server lines near it.
      observedAt: new Date().toISOString(),
    });
  }

  // W10: a ledger that credits the ranker gets the step's ranking keys and the driver clock on every event.
  const ownsCredit = o.profile !== 'm9-baseline' && Boolean(reward.creditsRanker);
  const novelty = new NoveltyIndex();
  function emit(e: RewardObservation): number {
    const paid = reward.observe(ownsCredit ? {...e, atMs: e.atMs ?? s.lastObservation?.atMs, creditKeys: {...s.stepKeys, ...e.creditKeys}} : e);
    s.w10.rewardTotal += paid;
    return paid;
  }

  /** Screenshot through the driver: its own privacy-safe writer when it has one, else `screenshot()` bytes. */
  async function saveShot(name: string): Promise<SavedScreenshot | undefined> {
    if (driver.saveScreenshot) return driver.saveScreenshot(dir, name, signal);
    const shot = await driver.screenshot(signal).catch(() => undefined);
    if (!shot?.ok || !shot.png) return undefined;
    const file = path.join(dir, name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120));
    fs.writeFileSync(file, shot.png);
    return evidence(file, 'image/png');
  }

  async function maybeSnap(label: string, force = false, meta?: MaybeSnapMeta): Promise<string | undefined> {
    if (!force && s.shotsTaken >= s.maxShots) return undefined;
    if (s.shotsTaken >= s.maxShots + 10) return undefined;
    const name = `shot-${deviceProfile}-${slug(label)}-${s.shotsTaken + 1}.png`;
    const shot = await saveShot(name);
    if (!shot) return undefined;
    if (o.profile !== 'm9-baseline') {
      // Novel screenshot (X3.2): perceptual hash far from every stored shot of this route and display mode.
      try {
        const hash = perceptualHash(fs.readFileSync(shot.path));
        const route = shotRoute(label, meta?.route, s.lastObservedScreenRoute);
        if (novelty.observe(route, meta?.displayMode ?? s.activeDisplayMode, hash).novel) {
          s.w10.novelShots++;
          emit({kind: 'novel-screenshot', step: s.rewardStep, source: 'image-hash', key: hash, route});
        }
      } catch { /* not a decodable PNG (fake drivers): no novelty signal */ }
    }
    s.shots.push(shot);
    s.shotsTaken++;
    s.capturedScreens.push({
      artifactName: shot.name,
      route: shotRoute(label, meta?.route, s.lastObservedScreenRoute),
      ...(meta?.stateId ? {stateId: meta.stateId} : {}),
      deviceProfile,
      imeShown: Boolean(meta?.imeShown),
      displayMode: meta?.displayMode ?? s.activeDisplayMode,
    });
    return shot.name;
  }
  // Drivers take evidence screenshots mid-action (keyboard occlusion, rejected numerals) through the loop's budget.
  driver.evidenceShooter = (label, meta) => maybeSnap(label, true, meta);

  async function observe(): Promise<ExploreSnapshot> {
    s.sampleMem();
    const obs = await driver.observe(signal);
    s.lastObservation = obs;
    const route = obs.route ?? '/unknown';
    const actions = obs.actions;
    const rawLabels = obs.labels;
    const imeShown = Boolean(obs.keyboardShown);
    if (obs.routeHasExtra) s.routesWithArgs.add(obs.accessibility?.route ?? route);
    if (obs.accessibility) {
      const a = obs.accessibility;
      s.counters.smallTouchTargetsSeen = Math.max(s.counters.smallTouchTargetsSeen, a.smallTouchTargets.length);
      s.counters.unlabeledInteractiveMax = Math.max(s.counters.unlabeledInteractiveMax, a.unlabeledInteractive);
      s.counters.occludedByImeSkipped += a.occludedByImeCount;
      recordAccessibility(a.route, a);
    }

    const stateId = obs.stateId;
    s.lastObservedScreenRoute = route;
    const {isNewRoute, node} = s.graph.observe(route, stateId, actions, imeShown, s.trace.length);
    if (isNewRoute && !node.screenshotRef) {
      node.screenshotRef = await maybeSnap(route, false, {route, stateId, imeShown, displayMode: s.activeDisplayMode});
    }
    // M6: Capture deterministic in-app render-tree health on each new (route, stateId, displayMode)
    // and re-check after >=5s whenever active spinners are detected.
    const healthKey = `${route}|${stateId}|${s.activeDisplayMode}`;
    if (obs.healthProbe && !s.uiHealthAuditedStates.has(healthKey)) {
      s.uiHealthAuditedStates.add(healthKey);
      const readHealth = (): Promise<BridgeUiHealth | undefined> => (driver.uiHealth ? driver.uiHealth(signal) : Promise.resolve(undefined)).catch(() => undefined);
      const health = obs.healthSnapshot ?? await readHealth();
      if (health) {
        const firstAtMs = Date.now();
        const shotRef = node.screenshotRef ?? (health.rawErrorTexts.count > 0 || health.brokenImages.count > 0 || health.errorScreen
          ? await maybeSnap(`health-${route}`, true, {route, stateId, imeShown, displayMode: s.activeDisplayMode})
          : undefined);
        s.uiHealthSnapshots.push({route, stateId, atMs: firstAtMs, displayMode: s.activeDisplayMode, health, screenshotRef: shotRef});
        if (health.activeSpinners.count > 0 && Date.now() + 5500 < o.deadline) {
          await delay(5100, undefined, {signal}).catch(() => undefined);
          const secondHealth = await readHealth();
          if (secondHealth) {
            const stuckShot = secondHealth.activeSpinners.count > 0
              ? (shotRef ?? await maybeSnap(`stuck-loader-${route}`, true, {route, stateId, imeShown, displayMode: s.activeDisplayMode}))
              : shotRef;
            s.uiHealthSnapshots.push({route, stateId, atMs: Date.now(), displayMode: s.activeDisplayMode, health: secondHealth, screenshotRef: stuckShot});
          }
        }
      }
    }
    if (!s.visitedRoutes.has(route) || rawLabels.length > (s.visitedRoutes.get(route)?.labels.length ?? 0)) {
      s.visitedRoutes.set(route, {
        route,
        stateId,
        labels: [...new Set(rawLabels)].slice(0, 200),
        screenshotRef: node.screenshotRef,
        stepIndex: Math.max(0, s.trace.length - 1),
      });
    }

    // W10 plug-ins (no-ops in `m9-baseline`): world graph cell, reward for independent observations, checks.
    const untried = actions.filter(a => !node.triedActionKeys.has(a.controlKey)).length;
    const cell = world.recordCell({stateId, route, untriedActions: untried});
    const step = ownsCredit ? s.rewardStep : s.trace.length;
    if (cell.newForBuild) {
      s.w10.newCells++;
      emit({kind: 'new-cell', step, source: 'driver', key: stateId});
    }
    if (isNewRoute) emit({kind: 'new-route-run', step, source: obs.route ? 'semantics' : 'driver', key: route, via: 'tap'});
    applyCheckFindings(checks.observation(obs, step));
    s.features?.observe(route, actions, rawLabels);
    return {route, stateId, imeShown, actions, rawLabels};
  }

  function applyCheckFindings(findings: CheckFinding[]) {
    for (const f of findings) {
      s.w10.checkFindings++;
      addStepDefect(f.family, CHECK_SEVERITY[f.severity] ?? 'P2', f.route ?? '/unknown', f.signature, f.message);
      emit({kind: 'candidate-finding-e0', step: f.step, source: 'check', key: `${f.family}|${f.signature}`});
    }
  }

  /** Human model (X6): only tap-like steps move; the fixed model returns the exact centre, so the step is unchanged. */
  function humanize(action: ExploreStepAction, target: ExploreAction | undefined): ExploreStepAction {
    if (!target || !('center' in action)) return action;
    const point = human.tapPoint(target.box, action.center);
    return point === action.center ? action : {...action, center: point};
  }

  /** W10: L3 / L1 keys of the next action (set by the loop right before `performAction`). */
  let stepL3Key: string | undefined;
  let stepL1Key: string | undefined;
  function setNextKeys(keys: {L1?: string; L3?: string}) { stepL1Key = keys.L1; stepL3Key = keys.L3; }
  /** Count model calls on the usage meter (each costs -0.05 in the ledger). */
  function modelCalls(n: number) {
    for (let i = 0; i < n; i++) { s.w10.modelCalls++; emit({kind: 'model-call', step: s.trace.length, source: 'usage-meter'}); }
  }
  /** Close the ledger (minutes, slot and campaign credit) and keep its summary. */
  function finishReward() {
    if (reward instanceof W10RewardSink) s.w10.summary = reward.finish(s.lastObservation?.atMs);
  }
  Object.assign(s, {setNextKeys, modelCalls, finishReward});

  // W10 X6.4: realism scheduler (off unless the profile is not `m9-baseline` and `explorer.realism` opts in).
  const realismConfig = resolveRealismConfig(o.profile, o.cfg.realism, o.input.seed);
  const realismDevice = realismConfig ? realismDeviceFor(driver, o.realism?.device) : undefined;
  if (realismConfig && realismDevice) {
    s.realism.scheduler = new RealismScheduler(realismConfig, realismDevice, {osControl: Boolean(o.realism?.env?.os)});
  } else {
    s.realism.off = realismOff(o.profile === 'm9-baseline' ? 'm9-baseline: realism off' : !realismConfig ? 'explorer.realism off' : 'no device context (lane, physical): fail-closed', realismConfig);
  }
  const realismDriver = s.realism.scheduler ? withLifecycle(driver, o.realism?.lifecycle) : driver;

  /**
   * Fire at most one realism case on the current screen (the schedule draws on every call). Returns the screen after
   * the case, or `undefined` when nothing fired. The case's steps are not exploration steps: they stay out of the
   * trace and the step budget, and pay no reward by themselves; their outcomes are recorded through the seams.
   */
  async function realismTurn(cur: ExploreSnapshot): Promise<ExploreSnapshot | undefined> {
    const scheduler = s.realism.scheduler;
    const obs = s.lastObservation;
    if (!scheduler || !obs) return undefined;
    const env: RealismEnv = {
      ...o.realism?.env,
      device: scheduler.device,
      driver: realismDriver,
      human,
      signal,
      sleep: realismSleepFor(driver, o.realism?.env?.sleep),
    };
    const picked = scheduler.pick(obs, cur.route, env.inputs);
    if (!picked) return undefined;
    const c = picked.case;
    const step = s.trace.length;
    const startedAtMs = Date.now();
    const r = await scheduler.fire(picked, env, step, cur.route);
    // Outcomes only, credited to no ranking key (the case was not the explorer's decision).
    s.rewardStep = step;
    s.stepKeys = {};
    for (const op of r.evidence?.apiOps ?? []) {
      if (emit({kind: 'new-api-op-run', step, source: 'network-tap', key: `${op.method} ${op.pathShape}`, route: cur.route}) > 0) s.w10.apiOps++;
    }
    if (r.status === 'failed') {
      const signature = `realism/${c.id}@${cur.route}`;
      addStepDefect('realism', 'P2', cur.route, signature, `Realism ${c.id} (${c.name}) broke "${c.mustStayTrue}" on ${cur.route}: ${r.details.join('; ')}`);
      emit({kind: 'candidate-finding-e0', step, source: 'check', key: `realism|${c.id}|${cur.route}`, route: cur.route});
    }
    stepEvent(job, {index: step, phase: 'realism', route: cur.route, source: 'realism', action: `${c.id} ${c.name}`.slice(0, 120),
      latencyMs: Date.now() - startedAtMs, status: r.status, ...(r.status === 'failed' ? {defects: ['realism']} : {})});
    return observe();
  }
  function realismSummary(): RealismLoopSummary {
    return s.realism.scheduler?.summary() ?? s.realism.off ?? realismOff('not started');
  }
  Object.assign(s, {realismTurn, realismSummary});

  async function performAction(action: ExploreStepAction, source: ExploreStepRecord['source'], reason: string, before: WalkerSnapshot & {rawLabels?: string[]}): Promise<PerformActionResult> {
    const stepStartedAtMs = Date.now();
    const defects: string[] = [];
    const beforeObs = s.lastObservation;
    const target = 'actionId' in action ? before.actions.find(a => a.id === action.actionId) : undefined;
    const thinkMs = human.thinkMs({labels: before.rawLabels?.length ?? 0});
    if (ownsCredit) {
      s.rewardStep = s.trace.length;
      s.stepKeys = source === 'bootstrap' ? {} : {
        L2: l2KeyFor(before.route, action, target),
        ...(stepL3Key ? {L3: stepL3Key} : {}),
        ...(human.lastBehaviourKey ? {L4: human.lastBehaviourKey} : {}),
        ...(stepL1Key ? {L1: stepL1Key} : {}),
      };
    }
    stepL3Key = undefined;
    stepL1Key = undefined;
    if (thinkMs > 0) await delay(thinkMs, undefined, {signal});
    const res: DriverActResult = await driver.act(humanize(action, target), target, signal, {route: before.route, stateId: before.stateId});
    for (const d of res.defects ?? []) {
      defects.push(d.defectClass);
      addStepDefect(d.defectClass, d.severity, d.route, d.signature, d.title, d.evidenceRef);
    }
    const rStep = ownsCredit ? s.rewardStep : s.trace.length;
    if (res.stop) {
      s.stopExploration = true;
      emit({kind: 'left-app', step: rStep, source: 'driver'});
      return {after: {...before, rawLabels: []}, changed: false, defects, stop: true};
    }
    // API operations seen by the driver's network tap during the action (method + path shape only).
    for (const op of res.apiOps ?? []) {
      if (emit({kind: 'new-api-op-run', step: rStep, source: 'network-tap', key: `${op.method} ${op.pathShape}`}) > 0) s.w10.apiOps++;
    }
    const findingsBefore = s.w10.checkFindings;
    const newStateBefore = s.graph.states.size, newRouteBefore = s.graph.routes.size;

    const after = await observe();
    const changed = after.route !== before.route || after.stateId !== before.stateId || after.imeShown !== before.imeShown;
    if (changed && source !== 'bootstrap') s.features?.acted(before.route, target);
    const actionKey = 'actionId' in action
      ? (target?.controlKey ?? `${action.kind}:${action.label}`)
      : action.kind === 'scroll' ? `scroll:${action.direction}` : action.kind;
    const label = 'label' in action ? action.label : action.kind === 'open-link' ? action.url : action.kind;

    const stepEndedAtMs = Date.now();
    s.stepTimings.push({
      stepIndex: s.trace.length + 1,
      route: before.route,
      stateId: before.stateId,
      actionKind: action.kind,
      actionLabel: label,
      startedAtMs: stepStartedAtMs,
      endedAtMs: stepEndedAtMs,
      changed,
      beforeLabels: before.rawLabels ?? [],
      afterLabels: after.rawLabels ?? [],
      screenshotRef: s.graph.states.get(before.stateId)?.screenshotRef,
    });

    s.graph.recordTransition(before.stateId, after.stateId, before.route, actionKey, label, action.kind, changed, s.trace.length);
    const inputVia = res.inputVia === 'os' ? 'adb' as const : res.inputVia === 'bridge' ? 'bridge' as const : undefined;
    const rec: ExploreStepRecord = {
      step: s.trace.length + 1,
      at: new Date().toISOString(),
      source,
      fromRoute: before.route,
      fromState: before.stateId,
      action: action.kind === 'type' && action.isSecret
        ? {...action, text: '[REDACTED]', redactedText: '[REDACTED]'}
        : action,
      toRoute: after.route,
      toState: after.stateId,
      changed,
      reason: reason.slice(0, 220),
      inputVia,
      inputAccepted: res.inputAccepted,
      keyboardShown: res.keyboardShown ?? after.imeShown,
      foregroundLost: res.foregroundLost || undefined,
      defects: defects.length ? defects : undefined,
    };
    s.trace.push(rec);
    if (o.profile === 'w10' && o.cfg.returnByRecipe) {
      s.addressed.push(annotateStep(rec, before.actions, o.screen, {route: after.route, actions: after.actions},
        action.kind === 'type' && action.isSecret ? {role: 'userA', field: 'password'} : undefined));
    }
    // M9: live per-step progress over SSE (fire-and-forget; never blocks or fails the step).
    stepEvent(job, {index: s.trace.length - 1, phase: 'explore', route: after.route, source: String(source).slice(0, 40),
      action: `${action.kind}${'label' in action && action.label ? ' ' + String(action.label).slice(0, 120) : ''}`,
      latencyMs: Date.now() - stepStartedAtMs, ...(defects.length ? {defects: defects.slice(0, 5)} : {})});

    // W10 plug-ins (no-ops in `m9-baseline`).
    const wStep = ownsCredit ? rStep : s.trace.length;
    world.recordEdge({fromState: before.stateId, toState: after.stateId, actionKey, changed});
    if (!changed) emit({kind: 'no-change', step: wStep, source: 'driver', key: actionKey});
    if (res.leftApp) emit({kind: 'left-app', step: wStep, source: 'driver', key: actionKey});
    for (const d of res.defects ?? []) emit({kind: 'candidate-finding-e0', step: wStep, source: 'driver', key: `${d.defectClass}|${d.signature}`});
    if (beforeObs && s.lastObservation) applyCheckFindings(checks.act(action, res, beforeObs, s.lastObservation, wStep));
    if (o.profile !== 'm9-baseline' && !ownsCredit) ranker.credit('L2', actionKey, stepReward({newState: s.graph.stepsSinceNewState === 0, newRoute: s.graph.stepsSinceNewRoute === 0, changed, newFindings: defects.length}));
    human.afterAct?.({changed, newState: s.graph.states.size > newStateBefore, newRoute: s.graph.routes.size > newRouteBefore,
      newFindings: defects.length + (s.w10.checkFindings - findingsBefore), leftApp: Boolean(res.leftApp), elapsedMs: res.elapsedMs});

    return {after, changed, defects};
  }

  return s;
}

export type ExploreLoopResult = {
  unauthPrePassExecuted: number;
  bootstrapStepsExecuted: number;
  bootstrapEndStep: number;
  bootstrapSucceeded: boolean;
  exploreStartStep: number;
  fastCheckSummary?: {seed: number; commandsExecuted: number; commandLog: string[]; defectsFound: string[]};
  aiPlanner?: MobileAiPlanner;
  m7: M7Explore;
  /** X2.5/X5.5: only with a `fence` or a `startRoute` (absent otherwise, so frontier-less reports do not change). */
  frontier?: {startRoute: string | null; startReached: boolean; fenced: boolean; fenceReturns: number; fenceLifted: 'jump-failed' | 'max-returns' | null; returns: {afterStep: number; fromRoute: string}[]};
  /** D-42: goal steering of the rule walker (only when the job input names goals, prompt-run areas or a peer). */
  goalCoverage?: GoalCoverage;
};

/**
 * Unauthenticated pre-pass, declarative sign-in bootstrap, then the selected arm (`rule`, `fast-check`, `ai`) until
 * the step budget, the deadline, an abort or an unrecoverable driver stop.
 */
export async function runExploreLoop(s: ExploreSession): Promise<ExploreLoopResult> {
  const o = s.options;
  const {input, cfg, ctx, signal, screen, deadline, maxSteps, maxMinutes, runStartMs, goals, creds, job} = o;
  if (s.carry) {
    try {
      s.carry.view = new CarryOver(await s.carry.store.load());
      s.carry.loaded = true;
    } catch { /* A storage outage must not block app exploration. */ }
  }
  // D-43: features earlier runs reached rank below the ones no run has reached yet.
  s.features?.setHistory(s.carry?.view.memory);
  const {graph, trace, decisionCards, triedLinks, observe, performAction, maybeSnap} = s;
  const {ranker} = o.plugins;

  // C6 reward learner (opt-in): shared with the iOS companion explorer; persisted per target and platform.
  const learnStore = cfg.learning ? new LearnStore(path.join(state, 'learn', `${String(o.learnerStore ?? o.targetId ?? 'target').replace(/[^A-Za-z0-9_-]/g, '_')}${cfg.learning === 'tiered' ? '-tiered' : ''}-android.json`)) : undefined;
  // `tiered` (opt-in): overrides stay inside the rule pick's priority tier and keys carry no label text (see `learnerOptions`).
  const learnTiered = cfg.learning === 'tiered';
  const learner = learnStore ? new ActionValueLearner(learnStore) : undefined;
  /**
   * D-42 goal steering (see `explore-goals.ts`): from the job's own goals, the prompt run's areas and the peer, never from
   * the target manifest's standing goals (they would steer every run). Off in `m9-baseline`.
   */
  const goalSteer = o.profile === 'm9-baseline' ? undefined
    : GoalSteer.from({goals: input.goals ?? [], areas: input.promptRun?.areas ?? [], featureMap: job?.project?.config?.featureMap, peerUsername: input.peer?.username,
      features: s.features});
  /** L2 ranker over the live candidates (identity in `m9-baseline`). */
  const ranked = (snap: WalkerSnapshot) => o.profile === 'm9-baseline'
    ? snap.actions
    : ranker.rankActions({route: snap.route, stateId: snap.stateId, step: trace.length, seed: input.seed}, snap.actions);

  // Optional declarative auth / onboarding bootstrap (identical across all 3 pilot arms when authenticate=true).
  const runBootstrap = async (steps: MobileBootstrapStep[], recovery?: {snapshot: ExploreSnapshot; shouldStop: () => boolean}) => {
    let cur = recovery?.snapshot ?? await observe();
    for (const bstep of steps) {
      if (Date.now() >= deadline || recovery?.shouldStop()) break;
      signal?.throwIfAborted();
      if (recovery) ctx.guard?.assertValid();
      if (bstep.kind === 'waitRoute') {
        const end = Date.now() + bstep.timeoutMs;
        while (cur.route !== bstep.route && !cur.route.startsWith(bstep.route) && Date.now() < end && !recovery?.shouldStop()) {
          await delay(600, undefined, {signal});
          cur = await observe();
        }
        continue;
      }
      if (bstep.kind === 'scroll') {
        cur = (await performAction({kind: 'scroll', direction: bstep.direction}, 'bootstrap', 'Auth bootstrap scroll', cur)).after;
        if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal});
        continue;
      }
      if (bstep.kind === 'hideKeyboard') {
        cur = (await performAction({kind: 'hide-keyboard'}, 'bootstrap', 'Auth bootstrap hide keyboard', cur)).after;
        if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal});
        continue;
      }
      if (bstep.kind === 'pressBack') {
        cur = (await performAction({kind: 'back', count: 1}, 'bootstrap', 'Auth bootstrap back', cur)).after;
        if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal});
        continue;
      }
      if (bstep.kind === 'tap') {
        const findBtn = (snap: WalkerSnapshot) => bootstrapTapTarget(snap.actions, bstep.text);
        let match = findBtn(cur);
        if (!match) {
          // Try waiting briefly or scrolling down once for below-the-fold buttons (e.g. small phones).
          await delay(1000, undefined, {signal});
          cur = await observe();
          match = findBtn(cur);
        }
        if (recovery?.shouldStop()) break;
        if (!match && !bstep.optional) {
          cur = (await performAction({kind: 'scroll', direction: 'DOWN'}, 'bootstrap', `Scroll to locate "${bstep.text}"`, cur)).after;
          if (recovery?.shouldStop()) break;
          match = findBtn(cur);
        }
        if (!match) {
          if (bstep.optional) continue;
          break;
        }
        cur = (await performAction({kind: 'tap', actionId: match.id, label: match.label, center: match.center, selector: match.selector}, 'bootstrap', `Auth bootstrap tap "${bstep.text}"`, cur)).after;
        if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal});
        continue;
      }
      if (bstep.kind === 'type') {
        const resolved = resolvePlaceholders(bstep.text, creds);
        // W11: by label, else (a form with unlabeled fields) by position while the step's anchor control is on screen.
        const picked = bootstrapTypeTarget(cur.actions, bstep);
        const match = picked.match;
        if (!match) break;
        cur = (await performAction(
          {kind: 'type', actionId: match.id, label: match.label, center: match.center, text: resolved.text, isSecret: resolved.isSecret, selector: match.selector,
            authStep: true as const},
          'bootstrap',
          `Auth bootstrap type into "${bstep.field ?? match.label}"`,
          cur,
        )).after;
        if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal});
      }
    }
    return cur;
  };

  // Optional bounded unauthenticated pre-pass BEFORE authSteps so onboarding/sign-up/phone/age/OTP/Mailpit are exercised.
  let unauthPrePassExecuted = 0;
  if (input.unauthPrePassSteps > 0) {
    const prePassDeadline = Math.min(deadline, runStartMs + Math.round(maxMinutes * 60_000 * 0.4));
    let preCur = await observe();
    while (unauthPrePassExecuted < input.unauthPrePassSteps && !s.stopExploration && !signal?.aborted && Date.now() < prePassDeadline) {
      signal?.throwIfAborted();
      ctx.guard?.assertValid();
      const pick = graph.pickRuleAction({
        stateId: preCur.stateId,
        route: preCur.route,
        actions: ranked(preCur),
        screenHeight: screen.height,
        imeShown: preCur.imeShown,
        step: trace.length,
        creds: {email: creds.email, phone: creds.phone},
        sampleInputs: cfg.sampleInputs,
        seedLinks: cfg.seedLinks,
        triedLinks,
      });
      const res = await performAction(pick.action, 'rule', `[unauth-prepass] ${pick.reason}`, preCur);
      preCur = res.after;
      unauthPrePassExecuted++;
    }
    if (input.authenticate && cfg.authSteps.length && !s.stopExploration && Date.now() < deadline) {
      await (o.resetForAuth ? o.resetForAuth() : s.driver.relaunch(signal));
    }
  }

  const bootstrapStartStep = trace.length;
  let bootstrapStepsExecuted = 0;
  let bootstrapEndStep = trace.length;
  let bootstrapSucceeded = false;
  const LATE_SIGN_IN_CHECKS = 10;
  let lateSignInChecks = 0;
  const authPrefixes = cfg.authRoutePrefixes?.length ? cfg.authRoutePrefixes : ['/welcome', '/sign-', '/login', '/signin', '/auth'];
  const matchesAuthPrefix = (r: string) => authPrefixes.some(p => r.startsWith(p));
  const isAuthRoute = (r: string) => r === '/unknown' || matchesAuthPrefix(r);
  if (input.authenticate && cfg.authSteps.length && !s.stopExploration && Date.now() < deadline) {
    const postBoot = await runBootstrap(cfg.authSteps);
    bootstrapEndStep = trace.length;
    bootstrapStepsExecuted = bootstrapEndStep - bootstrapStartStep;
    // W11: a build without the bridge reads every route as /unknown; then the manifest's own sign-in controls decide.
    const byControls = postBoot.route === '/unknown' ? signedInWithoutRoute(postBoot.actions, cfg.authSteps) : undefined;
    bootstrapSucceeded = byControls ?? !isAuthRoute(postBoot.route);
    // The first screen behind sign-in may be unreadable for a moment (a video feed never goes idle for uiautomator),
    // so a "no" from the controls stays open for the first observations of the walk (third staging proof run).
    if (byControls === false) lateSignInChecks = LATE_SIGN_IN_CHECKS;
  }
  let startReached = false;
  if (o.startRoute && s.driver.navigate && !s.stopExploration && Date.now() < deadline) {
    const jump = await s.driver.navigate(o.startRoute, signal).catch(() => undefined);
    startReached = Boolean(jump?.navigated);
  }

  // X2.5/X5.5 campaign fence (off without `o.fence`; then nothing below changes the run).
  const fenceRegions = o.fence?.regions ?? [];
  let fenceOn = Boolean(fenceRegions.length && o.startRoute && s.driver.navigate && startReached);
  let fenceLifted: 'jump-failed' | 'max-returns' | null = null;
  const fenceReturnsLog: {afterStep: number; fromRoute: string}[] = [];
  /** Controls that already led out of the fence (a tab, a menu entry), by control key. */
  const fenceExits = new Set<string>();
  const inFence = (route: string) => fenceRegions.some(r => routeInRegion(normalizeRoute(route), r));
  const fenceView = (snap: ExploreSnapshot): ExploreSnapshot =>
    fenceOn && fenceExits.size ? {...snap, actions: snap.actions.filter(a => !fenceExits.has(a.controlKey))} : snap;
  /** After a step: back into the slot's regions if it left them. Returns the snapshot to continue from. */
  const fenceAfterStep = async (before: ExploreSnapshot, action: ExploreStepAction, after: ExploreSnapshot): Promise<ExploreSnapshot> => {
    if (!fenceOn || isAuthRoute(after.route) || inFence(after.route) || Date.now() >= deadline || s.stopExploration) return after;
    if (fenceReturnsLog.length >= (o.fence?.maxReturns ?? 1000)) { fenceOn = false; fenceLifted = 'max-returns'; return after; }
    const jump = await s.driver.navigate!(o.startRoute!, signal).catch(() => undefined);
    if (!jump?.navigated) { fenceOn = false; fenceLifted = 'jump-failed'; return after; }
    fenceReturnsLog.push({afterStep: trace.length - 1, fromRoute: after.route});
    const control = 'actionId' in action ? before.actions.find(a => a.id === (action as {actionId: string}).actionId) : undefined;
    if (control) fenceExits.add(control.controlKey);
    return observe();
  };

  /**
   * W10 levels on the rule pick (identity unless the ranker has the level on): L1 picks which frontier cell to head
   * for when the rule would leave the screen; L2 may replace the pick with a better-ranked route-new control (`l2Candidates`; the step is then recorded as `source: 'l2'`); L3 chooses
   * the text for a typed field (non-secret fields only).
   */
  const w10Pick = (cur: WalkerSnapshot, chosen: {action: ExploreStepAction; reason: string; source: ExploreStepRecord['source']}) => {
    let {action, reason, source} = chosen;
    let target = 'actionId' in action ? cur.actions.find(a => a.id === (action as {actionId: string}).actionId) : undefined;
    let l1: string | undefined;
    if (RULE_LEAVES_SCREEN.test(reason)) {
      const hop = frontierHop(graph, cur.stateId, cur.actions, ranker);
      if (hop) { action = hop.action; target = hop.target; reason = `[L1 frontier ${hop.cell.route}] ${reason}`; l1 = l1KeyFor(hop.cell); s.w10.l1Hops++; }
    }
    if (target && !reason.startsWith('Memory target:') && ranker.levels.includes('L2')) {
      const candidates = l2Candidates(graph, cur.stateId, cur.route, cur.actions, target);
      const best = ranker.rankActions({route: cur.route, stateId: cur.stateId, step: trace.length, seed: input.seed}, candidates)[0];
      if (best && best !== target) {
        target = best;
        action = best.kind === 'textField'
          ? {kind: 'type', actionId: best.id, label: best.label, center: best.center, ...ruleTextForField(best, {...creds, sampleInputs: cfg.sampleInputs, step: trace.length}), selector: best.selector}
          : {kind: 'tap', actionId: best.id, label: best.label, center: best.center, selector: best.selector};
        reason = `[L2 ranked] tap "${best.label}"`;
        source = 'l2';
        s.w10.l2Overrides++;
      }
    }
    let l3: string | undefined;
    if (target && action.kind === 'type' && !action.isSecret && ranker.chooseInput) {
      const pickIn = ranker.chooseInput({route: cur.route, stateId: cur.stateId, step: trace.length, seed: input.seed}, target);
      if (pickIn) { action = {...action, text: pickIn.text, isSecret: false}; l3 = pickIn.inputClass; s.w10.l3Inputs++; }
    }
    s.setNextKeys({L1: l1, L3: l3});
    return {action, reason, source};
  };

  /**
   * W11 Y1.2 return by recipe (`w10` profile, `explorer.returnByRecipe`): when the rule walker stalls or would relaunch,
   * go to the frontier cell with the most untried actions that has a recipe (replayed from a clean relaunch, no model
   * call); with none, to the nearest known opener of a route the nav graph says is still unreached. One `recipe` trace
   * record per return. Returns the observation to continue from, or undefined when nothing was done.
   */
  const rbrCfg = o.profile === 'w10' && cfg.returnByRecipe
    ? {stallSteps: 15, maxReturns: 40, ...(typeof cfg.returnByRecipe === 'object' ? cfg.returnByRecipe : {})}
    : undefined;
  let lastReturnStep = -Infinity;
  const failedCells = new Set<string>();
  const unlockTried = new Set<string>();
  const tryReturn = async (cur: ExploreSnapshot, trigger: 'stall' | 'relaunch'): Promise<ExploreSnapshot | undefined> => {
    if (!rbrCfg || s.w10.recipeReturns >= rbrCfg.maxReturns || !s.addressed.length) return undefined;
    if (trigger === 'stall' && !(graph.stepsSinceNewState >= rbrCfg.stallSteps && trace.length - lastReturnStep >= rbrCfg.stallSteps)) return undefined;
    const startState = s.addressed[0].fromState;
    const {recipes} = buildRecipes(s.addressed, {startState});
    const byState = new Map(recipes.filter(r => r.addressed).map(r => [r.stateId, r]));
    // The launch state is reached by the relaunch alone.
    const reachable = (stateId: string) => stateId === startState || byState.has(stateId);
    // (a) the frontier cell with the most untried actions (earliest seen, then id, on ties) that a recipe can reach.
    const frontier = [...graph.states.values()]
      .filter(n => n.stateId !== cur.stateId && !failedCells.has(n.stateId) && reachable(n.stateId))
      .map(n => ({n, untried: n.actionKeys.filter(k => !n.triedActionKeys.has(k)).length}))
      .filter(c => c.untried > 0)
      .sort((a, b) => b.untried - a.untried || a.n.firstSeenStep - b.n.firstSeenStep || a.n.stateId.localeCompare(b.n.stateId));
    let goal: {stateId: string; route: string; why: string} | undefined;
    if (frontier.length) {
      goal = {stateId: frontier[0].n.stateId, route: frontier[0].n.route, why: `frontier ${frontier[0].n.route} (${frontier[0].untried} untried)`};
    } else if (o.navGraph) {
      // (c) no recipe-reachable frontier: the nearest known opener of a route not reached yet.
      const known = [...graph.states.values()].filter(n => reachable(n.stateId))
        .map(n => ({stateId: n.stateId, route: n.route, recipeLength: n.stateId === startState ? 0 : byState.get(n.stateId)!.steps.length}));
      const plan = planRouteUnlockers(o.navGraph, known, {reached: [...graph.routes]})
        .find(p => p.opener && p.opener.stateId !== cur.stateId && !unlockTried.has(p.route) && !failedCells.has(p.opener.stateId));
      if (plan?.opener) {
        unlockTried.add(plan.route);
        goal = {stateId: plan.opener.stateId, route: plan.opener.route, why: `opener ${plan.opener.route} of unreached ${plan.route}`};
      }
    }
    if (!goal) return undefined;
    lastReturnStep = trace.length;
    const recipe = byState.get(goal.stateId);
    let ok: boolean;
    if (goal.stateId === startState) { await s.driver.relaunch(signal); ok = true; }
    else {
      const rep = await replayRecipe(s.driver, {addressed: recipe!.addressed}, {signal, secret: async ref => (ref.field === 'password' ? creds.password : undefined)});
      ok = rep.ok;
    }
    const after = await observe();
    if (ok) s.w10.recipeReturns++; else { s.w10.recipeReturnFails++; failedCells.add(goal.stateId); }
    const steps = recipe?.steps ?? [];
    trace.push({
      step: trace.length + 1, at: new Date().toISOString(), source: 'recipe', fromRoute: cur.route, fromState: cur.stateId,
      action: {kind: 'relaunch'}, toRoute: after.route, toState: after.stateId, changed: after.stateId !== cur.stateId,
      reason: `[return-by-recipe ${trigger}] ${ok ? 'replayed' : 'failed replaying'} ${steps.length} steps to ${goal.why}`.slice(0, 220),
      recipe: {route: goal.route, steps, ok},
    });
    return after;
  };

  // Main exploration loop per arm (`rule`, `fast-check`, or `ai`).
  // Hermes frozen-snapshot pattern: capture target MEMORY.md once before the loop so prompt prefixes stay cacheable.
  const targetMemorySnapshot = captureTargetMemorySnapshot(cfg.memoryFile);
  const explorerModel = input.model || job.modelRoles?.explorer || 'tier:standard';
  const aiPlanner = input.strategy === 'ai' ? new MobileAiPlanner(job, explorerModel, signal) : undefined;
  const m7Input = parseM7Input(job.input);
  const m7 = new M7Explore(job, m7Input, {memoryFile: cfg.memoryFile, persona: input.persona});
  let fastCheckSummary: ExploreLoopResult['fastCheckSummary'];
  const exploreStartStep = trace.length;
  const shouldStop = () => s.stopExploration || Boolean(signal?.aborted) || Date.now() >= deadline || (trace.length - exploreStartStep) >= maxSteps;

  if (input.strategy === 'fast-check') {
    let currentSnap = await observe();
    fastCheckSummary = await runFastCheckWalk({
      seed: input.seed,
      maxSteps,
      persona: input.persona,
      sampleInputs: cfg.sampleInputs,
      edgeInputs: cfg.edgeInputs,
      monotonicRules: cfg.monotonicRules,
      initialSnapshot: currentSnap,
      real: {
        graph,
        shouldStop,
        ...(s.carry?.view.memory.runs.length ? {
          preferControls: (snap: WalkerSnapshot, controls: ExploreAction[]) => {
            const node = graph.states.get(snap.stateId);
            if (!node) return controls;
            const fresh = controls.filter(action => graph.isUntried(node, action.controlKey));
            const hop = graph.opts.preferredHop?.(snap.route, fresh.filter(action => action.kind !== 'textField')
              .map(action => action.controlKey), graph.routes);
            return hop ? fresh.filter(action => action.controlKey === hop) : fresh.length ? fresh : controls;
          },
        } : {}),
        observe: async () => {
          currentSnap = await observe();
          return currentSnap;
        },
        execute: async (action, reason) => {
          const res = await performAction(action, 'fast-check', reason, currentSnap);
          currentSnap = res.after;
          return {changed: res.changed, defects: res.defects, stop: shouldStop(), after: res.after};
        },
      },
    });
  } else {
    let cur = await observe();
    const aiQueue: {step: AiPlannedStep; trigger: string; expectedRoute: string}[] = [];
    let reauthAttempted = false;
    const recoverAuth = async (snapshot: ExploreSnapshot) => {
      if (o.profile !== 'w10' || !bootstrapSucceeded || reauthAttempted || shouldStop() ||
        snapshot.route === '/unknown' || !matchesAuthPrefix(snapshot.route)) return snapshot;
      reauthAttempted = true;
      return runBootstrap(cfg.authSteps, {snapshot, shouldStop});
    };

    const resolveQueuedStep = (queued: AiPlannedStep, liveActions: ExploreAction[]): ExploreStepAction | undefined => {
      const a = queued.action;
      if (a.kind === 'scroll' || a.kind === 'swipe' || a.kind === 'pull-to-refresh' || a.kind === 'ime-submit' || a.kind === 'back' || a.kind === 'hide-keyboard' || a.kind === 'open-link' || a.kind === 'relaunch') {
        return a;
      }
      const refreshed = liveActions.find(x => x.id === a.actionId)
        ?? liveActions.find(x => x.label === a.label && ((a.kind === 'type' && x.kind === 'textField') || (a.kind !== 'type' && x.kind !== 'textField')));
      if (!refreshed) return undefined;
      return {...a, actionId: refreshed.id, center: refreshed.center, selector: refreshed.selector};
    };

    while (!shouldStop()) {
      signal?.throwIfAborted();
      ctx.guard?.assertValid();

      // W11: late sign-in verdict (see above); only for routes that cannot be read, only for the first observations.
      if (lateSignInChecks > 0) {
        lateSignInChecks--;
        if (cur.route === '/unknown' && signedInWithoutRoute(cur.actions, cfg.authSteps)) { bootstrapSucceeded = true; lateSignInChecks = 0; }
      }

      // W10 X6.4: a realism case may fire before the next decision (never in `m9-baseline`; off unless configured).
      if (s.realism.scheduler) {
        const afterCase = await s.realismTurn(cur);
        if (afterCase) {
          cur = afterCase;
          aiQueue.length = 0;
          if (shouldStop()) break;
        }
      }

      let chosen: {action: ExploreStepAction; reason: string; source: ExploreStepRecord['source']} | undefined;
      let learnKey: string | undefined;
      let goalTarget: ExploreAction | undefined;
      goalSteer?.observe(cur.stateId, cur.route, cur.actions, cur.rawLabels);

      if (input.strategy === 'ai' && aiPlanner) {
        // Consume validated follow-up actions from an active multi-step mini-plan before making another model call.
        while (aiQueue.length && !chosen) {
          const nextQueued = aiQueue.shift()!;
          if (cur.route !== nextQueued.expectedRoute) {
            aiQueue.length = 0;
            break;
          }
          const resolvedAction = resolveQueuedStep(nextQueued.step, cur.actions);
          if (!resolvedAction) {
            aiQueue.length = 0;
            break;
          }
          chosen = {
            action: resolvedAction,
            reason: `[AI ${nextQueued.trigger} queued] ${nextQueued.step.reason ?? ''}`.trim(),
            source: 'ai',
          };
        }

        if (!chosen) {
          const gate = shouldConsultAi({
            calls: aiPlanner.stats.calls,
            maxModelCalls: input.maxModelCalls,
            isNewRoute: graph.stepsSinceNewRoute === 0,
            aiEveryNewRoute: input.aiEveryNewRoute,
            stepsSinceNewState: graph.stepsSinceNewState,
            aiStallThreshold: input.aiStallThreshold,
            actions: cur.actions,
            step: trace.length - exploreStartStep,
          });
          if (gate.consult) {
            const node = graph.states.get(cur.stateId);
            // SkillTree selective context compaction: only inject BRD rules & memory sections relevant to the current route.
            const relevantBrdRules = cfg.oracles.flatMap(oracle => {
              if ((oracle.kind === 'ui-route-check' || oracle.kind === 'mailpit-check') && routePatternMatches(oracle.routePattern, cur.route)) {
                const summary = oracle.kind === 'ui-route-check' ? oracle.title : (oracle.brdCitation ?? oracle.routePattern);
                return [`${oracle.id}: ${summary}`];
              }
              return [];
            });
            const routeMemory = sliceTargetMemory(targetMemorySnapshot, cur.route);
            const pendingTargets = s.carry?.view.memory.targets.filter(target => !graph.routes.has(target.route)) ?? [];
            const targetMemory = pendingTargets.length
              ? `Unfinished route templates from earlier runs: ${pendingTargets.map(target => target.route).join(', ')}\n${routeMemory ?? ''}`
              : routeMemory;
            // M7: compacted candidates + stall-only route skills (avoids +13.9% overhead on routine steps); System One pick in act mode.
            const m7Actions = m7.compact(cur.actions, cur.stateId, trace, screen.height, screen.width);
            const m7Tried = node?.triedActionKeys ?? new Set<string>();
            // M6: Set-of-Mark visual stall recovery annotated against the exact compacted `m7Actions` sent to the planner.
            let somImageDataUrl: string | undefined;
            if (shouldUseSetOfMark(gate.trigger, m7Actions)) {
              const refName = node?.screenshotRef ?? await maybeSnap(`som-${cur.route}`, false, {route: cur.route, stateId: cur.stateId, imeShown: cur.imeShown, displayMode: s.activeDisplayMode});
              if (refName) {
                somImageDataUrl = await buildSetOfMarkImage({
                  screenshotPath: path.join(o.dir, refName),
                  actions: m7Actions,
                  screen,
                  dir: o.dir,
                  signal,
                });
              }
            }
            const callsBefore = aiPlanner.stats.calls;
            const s1PickId = await m7.pick({step: trace.length, trigger: gate.trigger, route: cur.route, stateId: cur.stateId, goals, actions: m7Actions, tried: m7Tried, formEntry: gate.trigger === 'form-entry', signal});
            const s1Target = s1PickId ? cur.actions.find(a => a.id === s1PickId) : undefined;
            const plan = s1Target ? systemOnePlan(s1Target) : await aiPlanner.choose({
              route: cur.route,
              stateId: cur.stateId,
              imeShown: cur.imeShown,
              trigger: gate.trigger,
              goals,
              sampleInputs: cfg.sampleInputs,
              seedLinks: cfg.seedLinks,
              actions: m7Actions,
              targetSkills: m7.skills(cur.route, gate.trigger),
              guidanceOverride: m7Input.guidanceOverride,
              featureContext: formatFeatureContext(job.project?.config?.featureMap, cur.route),
              teamKnowledge: input.teamKnowledge,
              triedOnState: node?.triedActionKeys ?? new Set(),
              graph,
              recentTrace: trace,
              creds,
              multiStep: input.aiMultiStep,
              persona: input.persona,
              targetMemory,
              relevantBrdRules,
              somImageDataUrl,
            });
            s.modelCalls(aiPlanner.stats.calls - callsBefore);
            if (plan.ambiguity) {
              const shot = node?.screenshotRef ?? await maybeSnap(`decision-${cur.route}`, false, {route: cur.route, stateId: cur.stateId, imeShown: cur.imeShown});
              decisionCards.add({
                title: plan.ambiguity.title,
                screen: {route: cur.route, stateId: cur.stateId},
                summary: plan.ambiguity.summary,
                minimalSteps: stepsToScreen(trace, {route: cur.route, stateId: cur.stateId}),
                screenshotRef: shot,
                brdCitation: plan.ambiguity.brdNote,
                choices: [
                  {id: 'file-bug', label: 'Confirm as a product defect', effect: 'file-bug'},
                  {id: 'accept-rule', label: 'Accept as intended behavior (save permanent rule)', effect: 'accept-rule'},
                  {id: 'defer', label: 'Needs product team review later', effect: 'defer'},
                ],
              });
            }
            const plannedSteps = plan.actions?.length ? plan.actions : (plan.action ? [{action: plan.action, reason: plan.reason}] : []);
            const m7First = plannedSteps[0]?.action;
            if (!s1Target) m7.notePlannerPick(m7First && 'actionId' in m7First ? m7First.actionId : undefined);
            m7.beginDecision({step: trace.length, trigger: gate.trigger, route: cur.route, stateHash: cur.stateId.slice(-16), actions: m7Actions, full: cur.actions.length, tried: m7Tried,
              chosen: m7First ? {source: s1Target ? 'system-one' : 'ai', actionId: 'actionId' in m7First ? m7First.actionId : undefined, kind: m7First.kind} : undefined});
            if (plannedSteps.length) {
              chosen = {
                action: plannedSteps[0].action,
                reason: `[AI ${gate.trigger}] ${plannedSteps[0].reason ?? plan.reason ?? ''}`.trim(),
                source: 'ai',
              };
              if (input.aiMultiStep && plannedSteps.length > 1) {
                for (const follow of plannedSteps.slice(1, 3)) {
                  aiQueue.push({step: follow, trigger: gate.trigger, expectedRoute: cur.route});
                }
              }
            } else {
              aiPlanner.stats.fallbackChoices++;
            }
          }
        }
      }

      // D-42 goal steering: goal controls (peer, topic words, people search) and hops towards them come before the rule
      // walker's own pick, its stall returns and its exploration-memory targets. The driver's staging rules still apply.
      if (!chosen && goalSteer) {
        const g = goalSteer.pick({stateId: cur.stateId, route: cur.route, actions: cur.actions, labels: cur.rawLabels}, graph.edges);
        if (g) { chosen = {action: g.action, reason: g.reason, source: 'rule'}; goalTarget = g.target; }
      }

      if (!chosen && rbrCfg) {
        const back = await tryReturn(cur, 'stall');
        if (back) { cur = await recoverAuth(back); aiQueue.length = 0; continue; }
      }

      if (!chosen) {
        const rulePick = graph.pickRuleAction({
          stateId: cur.stateId,
          route: cur.route,
          actions: ranked(cur),
          screenHeight: screen.height,
          imeShown: cur.imeShown,
          step: trace.length,
          creds,
          sampleInputs: cfg.sampleInputs,
          seedLinks: cfg.seedLinks,
          triedLinks,
        });
        if (rbrCfg && rulePick.action.kind === 'relaunch') {
          const back = await tryReturn(cur, 'relaunch');
          if (back) { cur = await recoverAuth(back); aiQueue.length = 0; continue; }
        }
        chosen = {action: rulePick.action, reason: rulePick.reason, source: 'rule'};
        if (o.profile !== 'm9-baseline') chosen = w10Pick(cur, chosen);
        if (learner) {
          const ruleControl = 'actionId' in rulePick.action ? cur.actions.find(a => a.id === (rulePick.action as {actionId: string}).actionId) : undefined;
          const node = graph.states.get(cur.stateId);
          const learnerActions = s.carry?.view.memory.runs.length && node
            ? (rulePick.reason.startsWith('Memory target:') ? [] : cur.actions.filter(action => graph.isUntried(node, action.controlKey)))
            : cur.actions;
          const {options, keyOf} = learnerOptions({tiered: learnTiered, route: cur.route, actions: learnerActions, rulePick, ruleControl,
            tried: graph.states.get(cur.stateId)?.triedActionKeys, triedOnRoute: graph.routeTried.get(normalizeRoute(cur.route)), screen});
          const rankedOptions = learner.rank(options, keyOf);
          if (rankedOptions.best && rankedOptions.best !== options[0]) chosen = {action: rankedOptions.best.action, reason: rankedOptions.best.reason, source: 'rule'};
          learnKey = learnTiered ? keyOf(rankedOptions.best ?? options[0]) : abstractActionKey(cur.route, chosen.action, rankedOptions.best?.control);
        }
      }

      const prevRoute = cur.route;
      const before = cur;
      const res = await performAction(chosen.action, chosen.source, chosen.reason, cur);
      if (goalSteer && res.changed) {
        const acted = goalTarget ?? ('actionId' in chosen.action ? cur.actions.find(a => a.id === (chosen!.action as {actionId: string}).actionId) : undefined);
        goalSteer.noteActed(cur.route, acted, cur.rawLabels);
      }
      if (learner && learnKey) {
        learner.observe(learnKey, stepReward({newState: graph.stepsSinceNewState === 0, newRoute: graph.stepsSinceNewRoute === 0, changed: res.changed, newFindings: res.defects.length}));
        learnStore?.save();
      }
      m7.endDecision(trace.at(-1), {newState: graph.stepsSinceNewState === 0, newRoute: graph.stepsSinceNewRoute === 0});
      if (res.defects.length > 0 || res.after.route !== prevRoute || res.stop) {
        aiQueue.length = 0;
      }
      cur = chosen.action.kind === 'relaunch' && o.profile === 'w10' ? await recoverAuth(res.after) : res.after;
      if (fenceOn) {
        const back = await fenceAfterStep(before, chosen.action, cur);
        if (back !== cur) aiQueue.length = 0;
        cur = fenceView(back);
      }
      goalSteer?.observe(cur.stateId, cur.route, cur.actions, cur.rawLabels);
    }
  }

  await o.plugins.world.flush();
  s.finishReward();
  if (s.carry && !signal?.aborted) s.carrySummary = await mergeCarryOver(s, s.carry, exploreStartStep);
  return {unauthPrePassExecuted, bootstrapStepsExecuted, bootstrapEndStep, bootstrapSucceeded, exploreStartStep, fastCheckSummary, aiPlanner, m7,
    ...(goalSteer ? {goalCoverage: goalSteer.coverage()} : {}),
    ...(o.startRoute || o.fence ? {frontier: {startRoute: o.startRoute ?? null, startReached, fenced: fenceRegions.length > 0, fenceReturns: fenceReturnsLog.length, fenceLifted, returns: fenceReturnsLog.slice(0, 200)}} : {})};
}

type LearnerOption = {action: ExploreStepAction; reason: string; control?: ExploreAction};

/**
 * C6 learner candidates for one rule step: the rule pick first, then every untried, enabled, non-text control.
 * `tiered` (opt-in `learning: 'tiered'`): only a rule pick that taps an untried control can be overridden, only by a
 * control of the same rule priority (role and tried-on-route), and keys are `tieredActionKey` (no label text). The
 * plain mode (`learning: true`) is unchanged.
 */
export function learnerOptions(o: {tiered: boolean; route: string; actions: ExploreAction[]; rulePick: {action: ExploreStepAction; reason: string}; ruleControl?: ExploreAction;
  tried?: Set<string>; triedOnRoute?: Set<string>; screen: ScreenSize}): {options: LearnerOption[]; keyOf: (opt: LearnerOption) => string} {
  const options: LearnerOption[] = [{action: o.rulePick.action, reason: o.rulePick.reason, control: o.ruleControl}];
  const routeDone = o.triedOnRoute ?? new Set<string>();
  const tier = o.tiered
    ? (o.rulePick.action.kind === 'tap' && o.ruleControl && !o.tried?.has(o.ruleControl.controlKey) ? actionPriority(o.ruleControl, o.screen.height, routeDone) : undefined)
    : undefined;
  if (!o.tiered || tier !== undefined) {
    for (const a of o.actions) {
      if (!a.enabled || a.kind === 'textField' || o.tried?.has(a.controlKey)) continue;
      if ('actionId' in o.rulePick.action && o.rulePick.action.actionId === a.id) continue;
      if (o.tiered && actionPriority(a, o.screen.height, routeDone) !== tier) continue;
      options.push({action: {kind: 'tap', actionId: a.id, label: a.label, center: a.center, selector: a.selector}, reason: `Learned: tap "${a.label}"`, control: a});
    }
  }
  const keyOf = o.tiered
    ? (opt: LearnerOption) => tieredActionKey(o.route, opt.action, opt.control, o.screen)
    : (opt: LearnerOption) => abstractActionKey(o.route, opt.action, opt.control);
  return {options, keyOf};
}

async function mergeCarryOver(s: ExploreSession, carry: NonNullable<ExploreSession['carry']>, exploreStartStep: number): Promise<CarryOverSummary> {
  const previous = carry.view.memory;
  const run = collectRun(s.graph, s.trace, exploreStartStep);
  // D-43: the run's feature coverage (ids and routes) joins the memory; pending features lead the next run's targets.
  const delta = s.features ? {...run, features: s.features.contribution()} : run;
  const reached = new Set(Object.keys(delta.routes));
  let controlsTried = 0, newDeadControls = 0;
  for (const [route, saved] of Object.entries(delta.routes)) {
    controlsTried += saved.tried.length;
    const known = new Set(previous.routes[route]?.dead ?? []);
    newDeadControls += saved.dead.filter(key => !known.has(key)).length;
  }
  const summary: Omit<CarryOverSummary, 'learned'> = {
    store: s.options.explorationMemory ? 'provided' : 'coordinator-artifact',
    status: carry.loaded ? 'saved' : 'load-failed',
    runIndex: null,
    routesReached: reached.size,
    newRoutes: carry.loaded ? [...reached].filter(route => !Object.hasOwn(previous.routes, route)).length : null,
    cumulativeRoutes: null,
    targets: previous.targets,
    targetsReached: previous.targets.filter(target => reached.has(target.route)).length,
    nextTargets: null,
    startedFrom: {runs: previous.runs.length, routes: Object.keys(previous.routes).length, lastRunId: previous.runs.at(-1)?.runId ?? null},
    controlsTried,
    newDeadControls,
  };
  try {
    const merged = await carry.store.merge(delta);
    summary.runIndex = merged.runs.find(run => run.runId === s.options.job.id)?.runIndex ?? null;
    summary.cumulativeRoutes = Object.keys(merged.routes).length;
    summary.nextTargets = merged.targets.length;
  } catch {
    summary.status = 'merge-failed';
  }
  return {...summary, learned: learnedLine(summary)};
}
