/**
 * Mobile explorer Android setup (moved verbatim from `explore.ts`, W10 X0.4): verified APK and loopback identity,
 * device, reverse port, M7 display matrix, install, device profile, accounts, clean state and permissions, launch and
 * bridge, then the core loop (`explore-core.ts`), the passes (`explore-passes.ts`) and the report (`explore-report.ts`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import {frontierExploreOptions} from '../../../../contracts/src/campaigns.ts';
import {checkBuildIdentity, fixtureHttpLaneDecision, isTestAccountRef, mobileExploreInputSchema, peerDenyPattern, STAGING_EXPLORE_STRATEGIES, testAccountUsername, stagingClearStateRefusal, stagingLaneDecision, type ExplorerProfile, type FlutterExplorerConfig, type MobileExploreInput} from '../../../../contracts/src/index.ts';
import {DeviceBroker} from '../../android/broker.ts';
import {resolveDeviceProfile, type ResolvedDeviceProfile} from '../../android/device-profile.ts';
import {jobPackage} from '../../android/policy.ts';
import {availableMemoryBytes} from '../../platform/memory.ts';
import {evidenceDir, hashFile, logEvidence, state, under} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import type {SessionSecretSet} from '../../shared/session-secrets.ts';
import {apkPackage} from '../install.ts';
import type {EngineContext} from '../types.ts';
import {flutterEngineAbis} from './build-artifact.ts';
import type {ExploreCreds} from './explore-ai.ts';
import {createExploreSession, runExploreLoop, type ExploreLoopResult, type ExploreSession} from './explore-core.ts';
import {resolveExplorerProfile, resolvePlugins} from './explore-driver.ts';
import {AndroidExploreDriver} from './explore-driver-android.ts';
import {buildW10Plugins, type W10PluginSet} from './explore-w10.ts';
import {resolveRealismConfig} from './explore-realism.ts';
import {BridgeLifecycle, lifecycleTransportFor} from './bridge-lifecycle.ts';
import type {ScreenSize} from './explore-graph.ts';
import {m7ApplyDisplay, m7RestoreDisplay, type M7Display} from './explore-m7.ts';
import {loadLiveApiCatalog} from './explore-oracles.ts';
import {runExplorePasses} from './explore-passes.ts';
import {buildExploreReport} from './explore-report.ts';
import {flutterTarget} from './matrix.ts';

/** Everything the passes and the report read from the Android setup and the core loop. */
export type ExploreRunContext = {
  job: any;
  ctx: EngineContext;
  signal: AbortSignal | undefined;
  target: ReturnType<typeof flutterTarget>;
  pkg: string;
  dir: string;
  input: MobileExploreInput;
  cfg: FlutterExplorerConfig;
  maxSteps: number;
  maxMinutes: number;
  goals: string[];
  denyRegex: RegExp;
  isEmulator: boolean;
  broker: DeviceBroker;
  driver: AndroidExploreDriver;
  profile: ExplorerProfile;
  capturedEvidence: Awaited<ReturnType<typeof logEvidence>>[];
  m7Display: M7Display;
  runStartedAt: Date;
  runStartMs: number;
  deadline: number;
  resolvedProfile: ResolvedDeviceProfile;
  deviceProfile: string;
  screen: ScreenSize;
  liveOps: Awaited<ReturnType<typeof loadLiveApiCatalog>>['ops'];
  apiTarget: Awaited<ReturnType<typeof loadLiveApiCatalog>>['apiTarget'];
  creds: ExploreCreds;
  effectivePermissions: Record<string, 'allow' | 'deny'>;
  deviceSince: number;
  uptime: {stdout: string};
  sinceIso: string;
  s: ExploreSession;
  loop: ExploreLoopResult;
};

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
  // W11 self-care: a build that is not in this worker's spool at all is named `build-missing` (the night runner may
  // retry it once); a build that is there but does not match stays an unnamed identity refusal.
  if (!apk) throw Object.assign(Error('Local build identity or package does not match the job (no APK with the job\'s sha256 in the spool of build ' + buildJobId + ')'), {buildMissing: true});
  if (await apkPackage(apk, signal) !== pkg) throw Error('Local build identity or package does not match the job');
  const identity = JSON.parse(fs.readFileSync(under(buildRoot, path.join(path.dirname(apk), 'build-identity.json')), 'utf8'));
  const url = new URL(job.environment.config.origin);
  // W11 (D-36): the staging lane checks the staging identity (sha256, package, public origin; no certificate pin, real
  // TLS to the server). It never probes a loopback certificate.
  if (job.environment?.kind === 'staging') {
    const staged = checkBuildIdentity(identity, {buildSha256, packageName: pkg, origin: url.origin, fixtureLane: false, environmentKind: 'staging'});
    if (!staged.ok) throw Error(staged.reason);
    return {apk, url, identity};
  }
  // W10: the fixture's loopback-HTTP lane (local environment, every flavor internal.testingagent.pilot, APK sha256
  // still pinned); every other project keeps the loopback-HTTPS certificate pin unchanged.
  const fixture = fixtureHttpLaneDecision({environmentKind: job.environment?.kind, origin: job.environment?.config?.origin, flavorPackages, packageName: pkg});
  const check = checkBuildIdentity(identity, {buildSha256, packageName: pkg, origin: url.origin, fixtureLane: fixture.allowed, environmentKind: job.environment?.kind,
    liveCertificateSha256: fixture.allowed ? undefined : await loopbackCertificate(url)});
  if (!check.ok) throw Error(fixture.allowed ? check.reason : 'Local APK identity or HTTPS certificate changed');
  return {apk, url, identity};
}

