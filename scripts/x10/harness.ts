// W10 X8.1 — direct device harness: the real core loop (`explore-core.ts`), the real Android driver
// (`AndroidExploreDriver` over `DeviceBroker`), the real passes and report, against the fixture on a phone.
//
// Why direct: the `mobile-explore` engine cannot run the fixture through the coordinator at this commit (no target
// project for `internal.testingagent.pilot`, and the engine requires a loopback-HTTPS origin plus a `flutter-build`
// identity; the fixture backend is plain HTTP on loopback). The harness reproduces the engine's Android setup
// (`explore-android-setup.ts`) step for step, minus APK identity verification, and takes no coordinator lease, so the
// packets refuse to run while a worker process is running on this host.
//
// Safety is the broker's: one device, one allowlisted package, every command on the broker allowlist, never global
// settings. The packet layer adds the per-device grant check before a device is opened.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {ExplorerProfile, MobileExploreStrategy} from '../../packages/contracts/src/index.ts';
import {normalizeRoute as normalize} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {FIXTURE_PORT, type AdbDevice} from './policy.ts';

export const FIXTURE_DEEP_LINKS = {schemes: ['tapilot'], hosts: ['open']};
export const FIXTURE_AUTH_PREFIXES = ['/splash', '/onboarding', '/sign-in', '/sign-up', '/forgot-password'];
/** The fixture's deny list (destructive or outward-facing controls are never offered), shared with the iOS harness. */
export const FIXTURE_DENY = 'delete|remove|logout|sign out|log out|deactivate|permanently|uninstall|pay now|block';
const DENY = FIXTURE_DENY;

/** Sign-in for the fixture (labels from `lib/screens/auth.dart`); placeholders are resolved from the run's synthetic creds. */
export const FIXTURE_AUTH_STEPS = [
  {kind: 'waitRoute', route: '/sign-in', timeoutMs: 12000},
  {kind: 'type', field: 'Email', text: '{{email}}', waitMs: 400},
  {kind: 'type', field: 'Password', text: '{{password}}', waitMs: 400},
  {kind: 'hideKeyboard', waitMs: 400},
  {kind: 'tap', text: 'Sign in', waitMs: 2500},
  {kind: 'waitRoute', route: '/home', timeoutMs: 12000},
];

export type DeviceHandle = {
  serial: string;
  pkg: string;
  isEmulator: boolean;
  broker: any;
  driver: any;
  /** Reverse mapping added (or restored) by the harness (removed on close). */
  addedReverse: boolean;
  /** Fixture port mapped through `adb reverse`. */
  port?: number;
  close(): Promise<void>;
};

/** Open one device for one allowlisted package and map the fixture port. The grant check happens before this. */
export async function openDevice(d: AdbDevice, pkg: string, signal?: AbortSignal, port = FIXTURE_PORT): Promise<DeviceHandle> {
  const {DeviceBroker} = await import('../../packages/worker/src/android/broker.ts');
  const {AndroidExploreDriver} = await import('../../packages/worker/src/engines/flutter/explore-driver-android.ts');
  const isEmulator = d.kind === 'emulator';
  const broker = new DeviceBroker(d.serial, pkg, undefined, signal);
  const driver = new AndroidExploreDriver(broker, {pkg, observeMode: 'batched', isEmulator, denyRegex: new RegExp(DENY, 'i'), deepLinks: FIXTURE_DEEP_LINKS, signal});
  await driver.ready();
  const portSpec = 'tcp:' + port;
  const list = await driver.reverseList();
  if (list.code) throw Error('Could not inspect Android reverse mappings');
  const existing = list.stdout.trim().split('\n').map((l: string) => l.trim().split(/\s+/)).find((p: string[]) => p.at(-2) === portSpec);
  if (existing && existing.at(-1) !== portSpec) throw Error(`device port ${port} is already mapped to another host port`);
  let addedReverse = false;
  if (!existing) {
    if ((await driver.reverseAdd(portSpec)).code) throw Error('adb reverse for the fixture port failed');
    addedReverse = true;
  }
  const h: DeviceHandle = {
    serial: d.serial, pkg, isEmulator, broker, driver, addedReverse, port,
    close: async () => {
      await driver.close({removeForward: true}).catch(() => undefined);
      if (h.addedReverse) await driver.reverseRemove(portSpec).catch(() => undefined);
    },
  };
  return h;
}

