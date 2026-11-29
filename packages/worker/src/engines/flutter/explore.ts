import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import {setTimeout as delay} from 'node:timers/promises';
import {
  ADB_TEXT,
  PERMISSION_GROUPS,
  catalogCoverageItemSchema,
  evaluateTemporalInvariants,
  formatFeatureContext,
  mobileExploreInputSchema,
  quarantinedTestPayloadSchema,
  type Assertion,
  type CapturedScreen,
  type CatalogCoverageItem,
  type FlutterExplorerConfig,
  type MobileBootstrapStep,
  type QuarantinedTestPayload,
  summarizeLatencies,
} from '../../../../contracts/src/index.ts';
import {androidCapture, deviceGone, deviceReady} from '../../android/adb.ts';
import {DeviceBroker} from '../../android/broker.ts';
import {resolveDeviceProfile} from '../../android/device-profile.ts';
import {bounds, flutterErrorCounts, flutterFrameStats, frameStats, keyboardState, latestAndroidFrame, parseStatusBarPx, safeShotCropFilter, type Bounds} from '../../android/diagnostics.ts';
import {routesFromLog} from '../../android/flow-outcomes.ts';
import {FlutterBridge, imeFromSnapshot, type BridgeSnapshot, type BridgeStepSnapshot, type BridgeUiHealth} from '../../android/flutter-bridge.ts';
import {jobPackage} from '../../android/policy.ts';
import {availableMemoryBytes} from '../../platform/memory.ts';
import {evidence, evidenceDir, hashFile, logEvidence, run, state, stepEvent, under} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {apkPackage} from '../install.ts';
import type {EngineContext} from '../types.ts';
import {flutterEngineAbis} from './build-artifact.ts';
import {loadSessionSecrets, type SessionSecretSet} from '../../shared/session-secrets.ts';
import {redactSecretValuesDeep} from '../../shared/redact.ts';
import {MobileAiPlanner, buildSetOfMarkImage, resolvePlaceholders, shouldConsultAi, shouldUseSetOfMark, type AiPlannedStep} from './explore-ai.ts';
import {captureTargetMemorySnapshot, distillExplorationLessons, persistTargetMemoryReflection, sliceTargetMemory} from './memory-reflect.ts';
import {M7Explore, computeFalsePasses, m7ApplyDisplay, m7RestoreDisplay, parseM7Input, systemOnePlan} from './explore-m7.ts';
import {runFastCheckWalk, shrinkFailingSteps, type WalkerSnapshot} from './explore-fastcheck.ts';
import {
  ScreenGraph,
  abstractStateHash,
  classifyCatalogRoute,
  compileReplayYaml,
  extractBridgeActions,
  extractPlatformActions,
  materializeRoutePattern,
  minimizeTrace,
  normalizeRoute,
  pullToRefreshCoords,
  routePatternMatches,
  type DoubledLabelFinding,
  type ExploreAction,
  type ExploreStepAction,
  type ExploreStepRecord,
  type PlatformNode,
  type ScreenSize,
  type SmallTouchTargetFinding,
  type UnlabeledInteractiveFinding,
} from './explore-graph.ts';
import {
  DecisionCardCollector,
  attributeFlutterExceptions,
  collectCorrelatedApiTraffic,
  detectSilentApiFailures,
  evaluateUiHealthSnapshots,
  extractBoundedFlutterErrorLog,
  loadLiveApiCatalog,
  oracleFindingsToAssertions,
  runDeclarativeOracles,
  type StepTimingRecord,
  type UiHealthSnapshotEntry,
  type VisitedRouteSnapshot,
} from './explore-oracles.ts';
import {flutterTarget} from './matrix.ts';
import {runMobileMissions, type EntryRecipe, type MissionOutcome} from './explore-missions.ts';
import {runFaultUxPass, type FaultUxReport} from './fault-ux.ts';
import {compileFlutterIntegrationTest} from './promotion.ts';
import {abstractActionKey, ActionValueLearner, LearnStore, stepReward} from './explore-learn.ts';
import {classifyCrash, isAppCrashKind} from './crash-classifier.ts';
import {exploreRunStatus, shotRoute, stepsToScreen} from './explore-report.ts';
import {adaptabilityCandidateRoutes} from './explore-passes.ts';

const decodeXml = (text: string) => text.replace(/&(amp|quot|apos|lt|gt);/g, (_, name) =>
  ({amp: '&', quot: '"', apos: "'", lt: '<', gt: '>'})[name as 'amp']);
const intersects = (a: Bounds, b: Bounds) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const slug = (s: string) => s.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'root';

function loopbackCertificate(origin: URL) {
  if (origin.protocol !== 'https:' || !['localhost', '127.0.0.1'].includes(origin.hostname)) throw Error('Mobile exploration requires loopback HTTPS');
  return new Promise<string>((resolve, reject) => {
    const socket = tls.connect({host: '127.0.0.1', port: Number(origin.port || 443), rejectUnauthorized: false, servername: 'localhost'});
    socket.setTimeout(5000, () => socket.destroy(Error('Local target HTTPS is unavailable')));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      socket.destroy();
      if (!cert.raw) reject(Error('Local HTTPS certificate is unavailable'));
      else resolve(crypto.createHash('sha256').update(cert.raw).digest('hex'));
    });
  });
}

async function resolveVerifiedApk(job: any, target: ReturnType<typeof flutterTarget>, pkg: string, buildJobId: string, buildSha256: string, signal?: AbortSignal) {
  const flavorPackages: string[] = Object.values(target.flavors).map(f => f!.packageName);
  if (!flavorPackages.includes(pkg)) throw Error('Package does not match any manifest flavor');
  const buildRoot = path.join(state, 'spool', buildJobId);
  const candidates = fs.existsSync(buildRoot) ? fs.readdirSync(buildRoot, {withFileTypes: true})
    .filter(e => e.isDirectory() && /^[a-f0-9-]{36}$/.test(e.name)).map(e => e.name) : [];
  let apk: string | undefined;
  for (const attempt of candidates) {
    for (const name of fs.readdirSync(path.join(buildRoot, attempt)).filter(n => n.endsWith('.apk'))) {
      const local = under(buildRoot, path.join(buildRoot, attempt, name));
      if ((await hashFile(local)).sha256 === buildSha256) { apk = local; break; }
    }
    if (apk) break;
  }
  if (!apk || await apkPackage(apk, signal) !== pkg) throw Error('Local build identity or package does not match the job');
  const identity = JSON.parse(fs.readFileSync(under(buildRoot, path.join(path.dirname(apk), 'build-identity.json')), 'utf8'));
  const url = new URL(job.environment.config.origin);
  if (identity.syntheticEnvironmentVerified !== true || identity.sha256 !== buildSha256 || identity.packageName !== pkg ||
      identity.origin !== url.origin || await loopbackCertificate(url) !== identity.pinnedSha256) {
    throw Error('Local APK identity or HTTPS certificate changed');
  }
  return {apk, url, identity};
}

/** Display size for action geometry, plus the real status bar height (X0.2) for the physical-device screenshot crop. */
async function readDisplaySize(broker: DeviceBroker): Promise<{screen: ScreenSize; statusBarPx?: number}> {
  const r = await broker.adb(['shell', 'dumpsys', 'window', 'displays'], {timeout: 5000}).catch(() => undefined);
  const out = r?.stdout ?? '';
  const m = /\bcur=(\d+)x(\d+)\b/.exec(out) ?? /\binit=(\d+)x(\d+)\b/.exec(out);
  const width = m ? Number(m[1]) : 720;
  const height = m ? Number(m[2]) : 1280;
  return {screen: {width: width > 100 ? width : 720, height: height > 100 ? height : 1280}, statusBarPx: parseStatusBarPx(out)};
}

async function readPlatformNodes(broker: DeviceBroker, signal?: AbortSignal, attempts = 3): Promise<PlatformNode[]> {
  let xml = '';
  for (let i = 0; i < attempts; i++) {
    const dump = await broker.adb(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], {timeout: 12000}).catch(() => undefined);
    if (dump?.code === 0 && dump.stdout.includes('</hierarchy>')) { xml = dump.stdout; break; }
    if (i + 1 < attempts) await delay(500 * (i + 1), undefined, {signal});
  }
  if (!xml) return [];
  return [...xml.matchAll(/<node\s+([^>]+)>/g)].flatMap(([, source]) => {
    const attrs = Object.fromEntries([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decodeXml(value)]));
    const box = bounds(attrs.bounds ?? '');
    return box && attrs.package === broker.pkg ? [{
      box,
      labels: [attrs.text, attrs['content-desc'], attrs.hint].filter(Boolean),
      id: attrs['resource-id'],
      className: attrs.class,
      focused: attrs.focused === 'true',
    }] : [];
  });
}

/**
 * Capture screenshot safely: directly on TestingAgent-owned emulators; on physical devices crop the top status bar
 * (its real height when the display reports it, else a fail-safe 8%) so owner notifications are never persisted.
 */
async function captureSafeShot(broker: DeviceBroker, dir: string, name: string, isEmulator: boolean, crop: {screen: ScreenSize; statusBarPx?: number}, signal?: AbortSignal) {
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  if (isEmulator) return androidCapture(broker, dir, safeName).catch(() => undefined);
  const rawName = 'raw-' + safeName;
  const raw = await androidCapture(broker, dir, rawName).catch(() => undefined);
  if (!raw?.path) return undefined;
  const cropped = path.join(dir, safeName);
  try {
    const r = await run('ffmpeg', ['-y', '-i', raw.path, '-vf', safeShotCropFilter(crop.screen, crop.statusBarPx), cropped], {timeout: 10_000, signal});
    fs.rmSync(raw.path, {force: true});
    if (r.code === 0 && fs.existsSync(cropped)) return await evidence(cropped, 'image/png');
    fs.rmSync(cropped, {force: true});
    return undefined;
  } catch {
    fs.rmSync(raw.path, {force: true});
    fs.rmSync(cropped, {force: true});
    return undefined;
  }
}

function defaultExplorerConfig(): FlutterExplorerConfig {
  return {
    enabled: true,
    maxSteps: 60,
    maxMinutes: 6,
    denyActionPattern: 'delete|remove|logout|sign out|log out|deactivate|permanently|uninstall|pay now|sign in with apple|sign in with google|sign in with facebook',
    authRole: 'userA',
    authSteps: [],
    seedLinks: [],
    goals: [],
    sampleInputs: [],
    oracles: [],
    missions: [],
    monotonicRules: [],
    learning: false,
  };
}

/**
 * `mobile-explore` (M2): Autonomous mobile exploration supporting three controlled arms:
 *  - `rule`: DroidBot/Ape abstract state graph + unvisited frontier + BFS backtracking
 *  - `fast-check`: seeded stateful `fc.commands` walker (edge inputs, Nepali Unicode, double-taps, rapid Back, shrinking)
 *  - `ai`: hybrid Screen-Graph + LLMDroid stall/new-route AI guidance (sandboxed Codex CLI or free gateway)
 *
 * Independent oracles (Flutter logcat errors, IME occlusion, correlated backend 5xx/retry storms,
 * declarative backend BRD & Mailpit checks) grade every outcome. The explorer never emits pass assertions.
 */
export async function mobileExplore(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const set = Array.isArray(job.input?.sessionSecrets) && job.input.sessionSecrets.length ? await loadSessionSecrets(job) : undefined;
  try {
    const result = await mobileExploreRun(job, signal, ctx, set);
    // Every string leaving this process for the job is scrubbed of secret values (also registered with redactText for evidence logs).
    return set ? redactSecretValuesDeep(result) : result;
  } finally {
    set?.dispose();
  }
}