/**
 * W11 (D-36): the staging device lane's engine-side refusals for `mobile-explore`, in addition to `decide()`: the lane
 * itself (kind, engine, public HTTPS origin, allowlisted flavor package), clearState exactly false, no Toxiproxy fault
 * pass (that is a loopback-only tool), the `rule` strategy only (the `ai` and `fast-check` arms type free text) and a
 * test-account ref for the sign-in role. Undefined = allowed.
 */
export function stagingExploreRefusal(job: any, input: Pick<MobileExploreInput, 'clearState' | 'faultProfile'> & {strategy?: string; unauthPrePassSteps?: number; peer?: MobileExploreInput['peer']}, target: {flavors: Record<string, {packageName: string} | undefined>}, pkg: string, authRole: string): string | undefined {
  const lane = stagingLaneDecision({environmentKind: job.environment?.kind, engine: job.engine ?? 'mobile-explore', origin: job.environment?.config?.origin,
    flavorPackages: Object.values(target.flavors).map(f => f!.packageName), packageName: pkg});
  if (!lane.allowed) return lane.reason;
  const clear = stagingClearStateRefusal(job.environment?.kind, input.clearState);
  if (clear) return clear;
  if (input.faultProfile && input.faultProfile !== 'none') return 'The fault-injection UX pass does not run on the staging lane (faultProfile must be none)';
  if ((input.unauthPrePassSteps ?? 0) > 0)
    return 'The pre-sign-in pass does not run on the staging lane (unauthPrePassSteps must be 0: it walks sign-up and phone/OTP screens)';
  if (!STAGING_EXPLORE_STRATEGIES.includes(input.strategy ?? 'rule'))
    return `Strategy ${input.strategy} does not run on the staging lane yet (only ${STAGING_EXPLORE_STRATEGIES.join(', ')}: no free text, no model-chosen input)`;
  if (!isTestAccountRef(job.environment?.config?.accounts?.[authRole])) return `Role ${authRole} is not a test account of this staging environment`;
  // D-42 item 7: the peer of a two-user run is another test account of this environment, under its test username.
  if (input.peer) {
    if (input.peer.role === authRole) return 'The peer of a two-user run must be a different test account than the signed-in one';
    if (!isTestAccountRef(job.environment?.config?.accounts?.[input.peer.role])) return `Peer role ${input.peer.role} is not a test account of this staging environment`;
    if (input.peer.username !== testAccountUsername(input.peer.role)) return `Peer username does not match the test username of role ${input.peer.role}`;
  }
  return undefined;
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
    returnByRecipe: false,
  };
}
export async function mobileExploreRun(job: any, signal: AbortSignal | undefined, ctx: EngineContext, sessionSecrets?: SessionSecretSet) {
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
  // D-42 item 7: a two-user run hands the bare contact words (call, send, message, chat) to the driver's peer gate,
  // which allows them only towards the peer test account; every other denied word stays denied.
  const denyRegex = new RegExp(input.peer ? peerDenyPattern(cfg.denyActionPattern) : cfg.denyActionPattern, 'i');
  const isEmulator = Boolean(job.device_id?.startsWith('emulator-'));

  // W11 (D-36): the staging device lane's own refusals, before any device command (decide() already ran unchanged).
  const staging = job.environment?.kind === 'staging';
  if (staging) {
    const refusal = stagingExploreRefusal(job, input, target, pkg, authRole);
    if (refusal) return {status: 'blocked' as const, summary: refusal, evidence: []};
  }
  if (input.clearState && !job.environment?.safety?.allowClearState) {
    return {status: 'blocked' as const, summary: 'clearState is disabled by environment policy', evidence: []};
  }

  let verified: Awaited<ReturnType<typeof resolveVerifiedApk>>;
  try {
    verified = await resolveVerifiedApk(job, target, pkg, input.buildJobId, input.buildSha256, signal);
  } catch (e: any) {
    return {status: 'blocked' as const, summary: String(e?.message ?? e), evidence: [], ...(e?.buildMissing ? {details: {reason: 'build-missing'}} : {})};
  }

  const broker = new DeviceBroker(job.device_id, pkg, ctx.guard, signal, input.adbTransport ? {transport: input.adbTransport} : {});
  // X0.3: every device command goes through the Android ExploreDriver (DeviceBroker + FlutterBridge).
  const driver = new AndroidExploreDriver(broker, {pkg, observeMode: input.observeMode, isEmulator, denyRegex, deepLinks: target.deepLinks, signal,
    // Staging: the driver itself refuses `pm clear`, and a build without the TestingAgent bridge stops being probed.
    ...(staging ? {allowClearState: false, latchMissingBridge: true, stagingInputRules: true} : {}),
    ...(input.peer ? {peer: {role: input.peer.role, username: input.peer.username, self: testAccountUsername(authRole), tag: input.promptRun?.id.slice(0, 8)}} : {})});
  // X0.1: `m9-baseline` (default) keeps the frozen behaviour; `w10` enables the registered plug-ins.
  const profile = resolveExplorerProfile(input, cfg);
  await driver.ready();

  const port = Number(verified.url.port || 443);
  const portSpec = 'tcp:' + port;
  // Staging: the app reaches the real server over the device's own network; no `adb reverse` is added or removed.
  let existingReverse: string[] | undefined;
  if (!staging) {
    const mappings = await driver.reverseList();
    if (mappings.code) throw Error('Could not inspect Android reverse mappings');
    existingReverse = mappings.stdout.trim().split('\n').map(l => l.trim().split(/\s+/)).find(p => p.at(-2) === portSpec);
    if (existingReverse && existingReverse.at(-1) !== portSpec) throw Error('Android loopback port is already mapped');
    if (!existingReverse && (await driver.reverseAdd(portSpec)).code) {
      throw Error('Could not forward the local target HTTPS port');
    }
  }

  const capturedEvidence: Awaited<ReturnType<typeof logEvidence>>[] = [];
  const memStartMiB = Math.round(availableMemoryBytes() / 1024 / 1024);

  // M7: persona × AVD-only display matrix (hard-blocked on physical phones by DeviceBroker; the persona still runs).
  let m7Display = await m7ApplyDisplay(broker, job.id, job.input, input.persona);

  try {
    const result = await executeExploration();
    // M7: restore display overrides before reporting, so the run record carries the restore readback.
    m7Display = await m7RestoreDisplay(broker, m7Display);
    if (result.details) (result.details as any).displayOverrides = m7Display;
    if (result.status !== 'passed' && await driver.gone()) {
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
    await driver.close({removeForward: mayCleanUp});
    // W11: on the staging lane the app does not stay open after the job. Left in the foreground on a video feed it kept
    // calling the real server (first night: 140 API calls in a minute with no job running). `am force-stop` keeps the
    // app's data and its sign-in; nothing is cleared.
    // A cancelled job's own broker refuses every command (aborted signal), so the stop uses a broker without the job's
    // signal and lease; the allowlist check is the same (only `am force-stop` of the job's own package passes it).
    if (staging && broker.pkg) {
      await new DeviceBroker(broker.serial, broker.pkg, undefined, undefined, input.adbTransport ? {transport: input.adbTransport} : {})
        .adb(['shell', 'am', 'force-stop', broker.pkg]).catch(() => undefined);
    }
    if (mayCleanUp && !staging && !existingReverse) await driver.reverseRemove(portSpec).catch(() => undefined);
  }

  async function executeExploration() {
    const runStartedAt = new Date();
    const runStartMs = Date.now();
    const deadline = runStartMs + maxMinutes * 60_000;

    // Install verified APK (ARM64 translation flag on x86_64 emulators; plain install on physical phones).
    const engineAbis = flutterEngineAbis(verified.apk);
    const forceArm = isEmulator && engineAbis.includes('arm64-v8a') && !engineAbis.includes('x86_64');
    const install = await driver.install(verified.apk, forceArm);
    if (install.code) {
      const reason = (install.stdout + install.stderr).match(/\bINSTALL_[A-Z0-9_]+\b/)?.[0];
      throw Error('Could not install verified local APK' + (reason ? ` (${reason})` : ''));
    }

    const resolvedProfile = await resolveDeviceProfile(broker);
    // M7: display-override runs get their own incident bucket (Tier 1 `profile@scale` convention), never merging with normal runs.
    const deviceProfile = resolvedProfile.id + (m7Display.status === 'applied' ? m7Display.variant : '');
    const display = await driver.readDisplay();
    // X0.1: only the `w10` profile lets the real status bar bound tap targets; `m9-baseline` keeps the fixed 3% band.
    if (profile === 'w10' && display.statusBarPx) driver.screen = {...display.screen, statusBarPx: display.statusBarPx};
    const screen = driver.screen;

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
      if ((await driver.clearPackage()).code) throw Error('Could not clear the granted package');
    }
    const effectivePermissions = {...(cfg.permissions ?? {}), ...(input.permissions ?? {})};
    if (Object.keys(effectivePermissions).length) await driver.applyPermissions(effectivePermissions);

    const deviceSince = (await driver.deviceEpochSec({tolerant: false})) || Math.floor(Date.now() / 1000);
    const uptime = await driver.gfxFramestats();
    const sinceIso = new Date(Date.now() - 2000).toISOString();

    await driver.launchAndWait(true);

    // X0.3: the core loop runs on the plug-ins (no-op defaults in `m9-baseline`). X7: `w10` builds them with the factory.
    const w10: W10PluginSet | undefined = profile === 'w10'
      ? await buildW10Plugins({driver, job, target, seed: input.seed, packageName: pkg, buildId: input.buildSha256})
      : undefined;
    const plugins = resolvePlugins(profile, driver, w10?.plugins ?? {});
    // X6.4: realism cases in the loop (only when `explorer.realism` opts in on a non-baseline profile). The device
    // context is fail-closed: anything not named `emulator-*` is a physical phone (no Home/app-switch, OD-12), the lane
    // is the environment kind (the catalogue gate refuses non-synthetic lanes), backgrounding uses the bridge's in-app
    // lifecycle signal, and no OS controls or lane-side network shaper are handed in (class C and D cases are skipped).
    let realism: Parameters<typeof createExploreSession>[0]['realism'];
    if (resolveRealismConfig(profile, cfg.realism, input.seed)) {
      const bridge = await driver.ensureBridge(10_000).catch(() => undefined);
      const lifecycle = bridge ? new BridgeLifecycle(lifecycleTransportFor(bridge)) : undefined;
      realism = {
        device: {physical: !isEmulator, platform: 'android', lane: String(job.environment?.kind ?? 'unknown')},
        ...(lifecycle?.available ? {lifecycle: lifecycle.driverHook()} : {}),
        env: bridge ? {display: {setDisplay: async (o) => Boolean(await bridge.setDisplayOverrides(o))}} : {},
      };
    }
    const s = createExploreSession({
      job, input, cfg, ctx, signal, profile, plugins, dir, deviceProfile, screen, runStartMs, deadline, maxSteps, maxMinutes, goals, creds,
      initialDisplayMode: m7Display.status === 'applied' ? m7Display.variant.replace(/^@/, '') : '1x-light',
      targetId: target.id,
      memStartMiB,
      ...(realism ? {realism} : {}),
      // X2.5/X5.5: a campaign slot's frontier part: start jump and region fence (nothing without `input.campaign`).
      ...frontierExploreOptions(input.campaign?.frontier),
      resetForAuth: async () => {
        if (input.clearState) {
          await driver.clearPackage().catch(() => undefined);
          if (Object.keys(effectivePermissions).length) await driver.applyPermissions(effectivePermissions, {tolerant: true});
        }
        await driver.launchAndWait(true);
      },
    });
    const loop = await runExploreLoop(s);
    const rc: ExploreRunContext = {job, ctx, signal, target, pkg, dir, input, cfg, maxSteps, maxMinutes, goals, denyRegex, isEmulator, broker, driver, profile,
      capturedEvidence, m7Display, runStartedAt, runStartMs, deadline, resolvedProfile, deviceProfile, screen, liveOps, apiTarget, creds, effectivePermissions,
      deviceSince, uptime, sinceIso, s, loop};
    const passes = await runExplorePasses(rc);
    const report = await buildExploreReport(rc, passes);
    // X7: the run records which explorer profile, ranker levels, human mode and reward it used (scorecard arms).
    const explorer = w10
      ? {...w10.info, rewardTotal: s.w10.rewardTotal, reward: s.w10.summary,
        use: {newCells: s.w10.newCells, checkFindings: s.w10.checkFindings, apiOps: s.w10.apiOps, novelShots: s.w10.novelShots, modelCalls: s.w10.modelCalls,
          l1Hops: s.w10.l1Hops, l2Overrides: s.w10.l2Overrides, l3Inputs: s.w10.l3Inputs}, realism: s.realismSummary()}
      : {profile};
    if (report.details) (report.details as Record<string, unknown>).explorer = explorer;
    if (w10) report.evidence.push(await logEvidence(dir, 'w10-explorer.json', JSON.stringify(explorer, null, 2)));
    if (staging && report.details) {
      // W11: which lane ran, and whether the build carried the TestingAgent bridge (a plain build runs on uiautomator).
      (report.details as Record<string, unknown>).stagingLane = {environmentKind: 'staging', origin: verified.url.origin, clearState: false, adbReverse: false,
        bridge: driver.bridgeMissing ? 'absent' : driver.stats.bridgeSnapshots > 0 ? 'present' : 'unused',
        skippedInputs: {total: driver.stagingSkippedTotal, taps: driver.stagingSkips.taps, typing: driver.stagingSkips.typing,
          tapSamples: driver.stagingSkips.tapSamples, typingSamples: driver.stagingSkips.typingSamples},
        ...(driver.bridgeMissing ? {note: 'This build has no TestingAgent bridge: observation used the uiautomator fallback (routes read as /unknown unless the app logs them; route sweep, in-app navigation and bridge display overrides were skipped).'} : {})};
    }
    if (input.peer && report.details) {
      // D-42 item 7: what the peer gate let through or refused (counts, bounded samples; no message text beyond the TA- line).
      (report.details as Record<string, unknown>).peerRun = {peerRole: input.peer.role, peerUsername: input.peer.username, promptRunId: input.promptRun?.id ?? null, gate: driver.peerGate};
    }
    if (loop.frontier && report.details) {
      (report.details as Record<string, unknown>).campaignFrontier = {...loop.frontier, regions: input.campaign?.frontier?.regions.length ?? 0, seeded: input.campaign?.frontier?.seeded ?? null};
    }
    return report;
  }
}