/**
 * Before a slot: make sure the phone still reaches the fixture backend through `adb reverse` (P2 run
 * 20261203T114340Z-c88a lost the mapping mid-packet and every later slot failed its sign-in). Re-adds the mapping when
 * it is gone; with `rebind` (after a slot whose sign-in never reached the backend) it removes and re-adds this exact
 * port mapping. Only `tcp:<port> tcp:<port>` is touched, through the broker allowlist. A restored mapping is then
 * removed on close like one the harness added at open.
 */
export async function ensureFixtureReverse(h: DeviceHandle, opts: {rebind?: boolean} = {}): Promise<{present: boolean; restored: boolean}> {
  const {reverseMapped} = await import('./slot-env.ts');
  const port = h.port ?? FIXTURE_PORT;
  const portSpec = 'tcp:' + port;
  const list = await h.driver.reverseList();
  if (list.code) throw Error('Could not inspect Android reverse mappings');
  const present = reverseMapped(list.stdout, port);
  if (present && !opts.rebind) return {present: true, restored: false};
  if (present) await h.driver.reverseRemove(portSpec).catch(() => undefined);
  if ((await h.driver.reverseAdd(portSpec)).code) throw Error('adb reverse for the fixture port could not be restored');
  h.addedReverse = true;
  return {present, restored: true};
}

/** After a slot: is the fixture port still mapped? `null` when the list could not be read. */
export async function fixtureReversePresent(h: DeviceHandle): Promise<boolean | null> {
  const {reverseMapped} = await import('./slot-env.ts');
  const list = await h.driver.reverseList().catch(() => ({code: 1, stdout: ''}));
  return list.code ? null : reverseMapped(list.stdout, h.port ?? FIXTURE_PORT);
}

export async function installApk(h: DeviceHandle, apk: string) {
  const r = await h.driver.install(apk, false);
  if (r.code) throw Error('install failed' + ((r.stdout + r.stderr).match(/\bINSTALL_[A-Z0-9_]+\b/)?.[0] ? ` (${(r.stdout + r.stderr).match(/\bINSTALL_[A-Z0-9_]+\b/)![0]})` : ''));
}

// ---- Recording proxy: what the loop and the passes did, observed from outside ------------------------------------

export type Recording = {
  observedRoutes: string[];
  navigations: {route: string; navigated: boolean; at: number}[];
  shots: {name: string; observedRoute: string | null; ok: boolean}[];
  lastRoute: string | null;
};

/** Wrap a driver so every observe/navigate/screenshot is recorded. All other members pass through unchanged. */
export function recordingProxy<T extends object>(driver: T): {proxy: T; rec: Recording} {
  const rec: Recording = {observedRoutes: [], navigations: [], shots: [], lastRoute: null};
  const proxy = new Proxy(driver, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (prop === 'observe') return async (...a: unknown[]) => {
        const o = await v.apply(target, a);
        rec.lastRoute = o?.route ?? null;
        if (rec.observedRoutes.at(-1) !== rec.lastRoute && rec.lastRoute) rec.observedRoutes.push(rec.lastRoute);
        return o;
      };
      if (prop === 'navigate') return async (route: string, ...a: unknown[]) => {
        const r = await v.apply(target, [route, ...a]);
        rec.navigations.push({route, navigated: !!r?.navigated, at: Date.now()});
        return r;
      };
      if (prop === 'saveScreenshot') return async (dir: string, name: string, ...a: unknown[]) => {
        const routeAtCapture = rec.lastRoute;
        const r = await v.apply(target, [dir, name, ...a]);
        rec.shots.push({name, observedRoute: routeAtCapture, ok: !!r});
        return r;
      };
      return v.bind(target);
    },
    set(target, prop, value) { return Reflect.set(target, prop, value, target); },
  });
  return {proxy, rec};
}

// ---- One exploration run -----------------------------------------------------------------------------------------