async function mobileExploreRun(job: any, signal: AbortSignal | undefined, ctx: EngineContext, sessionSecrets?: SessionSecretSet) {
  const target = flutterTarget(job);
  const pkg = jobPackage(job);
  const dir = evidenceDir(job.id);
  const parsedInput = mobileExploreInputSchema.safeParse(job.input ?? {});
  if (!parsedInput.success) {
    return {status: 'blocked' as const, summary: 'Invalid mobile-explore input: ' + parsedInput.error.issues[0]?.message, evidence: []};
  }
  const input = parsedInput.data;
  const cfg: FlutterExplorerConfig = {...defaultExplorerConfig(), ...(target.explorer ?? {})};
  const maxSteps = input.maxSteps ?? cfg.maxSteps;
  const maxMinutes = input.maxMinutes ?? cfg.maxMinutes;
  const authRole = input.authRole ?? cfg.authRole;
  const goals = input.goals?.length ? input.goals : cfg.goals;
  const denyRegex = new RegExp(cfg.denyActionPattern, 'i');
  const isEmulator = Boolean(job.device_id?.startsWith('emulator-'));

  if (input.clearState && !job.environment?.safety?.allowClearState) {
    return {status: 'blocked' as const, summary: 'clearState is disabled by environment policy', evidence: []};
  }

  let verified: Awaited<ReturnType<typeof resolveVerifiedApk>>;
  try {
    verified = await resolveVerifiedApk(job, target, pkg, input.buildJobId, input.buildSha256, signal);
  } catch (e: any) {
    return {status: 'blocked' as const, summary: String(e?.message ?? e), evidence: []};
  }

  const broker = new DeviceBroker(job.device_id, pkg, ctx.guard, signal, input.adbTransport ? {transport: input.adbTransport} : {});
  /** M9 observation latency + RPC accounting (A/B: batched stepSnapshot vs legacy serial calls). */
  const observeStats = {samples: [] as number[], rpc: 0, batched: 0, imeFromBridge: 0};
  /** Keyboard state from the latest observation (bridge-sourced when available), reused by post-action checks. */
  let lastIme: {shown: boolean; frame?: Bounds} | undefined;
  await deviceReady(broker);

  const port = Number(verified.url.port || 443);
  const portSpec = 'tcp:' + port;
  const mappings = await broker.adb(['reverse', '--list']);
  if (mappings.code) throw Error('Could not inspect Android reverse mappings');
  const existingReverse = mappings.stdout.trim().split('\n').map(l => l.trim().split(/\s+/)).find(p => p.at(-2) === portSpec);
  if (existingReverse && existingReverse.at(-1) !== portSpec) throw Error('Android loopback port is already mapped');
  if (!existingReverse && (await broker.adb(['reverse', '--no-rebind', portSpec, portSpec])).code) {
    throw Error('Could not forward the local target HTTPS port');
  }

  let bridge: FlutterBridge | undefined;
  const capturedEvidence: Awaited<ReturnType<typeof logEvidence>>[] = [];
  const memStartMiB = Math.round(availableMemoryBytes() / 1024 / 1024);
  let memMinMiB = memStartMiB;
  const sampleMem = () => {
    const cur = Math.round(availableMemoryBytes() / 1024 / 1024);
    if (Number.isFinite(cur) && cur > 0 && cur < memMinMiB) memMinMiB = cur;
    return cur;
  };

  // M7: persona × AVD-only display matrix (hard-blocked on physical phones by DeviceBroker; the persona still runs).
  let m7Display = await m7ApplyDisplay(broker, job.id, job.input, input.persona);

  try {
    const result = await executeExploration();
    // M7: restore display overrides before reporting, so the run record carries the restore readback.
    m7Display = await m7RestoreDisplay(broker, m7Display);
    if (result.details) (result.details as any).displayOverrides = m7Display;
    if (result.status !== 'passed' && await deviceGone(broker)) {
      return {
        status: 'blocked' as const,
        summary: 'Android device disconnected during mobile exploration; no app outcome recorded',
        evidence: [...result.evidence, await logEvidence(dir, 'mobile-explore-interrupted.json', JSON.stringify({strategy: input.strategy}, null, 2))],
        details: {interrupted: true, recoverableDevice: true, strategy: input.strategy},
      };
    }
    return result;
  } finally {
    m7Display = await m7RestoreDisplay(broker, m7Display);
    const mayCleanUp = !signal?.aborted && (!ctx.guard || ctx.guard.valid());
    await bridge?.close({removeForward: mayCleanUp});
    if (mayCleanUp && !existingReverse) await broker.adb(['reverse', '--remove', portSpec]).catch(() => undefined);
  }

  async function executeExploration() {
    const runStartedAt = new Date();
    const runStartMs = Date.now();
    const deadline = runStartMs + maxMinutes * 60_000;

    // Install verified APK (ARM64 translation flag on x86_64 emulators; plain install on physical phones).
    const engineAbis = flutterEngineAbis(verified.apk);
    const forceArm = isEmulator && engineAbis.includes('arm64-v8a') && !engineAbis.includes('x86_64');
    const install = await broker.adb(['install', '-r', ...(forceArm ? ['--abi', 'arm64-v8a'] : []), verified.apk], {timeout: 180_000});
    if (install.code) {
      const reason = (install.stdout + install.stderr).match(/\bINSTALL_[A-Z0-9_]+\b/)?.[0];
      throw Error('Could not install verified local APK' + (reason ? ` (${reason})` : ''));
    }

    const resolvedProfile = await resolveDeviceProfile(broker);
    // M7: display-override runs get their own incident bucket (Tier 1 `profile@scale` convention), never merging with normal runs.
    const deviceProfile = resolvedProfile.id + (m7Display.status === 'applied' ? m7Display.variant : '');
    const display = await readDisplaySize(broker);
    const screen = display.screen;

    // Load live OpenAPI catalog read-only once so correlated API coverage uses exact operation templates.
    const {ops: liveOps, apiTarget} = await loadLiveApiCatalog(job, input.apiTargetId, signal);

    // Resolve optional synthetic account credentials from OpenBao (never logged or sent to models).
    const {found: accounts} = await resolveAccounts(job, [authRole]);
    const account = accounts[authRole] ?? {};
    const creds = {
      email: typeof account.email === 'string' ? account.email : undefined,
      password: typeof account.password === 'string' ? account.password : undefined,
      phone: typeof account.phone === 'string' ? account.phone : undefined,
      secrets: sessionSecrets?.secrets.length ? sessionSecrets.byName : undefined,
    };

    // Clean state + runtime permissions + initial launch.
    if (input.clearState) {
      if ((await broker.adb(['shell', 'pm', 'clear', pkg])).code) throw Error('Could not clear the granted package');
    }
    const effectivePermissions = {...(cfg.permissions ?? {}), ...(input.permissions ?? {})};
    if (Object.keys(effectivePermissions).length) {
      for (const [group, permState] of Object.entries(effectivePermissions)) {
        for (const name of PERMISSION_GROUPS[group] ?? []) {
          await broker.setPermission('android.permission.' + name, permState === 'allow');
        }
      }
    }

    const deviceSince = Number((await broker.adb(['shell', 'date', '+%s'])).stdout.trim()) || Math.floor(Date.now() / 1000);
    const uptime = await broker.adb(['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats']).catch(() => ({stdout: ''}));
    const sinceIso = new Date(Date.now() - 2000).toISOString();

    const pids = new Set<string>();
    let currentPid: string | undefined;
    const refreshPids = async () => {
      const res = await broker.adb(['shell', 'pidof', pkg], {timeout: 5000}).catch(() => undefined);
      const list = (res?.stdout ?? '').trim().split(/\s+/).filter(p => /^\d+$/.test(p));
      for (const p of list) pids.add(p);
      currentPid = list.at(-1);
      return currentPid;
    };

    const waitForForeground = async (ms = 10_000) => {
      const end = Date.now() + ms;
      for (;;) {
        try { await broker.assertForeground(); return true; }
        catch (err: any) {
          if (!err?.policyBlocked || Date.now() >= end) return false;
          await delay(300, undefined, {signal});
        }
      }
    };

    const ensureBridge = async (timeoutMs = 15_000): Promise<FlutterBridge | undefined> => {
      const pid = await refreshPids();
      if (!pid) return undefined;
      if (bridge) {
        // M9 batched mode: an open VM-service socket is enough; a failing stepSnapshot reconnects below.
        if (input.observeMode === 'batched' && bridge.connected()) return bridge;
        try {
          await bridge.route();
          return bridge;
        } catch {
          await bridge.close().catch(() => undefined);
          bridge = undefined;
        }
      }
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        const log = await broker.adb(['logcat', '--pid=' + pid, '-d', '-s', 'flutter:V'], {timeout: 6000}).catch(() => undefined);
        const candidate = new FlutterBridge(broker, signal);
        if (input.observeMode === 'legacy') candidate.observeForegroundTtlMs = 0;
        try {
          bridge = await candidate.connect(log?.stdout ?? '', 8000);
          return bridge;
        } catch {
          await candidate.close().catch(() => undefined);
          await delay(900, undefined, {signal});
        }
      }
      return undefined;
    };

    const launchAndWait = async (forceRestart = false) => {
      await bridge?.close().catch(() => undefined);
      bridge = undefined;
      if (forceRestart) {
        await broker.adb(['shell', 'am', 'force-stop', pkg]).catch(() => undefined);
        await delay(400, undefined, {signal});
      }
      await broker.launch({clearTask: forceRestart});
      const fg = await waitForForeground(16_000);
      if (!fg) throw Error('Granted app did not reach foreground after launch');
      await delay(1500, undefined, {signal});
      await refreshPids();
      await ensureBridge(16_000);
    };

    await launchAndWait(true);
    let stopExploration = false;

    const graph = new ScreenGraph();
    // C6 reward learner (opt-in): shared with the iOS companion explorer; persisted per target and platform.
    const learnStore = cfg.learning ? new LearnStore(path.join(state, 'learn', `${String(target.id ?? 'target').replace(/[^A-Za-z0-9_-]/g, '_')}-android.json`)) : undefined;
    const learner = learnStore ? new ActionValueLearner(learnStore) : undefined;
    const trace: ExploreStepRecord[] = [];
    const visitedRoutes = new Map<string, VisitedRouteSnapshot>();
    const decisionCards = new DecisionCardCollector();
    const stepAssertions: Assertion[] = [];
    const stepDefectKeys = new Set<string>();
    const triedLinks = new Set<string>();
    const shots: Awaited<ReturnType<typeof androidCapture>>[] = [];
    const capturedScreens: CapturedScreen[] = [];
    const uiHealthSnapshots: UiHealthSnapshotEntry[] = [];
    const uiHealthAuditedStates = new Set<string>();
    const stepTimings: StepTimingRecord[] = [];
    let activeDisplayMode = m7Display.status === 'applied' ? m7Display.variant.replace(/^@/, '') : '1x-light';
    let shotsTaken = 0;
    const maxShots = 14;
    /** X0.2: the route on display at the last observation (screenshots without route metadata pair with it). */
    let lastObservedScreenRoute: string | undefined;
    /** X0.2: routes the app entered with a go_router `extra` argument object (never jumped to by a plain `go`). */
    const routesWithArgs = new Set<string>();
    let bridgeSnapshots = 0;
    let platformFallbacks = 0;
    let smallTouchTargetsSeen = 0;
    let unlabeledInteractiveMax = 0;
    let doubledLabelsSeen = 0;
    let occludedByImeSkipped = 0;
    let foregroundRecoveries = 0;
    let appCrashes = 0;

    type RouteAccessibilityBucket = {
      route: string;
      smallTouchTargets: Map<string, SmallTouchTargetFinding>;
      unlabeledButtons: Map<string, UnlabeledInteractiveFinding>;
      doubledLabels: Map<string, DoubledLabelFinding>;
    };
    const accessibilityByRoute = new Map<string, RouteAccessibilityBucket>();
    const recordAccessibility = (
      route: string,
      extracted: {
        smallTouchTargets: SmallTouchTargetFinding[];
        unlabeledButtons: UnlabeledInteractiveFinding[];
        doubledLabels: DoubledLabelFinding[];
      },
    ) => {
      const norm = normalizeRoute(route);
      let bucket = accessibilityByRoute.get(norm);
      if (!bucket) {
        bucket = {route: norm, smallTouchTargets: new Map(), unlabeledButtons: new Map(), doubledLabels: new Map()};
        accessibilityByRoute.set(norm, bucket);
      }
      for (const s of extracted.smallTouchTargets) {
        bucket.smallTouchTargets.set(`${s.label}|${s.widthDp}x${s.heightDp}`, s);
      }
      for (const u of extracted.unlabeledButtons) {
        bucket.unlabeledButtons.set(`${u.kind}|${Math.round(u.center[0] / 8)}|${Math.round(u.center[1] / 8)}`, u);
      }
      for (const d of extracted.doubledLabels) {
        bucket.doubledLabels.set(d.label.toLowerCase(), d);
      }
      doubledLabelsSeen = Math.max(doubledLabelsSeen, extracted.doubledLabels.length);
    };

    const addStepDefect = (defectClass: string, severity: 'P0' | 'P1' | 'P2' | 'P3', route: string, signature: string, title: string, shotName?: string) => {
      const key = `${defectClass}|${route}|${signature}`;
      if (stepDefectKeys.has(key)) return;
      stepDefectKeys.add(key);
      stepAssertions.push({
        probe: {surface: 'android', location: route, deviceProfile, defectClass},
        status: 'failed',
        severity,
        signature,
        title: title.slice(0, 240),
        ...(shotName ? {evidenceRefs: [shotName]} : {}),
      });
    };

    const maybeSnap = async (
      label: string,
      force = false,
      meta?: {route?: string; stateId?: string; imeShown?: boolean; displayMode?: string},
    ): Promise<string | undefined> => {
      if (!force && shotsTaken >= maxShots) return undefined;
      if (shotsTaken >= maxShots + 10) return undefined;
      const name = `shot-${deviceProfile}-${slug(label)}-${shotsTaken + 1}.png`;
      const shot = await captureSafeShot(broker, dir, name, isEmulator, display, signal);
      if (!shot) return undefined;
      shots.push(shot);
      shotsTaken++;
      capturedScreens.push({
        artifactName: shot.name,
        route: shotRoute(label, meta?.route, lastObservedScreenRoute),
        ...(meta?.stateId ? {stateId: meta.stateId} : {}),
        deviceProfile,
        imeShown: Boolean(meta?.imeShown),
        displayMode: meta?.displayMode ?? activeDisplayMode,
      });
      return shot.name;
    };

    const observe = async (): Promise<WalkerSnapshot & {rawLabels: string[]}> => {
      sampleMem();
      // Recover foreground if a previous action left the app (never interact with non-granted packages).
      const inFg = await waitForForeground(2500);
      if (!inFg) {
        foregroundRecoveries++;
        await launchAndWait(true);
      }
      // M9: in batched mode the keyboard state comes from the app's own stepSnapshot (viewInsets); `dumpsys input_method`
      // (measured 4.4 s / 670 KB per call on Android 15) is only the fallback for APKs that do not report it.
      const b = await ensureBridge(4000);
      let prefetched: BridgeStepSnapshot | undefined;
      if (b && input.observeMode === 'batched') prefetched = await b.stepSnapshot({uiHealth: true}).catch(() => undefined);
      const ime: {shown: boolean; frame?: Bounds} = imeFromSnapshot(prefetched) ?? await keyboardState(broker).catch(() => ({shown: false, frame: undefined}));
      if (prefetched?.ime) observeStats.imeFromBridge++;
      lastIme = ime;
      const imeFrame = ime.shown ? ime.frame : undefined;
      let route = '/unknown';
      let actions: ExploreAction[] = [];
      let rawLabels: string[] = [];

      let batchedHealth: BridgeUiHealth | undefined;
      if (b) {
        try {
          const observeStartedAt = performance.now();
          let snap: BridgeSnapshot;
          if (input.observeMode === 'batched') {
            const step = prefetched ?? await b.stepSnapshot({uiHealth: true});
            snap = step;
            batchedHealth = step.uiHealth;
            observeStats.batched += step.via === 'batched' ? 1 : 0;
            observeStats.rpc += step.rpcCount;
          } else {
            snap = await b.semantics();
            observeStats.rpc += 1;
          }
          observeStats.samples.push(Math.round(performance.now() - observeStartedAt));
          bridgeSnapshots++;
          route = normalizeRoute(snap.route);
          if (snap.routeHasExtra === true) routesWithArgs.add(route);
          const extracted = extractBridgeActions(snap, screen, denyRegex, imeFrame);
          actions = extracted.actions;
          smallTouchTargetsSeen = Math.max(smallTouchTargetsSeen, extracted.smallTouchTargets.length);
          unlabeledInteractiveMax = Math.max(unlabeledInteractiveMax, extracted.unlabeledInteractive);
          occludedByImeSkipped += extracted.occludedByImeCount;
          recordAccessibility(route, extracted);
          rawLabels = (snap.nodes ?? []).flatMap(n => [n.label, n.hint, n.obscured ? '' : (n.value ?? '')]).filter(Boolean);
        } catch {
          await b.close().catch(() => undefined);
          bridge = undefined;
        }
      }
      if (!actions.length) {
        const pNodes = await readPlatformNodes(broker, signal, 2);
        if (pNodes.length) {
          platformFallbacks++;
          actions = extractPlatformActions(pNodes, screen, denyRegex, imeFrame);
          rawLabels = pNodes.flatMap(n => n.labels).filter(Boolean);
        }
        if (route === '/unknown' && currentPid) {
          const log = await broker.adb(['logcat', '--pid=' + currentPid, '-d', '-s', 'flutter:V'], {timeout: 5000}).catch(() => undefined);
          const logged = routesFromLog(log?.stdout ?? '');
          if (logged.length) route = normalizeRoute(logged.at(-1));
        }
      }

      const {stateId} = abstractStateHash(route, actions, ime.shown, screen.height);
      lastObservedScreenRoute = route;
      const {isNewRoute, node} = graph.observe(route, stateId, actions, ime.shown, trace.length);
      if (isNewRoute && !node.screenshotRef) {
        node.screenshotRef = await maybeSnap(route, false, {route, stateId, imeShown: ime.shown, displayMode: activeDisplayMode});
      }
      // M6: Capture deterministic in-app render-tree health on each new (route, stateId, displayMode)
      // and re-check after >=5s whenever active spinners are detected.
      const healthKey = `${route}|${stateId}|${activeDisplayMode}`;
      if (b && !uiHealthAuditedStates.has(healthKey)) {
        uiHealthAuditedStates.add(healthKey);
        const health = batchedHealth ?? await b.uiHealth().catch(() => undefined);
        if (health) {
          const firstAtMs = Date.now();
          const shotRef = node.screenshotRef ?? (health.rawErrorTexts.count > 0 || health.brokenImages.count > 0 || health.errorScreen
            ? await maybeSnap(`health-${route}`, true, {route, stateId, imeShown: ime.shown, displayMode: activeDisplayMode})
            : undefined);
          uiHealthSnapshots.push({route, stateId, atMs: firstAtMs, displayMode: activeDisplayMode, health, screenshotRef: shotRef});
          if (health.activeSpinners.count > 0 && Date.now() + 5500 < deadline) {
            await delay(5100, undefined, {signal}).catch(() => undefined);
            const secondHealth = await b.uiHealth().catch(() => undefined);
            if (secondHealth) {
              const stuckShot = secondHealth.activeSpinners.count > 0
                ? (shotRef ?? await maybeSnap(`stuck-loader-${route}`, true, {route, stateId, imeShown: ime.shown, displayMode: activeDisplayMode}))
                : shotRef;
              uiHealthSnapshots.push({route, stateId, atMs: Date.now(), displayMode: activeDisplayMode, health: secondHealth, screenshotRef: stuckShot});
            }
          }
        }
      }
      if (!visitedRoutes.has(route) || rawLabels.length > (visitedRoutes.get(route)?.labels.length ?? 0)) {
        visitedRoutes.set(route, {
          route,
          stateId,
          labels: [...new Set(rawLabels)].slice(0, 200),
          screenshotRef: node.screenshotRef,
          stepIndex: Math.max(0, trace.length - 1),
        });
      }
      return {route, stateId, imeShown: ime.shown, actions, rawLabels};
    };

    const performAction = async (
      action: ExploreStepAction,
      source: ExploreStepRecord['source'],
      reason: string,
      before: WalkerSnapshot & {rawLabels?: string[]},
    ): Promise<{after: WalkerSnapshot & {rawLabels: string[]}; changed: boolean; defects: string[]; stop?: boolean}> => {
      const stepStartedAtMs = Date.now();
      const defects: string[] = [];
      let inputVia: 'adb' | 'bridge' | undefined;
      let inputAccepted: boolean | undefined;
      let foregroundLost = false;
      const pidBefore = await refreshPids();

      const safeSwipe = async (direction: 'DOWN' | 'UP') => {
        // Swipe geometry only needs the current IME band; the bridge reports it in one RPC (dumpsys is the fallback).
        const fresh = input.observeMode === 'batched' && bridge?.connected() ? imeFromSnapshot(await bridge.stepSnapshot({uiHealth: false}).catch(() => undefined)) : undefined;
        const ime = fresh ?? await keyboardState(broker).catch(() => ({shown: false, frame: undefined}));
        const top = Math.round(screen.height * 0.25);
        const bottomLimit = ime.frame ? Math.min(screen.height * 0.76, ime.frame.top - 24) : Math.round(screen.height * 0.76);
        const bottom = Math.max(top + 80, Math.round(bottomLimit));
        const x = Math.round(screen.width / 2);
        const [y1, y2] = direction === 'UP' ? [top, bottom] : [bottom, top];
        await broker.adb(['shell', 'input', 'swipe', ...[x, y1, x, y2].map(String), '350']);
      };

      const checkKeyboardOcclusion = async (route: string) => {
        const ime = await keyboardState(broker).catch(() => ({shown: false, frame: undefined}));
        if (!ime.shown || !ime.frame) return ime.shown;
        await delay(450, undefined, {signal});
        const pNodes = await readPlatformNodes(broker, signal, 2);
        const focused = pNodes.find(n => n.focused && n.className === 'android.widget.EditText');
        const settledIme = await keyboardState(broker).catch(() => ime);
        if (focused && settledIme.shown && settledIme.frame && intersects(focused.box, settledIme.frame)) {
          const shot = await maybeSnap(`occlusion-${route}`, true, {route, imeShown: true});
          defects.push('keyboard-occlusion');
          addStepDefect('keyboard-occlusion', 'P2', route, `focused-field-occluded:${route}`, `Focused text field is occluded by keyboard on ${route}`, shot);
        }
        return settledIme.shown;
      };

      let kbShown: boolean | undefined;
      try {
        if (action.kind === 'tap') {
          await broker.adb(['shell', 'input', 'tap', String(action.center[0]), String(action.center[1])]);
          await delay(750, undefined, {signal});
          const targetNode = before.actions.find(a => a.id === action.actionId);
          if (targetNode?.kind === 'textField') kbShown = await checkKeyboardOcclusion(before.route);
        } else if (action.kind === 'double-tap') {
          await broker.adb(['shell', 'input', 'tap', String(action.center[0]), String(action.center[1])]);
          await delay(120, undefined, {signal});
          await broker.adb(['shell', 'input', 'tap', String(action.center[0]), String(action.center[1])]).catch(() => undefined);
          await delay(800, undefined, {signal});
        } else if (action.kind === 'long-press') {
          const [cx, cy] = action.center;
          await broker.adb(['shell', 'input', 'swipe', String(cx), String(cy), String(cx), String(cy), '750']);
          await delay(800, undefined, {signal});
        } else if (action.kind === 'type') {
          await broker.adb(['shell', 'input', 'tap', String(action.center[0]), String(action.center[1])]);
          await delay(500, undefined, {signal});
          kbShown = await checkKeyboardOcclusion(before.route);
          if (ADB_TEXT.test(action.text)) {
            await broker.inputText(action.text);
            inputVia = 'adb';
            inputAccepted = true;
          } else {
            const b = await ensureBridge(6000);
            if (b) {
              const entered = await b.enterText(action.text);
              inputVia = 'bridge';
              inputAccepted = entered.entered ? entered.accepted : false;
              // Record an Owner Decision Card when Nepali Devanagari digits are rejected by a field formatter.
              if (/[\u0966-\u096f]/.test(action.text) && entered.entered && entered.accepted === false) {
                const shot = await maybeSnap(`nepali-digits-${before.route}`, true, {route: before.route, stateId: before.stateId});
                defects.push('nepali-numeral-rejected');
                addStepDefect(
                  'nepali-numeral-rejected', 'P2', before.route,
                  `nepali-digits-rejected:${action.label}`,
                  `Field "${action.label}" on ${before.route} rejected Nepali Devanagari numerals (${action.text})`,
                  shot,
                );
              }
            }
          }
          await delay(550, undefined, {signal});
        } else if (action.kind === 'scroll') {
          await safeSwipe(action.direction);
          await delay(650, undefined, {signal});
        } else if (action.kind === 'swipe') {
          const y = Math.round(screen.height * 0.52);
          const leftX = Math.round(screen.width * 0.16);
          const rightX = Math.round(screen.width * 0.84);
          const [x1, x2] = action.direction === 'LEFT' ? [rightX, leftX] : [leftX, rightX];
          await broker.adb(['shell', 'input', 'swipe', String(x1), String(y), String(x2), String(y), '350']);
          await delay(650, undefined, {signal});
        } else if (action.kind === 'pull-to-refresh') {
          const ptr = pullToRefreshCoords(screen);
          await broker.adb(['shell', 'input', 'swipe', String(ptr.x), String(ptr.y1), String(ptr.x), String(ptr.y2), ptr.durationMs]);
          await delay(1100, undefined, {signal});
        } else if (action.kind === 'ime-submit') {
          const keycode = action.key === 'SEARCH' ? 'KEYCODE_SEARCH' : 'KEYCODE_ENTER';
          await broker.adb(['shell', 'input', 'keyevent', keycode]).catch(() => undefined);
          await delay(750, undefined, {signal});
        } else if (action.kind === 'back') {
          const count = Math.min(2, Math.max(1, action.count ?? 1));
          for (let i = 0; i < count; i++) {
            await broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']).catch(() => undefined);
            if (i + 1 < count) await delay(180, undefined, {signal});
          }
          await delay(700, undefined, {signal});
        } else if (action.kind === 'hide-keyboard') {
          const ime = await keyboardState(broker).catch(() => ({shown: false}));
          if (ime.shown) {
            await broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']).catch(() => undefined);
            await delay(500, undefined, {signal});
          }
        } else if (action.kind === 'open-link') {
          const parsedUrl = new URL(action.url);
          const scheme = parsedUrl.protocol.slice(0, -1);
          if (target.deepLinks.schemes.includes(scheme) && (!parsedUrl.hostname || target.deepLinks.hosts.includes(parsedUrl.hostname))) {
            await broker.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', action.url, '-p', pkg]);
            await delay(1400, undefined, {signal});
          }
        } else if (action.kind === 'relaunch') {
          await launchAndWait();
        }
      } catch (err: any) {
        if (err?.policyBlocked) {
          foregroundLost = true;
        } else if (await deviceGone(broker)) {
          throw err;
        }
      }

      // Check whether the app crashed (PID vanished) or lost foreground.
      const pidAfter = await refreshPids();
      if (pidBefore && (!pidAfter || pidAfter !== pidBefore) && action.kind !== 'relaunch') {
        // No `-s` tag filter: native crashes log under `libc`/`DEBUG` (crash buffer, included in the default
        // main,system,crash buffers). Bounded by pid scope, a tail count and the timeout.
        const crashLog = await broker.adb(['logcat', '--pid=' + pidBefore, '-d', '-t', '2000'], {timeout: 5000}).catch(() => undefined);
        // Only call an unexplained death a defect when the device answered the log read (not an adb hiccup).
        const crash = classifyCrash({logcat: crashLog?.stdout ?? '', packageName: pkg, pid: pidBefore, processDied: crashLog?.code === 0});
        const crashSignature = `${action.kind}-${'label' in action ? action.label : before.route}`;
        if (isAppCrashKind(crash.kind)) {
          appCrashes++;
          defects.push('app-crash');
          addStepDefect('app-crash', 'P1', before.route, `crash-after-${crashSignature}`, `App crashed after ${action.kind} on ${before.route}: ${crash.reason}`);
        } else if (crash.kind === 'anr') {
          defects.push('app-anr');
          addStepDefect('app-anr', 'P1', before.route, `anr-after-${crashSignature}`, `App not responding after ${action.kind} on ${before.route}: ${crash.reason}`);
        } else if (crash.kind === 'process-death-unknown') {
          defects.push('app-process-death');
          addStepDefect('app-process-death', 'P2', before.route, `process-death-after-${crashSignature}`, `App process died after ${action.kind} on ${before.route} with no crash or ANR in logcat`);
        }
      }

      if (!(await waitForForeground(1500))) {
        foregroundLost = true;
        foregroundRecoveries++;
        let recovered = false;
        for (let attempt = 0; attempt < 2 && !recovered; attempt++) {
          try {
            await launchAndWait(true);
            recovered = true;
          } catch (err) {
            if (await deviceGone(broker)) throw err;
            if (attempt === 0) await delay(1500, undefined, {signal});
          }
        }
        if (!recovered) {
          stopExploration = true;
          return {after: {...before, rawLabels: []}, changed: false, defects, stop: true};
        }
      }

      const after = await observe();
      const changed = after.route !== before.route || after.stateId !== before.stateId || after.imeShown !== before.imeShown;
      const actionKey = 'actionId' in action
        ? (before.actions.find(a => a.id === action.actionId)?.controlKey ?? `${action.kind}:${action.label}`)
        : action.kind === 'scroll' ? `scroll:${action.direction}` : action.kind;
      const label = 'label' in action ? action.label : action.kind === 'open-link' ? action.url : action.kind;

      const stepEndedAtMs = Date.now();
      const actionLabel = 'label' in action ? action.label : action.kind === 'open-link' ? action.url : action.kind;
      stepTimings.push({
        stepIndex: trace.length + 1,
        route: before.route,
        stateId: before.stateId,
        actionKind: action.kind,
        actionLabel,
        startedAtMs: stepStartedAtMs,
        endedAtMs: stepEndedAtMs,
        changed,
        beforeLabels: before.rawLabels ?? [],
        afterLabels: after.rawLabels ?? [],
        screenshotRef: graph.states.get(before.stateId)?.screenshotRef,
      });

      graph.recordTransition(before.stateId, after.stateId, before.route, actionKey, label, action.kind, changed, trace.length);
      trace.push({
        step: trace.length + 1,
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
        inputAccepted,
        keyboardShown: kbShown ?? after.imeShown,
        foregroundLost: foregroundLost || undefined,
        defects: defects.length ? defects : undefined,
      });
      // M9: live per-step progress over SSE (fire-and-forget; never blocks or fails the step).
      stepEvent(job, {index: trace.length - 1, phase: 'explore', route: after.route, source: String(source).slice(0, 40),
        action: `${action.kind}${'label' in action && action.label ? ' ' + String(action.label).slice(0, 120) : ''}`,
        latencyMs: Date.now() - stepStartedAtMs, ...(defects.length ? {defects: defects.slice(0, 5)} : {})});

      return {after, changed, defects};
    };

    // Optional declarative auth / onboarding bootstrap (identical across all 3 pilot arms when authenticate=true).
    const runBootstrap = async (steps: MobileBootstrapStep[]) => {
      let cur = await observe();
      for (const bstep of steps) {
        if (Date.now() >= deadline) break;
        signal?.throwIfAborted();
        if (bstep.kind === 'waitRoute') {
          const end = Date.now() + bstep.timeoutMs;
          while (cur.route !== bstep.route && !cur.route.startsWith(bstep.route) && Date.now() < end) {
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
          const findBtn = (snap: WalkerSnapshot) => snap.actions.find(a =>
            a.label.toLowerCase() === bstep.text.toLowerCase() || a.label.toLowerCase().includes(bstep.text.toLowerCase()));
          let match = findBtn(cur);
          if (!match) {
            // Try waiting briefly or scrolling down once for below-the-fold buttons (e.g. small phones).
            await delay(1000, undefined, {signal});
            cur = await observe();
            match = findBtn(cur);
          }
          if (!match && !bstep.optional) {
            cur = (await performAction({kind: 'scroll', direction: 'DOWN'}, 'bootstrap', `Scroll to locate "${bstep.text}"`, cur)).after;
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
          const fields = cur.actions.filter(a => a.kind === 'textField');
          let match = bstep.field
            ? fields.find(a => `${a.label} ${a.hint}`.toLowerCase().includes(bstep.field!.toLowerCase()))
            : fields[0];
          if (!match && bstep.field) {
            match = cur.actions.find(a => `${a.label} ${a.hint}`.toLowerCase().includes(bstep.field!.toLowerCase()));
          }
          if (!match) break;
          cur = (await performAction(
            {kind: 'type', actionId: match.id, label: match.label, center: match.center, text: resolved.text, isSecret: resolved.isSecret, selector: match.selector},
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
      while (unauthPrePassExecuted < input.unauthPrePassSteps && !stopExploration && !signal?.aborted && Date.now() < prePassDeadline) {
        signal?.throwIfAborted();
        ctx.guard?.assertValid();
        const pick = graph.pickRuleAction({
          stateId: preCur.stateId,
          route: preCur.route,
          actions: preCur.actions,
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
      if (input.authenticate && cfg.authSteps.length && !stopExploration && Date.now() < deadline) {
        if (input.clearState) {
          await broker.adb(['shell', 'pm', 'clear', pkg]).catch(() => undefined);
          if (Object.keys(effectivePermissions).length) {
            for (const [group, permState] of Object.entries(effectivePermissions)) {
              for (const name of PERMISSION_GROUPS[group] ?? []) {
                await broker.setPermission('android.permission.' + name, permState === 'allow').catch(() => undefined);
              }
            }
          }
        }
        await launchAndWait(true);
      }
    }

    const bootstrapStartStep = trace.length;
    let bootstrapStepsExecuted = 0;
    let bootstrapEndStep = trace.length;
    let bootstrapSucceeded = false;
    const authPrefixes = cfg.authRoutePrefixes?.length ? cfg.authRoutePrefixes : ['/welcome', '/sign-', '/login', '/signin', '/auth'];
    const isAuthRoute = (r: string) => r === '/unknown' || authPrefixes.some(p => r === p || r.startsWith(p));
    if (input.authenticate && cfg.authSteps.length && !stopExploration && Date.now() < deadline) {
      const postBoot = await runBootstrap(cfg.authSteps);
      bootstrapEndStep = trace.length;
      bootstrapStepsExecuted = bootstrapEndStep - bootstrapStartStep;
      bootstrapSucceeded = !isAuthRoute(postBoot.route);
    }

    // Main exploration loop per arm (`rule`, `fast-check`, or `ai`).
    // Hermes frozen-snapshot pattern: capture target MEMORY.md once before the loop so prompt prefixes stay cacheable.
    const targetMemorySnapshot = captureTargetMemorySnapshot(cfg.memoryFile);
    const explorerModel = input.model || job.modelRoles?.explorer || 'tier:standard';
    const aiPlanner = input.strategy === 'ai' ? new MobileAiPlanner(job, explorerModel, signal) : undefined;
    const m7Input = parseM7Input(job.input);
    const m7 = new M7Explore(job, m7Input, {memoryFile: cfg.memoryFile, persona: input.persona});
    let fastCheckSummary: {seed: number; commandsExecuted: number; commandLog: string[]; defectsFound: string[]} | undefined;
    const exploreStartStep = trace.length;
    const shouldStop = () => stopExploration || Boolean(signal?.aborted) || Date.now() >= deadline || (trace.length - exploreStartStep) >= maxSteps;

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

        let chosen: {action: ExploreStepAction; reason: string; source: ExploreStepRecord['source']} | undefined;
        let learnKey: string | undefined;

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
              const relevantBrdRules = cfg.oracles.flatMap(o => {
                if ((o.kind === 'ui-route-check' || o.kind === 'mailpit-check') && routePatternMatches(o.routePattern, cur.route)) {
                  const summary = o.kind === 'ui-route-check' ? o.title : (o.brdCitation ?? o.routePattern);
                  return [`${o.id}: ${summary}`];
                }
                return [];
              });
              const targetMemory = sliceTargetMemory(targetMemorySnapshot, cur.route);
              // M7: compacted candidates + stall-only route skills (avoids +13.9% overhead on routine steps); System One pick in act mode.
              const m7Actions = m7.compact(cur.actions, cur.stateId, trace, screen.height, screen.width);
              const m7Tried = node?.triedActionKeys ?? new Set<string>();
              // M6: Set-of-Mark visual stall recovery annotated against the exact compacted `m7Actions` sent to the planner.
              let somImageDataUrl: string | undefined;
              if (shouldUseSetOfMark(gate.trigger, m7Actions)) {
                const refName = node?.screenshotRef ?? await maybeSnap(`som-${cur.route}`, false, {route: cur.route, stateId: cur.stateId, imeShown: cur.imeShown, displayMode: activeDisplayMode});
                if (refName) {
                  somImageDataUrl = await buildSetOfMarkImage({
                    screenshotPath: path.join(dir, refName),
                    actions: m7Actions,
                    screen,
                    dir,
                    signal,
                  });
                }
              }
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

        if (!chosen) {
          const rulePick = graph.pickRuleAction({
            stateId: cur.stateId,
            route: cur.route,
            actions: cur.actions,
            screenHeight: screen.height,
            imeShown: cur.imeShown,
            step: trace.length,
            creds,
            sampleInputs: cfg.sampleInputs,
            seedLinks: cfg.seedLinks,
            triedLinks,
          });
          chosen = {action: rulePick.action, reason: rulePick.reason, source: 'rule'};
          if (learner) {
            // Candidates: the rule pick plus every untried, enabled, non-text control on this screen.
            const node = graph.states.get(cur.stateId);
            const options: {action: ExploreStepAction; reason: string; control?: ExploreAction}[] = [{action: rulePick.action, reason: rulePick.reason,
              control: 'actionId' in rulePick.action ? cur.actions.find(a => a.id === (rulePick.action as {actionId: string}).actionId) : undefined}];
            for (const a of cur.actions) {
              if (!a.enabled || a.kind === 'textField' || node?.triedActionKeys.has(a.controlKey)) continue;
              if ('actionId' in rulePick.action && rulePick.action.actionId === a.id) continue;
              options.push({action: {kind: 'tap', actionId: a.id, label: a.label, center: a.center, selector: a.selector}, reason: `Learned: tap "${a.label}"`, control: a});
            }
            const ranked = learner.rank(options, o => abstractActionKey(cur.route, o.action, o.control));
            if (ranked.best && ranked.best !== options[0]) chosen = {action: ranked.best.action, reason: ranked.best.reason, source: 'rule'};
            learnKey = abstractActionKey(cur.route, chosen.action, ranked.best?.control);
          }
        }

        const prevRoute = cur.route;
        const res = await performAction(chosen.action, chosen.source, chosen.reason, cur);
        if (learner && learnKey) {
          learner.observe(learnKey, stepReward({newState: graph.stepsSinceNewState === 0, newRoute: graph.stepsSinceNewRoute === 0, changed: res.changed, newFindings: res.defects.length}));
          learnStore?.save();
        }
        m7.endDecision(trace.at(-1), {newState: graph.stepsSinceNewState === 0, newRoute: graph.stepsSinceNewRoute === 0});
        if (res.defects.length > 0 || res.after.route !== prevRoute || res.stop) {
          aiQueue.length = 0;
        }
        cur = res.after;
      }
    }

    // M6 Phase 6B: Optional Goal-Driven Mission Explorer with 3-way UI <-> Backend API <-> Persistence verification.
    let missionOutcomes: MissionOutcome[] = [];
    let missionEntryRecipes: EntryRecipe[] = [];
    if (input.missionIds?.length && cfg.missions.length && !stopExploration && !signal?.aborted && Date.now() < deadline) {
      const selectedMissions = cfg.missions.filter(m => input.missionIds!.includes(m.id));
      if (selectedMissions.length) {
        const missionRes = await runMobileMissions({
          missions: selectedMissions,
          job,
          apiTarget,
          pkg,
          deviceProfile,
          screen,
          dir,
          deadline,
          broker,
          graph,
          trace,
          visitedRoutes,
          decisionCards,
          aiPlanner,
          creds,
          sampleInputs: cfg.sampleInputs,
          seedLinks: cfg.seedLinks,
          triedLinks,
          observe,
          performAction,
          ensureBridge,
          launchAndWait,
          maybeSnap,
          signal,
        });
        missionOutcomes = missionRes.outcomes;
        missionEntryRecipes = missionRes.entryRecipes;
        for (const a of missionRes.assertions) {
          stepAssertions.push(a);
        }
      }
    }

    // M6 Phase 6C: App-Scoped Adaptability Pass (1.3x text scale + dark mode inside Flutter bridge, zero device settings mutated).
    const adaptabilitySummary: {enabled: boolean; routesChecked: number; modes: string[]} = {
      enabled: Boolean(input.adaptabilityPass),
      routesChecked: 0,
      modes: [],
    };
    if (input.adaptabilityPass && !stopExploration && !signal?.aborted && Date.now() < deadline) {
      const bAdapt = await ensureBridge(6000);
      if (bAdapt) {
        const candidateRoutes = adaptabilityCandidateRoutes(visitedRoutes.keys(), routesWithArgs);
        const modes: {label: string; textScale: number; brightness: 'light' | 'dark'}[] = [
          {label: '1.3x-light', textScale: 1.3, brightness: 'light'},
          {label: '1x-dark', textScale: 1.0, brightness: 'dark'},
        ];
        try {
          for (const mode of modes) {
            if (signal?.aborted || Date.now() >= deadline) break;
            const applied = await bAdapt.setDisplayOverrides({textScale: mode.textScale, brightness: mode.brightness});
            if (!applied?.applied) break;
            activeDisplayMode = mode.label;
            adaptabilitySummary.modes.push(mode.label);
            const targetRoutes = candidateRoutes.length ? candidateRoutes : [trace.at(-1)?.toRoute ?? '/unknown'];
            for (const route of targetRoutes) {
              if (signal?.aborted || Date.now() >= deadline) break;
              if (route !== '/unknown' && !routesWithArgs.has(route)) {
                await bAdapt.navigate(route, 'go').catch(() => undefined);
                await delay(650, undefined, {signal}).catch(() => undefined);
              }
              const snap = await observe();
              await maybeSnap(`adapt-${mode.label}-${snap.route}`, true, {
                route: snap.route,
                stateId: snap.stateId,
                imeShown: snap.imeShown,
                displayMode: mode.label,
              });
              adaptabilitySummary.routesChecked++;
            }
          }
        } finally {
          activeDisplayMode = '1x-light';
          await bAdapt.setDisplayOverrides({textScale: null, brightness: null}).catch(() => undefined);
        }
      }
    }

    // M6 Phase 6C: Opt-in Loopback Toxiproxy Degraded-Network UX Pass (always removes toxics in finally).
    let faultUxReport: FaultUxReport | undefined;
    if (input.faultProfile && input.faultProfile !== 'none' && !stopExploration && !signal?.aborted && Date.now() < deadline) {
      const faultRes = await runFaultUxPass({
        profile: input.faultProfile,
        deviceProfile,
        routes: [...visitedRoutes.keys()].filter(r => !r.includes(':')),
        deadline,
        observe,
        performAction,
        ensureBridge,
        maybeSnap,
        signal,
      });
      faultUxReport = faultRes.report;
      for (const a of faultRes.assertions) {
        stepAssertions.push(a);
      }
    }

    // Optional live on-device full route catalog sweep via FlutterBridge (`ext.testingagent.routes` + `navigate`).
    type CatalogSweepEntry = {
      pattern: string;
      concretePath: string;
      substitutedParams: Record<string, string>;
      source: 'interactive-explore' | 'catalog-sweep';
      status: 'clean' | 'error' | 'redirected' | 'requires-extra';
      landedRoute: string;
      newFlutterErrors: number;
      errorSamples: string[];
      durationMs: number;
      reason: string;
    };
    const catalogSweepEntries: CatalogSweepEntry[] = [];
    let liveRegisteredRoutesCount: number | null = null;
    let sweepStartSec: number | undefined;
    let sweepStartMs: number | undefined;
    if (input.sweepAllRoutes && !stopExploration && !signal?.aborted) {
      const mergedParamSeeds: Record<string, string> = {...(cfg.routeParamSeeds ?? {}), ...(input.routeParamSeeds ?? {})};
      const sweepDeadline = Math.max(deadline, Date.now() + 8 * 60_000);
      const b0 = await ensureBridge(8000);
      if (b0) {
        sweepStartMs = Date.now();
        const sweepClock = await broker.adb(['shell', 'date', '+%s'], {timeout: 5000}).catch(() => undefined);
        sweepStartSec = Number(sweepClock?.stdout?.trim() ?? '0') || undefined;
        const catalogRes = await b0.routes().catch(() => ({count: 0, routes: [] as string[]}));
        const catalogList = [...new Set(catalogRes.routes.filter(r => r.startsWith('/')))].sort();
        liveRegisteredRoutesCount = catalogList.length;

        const readCurrentPidLog = async () => {
          const pid = await refreshPids();
          if (!pid) return '';
          const r = await broker.adb(['logcat', '--pid=' + pid, '-d', '-v', 'epoch', '-s', 'flutter:V', 'AndroidRuntime:E'], {timeout: 6000}).catch(() => undefined);
          return r?.stdout ?? '';
        };
        const maxEpochInLog = (text: string, floor: number) => {
          let maxTs = floor;
          for (const line of text.split('\n')) {
            const ts = Number(line.trim().split(/\s+/, 1)[0]);
            if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
          }
          return maxTs;
        };

        let lastLogTs = maxEpochInLog(await readCurrentPidLog(), sweepStartSec ?? deviceSince);
        let lastPid = currentPid;

        const alreadyVisited = (pattern: string) =>
          [...graph.routes].some(visited => routePatternMatches(pattern, visited));

        for (const pattern of catalogList) {
          if (signal?.aborted || Date.now() >= sweepDeadline) break;
          ctx.guard?.assertValid();

          if (alreadyVisited(pattern)) {
            catalogSweepEntries.push({
              pattern,
              concretePath: pattern,
              substitutedParams: {},
              source: 'interactive-explore',
              status: 'clean',
              landedRoute: pattern,
              newFlutterErrors: 0,
              errorSamples: [],
              durationMs: 0,
              reason: 'Already visited during interactive exploration',
            });
            continue;
          }

          const stepStart = Date.now();
          const {concretePath, substitutedParams} = materializeRoutePattern(pattern, mergedParamSeeds);
          let b = await ensureBridge(6000);
          if (!b) {
            await launchAndWait(true).catch(() => undefined);
            b = await ensureBridge(8000);
          }
          if (!b) {
            catalogSweepEntries.push({
              pattern,
              concretePath,
              substitutedParams,
              source: 'catalog-sweep',
              status: 'error',
              landedRoute: '/unknown',
              newFlutterErrors: 0,
              errorSamples: [],
              durationMs: Date.now() - stepStart,
              reason: 'FlutterBridge unavailable during catalog sweep',
            });
            continue;
          }

          const nav = await b.navigate(concretePath, 'go').catch((e: any) => ({
            navigated: false,
            requested: concretePath,
            route: null,
            error: String(e?.message ?? e).slice(0, 180),
          }));
          await delay(650, undefined, {signal});

          const inFg = await waitForForeground(2000);
          const pidNow = await refreshPids();
          let landedRoute = normalizeRoute(nav.route);
          let sweepLabels: string[] = [];
          let sweepExtracted: ReturnType<typeof extractBridgeActions> | undefined;

          if (inFg && pidNow) {
            const liveBridge = await ensureBridge(3000);
            if (liveBridge) {
              const snap = await liveBridge.semantics().catch(() => undefined);
              if (snap) {
                if (snap.route) landedRoute = normalizeRoute(snap.route);
                sweepExtracted = extractBridgeActions(snap, screen, denyRegex);
                sweepLabels = (snap.nodes ?? []).flatMap(n => [n.label, n.hint, n.obscured ? '' : (n.value ?? '')]).filter(Boolean);
              }
            }
          } else {
            foregroundRecoveries++;
            await launchAndWait(true).catch(() => undefined);
          }

          const curLog = await readCurrentPidLog();
          const stepSince = pidNow && pidNow === lastPid ? lastLogTs : deviceSince;
          const deltaText = curLog
            .split('\n')
            .filter(line => {
              const ts = Number(line.trim().split(/\s+/, 1)[0]);
              return Number.isFinite(ts) && ts > stepSince;
            })
            .join('\n');
          lastLogTs = maxEpochInLog(curLog, lastLogTs);
          lastPid = pidNow;

          const deltaRoutes = routesFromLog(deltaText).map(normalizeRoute);
          if (landedRoute === '/unknown' && deltaRoutes.length) landedRoute = deltaRoutes.at(-1)!;
          const deltaErrCounts = flutterErrorCounts(deltaText, deviceSince);
          const newFlutterErrors = Object.values(deltaErrCounts).reduce((a, c) => a + c, 0);
          const deltaAttr = attributeFlutterExceptions(deltaText, deviceSince);
          const errorSamples = deltaAttr.map(e => e.rootCause).slice(0, 4);

          const classified = classifyCatalogRoute({
            pattern,
            navigated: nav.navigated,
            navError: nav.error,
            landedRoute,
            newFlutterErrors,
            newErrorSamples: errorSamples,
          });

          if (classified.status === 'clean' && sweepExtracted) {
            smallTouchTargetsSeen = Math.max(smallTouchTargetsSeen, sweepExtracted.smallTouchTargets.length);
            unlabeledInteractiveMax = Math.max(unlabeledInteractiveMax, sweepExtracted.unlabeledInteractive);
            recordAccessibility(landedRoute !== '/unknown' ? landedRoute : pattern, sweepExtracted);
          }

          if (classified.status === 'clean' || classified.status === 'error') {
            graph.routes.add(normalizeRoute(pattern));
          }
          // Only record cleanly rendered routes into `visitedRoutes` so crashed/requires-extra synthetic sweep
          // routes never trigger false-pass or false-positive `ui-route-check` assertions.
          if (classified.status === 'clean' && landedRoute !== '/unknown') {
            graph.routes.add(landedRoute);
            if (!visitedRoutes.has(landedRoute)) {
              visitedRoutes.set(landedRoute, {
                route: landedRoute,
                stateId: `${landedRoute}#sweep`,
                labels: [...new Set(sweepLabels)].slice(0, 200),
                stepIndex: Math.max(0, trace.length - 1),
              });
            }
          }

          catalogSweepEntries.push({
            pattern,
            concretePath,
            substitutedParams,
            source: 'catalog-sweep',
            status: classified.status,
            landedRoute,
            newFlutterErrors,
            errorSamples,
            durationMs: Date.now() - stepStart,
            reason: classified.reason,
          });
        }
      }
    }

    // End-of-run conservative dead-control detection (tapped >= 2x with zero state/route/IME change and never proven live).
    for (const dead of graph.confirmedDeadControls()) {
      addStepDefect(
        'dead-control', 'P2', dead.route,
        `${dead.controlKey}`,
        `Control "${dead.label}" on ${dead.route} produced no UI, route, or keyboard change across ${dead.tapCount} taps`,
      );
    }

    // Independent Flutter logcat & frame diagnostics (pid-scoped).
    await refreshPids();
    const logDumps = await Promise.all([...pids].map(pid =>
      broker.adb(['logcat', '--pid=' + pid, '-d', '-v', 'epoch', '-s', 'flutter:V', 'AndroidRuntime:E'], {timeout: 10_000}).catch(() => ({code: 1, stdout: '', stderr: ''}))));
    const appLog = logDumps.map(d => d.stdout).join('\n');
    const flutterErrors = flutterErrorCounts(appLog, deviceSince);
    const totalFlutterErrors = Object.values(flutterErrors).reduce((sum, n) => sum + n, 0);
    const loggedRoutes = routesFromLog(appLog).map(normalizeRoute);
    for (const r of loggedRoutes) graph.routes.add(r);

    // Correlate TA_ROUTE timestamps with Flutter exception timestamps for exact route attribution & deduplication.
    const attributedExceptions = attributeFlutterExceptions(appLog, deviceSince);

    // Update interactive catalog sweep entries if an attributed exception actually happened on that route.
    for (const entry of catalogSweepEntries) {
      if (entry.source === 'interactive-explore' && entry.status === 'clean') {
        const hit = attributedExceptions.filter(ex => routePatternMatches(entry.pattern, ex.route));
        if (hit.length) {
          entry.status = 'error';
          entry.newFlutterErrors = hit.reduce((s, h) => s + h.count, 0);
          entry.errorSamples = hit.map(h => h.rootCause).slice(0, 4);
          entry.reason = `Interactive exploration recorded ${entry.newFlutterErrors} Flutter error(s) on ${entry.pattern}`;
        }
      }
    }

    // Check for local-transport blocked off-target egress attempts, separating offline font CDN fetches
    // (caused by our own loopback transport blocking runtime google_fonts) from real off-target API/host egress.
    const egressLines = appLog.split('\n').filter(l => l.includes('TestingAgent local build blocked an off-target request'));
    const blockedFontFetches = egressLines.filter(l => /fonts\.(?:gstatic|googleapis)\.com/i.test(l)).length;
    const realEgressLines = egressLines.filter(l => !/fonts\.(?:gstatic|googleapis)\.com/i.test(l));
    const egressBlocks = realEgressLines.length;
    if (egressBlocks > 0) {
      addStepDefect('off-target-egress', 'P1', loggedRoutes.at(-1) ?? '/unknown', 'blocked-off-target-request', `App attempted ${egressBlocks} off-target external request(s) blocked by local transport`);
    }

    const framesRaw = await broker.adb(['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats'], {timeout: 5000}).catch(() => ({stdout: ''}));
    const gfx = frameStats(framesRaw.stdout, latestAndroidFrame(uptime.stdout) + 1);
    const fltFrames = flutterFrameStats(appLog, deviceSince);
    const timing = fltFrames.frames ? fltFrames : gfx;
    const timingSource = fltFrames.frames ? 'flutter' : gfx.frames ? 'gfxinfo' : null;
    const diagnosticsComplete = deviceSince > 0 && logDumps.length > 0 && logDumps.every(d => d.code === 0 && d.stdout.length < 3_900_000);

    // Capture a redacted, bounded `flutter-errors.log` (up to 64 KiB) whenever Flutter emitted any errors.
    if (totalFlutterErrors > 0 || attributedExceptions.length > 0) {
      const errorLog = extractBoundedFlutterErrorLog(appLog, deviceSince, 65_536);
      if (errorLog.trim()) {
        capturedEvidence.push(await logEvidence(dir, 'flutter-errors.log', errorLog));
      }
    }

    const exceptionSamples = attributedExceptions.length
      ? attributedExceptions.map(e => `[${e.route}] ${e.rootCause}`).slice(0, 10)
      : [...new Set(
        appLog.split('\n')
          .filter(l => /ProviderException|No Firebase App|RenderFlex overflowed|RenderBox was not laid out|setState\(\) called after dispose|Unhandled Exception|FATAL EXCEPTION/i.test(l))
          .map(l => l.replace(/^.*?\bflutter\s*:\s*/, '').trim().slice(0, 160)),
      )].slice(0, 6);

    // Emit failed assertions for interactive exploration exceptions (and non-requires-extra catalog sweep errors).
    // Routes classified as `requires-extra` during synthetic `sweepAllRoutes` are recorded in route-catalog-audit.json,
    // not as P1 runtime crashes.
    const requiresExtraSweepRoutes = new Set(
      catalogSweepEntries
        .filter(e => e.source === 'catalog-sweep' && e.status === 'requires-extra')
        .map(e => normalizeRoute(e.pattern)),
    );
    const emittedClasses = new Set<string>();
    for (const ex of attributedExceptions) {
      const duringSweep = sweepStartSec !== undefined && ex.firstTimestamp >= sweepStartSec;
      if (duringSweep && [...requiresExtraSweepRoutes].some(p => routePatternMatches(p, ex.route))) continue;
      emittedClasses.add(ex.defectClass);
      addStepDefect(
        ex.defectClass,
        duringSweep ? 'P2' : 'P1',
        ex.route,
        ex.signature,
        `Flutter runtime emitted ${ex.count} ${ex.defectClass} error(s) on ${ex.route} (${ex.rootCause.slice(0, 110)})`,
      );
    }
    for (const [kind, count] of Object.entries(flutterErrors)) {
      if (count > 0 && !emittedClasses.has(kind) && sweepStartSec === undefined) {
        const sample = exceptionSamples[0] ? ` (${exceptionSamples[0].slice(0, 100)})` : '';
        addStepDefect(kind, 'P1', loggedRoutes.at(-1) ?? '/unknown', `${kind}:${exceptionSamples[0] ?? `count=${count}`}`, `Flutter runtime emitted ${count} ${kind} error(s)${sample}`);
      }
    }

    // Independent Correlated Backend API Traffic & Coverage Oracle (strictly APK's TA_RUN_ID = buildJobId).
    const traffic = await collectCorrelatedApiTraffic({
      env: job.environment,
      appRunId: input.buildJobId,
      sinceIso,
      liveOps,
      pollingCutoffMs: sweepStartMs,
      signal,
    });

    for (const err of traffic.serverErrors) {
      const op = err.matchedOp ?? `${err.method} ${err.path}`;
      const sig = `${op}:${err.status}`;
      if (!stepDefectKeys.has('backend-5xx|' + sig)) {
        stepDefectKeys.add('backend-5xx|' + sig);
        stepAssertions.push({
          probe: {surface: 'api', location: op, deviceProfile, defectClass: 'backend-5xx'},
          status: 'failed',
          severity: 'P1',
          signature: sig,
          title: `Mobile action triggered HTTP ${err.status} on ${op}`,
        });
      }
    }

    for (const storm of traffic.retryStorms) {
      const sig = `${storm.method} ${storm.path} ${storm.status}`;
      if (!stepDefectKeys.has('api-retry-storm|' + sig)) {
        stepDefectKeys.add('api-retry-storm|' + sig);
        stepAssertions.push({
          probe: {surface: 'api', location: `${storm.method} ${storm.path}`, deviceProfile, defectClass: 'api-retry-storm'},
          status: 'failed',
          severity: 'P2',
          signature: sig,
          title: `Mobile app repeated failing ${storm.method} ${storm.path} (HTTP ${storm.status}) ${storm.count} times`,
        });
      }
    }

    // M6: Silent API Failure Detector (interactive tap + correlated 4xx/5xx + zero UI change/feedback).
    const silentApiFailures = detectSilentApiFailures(stepTimings, [...traffic.serverErrors, ...traffic.clientErrors]);
    for (const sf of silentApiFailures) {
      addStepDefect(
        'ux-silent-api-failure',
        'P2',
        sf.route,
        `silent-api-failure:${sf.route}:${sf.actionLabel}:${sf.method}:${sf.path}:${sf.status}`,
        `Tapping "${sf.actionLabel}" on ${sf.route} triggered HTTP ${sf.status} on ${sf.method} ${sf.path} with no UI feedback or state change`,
        sf.screenshotRef,
      );
    }

    // M6: Deterministic Flutter UI Health Audit (raw errors, stuck loaders >=5s, broken visible images, hard-clipped text).
    const requestTsAsReqs = traffic.requestTimestampsMs.map(ts => ({
      container: 'api',
      method: 'GET',
      path: '/',
      status: 200,
      durationMs: 0,
      timestampMs: ts,
    }));
    const uiHealthAudit = evaluateUiHealthSnapshots(uiHealthSnapshots, requestTsAsReqs);
    for (const rawErr of uiHealthAudit.rawErrorFindings) {
      addStepDefect(
        'ux-raw-error-text',
        'P2',
        rawErr.route,
        `raw-error:${rawErr.route}:${rawErr.text.slice(0, 60)}`,
        `Raw developer error text visible on ${rawErr.route}: "${rawErr.text}"`,
        rawErr.screenshotRef,
      );
    }
    for (const stuck of uiHealthAudit.stuckLoaderFindings) {
      addStepDefect(
        'ux-stuck-loader',
        'P2',
        stuck.route,
        `stuck-loader:${stuck.route}:${stuck.displayMode}:${stuck.spinnerType}`,
        `${stuck.spinnerType} remained visible on ${stuck.route} (${stuck.displayMode}) for ${Math.round(stuck.durationMs / 1000)}s with zero API activity`,
        stuck.screenshotRef,
      );
    }
    for (const brokenImg of uiHealthAudit.brokenImageFindings.slice(0, 8)) {
      addStepDefect(
        'ux-broken-image',
        'P2',
        brokenImg.route,
        `broken-image:${brokenImg.route}:${brokenImg.displayMode}:${brokenImg.width}x${brokenImg.height}`,
        `Visible image rendered empty (${brokenImg.width}x${brokenImg.height}, ${brokenImg.reason}) on ${brokenImg.route} (${brokenImg.displayMode})`,
        brokenImg.screenshotRef,
      );
    }
    // X0.2: Flutter's error screen (ErrorWidget) on a rendered route, from the bridge's own render tree.
    for (const entry of uiHealthSnapshots) {
      if (!entry.health.errorScreen) continue;
      const sample = entry.health.errorWidgets?.samples[0]?.text;
      addStepDefect(
        'ux-error-screen',
        'P1',
        entry.route,
        `error-screen:${entry.route}:${entry.displayMode}`,
        `Flutter error screen (ErrorWidget) shown on ${entry.route} (${entry.displayMode})${sample ? `: "${sample.slice(0, 100)}"` : ''}`,
        entry.screenshotRef,
      );
    }
    for (const clipped of uiHealthAudit.clippedTextFindings.slice(0, 6)) {
      decisionCards.add({
        title: `Is clipped text "${clipped.text.slice(0, 48)}" on ${clipped.route} (${clipped.displayMode}) a layout defect?`,
        screen: {route: clipped.route, stateId: clipped.stateId},
        summary: `RenderParagraph reported ${clipped.overflowsViewport ? 'viewport overflow' : `hard clipping (${clipped.overflow})`} for text "${clipped.text}" on ${clipped.route} under ${clipped.displayMode}.`,
        minimalSteps: stepsToScreen(trace, {route: clipped.route, stateId: clipped.stateId}),
        screenshotRef: clipped.screenshotRef ?? visitedRoutes.get(clipped.route)?.screenshotRef,
        brdCitation: 'Visual readability — text should not clip silently or overflow viewport',
        choices: [
          {id: 'file-bug', label: 'Fix text clipping / overflow defect', effect: 'file-bug'},
          {id: 'accept-rule', label: 'Truncation is intentional on this layout', effect: 'accept-rule'},
          {id: 'defer', label: 'Review with design team', effect: 'defer'},
        ],
      });
    }

    const stateLabelMap = new Map<string, string[]>();
    for (const [sid, node] of graph.states.entries()) stateLabelMap.set(sid, node.sampleLabels);
    const temporalInvariants = evaluateTemporalInvariants({
      trace,
      uiHealth: uiHealthAudit,
      silentApiFailures,
      monotonicRules: cfg.monotonicRules,
      stateLabels: stateLabelMap,
    });
    for (const tv of temporalInvariants.violations) {
      // Avoid duplicating M6 assertions already emitted for raw-error, stuck-loader, and silent-api-failure.
      if (tv.propertyId === 'no-raw-error-leak' || tv.propertyId === 'no-infinite-spinner' || tv.propertyId === 'no-silent-error-swallow') continue;
      addStepDefect(
        'temporal-invariant',
        tv.severity,
        tv.route,
        `temporal:${tv.propertyId}:${tv.route}`,
        `[Temporal ${tv.propertyId}] ${tv.evidence}`,
        visitedRoutes.get(tv.route)?.screenshotRef,
      );
    }

    const lastObservedRoute = trace.at(-1)?.toRoute ?? loggedRoutes.at(-1) ?? '/unknown';
    const lastObservedState = trace.at(-1)?.toState ?? `${lastObservedRoute}#unknown`;
    const traceWithMs = trace
      .map(t => ({ts: Date.parse(t.at), route: t.toRoute, stateId: t.toState}))
      .filter(t => Number.isFinite(t.ts));
    const screenAtTimestamp = (tsMs?: number): {route: string; stateId: string} => {
      if (tsMs === undefined || !traceWithMs.length) return {route: lastObservedRoute, stateId: lastObservedState};
      let best = traceWithMs[0];
      for (const entry of traceWithMs) {
        if (entry.ts <= tsMs + 1500) best = entry;
        else break;
      }
      return {route: best.route, stateId: best.stateId};
    };

    // Emit Owner Decision Cards for 2xx GET polling storms (>=10 calls within a 60s window).
    for (const poll of traffic.pollingStorms.slice(0, 4)) {
      const scr = screenAtTimestamp(poll.firstTimestampMs);
      decisionCards.add({
        title: `Should the app poll GET ${poll.path} ${poll.count} times in one short session?`,
        screen: scr,
        summary: `During interactive exploration, the mobile app sent ${poll.count} identical 2xx GET requests to ${poll.path} (peak ${poll.peakIn60s ?? poll.count}/60s, average ${poll.avgDurationMs} ms). Repeated polling can drain battery and overload the API.`,
        minimalSteps: stepsToScreen(trace, scr),
        screenshotRef: visitedRoutes.get(scr.route)?.screenshotRef,
        apiObservation: {method: 'GET', path: poll.path, status: 200, durationMs: poll.avgDurationMs},
        brdCitation: 'Performance & battery budget — repeated 2xx GET polling (>=10 calls/60s)',
        choices: [
          {id: 'file-bug', label: 'Fix as a polling/caching defect', effect: 'file-bug'},
          {id: 'accept-rule', label: 'Polling frequency is intentional (save permanent rule)', effect: 'accept-rule'},
          {id: 'defer', label: 'Review with backend/mobile team later', effect: 'defer'},
        ],
      });
    }

    // Emit Owner Decision Cards for slow API endpoints (>=1500 ms).
    for (const slow of traffic.slowEndpoints.filter(s => s.maxDurationMs >= 1500).slice(0, 4)) {
      const scr = screenAtTimestamp(slow.firstTimestampMs);
      decisionCards.add({
        title: `Is ${slow.maxDurationMs} ms latency acceptable for ${slow.method} ${slow.path}?`,
        screen: scr,
        summary: `${slow.method} ${slow.path} took up to ${slow.maxDurationMs} ms (avg ${slow.avgDurationMs} ms across ${slow.count} slow call(s), HTTP ${slow.status}) during local mobile execution.`,
        minimalSteps: stepsToScreen(trace, scr),
        screenshotRef: visitedRoutes.get(scr.route)?.screenshotRef,
        apiObservation: {method: slow.method, path: slow.path, status: slow.status, durationMs: slow.maxDurationMs},
        brdCitation: 'Mobile latency budget — API response exceeded 1500 ms threshold',
        choices: [
          {id: 'file-bug', label: 'Report as a backend performance defect', effect: 'file-bug'},
          {id: 'accept-rule', label: 'Latency is expected for this endpoint (record rule)', effect: 'accept-rule'},
          {id: 'defer', label: 'Track in performance backlog', effect: 'defer'},
        ],
      });
    }

    // Emit Owner Decision Cards for duplicate mutation / rapid POST tracking bursts.
    for (const burst of traffic.duplicateBursts.slice(0, 4)) {
      const scr = screenAtTimestamp(burst.firstTimestampMs);
      decisionCards.add({
        title: `Should ${burst.method} ${burst.path} fire ${burst.burstCount} rapid duplicate requests?`,
        screen: scr,
        summary: `The mobile client sent ${burst.burstCount} mutating/tracking request(s) to ${burst.path} within ${burst.windowMs} ms (${burst.totalCount} total in this run). Duplicate writes can skew analytics or double-submit user actions.`,
        minimalSteps: stepsToScreen(trace, scr),
        screenshotRef: visitedRoutes.get(scr.route)?.screenshotRef,
        apiObservation: {method: burst.method, path: burst.path.slice(0, 280), status: 200},
        brdCitation: 'Client request deduplication — duplicate mutation/tracking burst within 2s',
        choices: [
          {id: 'file-bug', label: 'Fix duplicate client request burst', effect: 'file-bug'},
          {id: 'accept-rule', label: 'Burst firing is intentional (record rule)', effect: 'accept-rule'},
          {id: 'defer', label: 'Defer for mobile telemetry review', effect: 'defer'},
        ],
      });
    }

    // Emit plain-English Owner Decision Cards for unexpected 4xx mobile responses not covered by locked rules.
    const seen4xx = new Set<string>();
    for (const cErr of traffic.clientErrors) {
      const key = `${cErr.method} ${cErr.matchedOp ?? cErr.path} ${cErr.status}`;
      if (seen4xx.has(key) || seen4xx.size >= 4) continue;
      seen4xx.add(key);
      const scr = screenAtTimestamp(cErr.timestampMs);
      decisionCards.add({
        title: `Should ${cErr.method} ${cErr.path} return HTTP ${cErr.status} during mobile use?`,
        screen: scr,
        summary: `While exploring the app, a mobile request to ${cErr.method} ${cErr.path} returned HTTP ${cErr.status}. No locked product rule specifies whether this error is expected or a defect.`,
        minimalSteps: stepsToScreen(trace, scr),
        screenshotRef: visitedRoutes.get(scr.route)?.screenshotRef,
        apiObservation: {method: cErr.method, path: cErr.path, status: cErr.status, durationMs: cErr.durationMs},
        brdCitation: 'No locked BRD rule specifies expected status for this mobile API interaction',
        choices: [
          {id: 'file-bug', label: 'Report as a bug (client or backend should handle cleanly)', effect: 'file-bug'},
          {id: 'accept-rule', label: 'Expected validation/state response (save permanent rule)', effect: 'accept-rule'},
          {id: 'defer', label: 'Leave for next triage review', effect: 'defer'},
        ],
      });
    }

    // Independent Declarative Backend / BRD / Mailpit / UI Oracles.
    const oracleResult = input.runOracles && cfg.oracles.length
      ? await runDeclarativeOracles({
        job,
        oracles: cfg.oracles,
        apiTarget,
        mailpitUrl: cfg.mailpitUrl,
        deviceProfile,
        runStartedAt,
        visitedRoutes,
        trace,
        decisionCards,
        signal,
      })
      : {outcomes: [], findings: []};

    const allAssertions: Assertion[] = [
      ...stepAssertions,
      ...oracleFindingsToAssertions(oracleResult.findings, deviceProfile),
    ];

    // Shrink & export deterministic Maestro-subset YAML replays (0 LLM calls) + optional Flutter integration_test Dart.
    // Use `stableOnly: true` so journey exports prefer deterministic chrome/nav selectors over volatile feed/product strings.
    const exportedReplays: {name: string; kind: 'journey' | 'defect-repro' | 'integration-test'; format?: 'maestro-yaml' | 'flutter-dart'; steps: number; valid: boolean; requiresAuth?: boolean; originalSteps?: number; shrinkTrials?: number}[] = [];
    const quarantinedTests: QuarantinedTestPayload[] = [];
    const postAuthTrace = bootstrapSucceeded ? trace.slice(bootstrapEndStep) : trace;
    const minimizedJourney = minimizeTrace(postAuthTrace);

    const compileJourneyCandidate = (candidateTrace: ExploreStepRecord[]) => compileReplayYaml({
      pkg,
      name: `Explored ${input.strategy} journey (${deviceProfile}, seed ${input.seed})`,
      trace: candidateTrace,
      clearState: bootstrapSucceeded ? false : input.clearState,
      permissions: bootstrapSucceeded ? undefined : effectivePermissions,
      links: target.deepLinks,
      stableOnly: true,
    });

    let journeyTraceForExport = minimizedJourney;
    let journeyYaml = compileJourneyCandidate(minimizedJourney);
    if (!journeyYaml?.valid && postAuthTrace.length > 1) {
      // If step 0 tapped a dynamic feed item, look for a later return to the initial post-auth route with stable chrome steps.
      const startRoute = postAuthTrace[0]?.fromRoute;
      for (let i = 1; i < postAuthTrace.length; i++) {
        if (postAuthTrace[i].fromRoute !== startRoute) continue;
        const sub = minimizeTrace(postAuthTrace.slice(i));
        const cand = compileJourneyCandidate(sub);
        if (cand?.valid) {
          journeyTraceForExport = sub;
          journeyYaml = cand;
          break;
        }
      }
    }

    if (journeyYaml?.valid) {
      capturedEvidence.push(await logEvidence(dir, 'replay-journey.yaml', journeyYaml.yaml));
      exportedReplays.push({name: 'replay-journey.yaml', kind: 'journey', format: 'maestro-yaml', steps: journeyYaml.stepsCount, valid: true, requiresAuth: bootstrapSucceeded, originalSteps: postAuthTrace.length});
      const qYaml = quarantinedTestPayloadSchema.safeParse({
        testKey: `journey-${input.strategy}-${deviceProfile}-${input.seed}`,
        name: `Explored ${input.strategy} journey (${deviceProfile})`,
        kind: 'journey',
        format: 'maestro-yaml',
        deviceProfile,
        requiresAuth: bootstrapSucceeded,
        stepsCount: journeyYaml.stepsCount,
        originalSteps: postAuthTrace.length,
        content: journeyYaml.yaml,
      });
      if (qYaml.success) quarantinedTests.push(qYaml.data);
    }

    if (input.exportDartTest) {
      const dartExport = compileFlutterIntegrationTest({
        pkg,
        name: `Explored ${input.strategy} journey (${deviceProfile}, seed ${input.seed})`,
        trace: journeyTraceForExport,
        clearState: bootstrapSucceeded ? false : input.clearState,
        deviceProfile,
        requiresAuth: bootstrapSucceeded,
        stableOnly: true,
      });
      if (dartExport?.valid) {
        capturedEvidence.push(await logEvidence(dir, 'replay_journey_test.dart', dartExport.dart));
        exportedReplays.push({name: 'replay_journey_test.dart', kind: 'integration-test', format: 'flutter-dart', steps: dartExport.stepsCount, valid: true, requiresAuth: bootstrapSucceeded, originalSteps: postAuthTrace.length});
        const qDart = quarantinedTestPayloadSchema.safeParse({
          testKey: `dart-journey-${input.strategy}-${deviceProfile}-${input.seed}`,
          name: `Flutter integration_test ${input.strategy} journey (${deviceProfile})`,
          kind: 'integration-test',
          format: 'flutter-dart',
          deviceProfile,
          requiresAuth: bootstrapSucceeded,
          stepsCount: dartExport.stepsCount,
          originalSteps: postAuthTrace.length,
          content: dartExport.dart,
        });
        if (qDart.success) quarantinedTests.push(qDart.data);
      }
    }

    // For UI step defects, run bounded trace shrinking and export minimized repro YAML(s).
    const defectTraceIndices = trace
      .map((rec, idx) => ({rec, idx}))
      .filter(x => x.rec.defects && x.rec.defects.length > 0)
      .slice(0, 3);
    for (const {rec, idx} of defectTraceIndices) {
      const defectName = rec.defects![0];
      const isPostAuthDefect = bootstrapSucceeded && idx >= bootstrapEndStep;
      const baseSlice = isPostAuthDefect ? trace.slice(bootstrapEndStep, idx + 1) : trace.slice(0, idx + 1);
      const prefix = minimizeTrace(baseSlice);
      let finalSteps = prefix;
      let shrinkTrials = 0;
      if (input.shrinkOnFailure && prefix.length > 2) {
        // State-connectivity-preserving shrink: preserve exact start/handoff states so in-route form/tab setup steps aren't dropped.
        const startState = prefix[0].fromState;
        const targetState = rec.fromState;
        const targetAction = JSON.stringify(rec.action);
        const shrunk = await shrinkFailingSteps(prefix, candidate => {
          if (!candidate.length || candidate[0].fromState !== startState) return false;
          for (let i = 0; i < candidate.length - 1; i++) {
            if (candidate[i].toState !== candidate[i + 1].fromState) return false;
          }
          const last = candidate[candidate.length - 1];
          return last.fromState === targetState && JSON.stringify(last.action) === targetAction;
        }, {maxTrials: 24, seed: input.seed});
        finalSteps = shrunk.minimized;
        shrinkTrials = shrunk.trials;
      }
      const reproName = `repro-${slug(defectName)}-${idx + 1}.yaml`;
      const reproYaml = compileReplayYaml({
        pkg,
        name: `Shrunk repro: ${defectName} on ${rec.fromRoute}`,
        trace: finalSteps,
        clearState: isPostAuthDefect ? false : input.clearState,
        permissions: isPostAuthDefect ? undefined : effectivePermissions,
        links: target.deepLinks,
      });
      if (reproYaml?.valid) {
        capturedEvidence.push(await logEvidence(dir, reproName, reproYaml.yaml));
        exportedReplays.push({name: reproName, kind: 'defect-repro', format: 'maestro-yaml', steps: reproYaml.stepsCount, valid: true, requiresAuth: isPostAuthDefect, originalSteps: baseSlice.length, shrinkTrials});
        const qRepro = quarantinedTestPayloadSchema.safeParse({
          testKey: `repro-${slug(defectName)}-${slug(rec.fromRoute)}-${deviceProfile}`,
          name: `Shrunk repro: ${defectName} on ${rec.fromRoute}`,
          kind: 'defect-repro',
          format: 'maestro-yaml',
          deviceProfile,
          requiresAuth: isPostAuthDefect,
          stepsCount: reproYaml.stepsCount,
          originalSteps: baseSlice.length,
          shrinkTrials,
          content: reproYaml.yaml,
        });
        if (qRepro.success) quarantinedTests.push(qRepro.data);
      }
    }

    // Build structured accessibility-audit.json report across all observed/swept routes,
    // including deduplicated `uniqueTotals` so persistent shared chrome (e.g. bottom nav bar)
    // is never double-counted across every screen.
    const accessibilityRoutes = [...accessibilityByRoute.values()]
      .sort((a, b) => a.route.localeCompare(b.route))
      .map(b => ({
        route: b.route,
        smallTouchTargets: [...b.smallTouchTargets.values()],
        unlabeledButtons: [...b.unlabeledButtons.values()],
        doubledLabels: [...b.doubledLabels.values()],
      }));
    const uniqueSmallKeys = new Set<string>();
    const uniqueUnlabeledKeys = new Set<string>();
    const uniqueDoubledKeys = new Set<string>();
    for (const r of accessibilityRoutes) {
      for (const s of r.smallTouchTargets) {
        uniqueSmallKeys.add(`${s.label.toLowerCase()}|${Math.round(s.center[0] / 24)}|${Math.round(s.center[1] / 24)}`);
      }
      for (const u of r.unlabeledButtons) {
        uniqueUnlabeledKeys.add(`${u.kind}|${Math.round(u.center[0] / 24)}|${Math.round(u.center[1] / 24)}`);
      }
      for (const d of r.doubledLabels) {
        uniqueDoubledKeys.add(`${d.repeatedToken.toLowerCase()}|${Math.round(d.center[0] / 24)}|${Math.round(d.center[1] / 24)}`);
      }
    }
    const accessibilityAudit = {
      deviceProfile,
      routesAudited: accessibilityRoutes.length,
      uniqueTotals: {
        smallTouchTargets: uniqueSmallKeys.size,
        unlabeledButtons: uniqueUnlabeledKeys.size,
        doubledLabels: uniqueDoubledKeys.size,
      },
      perRouteOccurrences: {
        smallTouchTargets: accessibilityRoutes.reduce((s, r) => s + r.smallTouchTargets.length, 0),
        unlabeledButtons: accessibilityRoutes.reduce((s, r) => s + r.unlabeledButtons.length, 0),
        doubledLabels: accessibilityRoutes.reduce((s, r) => s + r.doubledLabels.length, 0),
      },
      totals: {
        smallTouchTargets: uniqueSmallKeys.size,
        unlabeledButtons: uniqueUnlabeledKeys.size,
        doubledLabels: uniqueDoubledKeys.size,
      },
      routes: accessibilityRoutes,
    };
    capturedEvidence.push(await logEvidence(dir, 'accessibility-audit.json', JSON.stringify(accessibilityAudit, null, 2)));

    // Build unified catalogCoverage (CatalogCoverageItem[]) for coordinator persistence & route-catalog-audit.json.
    const catalogCoverage: CatalogCoverageItem[] = [];
    const catalogRouteKeys = new Set<string>();
    const addCatalogItem = (item: CatalogCoverageItem) => {
      const parsed = catalogCoverageItemSchema.safeParse(item);
      if (parsed.success) catalogCoverage.push(parsed.data);
    };

    if (catalogSweepEntries.length > 0) {
      const counts = {clean: 0, error: 0, redirected: 0, 'requires-extra': 0};
      for (const e of catalogSweepEntries) {
        counts[e.status]++;
        catalogRouteKeys.add(e.pattern);
        addCatalogItem({
          catalogKind: 'flutter-route',
          itemKey: e.pattern,
          status: e.status,
          source: e.source,
          durationMs: e.durationMs,
          detail: {
            concretePath: e.concretePath,
            landedRoute: e.landedRoute,
            newFlutterErrors: e.newFlutterErrors,
            errorSamples: e.errorSamples,
            reason: e.reason,
          },
        });
      }
      const catalogAuditReport = {
        deviceProfile,
        registeredRoutesCount: liveRegisteredRoutesCount ?? catalogSweepEntries.length,
        sweptCount: catalogSweepEntries.length,
        counts,
        routes: catalogSweepEntries,
      };
      capturedEvidence.push(await logEvidence(dir, 'route-catalog-audit.json', JSON.stringify(catalogAuditReport, null, 2)));
    }

    // Deduplicate observed concrete/normalized routes against canonical catalog patterns so
    // `/product/:id` and `/product/:productId` never inflate route counts past catalog size.
    const canonicalPatterns = catalogSweepEntries.map(e => e.pattern);
    const nonCoveredSweepPatterns = new Set(
      catalogSweepEntries
        .filter(e => e.status === 'error' || e.status === 'requires-extra')
        .map(e => e.pattern),
    );
    const coveredSweepRoutes = catalogSweepEntries
      .filter(e => e.status === 'clean' || e.status === 'redirected')
      .map(e => e.pattern);
    const extraGraphRoutes = [...graph.routes].filter(r => !canonicalPatterns.some(p => routePatternMatches(p, r)));
    const attemptedRoutes = [...new Set([...canonicalPatterns, ...extraGraphRoutes])].sort();
    const coveredRoutes = [
      ...new Set([
        ...coveredSweepRoutes,
        ...extraGraphRoutes.filter(r => !attributedExceptions.some(ex => routePatternMatches(r, ex.route))),
      ]),
    ].sort();
    const routes = attemptedRoutes;
    for (const r of extraGraphRoutes) {
      if (catalogRouteKeys.has(r)) continue;
      const routeErrors = attributedExceptions.filter(ex => routePatternMatches(r, ex.route));
      addCatalogItem({
        catalogKind: 'flutter-route',
        itemKey: r,
        status: routeErrors.length ? 'error' : 'clean',
        source: 'mobile-explore',
        ...(routeErrors.length ? {detail: {errors: routeErrors.map(e => e.rootCause).slice(0, 4)}} : {}),
      });
    }
    for (const op of traffic.uniqueApiOps) {
      const has5xx = traffic.serverErrors.some(e => e.matchedOp === op);
      const has4xx = traffic.clientErrors.some(e => e.matchedOp === op);
      addCatalogItem({
        catalogKind: 'api-op',
        itemKey: op,
        status: has5xx ? '5xx' : has4xx ? '4xx' : '2xx',
        source: 'mobile-explore',
      });
    }

    const durationSeconds = Number(((Date.now() - runStartMs) / 1000).toFixed(2));
    const actionsExecuted = trace.length - exploreStartStep;
    const actionsPerMinute = durationSeconds > 0 ? Number(((actionsExecuted / durationSeconds) * 60).toFixed(2)) : 0;
    const memEndMiB = sampleMem();
    const cards = decisionCards.list();
    // Hermes post-run reflection (0 LLM tokens): distill verified quirks and optionally merge into target MEMORY.md.
    const reflection = distillExplorationLessons({
      trace,
      attributedExceptions: attributedExceptions.map(e => ({route: e.route, rootCause: e.rootCause, count: e.count})),
      catalogSweepErrors: catalogSweepEntries.filter(e => e.status === 'error').map(e => ({route: e.pattern, error: e.errorSamples?.[0] ?? e.reason})),
      pollingStorms: traffic.pollingStorms.map(p => ({op: p.matchedOp || `${p.method} ${p.path}`, count: p.count})),
      retryStorms: traffic.retryStorms.map(r => ({op: `${r.method} ${r.path}`, count: r.count})),
      decisionCards: cards.map(c => ({title: c.title, screen: {route: c.screen.route}})),
      a11yHotspots: accessibilityRoutes.map(r => ({route: r.route, smallTargets: r.smallTouchTargets.length, unlabeled: r.unlabeledButtons.length})),
    });
    const memoryPersist = input.updateMemory
      ? persistTargetMemoryReflection(cfg.memoryFile, reflection.lessons, {runLabel: `${input.strategy}/${input.persona} ${job.id.slice(0, 8)}`})
      : {persisted: false, addedCount: 0, totalLearned: 0, reason: 'update-memory-disabled'};
    const routeCatalogCount = liveRegisteredRoutesCount ?? cfg.routeCatalogCount ?? null;
    const routeCoveragePct = routeCatalogCount ? Number((Math.min(1, coveredRoutes.length / routeCatalogCount) * 100).toFixed(2)) : null;
    const apiCoveragePct = traffic.totalKnownApiOps ? Number(((traffic.uniqueApiOps.length / traffic.totalKnownApiOps) * 100).toFixed(2)) : null;

    // Report only cleanly/redirected covered routes to coordinator screen_coverage (never mark crashed/requires-extra routes clean).
    const coverage = coveredRoutes
      .filter(route => !nonCoveredSweepPatterns.has(route))
      .map(route => ({
        surface: 'android',
        location: route,
        deviceProfile,
        contentHash: [...graph.states.values()].find(n => routePatternMatches(route, n.route))?.stateId.split('#')[1]
          ?? (catalogRouteKeys.has(route) ? 'catalog-sweep' : null),
      }));

    // M7: false passes are measured (passed exploration assertion contradicted by a failed independent oracle), never a literal 0.
    const m7FalsePasses = computeFalsePasses(stepAssertions, oracleFindingsToAssertions(oracleResult.findings, deviceProfile),
      oracleResult.outcomes.filter(o => o.status === 'passed' || o.status === 'failed').length);
    const summaryReport = {
      strategy: input.strategy,
      persona: input.persona,
      seed: input.seed,
      deviceProfile: resolvedProfile,
      screen,
      durationSeconds,
      unauthPrePassExecuted,
      bootstrapStepsExecuted,
      bootstrapSucceeded,
      actionsExecuted,
      totalTraceSteps: trace.length,
      actionsPerMinute,
      uniqueAbstractStates: graph.states.size,
      uniqueRoutes: coveredRoutes.length,
      coveredRoutesCount: coveredRoutes.length,
      attemptedRoutesCount: attemptedRoutes.length,
      routeCatalogCount,
      routeCoveragePct,
      routes: coveredRoutes,
      attemptedRoutes,
      catalogSweep: catalogSweepEntries.length
        ? {
          registeredRoutesCount: liveRegisteredRoutesCount ?? catalogSweepEntries.length,
          sweptCount: catalogSweepEntries.length,
          clean: catalogSweepEntries.filter(e => e.status === 'clean').length,
          error: catalogSweepEntries.filter(e => e.status === 'error').length,
          redirected: catalogSweepEntries.filter(e => e.status === 'redirected').length,
          requiresExtra: catalogSweepEntries.filter(e => e.status === 'requires-extra').length,
        }
        : undefined,
      correlatedApi: {
        appRunId: traffic.runId,
        // The app sends the flutter-build job's compiled TA_RUN_ID: build-scoped (this job's window), not step-scoped.
        matchedBy: 'build',
        observedRequests: traffic.observedRequests,
        uniqueApiOpsCount: traffic.uniqueApiOps.length,
        totalKnownApiOps: traffic.totalKnownApiOps,
        apiCoveragePct,
        uniqueApiOps: traffic.uniqueApiOps,
        serverErrorsCount: traffic.serverErrors.length,
        retryStorms: traffic.retryStorms,
        pollingStorms: traffic.pollingStorms,
        slowEndpoints: traffic.slowEndpoints,
        duplicateBursts: traffic.duplicateBursts,
        backendLogs: traffic.backendLogs,
      },
      observation: {
        bridgeSnapshots,
        platformFallbacks,
        foregroundRecoveries,
        appCrashes,
        smallTouchTargetsSeen,
        unlabeledInteractiveMax,
        doubledLabelsSeen,
        occludedByImeSkipped,
        accessibilityTotals: accessibilityAudit.totals,
      },
      flutterErrors,
      attributedExceptions,
      exceptionSamples,
      egressBlocks,
      blockedFontFetches,
      timing,
      timingSource,
      diagnosticsComplete,
      oracles: oracleResult.outcomes,
      missions: missionOutcomes,
      entryRecipes: missionEntryRecipes,
      adaptability: adaptabilitySummary,
      ...(faultUxReport ? {faultUx: faultUxReport} : {}),
      uiHealth: uiHealthAudit,
      silentApiFailures,
      temporalInvariants,
      capturedScreens,
      confirmedDefectsCount: allAssertions.length,
      falsePasses: m7FalsePasses,
      decisionCardsCount: cards.length,
      decisionCards: cards,
      exportedReplays,
      quarantinedTestsCount: quarantinedTests.length,
      hostMemoryMiB: {start: memStartMiB, min: memMinMiB, end: memEndMiB},
      memoryReflection: {lessonsCount: reflection.lessons.length, ...memoryPersist},
      m7: m7.details(aiPlanner?.stats.promptChars),
      displayOverrides: m7Display,
      modelStats: aiPlanner?.stats ?? {requestedModel: 'none', servedModels: [], calls: 0, succeeded: 0, failed: 0, fallbackChoices: 0, tokens: 0, totalLatencyMs: 0, estimatedUsd: 0, errors: []},
      fastCheck: fastCheckSummary ? {seed: fastCheckSummary.seed, commandsExecuted: fastCheckSummary.commandsExecuted} : undefined,
      graph: graph.summary(),
    };

    capturedEvidence.push(
      await logEvidence(dir, 'mobile-explore.json', JSON.stringify(summaryReport, null, 2)),
      await logEvidence(dir, 'explore-trace.json', JSON.stringify(trace, null, 2)),
      await logEvidence(dir, 'decision-cards.json', JSON.stringify(cards, null, 2)),
      await logEvidence(dir, 'memory-reflection.md', reflection.markdown),
      await logEvidence(dir, 'context-budget.json', JSON.stringify({engine: 'mobile-explore', ...m7.details(aiPlanner?.stats.promptChars), modelPromptChars: aiPlanner?.stats.promptChars ?? []}, null, 2)),
      await logEvidence(dir, 'system-one-decisions.json', JSON.stringify({summary: m7.s1.summary(), records: m7.s1.records}, null, 2)),
      ...(m7.decisionPoints.length ? [await logEvidence(dir, 'ai-decision-points.jsonl', m7.decisionPointsJsonl())] : []),
      await logEvidence(dir, 'ui-health-audit.json', JSON.stringify({...uiHealthAudit, silentApiFailures}, null, 2)),
      await logEvidence(dir, 'temporal-invariants.json', JSON.stringify(temporalInvariants, null, 2)),
    );
    if (traffic.sampleLines.length) {
      capturedEvidence.push(await logEvidence(dir, 'mobile-correlated-api.log', traffic.sampleLines.join('\n')));
    }

    const failed = allAssertions.some(a => a.status === 'failed');
    // Unreadable backend logs mean the backend oracles were not evaluated: never a pass, never a product defect.
    const backendLogsRead = traffic.backendLogs.status !== 'unavailable';
    // X0.2: a configured sign-in that failed, with no API traffic at all, is `blocked`, never `passed`.
    const runStatus = exploreRunStatus({failed, diagnosticsComplete, backendLogsRead,
      signInAttempted: Boolean(input.authenticate && cfg.authSteps.length), signInSucceeded: bootstrapSucceeded, observedRequests: traffic.observedRequests});
    return {
      status: runStatus.status,
      summary: failed
        ? `Mobile exploration (${input.strategy}) found ${allAssertions.length} confirmed defect(s) across ${routes.length} routes and ${graph.states.size} abstract states`
        : runStatus.reason && diagnosticsComplete && backendLogsRead
          ? `Mobile exploration (${input.strategy}) blocked: ${runStatus.reason}`
          : !diagnosticsComplete
          ? 'Mobile exploration diagnostics are incomplete'
          : backendLogsRead
            ? `Mobile exploration (${input.strategy}) completed: ${routes.length} routes, ${graph.states.size} abstract states, ${traffic.uniqueApiOps.length} API ops, ${cards.length} decision card(s)`
            : 'Mobile exploration diagnostics are incomplete: correlated backend logs unavailable (' +
              (traffic.backendLogs.failures ?? []).slice(0, 3).map(f => `${f.container}: ${f.reason}`).join(', ') + ')',
      evidence: [...capturedEvidence, ...shots],
      assertions: allAssertions,
      coverage,
      details: {
        strategy: input.strategy,
        persona: input.persona,
        seed: input.seed,
        observe: {mode: input.observeMode, transport: broker.transport, ...summarizeLatencies(observeStats.samples), rpcCalls: observeStats.rpc,
          batchedSnapshots: observeStats.batched, broker: {...broker.stats}},
        deviceProfile,
        durationSeconds,
        unauthPrePassExecuted,
        actionsExecuted,
        actionsPerMinute,
        uniqueAbstractStates: graph.states.size,
        uniqueRoutes: routes.length,
        routeCatalogCount,
        routeCoveragePct,
        routes,
        catalogSweep: summaryReport.catalogSweep,
        uniqueApiOpsCount: traffic.uniqueApiOps.length,
        totalKnownApiOps: traffic.totalKnownApiOps,
        apiCoveragePct,
        correlatedApi: summaryReport.correlatedApi,
        accessibilityTotals: accessibilityAudit.totals,
        uiHealthTotals: uiHealthAudit.totals,
        silentApiFailures,
        temporalInvariants: {
          checkedProperties: temporalInvariants.checkedProperties,
          passedProperties: temporalInvariants.passedProperties,
          failedProperties: temporalInvariants.failedProperties,
          violations: temporalInvariants.violations.slice(0, 20),
        },
        capturedScreens,
        missions: missionOutcomes,
        entryRecipes: missionEntryRecipes,
        adaptability: adaptabilitySummary,
        ...(faultUxReport ? {faultUx: faultUxReport} : {}),
        confirmedDefectsCount: allAssertions.length,
        falsePasses: m7FalsePasses,
        decisionCardsCount: cards.length,
        decisionCards: cards,
        exportedReplays,
        quarantinedTests,
        catalogCoverage,
        hostMemoryMiB: summaryReport.hostMemoryMiB,
        memoryReflection: summaryReport.memoryReflection,
        m7: summaryReport.m7,
        displayOverrides: summaryReport.displayOverrides,
        modelStats: summaryReport.modelStats,
        oracles: oracleResult.outcomes,
      },
    };
  }
}
