/**
 * W10 X3.4 — run the explore core loop (`explore-core.ts`) over any `ExploreDriver` outside the job engine.
 *
 * Used where no coordinator job exists: `scripts/ios-explore.ts --profile` (companion driver on an iOS simulator or
 * iPhone), the former X10 proof packets' iOS rows (removed by D-43) and the driver unit tests. The profile picks
 * the plug-ins exactly as the Android setup does: `m9-baseline` keeps the frozen no-op plug-ins; `w10` builds the
 * reward ledger v2, world graph (in memory: a direct run has no job fence), ranking levels, human model and the X4
 * check families through `buildW10PluginSet` for the driver's kind.
 *
 * The passes and the job report (`explore-passes.ts`, `explore-report.ts`) need the Android broker; a direct run
 * returns the loop's own record instead: trace, routes, states, driver defects and check findings, reward summary.
 */
import type {GoalCoverage} from './explore-goals.ts';
import type {FeatureCoverage} from '../../../../contracts/src/index.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {flutterExplorerConfigSchema, mobileExploreInputSchema, type ExplorerProfile, type MobileBootstrapStep} from '../../../../contracts/src/index.ts';
import type {RewardEventKind, RewardMemory, RewardSummary} from '../../../../contracts/src/reward.ts';
import {createExploreSession, runExploreLoop, type ExploreSession} from './explore-core.ts';
import {resolvePlugins, type DriverKind, type ExploreCheck, type ExploreDriver, type RankLevel} from './explore-driver.ts';
import {normalizeRoute} from './explore-graph.ts';
import {buildW10PluginSet, type W10Config, type W10RunInfo} from './explore-w10.ts';

/**
 * Bar I1 coverage map: where each reward-ledger event kind comes from. `driver` kinds are fed by the core loop from the
 * driver's own observations and action results on every driver; `network-tap` kinds only on drivers that report API
 * operations (`NETWORK_TAP_DRIVERS`); `clock` kinds are closed by the ledger from the driver clock (`atMs`). Every
 * other kind comes from a component above the driver and reaches the same ledger unchanged.
 */
export const DRIVER_LEDGER_SOURCES: Readonly<Record<RewardEventKind, 'driver' | 'network-tap' | 'clock' | 'usage-meter' | 'checks-v2' | 'persisted-memory' | 'campaign' | 'reproducer' | 'board' | 'scenario'>> = Object.freeze({
  'new-cell': 'driver',
  'new-route-run': 'driver',
  'novel-screenshot': 'driver',
  'candidate-finding-e0': 'driver',
  'no-change': 'driver',
  'left-app': 'driver',
  'new-api-op-run': 'network-tap',
  'productive-minute': 'clock',
  'idle-minute': 'clock',
  // The loop's model planner (AI strategy) counts its calls on the usage meter.
  'model-call': 'usage-meter',
  // `stepRewardV2` (explore-learn.ts) reports repeated check signatures at E1; the core loop reports E0.
  'candidate-finding-e1': 'checks-v2',
  // Ever-scoped kinds pay once across runs: they need a dedup memory that outlives the run (coordinator side). A
  // direct run's memory is fresh, so emitting them there would pay every route again in every run.
  'new-route-ever': 'persisted-memory',
  'new-api-op-ever': 'persisted-memory',
  'new-feature-area': 'campaign',
  'confirmed-finding-e2': 'reproducer',
  'confirmed-finding-e3': 'reproducer',
  'accepted-finding-e5': 'board',
  'dismissed-finding': 'board',
  'milestone': 'scenario',
  'scenario-complete': 'scenario',
});

/** Drivers that report API operations (method + path shape) from a network tap or the app's log ring. */
export const NETWORK_TAP_DRIVERS: readonly DriverKind[] = ['companion', 'gym'];