export type ExploreOptions = {
  apk: string;
  profile: ExplorerProfile;
  strategy: MobileExploreStrategy;
  seed: number;
  maxSteps: number;
  maxMinutes: number;
  learning: boolean | 'tiered';
  /** W10 ranking levels to switch on (opt-in; I2 on the gym rejected all five as defaults). */
  rankLevels?: ('L0' | 'L1' | 'L2' | 'L3' | 'L4')[];
  /** `w10` only: human input model (default fast mode, persona careful). */
  human?: {mode: 'fast' | 'human'; persona?: string};
  /** `w10` only: X7.2 tunables inside the locked bounds (P9 tuning cycles). */
  tuning?: Record<string, number>;
  /** Names the learner store (`.state/learn/<targetId>-android.json`). */
  targetId: string;
  creds: {email?: string; password?: string};
  authenticate: boolean;
  adaptabilityPass?: boolean;
  outDir: string;
  signal?: AbortSignal;
  /** X6.4: realism cases in the loop (`explorer.realism`); `m9-baseline` ignores it. */
  realism?: {cases: 'off' | 'all' | string[]; rate?: number; seed?: number; maxFirings?: number};
  /** X6.4: what the realism cases may use beyond the bridge (class D shaper on the fixture backend, synthetic sign-in). */
  realismEnv?: {network?: ReturnType<typeof fixtureNetworkShaper>; inputs?: {signIn?: {identifier: string; secret: string}}};
  /** X6.4: lane of the run (the realism gate refuses non-synthetic lanes). Default `local`. */
  lane?: string;
  /** X6.4: screen to start exploring from after the sign-in bootstrap (a navigate jump, not a step). */
  startRoute?: string;
  /**
   * W10 X4.2 evidence ladder: the clean-room replay budget (default `HARNESS_EVIDENCE_CONFIG`), or `false` to skip the
   * replay (findings then stop at E1). The replay clears the granted package and cold-launches before each run.
   */
  evidence?: false | import('../../packages/worker/src/engines/flutter/finding-evidence.ts').EvidenceConfig;
};

/** Packet default: 3 replays per cluster, at most 4 clusters, recipes up to 80 steps, 6 minutes of replay per run. */
export const HARNESS_EVIDENCE_CONFIG = {replaysPerCluster: 3, maxClusters: 4, maxRecipeSteps: 80, maxEvidenceShots: 12, maxReplayMs: 6 * 60_000} as const;

/** One explorer finding with its evidence level (W10 X4.2): the input of the frozen Suite C/D matcher. */
export type LevelledFinding = {
  probe: {surface: string; location: string; defectClass: string}; signature: string; title: string; severity: string; status: 'failed';
  level: string; evidenceLevel: string; origin: string; clusterKey: string; recipeSteps: number | null; replay?: {runs: number; reproduced: number; modelCalls: 0; cleanRoom: string};
};

export type ExploreOutcome = {
  status: string;
  summary: string;
  steps: number;
  states: number;
  /** Routes reached by the explorer's own actions (bootstrap excluded), normalized. */
  tapRoutes: string[];
  /** Every route the graph saw (includes route log and passes). */
  graphRoutes: string[];
  trace: {step: number; source: string; from: string; to: string; action: string; changed: boolean}[];
  rec: Recording;
  capturedScreens: {artifactName: string; route: string}[];
  driverStats: Record<string, number>;
  bootstrapSucceeded: boolean;
  statusBarPx?: number;
  screen?: {width: number; height: number};
  rssStartMiB: number;
  rssEndMiB: number;
  ms: number;
  reportError?: string;
  details?: Record<string, unknown>;
  /** X6.4: realism cases fired from the loop (schedule, refusals, outcomes; counts and reasons only). */
  realism?: unknown;
  /**
   * Failed assertions of the report (probe, signature, title, severity) with their evidence level (W10 X4.2): the input
   * of the frozen Suite C/D matcher, which reads `level`.
   */
  findings: LevelledFinding[];
  /** W10 X4.2: level histogram, cards (one per cluster at E2+, 3-of-3 flag), replay budget and per-cluster replays. */
  evidence: {histogram: Record<string, number>; cards: unknown[]; searchable: number; budget?: unknown; clusters: unknown[]; replay: 'run' | 'off' | 'error'; error?: string};
  /** `w10`: the reward ledger v2 summary of the run (total and per kind) and the plug-ins it used. */
  reward?: {total: number; byKind: Record<string, {events: number; paid: number}>};
  w10Info?: Record<string, unknown>;
};

const actionText = (a: any) => a?.kind + (a?.label ? ':' + a.label : a?.direction ? ':' + a.direction : '');

export async function exploreOnce(h: DeviceHandle, o: ExploreOptions): Promise<ExploreOutcome> {
  const t0 = Date.now();
  const rssStartMiB = Math.round(process.memoryUsage().rss / 1024 ** 2);
  const contracts = await import('../../packages/contracts/src/index.ts');
  const {createExploreSession, runExploreLoop} = await import('../../packages/worker/src/engines/flutter/explore-core.ts');
  const {resolvePlugins} = await import('../../packages/worker/src/engines/flutter/explore-driver.ts');
  const {runExplorePasses} = await import('../../packages/worker/src/engines/flutter/explore-passes.ts');
  const {buildExploreReport} = await import('../../packages/worker/src/engines/flutter/explore-report.ts');
  const {resolveDeviceProfile} = await import('../../packages/worker/src/android/device-profile.ts');
  const {availableMemoryBytes} = await import('../../packages/worker/src/platform/memory.ts');

  fs.mkdirSync(o.outDir, {recursive: true});
  const cfg = contracts.flutterExplorerConfigSchema.parse({
    enabled: true, maxSteps: o.maxSteps, maxMinutes: o.maxMinutes, denyActionPattern: DENY, authRole: 'userA',
    authSteps: FIXTURE_AUTH_STEPS, learning: o.learning, profile: o.profile, rankLevels: o.rankLevels, routeCatalogCount: 57, authRoutePrefixes: FIXTURE_AUTH_PREFIXES,
    sampleInputs: ['TA bench', '42'],
    ...(o.realism ? {realism: o.realism} : {}),
  });
  const rawInput = {
    buildJobId: '00000000-0000-4000-8000-000000000010', buildSha256: crypto.createHash('sha256').update(fs.readFileSync(o.apk)).digest('hex'),
    strategy: o.strategy, explorerProfile: o.profile, maxSteps: o.maxSteps, maxMinutes: o.maxMinutes, seed: o.seed, clearState: true,
    authenticate: o.authenticate, adaptabilityPass: !!o.adaptabilityPass, exportDartTest: false, updateMemory: false, shrinkOnFailure: false, autoUxReview: false,
  };
  const input = contracts.mobileExploreInputSchema.parse(rawInput);
  const job = {
    id: crypto.randomUUID(), engine: 'mobile-explore', input: rawInput, device_id: h.serial, packageName: h.pkg,
    project: {name: 'ta-bench-mobile', config: {}, targets: []},
    environment: {name: 'local', kind: 'local', config: {origin: `http://127.0.0.1:${FIXTURE_PORT}`}, safety: {allowClearState: true}},
  };
  const target: any = {id: 'ta-bench-mobile-x10', kind: 'flutter', environment: 'local', deepLinks: FIXTURE_DEEP_LINKS, flavors: {}, explorer: cfg};
  const driver = h.driver;
  const memStartMiB = Math.round(availableMemoryBytes() / 1024 / 1024);
  const runStartedAt = new Date();
  const runStartMs = Date.now();
  const deadline = runStartMs + o.maxMinutes * 60_000;

  await installApk(h, o.apk);
  const resolvedProfile = await resolveDeviceProfile(h.broker);
  const display = await driver.readDisplay();
  if (o.profile === 'w10' && display.statusBarPx) driver.screen = {...display.screen, statusBarPx: display.statusBarPx};
  const screen = driver.screen;
  if ((await driver.clearPackage()).code) throw Error('Could not clear the granted package');
  const deviceSince = (await driver.deviceEpochSec({tolerant: false})) || Math.floor(Date.now() / 1000);
  const uptime = await driver.gfxFramestats();
  const sinceIso = new Date(Date.now() - 2000).toISOString();
  await driver.launchAndWait(true);

  // W10 X4.2: the recorder keeps each finding's recipe (steps since this clean start) and its evidence screenshot.
  const ev = await import('../../packages/worker/src/engines/flutter/finding-evidence.ts');
  const {CheckRegistry} = await import('../../packages/worker/src/engines/flutter/explore-driver.ts');
  const {registerDefaultChecks} = await import('../../packages/worker/src/engines/flutter/checks/index.ts');
  const deviceId = `device-${String(h.serial).slice(-4)}`;
  const evidenceConfig = o.evidence === false ? undefined : {...HARNESS_EVIDENCE_CONFIG, ...o.evidence};
  const recorder = new ev.FindingRecorder({deviceId, shotDir: o.outDir, config: evidenceConfig});
  const {proxy, rec} = recordingProxy(recorder.wrapDriver(driver));
  // The `w10` profile runs on its plug-ins (ranker, reward ledger, human model, the twelve check families), built by the
  // same factory the engine uses (`explore-android-setup.ts`); `m9-baseline` keeps the no-op defaults.
  const {buildW10Plugins} = await import('../../packages/worker/src/engines/flutter/explore-w10.ts');
  const w10 = o.profile === 'w10'
    ? await buildW10Plugins({driver: proxy, job, target, seed: o.seed, packageName: h.pkg, buildId: rawInput.buildSha256,
      config: {...(o.rankLevels ? {levels: o.rankLevels} : {}), ...(o.human ? {human: o.human} : {}), ...(o.tuning ? {tuning: o.tuning} : {})}})
    : undefined;
  const plugins = resolvePlugins(o.profile, proxy, {...(w10?.plugins ?? {}), checks: recorder.wrapChecks(w10?.plugins.checks ?? new CheckRegistry())});
  if (w10) fs.writeFileSync(path.join(o.outDir, 'w10-plugins.json'), JSON.stringify(w10.info, null, 2)); // proof the arm ran the W10 stack
  // X6.4: realism context, only when the run's config turns realism on. Phones get the bridge's in-app lifecycle
  // signal (OD-12: no Home/app-switch); no OS controls are handed in, so class C cases are refused or skipped.
  const {resolveRealismConfig} = await import('../../packages/worker/src/engines/flutter/explore-realism.ts');
  let realism: any;
  if (resolveRealismConfig(o.profile, cfg.realism, input.seed)) {
    const {BridgeLifecycle, lifecycleTransportFor} = await import('../../packages/worker/src/engines/flutter/bridge-lifecycle.ts');
    const bridge = await driver.ensureBridge(10_000).catch(() => undefined);
    const lc = bridge ? new BridgeLifecycle(lifecycleTransportFor(bridge)) : undefined;
    realism = {
      device: {physical: !h.isEmulator, platform: 'android', lane: o.lane ?? 'local'},
      ...(lc?.available ? {lifecycle: lc.driverHook()} : {}),
      env: {...(bridge ? {display: {setDisplay: async (x: any) => !!(await bridge.setDisplayOverrides(x))}} : {}), ...(o.realismEnv ?? {})},
    };
  }
  const s = createExploreSession({
    job, input, cfg, ctx: {}, signal: o.signal, profile: o.profile, plugins, dir: o.outDir, deviceProfile: resolvedProfile.id, screen, runStartMs, deadline,
    maxSteps: o.maxSteps, maxMinutes: o.maxMinutes, goals: [], creds: o.creds, initialDisplayMode: '1x-light', targetId: o.targetId, memStartMiB,
    resetForAuth: async () => { await driver.clearPackage().catch(() => undefined); await driver.launchAndWait(true); },
    ...(realism ? {realism} : {}), ...(o.startRoute ? {startRoute: o.startRoute} : {}),
  });
  const loop = await runExploreLoop(s);
  const rc: any = {job, ctx: {}, signal: o.signal, target, pkg: h.pkg, dir: o.outDir, input, cfg, maxSteps: o.maxSteps, maxMinutes: o.maxMinutes, goals: [],
    denyRegex: new RegExp(DENY, 'i'), isEmulator: h.isEmulator, broker: h.broker, driver: proxy, profile: o.profile, capturedEvidence: [],
    m7Display: {status: 'not-requested'}, runStartedAt, runStartMs, deadline, resolvedProfile, deviceProfile: resolvedProfile.id, screen, liveOps: [], apiTarget: undefined,
    creds: o.creds, effectivePermissions: {}, deviceSince, uptime, sinceIso, s, loop};
  let report: any, reportError: string | undefined;
  try {
    const passes = await runExplorePasses(rc);
    report = await buildExploreReport(rc, passes);
  } catch (e: any) {
    reportError = String(e?.message ?? e).slice(0, 400);
  }
  // W10 X4.2: level every finding, replay E1 clusters on clean restores (E2 = 3 of 3, no model call), build the cards.
  await recorder.flush(o.signal).catch(() => undefined);
  const failedAssertions = (report?.assertions ?? []).filter((a: any) => a?.status === 'failed').slice(0, 200);
  const ladder = ev.levelReportFindings(failedAssertions, recorder.findings(), deviceId);
  let replay: ExploreOutcome['evidence']['replay'] = 'off', replayError: string | undefined, budget: unknown, clusters: unknown[] = [];
  if (o.evidence !== false && !o.signal?.aborted) {
    try {
      const r = await ev.promoteByReplay(ladder, {
        config: evidenceConfig, signal: o.signal, secret: ev.credsSecretResolver(o.creds),
        checks: () => (o.profile === 'w10' ? registerDefaultChecks(new CheckRegistry()) : new CheckRegistry()),
        cleanRoom: {
          name: 'android: clear the granted package, cold launch',
          restore: async () => {
            if ((await driver.clearPackage()).code) throw Error('Could not clear the granted package for the replay');
            await driver.launchAndWait(true);
            return driver;
          },
        },
      });
      replay = 'run';
      budget = r.budget;
      clusters = r.clusters;
      ev.writeReplayFiles(ladder, path.join(o.outDir, 'replays'));
    } catch (e: any) {
      replay = 'error';
      replayError = String(e?.message ?? e).slice(0, 300);
    }
  }
  const board = ev.findingCards(ladder);
  const bySig = new Map(ladder.map(f => [f.signature, f]));
  const levelled: LevelledFinding[] = [];
  const emitted = new Set<string>();
  const out = (probe: LevelledFinding['probe'], signature: string, title: string, severity: string, f: (typeof ladder)[number] | undefined) => {
    levelled.push({probe, signature, title: title.slice(0, 200), severity, status: 'failed', level: f?.level ?? 'E0', evidenceLevel: f?.level ?? 'E0',
      origin: f?.origin ?? 'report', clusterKey: f?.clusterKey ?? '', recipeSteps: f?.recipe?.length ?? null,
      ...(f?.replay ? {replay: {runs: f.replay.runs, reproduced: f.replay.reproduced, modelCalls: 0 as const, cleanRoom: f.replay.cleanRoom}} : {})});
  };
  for (const a of failedAssertions) {
    const sig = String(a.signature ?? '');
    out({surface: a.probe?.surface, location: a.probe?.location, defectClass: a.probe?.defectClass}, sig, String(a.title ?? ''), a.severity, bySig.get(sig));
    emitted.add(sig);
  }
  for (const f of ladder) if (!emitted.has(f.signature)) out({surface: 'android', location: f.route ?? '/unknown', defectClass: f.family}, f.signature, f.message, f.severity, f);

  const trace = s.trace.map((t: any) => ({step: t.step, source: t.source, from: normalize(t.fromRoute), to: normalize(t.toRoute), action: actionText(t.action), changed: !!t.changed}));
  const tapRoutes = [...new Set(trace.filter(t => t.source !== 'bootstrap').flatMap(t => [t.from, t.to]).filter(r => r && r !== '/unknown'))].sort();
  return {
    status: report?.status ?? 'error',
    summary: String(report?.summary ?? reportError ?? '').slice(0, 400),
    steps: s.trace.length,
    states: s.graph.states.size,
    tapRoutes,
    graphRoutes: [...s.graph.routes].sort(),
    trace,
    rec,
    capturedScreens: s.capturedScreens.map((c: any) => ({artifactName: c.artifactName, route: c.route})),
    driverStats: {...driver.stats},
    bootstrapSucceeded: !!loop.bootstrapSucceeded,
    statusBarPx: display.statusBarPx,
    screen: display.screen,
    rssStartMiB,
    rssEndMiB: Math.round(process.memoryUsage().rss / 1024 ** 2),
    ms: Date.now() - t0,
    reportError,
    details: report?.details ? pickDetails(report.details) : undefined,
    realism: s.realismSummary(),
    ...(s.w10.summary ? {reward: {total: s.w10.summary.total, byKind: s.w10.summary.byKind as Record<string, {events: number; paid: number}>}} : {}),
    ...(w10 ? {w10Info: w10.info as unknown as Record<string, unknown>} : {}),
    findings: levelled,
    evidence: {histogram: ev.levelHistogram(ladder), cards: board.cards, searchable: board.searchable.length, budget, clusters, replay, ...(replayError ? {error: replayError} : {})},
  };
}