/** The ledger event kinds a driver of this kind feeds through the core loop (driver signals, network tap, driver clock). */
export function ledgerKindsFromDriver(kind: DriverKind): RewardEventKind[] {
  return (Object.entries(DRIVER_LEDGER_SOURCES) as [RewardEventKind, string][])
    .filter(([, src]) => src === 'driver' || src === 'clock' || (src === 'network-tap' && NETWORK_TAP_DRIVERS.includes(kind)))
    .map(([k]) => k);
}

export type DirectExploreOptions = {
  driver: ExploreDriver;
  /** D-42: job goals and a peer test account (goal steering of the rule walker). */
  goals?: string[];
  peer?: {role: string; username: string};
  /** D-43: a product feature brief (`buildFeatureBrief`): feature steering, coverage and finding attribution. */
  featureBrief?: unknown;
  profile: ExplorerProfile;
  seed: number;
  maxSteps: number;
  maxMinutes: number;
  /** Evidence directory (screenshots). */
  outDir: string;
  denyActionPattern?: string;
  sampleInputs?: string[];
  /** Sign-in recipe (the project's `authSteps`); runs only with `authenticate`. */
  authSteps?: MobileBootstrapStep[];
  authRoutePrefixes?: string[];
  authenticate?: boolean;
  creds?: {email?: string; password?: string; phone?: string};
  /** `w10` only: ranking levels, human model and X7.2 tunables (default: the profile's defaults). */
  w10?: W10Config;
  /** Extra deterministic checks (after the default X4 families). */
  extraChecks?: readonly ExploreCheck[];
  /** X4 families to leave out (e.g. `accessibility` on a black box with no density). */
  excludeCheckFamilies?: readonly string[];
  /** Build identity for the ledger's build scope (an app sha256). */
  buildId?: string;
  /** Ledger dedup memory shared across runs (build, campaign and ever scopes); default: a fresh memory. */
  rewardMemory?: RewardMemory;
  /** Ledger run identity (run-scoped dedup). Default: a fresh id per run; two runs with one id share their run scope. */
  runId?: string;
  deviceProfile?: string;
  signal?: AbortSignal;
};

export type DirectExploreResult = {
  platform: string;
  driverKind: string;
  profile: ExplorerProfile;
  seed: number;
  steps: number;
  states: number;
  /** Routes reached by the explorer's own actions (bootstrap excluded), normalised. */
  tapRoutes: string[];
  graphRoutes: string[];
  bootstrapSucceeded: boolean;
  trace: {step: number; source: string; from: string; to: string; action: string; changed: boolean}[];
  /** Failed step assertions (driver defects and check findings): the input of the frozen Suite C/D matcher. */
  findings: {probe: {surface: string; location: string; defectClass: string}; signature: string; title: string; severity: string; status: 'failed'}[];
  reward?: RewardSummary;
  w10?: ExploreSession['w10'] & {info: W10RunInfo};
  goalCoverage?: GoalCoverage;
  featureCoverage?: FeatureCoverage;
  ms: number;
  session: ExploreSession;
};

const actionText = (a: any) => a?.kind + (a?.label ? ':' + a.label : a?.direction ? ':' + a.direction : '');
const platformOf = (kind: string) => (kind === 'companion' ? 'ios' : kind === 'black-box' ? 'black-box' : kind);