// ---- One plain-agent run (X7.4, bar I4): the same device, APK, sign-in and minutes; no W10 machinery ------------------

export type PlainAgentRunOptions = {
  apk: string;
  seed: number;
  maxSteps: number;
  maxMinutes: number;
  creds: {email: string; password: string};
  /** A `PlainAgentModel` (the admitted explorer model; never a live call in tests). */
  model: any;
  lane: string;
  outDir: string;
  /** Families the agent may report: the frozen Suite C vocabulary (`scripts/ta-bench/suite-cd.ts`). */
  reportFamilies?: readonly string[];
  signal?: AbortSignal;
};

export type PlainAgentOutcome = {
  status: 'completed' | 'refused' | 'error';
  stopReason?: string;
  steps: number;
  routes: string[];
  states: number;
  signedIn?: boolean;
  ms: number;
  /** Check-registry findings and agent reports (family, signature, route): the input of the frozen Suite C/D matcher. */
  findings: {family: string; signature: string; route: string | null; severity: string; message: string}[];
  plainAgent?: unknown;
  trace?: unknown[];
  error?: string;
};

/**
 * The plain agent on a phone: install and clear like `exploreOnce`, sign in inside the budget, then the plain-agent
 * loop over the real Android driver with the twelve X4 check families (the registry the w10 profile uses), until the
 * same deadline (`maxMinutes` from the start of the run, install included).
 */
export async function plainAgentOnce(h: DeviceHandle, o: PlainAgentRunOptions): Promise<PlainAgentOutcome> {
  const t0 = Date.now();
  const deadline = t0 + o.maxMinutes * 60_000;
  const {runPlainAgent, plainAgentLaneRefusal, PlainAgentRefused} = await import('../../packages/worker/src/engines/flutter/plain-agent.ts');
  const {registerDefaultChecks} = await import('../../packages/worker/src/engines/flutter/checks/index.ts');
  // Refusals come before the device is touched (no install, no clear).
  const lane = plainAgentLaneRefusal(o.lane);
  if (lane.refused) return {status: 'refused', steps: 0, routes: [], states: 0, ms: Date.now() - t0, findings: [], error: `lane: ${lane.reason}`};
  const admission = await o.model.admission();
  if (!admission.admitted) return {status: 'refused', steps: 0, routes: [], states: 0, ms: Date.now() - t0, findings: [], error: `model-not-admitted: ${admission.reason}${admission.missing ? ' — missing: ' + admission.missing : ''}`};
  fs.mkdirSync(o.outDir, {recursive: true});
  await installApk(h, o.apk);
  if ((await h.driver.clearPackage()).code) throw Error('Could not clear the granted package');
  await h.driver.launchAndWait(true);
  try {
    const r = await runPlainAgent(h.driver, {
      lane: o.lane, model: o.model, seed: o.seed, maxSteps: o.maxSteps, budgetMs: Math.max(0, deadline - Date.now()), maxModelCalls: o.maxSteps,
      checks: registerDefaultChecks(), reportFamilies: o.reportFamilies ?? [], denyPattern: new RegExp(DENY, 'i'), signal: o.signal, keepTrace: true,
      signIn: (signal) => signIn(h.driver, o.creds, signal),
    });
    return {status: 'completed', stopReason: r.stopReason, steps: r.steps, routes: r.routes.filter(x => x && x !== '/unknown').sort(), states: r.states, signedIn: r.signedIn,
      ms: Date.now() - t0, findings: r.findings.map(f => ({family: f.family, signature: f.signature, route: f.route, severity: f.severity, message: f.message.slice(0, 200)})),
      plainAgent: r.plainAgent, trace: r.trace};
  } catch (e: any) {
    if (e instanceof PlainAgentRefused) return {status: 'refused', steps: 0, routes: [], states: 0, ms: Date.now() - t0, findings: [], error: `${e.code}: ${e.message}${e.missing ? ' — missing: ' + e.missing : ''}`};
    return {status: 'error', steps: 0, routes: [], states: 0, ms: Date.now() - t0, findings: [], error: String(e?.message ?? e).slice(0, 300)};
  }
}