export async function exploreDirect(o: DirectExploreOptions): Promise<DirectExploreResult> {
  const t0 = Date.now();
  fs.mkdirSync(o.outDir, {recursive: true});
  const levels = (o.w10?.levels ?? []) as RankLevel[];
  const cfg = flutterExplorerConfigSchema.parse({
    enabled: true, maxSteps: o.maxSteps, maxMinutes: o.maxMinutes, learning: false, profile: o.profile,
    ...(o.denyActionPattern ? {denyActionPattern: o.denyActionPattern} : {}),
    ...(o.authSteps ? {authSteps: o.authSteps} : {}),
    ...(o.authRoutePrefixes ? {authRoutePrefixes: o.authRoutePrefixes} : {}),
    ...(o.sampleInputs ? {sampleInputs: o.sampleInputs} : {}),
    ...(o.profile === 'w10' && levels.length ? {rankLevels: levels} : {}),
  });
  const buildId = o.buildId ?? crypto.createHash('sha256').update(`direct:${o.driver.kind}:${o.driver.deviceId}`).digest('hex');
  const rawInput = {
    buildJobId: '00000000-0000-4000-8000-000000000020', buildSha256: buildId, strategy: 'rule', explorerProfile: o.profile,
    maxSteps: o.maxSteps, maxMinutes: o.maxMinutes, seed: o.seed, authenticate: Boolean(o.authenticate && o.authSteps?.length),
    exportDartTest: false, updateMemory: false, shrinkOnFailure: false, autoUxReview: false,
    ...(o.goals?.length ? {goals: o.goals} : {}), ...(o.peer ? {peer: o.peer} : {}), ...(o.featureBrief ? {featureBrief: o.featureBrief} : {}),
  };
  const input = mobileExploreInputSchema.parse(rawInput);
  const runId = o.runId ?? crypto.randomUUID();
  // No `fence`: progress events stay local (`stepEvent` is a no-op) and the world graph stays in memory.
  const job = {id: runId, engine: 'mobile-explore', input: rawInput, project: {name: 'direct', config: {}, targets: []}, environment: {name: 'local', kind: 'local'}};
  const set = o.profile === 'w10'
    ? buildW10PluginSet({driverKind: o.driver.kind, seed: o.seed, config: o.w10, extraChecks: o.extraChecks, excludeCheckFamilies: o.excludeCheckFamilies,
      ledger: {runId, buildId, ...(o.rewardMemory ? {memory: o.rewardMemory} : {})}})
    : undefined;
  const plugins = resolvePlugins(o.profile, o.driver, set?.plugins ?? {});
  const runStartMs = Date.now();
  const s = createExploreSession({
    job, input, cfg, ctx: {} as any, signal: o.signal, profile: o.profile, plugins, dir: o.outDir, deviceProfile: o.deviceProfile ?? o.driver.kind,
    screen: (o.driver as {screen?: {width: number; height: number}}).screen ?? {width: 1080, height: 1920},
    runStartMs, deadline: runStartMs + o.maxMinutes * 60_000, maxSteps: o.maxSteps, maxMinutes: o.maxMinutes, goals: [], creds: o.creds ?? {},
    initialDisplayMode: '1x-light',
  });
  const loop = await runExploreLoop(s);
  const trace = s.trace.map((t: any) => ({step: t.step, source: t.source, from: normalizeRoute(t.fromRoute), to: normalizeRoute(t.toRoute), action: actionText(t.action), changed: !!t.changed}));
  const tapRoutes = [...new Set(trace.filter((t) => t.source !== 'bootstrap').flatMap((t) => [t.from, t.to]).filter((r) => r && r !== '/unknown'))].sort();
  return {
    platform: platformOf(o.driver.kind), driverKind: o.driver.kind, profile: o.profile, seed: o.seed,
    steps: s.trace.length, states: s.graph.states.size, tapRoutes, graphRoutes: [...s.graph.routes].sort(),
    bootstrapSucceeded: !!loop.bootstrapSucceeded, trace,
    findings: s.stepAssertions.filter((a) => a.status === 'failed').slice(0, 200).map((a) => ({
      probe: {surface: platformOf(o.driver.kind), location: String(a.probe?.location ?? ''), defectClass: String(a.probe?.defectClass ?? '')},
      signature: String(a.signature ?? ''), title: String(a.title ?? '').slice(0, 200), severity: String(a.severity), status: 'failed' as const,
    })),
    ...(s.w10.summary ? {reward: s.w10.summary} : {}),
    ...(set ? {w10: {...s.w10, info: set.info}} : {}),
    ...(loop.goalCoverage ? {goalCoverage: loop.goalCoverage} : {}),
    ...(s.features ? {featureCoverage: s.features.coverage()} : {}),
    ms: Date.now() - t0,
    session: s,
  };
}