const pickDetails = (d: any) => Object.fromEntries(Object.entries(d).filter(([k]) => /route|coverage|crash|bootstrap|blocked|error|incident|class|auth/i.test(k)).slice(0, 30));

// ---- Fixture sign-in for realism and bridge probes (same labels as FIXTURE_AUTH_STEPS) ------------------------------

export async function signIn(driver: any, creds: {email: string; password: string}, signal?: AbortSignal): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    const o = await driver.observe(signal);
    if (o.route && !FIXTURE_AUTH_PREFIXES.some(p => o.route.startsWith(p))) return true;
    if (o.route?.startsWith('/sign-in')) {
      const field = (re: RegExp) => o.actions.find((a: any) => a.kind === 'textField' && re.test(a.label + ' ' + a.hint));
      const email = field(/email/i), pass = field(/password/i);
      const button = o.actions.find((a: any) => a.kind !== 'textField' && /^sign in$/i.test(a.label.trim()));
      if (!email || !pass || !button) return false;
      const type = (a: any, text: string, secret = false) => driver.act({kind: 'type', actionId: a.id, label: a.label, center: a.center, text, ...(secret ? {isSecret: true} : {}), selector: a.selector}, a, signal);
      await type(email, creds.email);
      await type(pass, creds.password, true);
      await driver.act({kind: 'hide-keyboard'}, undefined, signal);
      await driver.act({kind: 'tap', actionId: button.id, label: button.label, center: button.center, selector: button.selector}, button, signal);
    }
    await delay(700, undefined, {signal});
  }
  return false;
}

// ---- Class D network shaping on the fixture backend (loopback control endpoints) --------------------------------

export function fixtureNetworkShaper(control: (p: string, body?: object) => Promise<any>) {
  const prefix = (shape?: string) => (shape ? shape.split(/[{:]/)[0] : '/api/');
  return {
    async setProfile(profile: 'normal' | 'slow' | 'offline') {
      await control('/__faults', profile === 'normal' ? {mode: 'none'} : profile === 'slow' ? {mode: 'slow', match: '/api/', delayMs: 4000} : {mode: 'offline', match: '/api/'});
      return true;
    },
    async failNext(match: {method: string; pathShape?: string}, status: number, count = 1) {
      // The fixture matches one method exactly; MUTATING maps to POST (every fixture mutation but likes uses POST).
      await control('/__faults', {mode: 'error', match: prefix(match.pathShape), method: match.method === 'MUTATING' ? 'POST' : match.method.toUpperCase(), status, times: count});
      return true;
    },
    async expireSession() { await control('/__expire', {}); return true; },
    async reset() { await control('/__faults', {mode: 'none'}); },
  };
}

/** Add the bridge's in-app lifecycle signal and display overrides to a driver (OD-12: no real Home press on phones). */
export async function realismDriver(driver: any) {
  const {BridgeLifecycle, lifecycleTransportFor} = await import('../../packages/worker/src/engines/flutter/bridge-lifecycle.ts');
  const bridge = await driver.ensureBridge(10_000);
  const lc = bridge ? new BridgeLifecycle(lifecycleTransportFor(bridge)) : undefined;
  const {proxy, rec} = recordingProxy(driver);
  const withLifecycle: any = new Proxy(proxy, {
    get(t, p) {
      if (p === 'lifecycle') return lc?.available ? lc.driverHook() : undefined;
      return Reflect.get(t, p, t);
    },
  });
  const display = bridge ? {setDisplay: async (opts: any) => !!(await bridge.setDisplayOverrides(opts))} : undefined;
  return {driver: withLifecycle, rec, lifecycleAvailable: !!lc?.available, display, bridge};
}

export const pngSize = (file: string): {width: number; height: number} | undefined => {
  try {
    const b = fs.readFileSync(file);
    if (b.length < 24 || b.toString('ascii', 1, 4) !== 'PNG') return undefined;
    return {width: b.readUInt32BE(16), height: b.readUInt32BE(20)};
  } catch { return undefined; }
};

export function writeJson(dir: string, name: string, v: unknown) {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, name), JSON.stringify(v, null, 2) + '\n');
}
