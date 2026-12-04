// W10 X8.1 — the proof packets P0…P8 and the shared preflight. Each packet is one command, self-checking, synthetic
// lane only; it records PASS / FAIL / BLOCKED / PLAN / SKIP per check with a named reason (evidence.ts).
//
// Device work runs through `harness.ts` (the real core loop and Android driver) and is imported lazily, so a dry run
// loads no device code and touches no device, coordinator or Flutter SDK.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {PacketRun} from './evidence.ts';
import {last4, sha256File} from './evidence.ts';
import {detectCapabilities, type Capabilities} from './capabilities.ts';
import {buildFixture, startBackend, type Backend, type FixtureBuild} from './fixture.ts';
import {diagnoseSlot, envSummary, slotMetric, SLOT_ATTEMPTS, type SlotRowEnv} from './slot-env.ts';
import {
  adbDevices, availableMemory, deviceGrants, freeDiskBytes, gitDirty, gitSha, loopbackTls, portFree, repoRoot, siteMarker, toolVersions, which, workerProcesses,
} from './host.ts';
import {
  FIXTURE_ACCOUNTS, FIXTURE_CREATOR_ACCOUNT, FIXTURE_PACKAGE, FIXTURE_PORT, FIXTURE_SCENARIO_ACCOUNTS, FIXTURE_WRONG_PASSWORD, MIN_FREE_DISK_BYTES, MIN_FREE_RAM_BYTES, NEPOLIVE_PACKAGES, bridgePins,
  diagnosticLabel, diagnosticPlants, errorScreenTrigger, fixtureRoutes, hasDeviceGrant, laneRefusal, openPlants, packageRefusal, realismOnlyPlants, routeMatchesPattern, selectDevices, shaMatches,
  type AdbDevice, type DeviceGrantRow, type ErrorScreenSetupStep, type ErrorScreenTrigger, type OpenPlant,
} from './policy.ts';
import {TECHNICAL_TEXT, detectTechnicalText} from '../../packages/worker/src/engines/flutter/checks/f07-technical-text.ts';

export const PACKETS = ['preflight', 'P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9'] as const;
export type PacketName = typeof PACKETS[number];

export const PACKET_TITLES: Record<PacketName, string> = {
  preflight: 'host, commit, tools, devices, grants, lanes, floors',
  P0: 'refactor parity: m9-baseline, same seed twice, identical step traces',
  P1: 'false-signal fixes on a phone (crop, error screen, sign-in failure, argument routes, screenshot pairing)',
  P2: 'routes: w10 vs m9-baseline, 10-minute slots, 5 seeds per arm (R1-style; R2 on NepoLive)',
  P3: 'learner on/off, 5 seeds per arm, interval (I6-style)',
  P4: 'multi-device scenarios (M2/M3-style)',
  P5: 'realism catalogue gate per device, plants on/off, paired seeds (H2/H3)',
  P6: 'two-hour unattended soak across granted devices (A3)',
  P7: 'known NepoLive bugs (B3) and plain-agent comparison (I4)',
  P8: 'open M9 phone proofs: crash classifier, bridge checks with the new pin, learning on/off',
  P9: 'fixture-tier tuning: 3 tuning-loop-v3 cycles on a phone, index with its interval per cycle, owner cards (I5/H4)',
};

/** Expected wall time per packet with the defaults (mac-lab, one or two phones). */
export const PACKET_DURATION: Record<PacketName, string> = {
  preflight: '1–2 min', P0: '20–30 min (first fixture build +10 min)', P1: '25–40 min', P2: '≈ 2 h (10 slots × 10 min)', P3: '≈ 1 h 10 min (10 slots × 6 min)',
  P4: '40–60 min (4 fixture scenarios × 3 clean restores on 2 phones; 2 min dry)', P5: '≈ 5–6 h (direct cases 1–2 h; loop arms 10 plants × 5 seeds × 2 arms × 2 min + 5 clean 6-minute runs)', P6: '2 h 10 min', P7: '1 min when blocked; I4 ≈ seeds × 3 arms × slot minutes (5 × 3 × 10 min ≈ 2 h 40 min with the build)', P8: '25–35 min',
  P9: '≈ 4–5 h (≤ 48 slots × 5 min with 3 gate and 3 index seeds, plus install and sign-in; repeats are cached)',
};

export type PacketOptions = {
  dryRun: boolean;
  expectSha?: string;
  lane: string;
  devices: string[];
  grantsFile?: string;
  seeds: number;
  seedStart: number;
  slotMinutes: number;
  steps: number;
  soakMinutes: number;
  strategy: 'rule' | 'fast-check';
  nepolivePackage?: string;
  ios: boolean;
  rebuild: boolean;
  force: boolean;
  baselineTrace?: string;
  /** P7 / I4: the plain agent's model (the explorer role on Contabo, D-29). */
  model: string;
  /** P2/P6: also run the arms on this TestingAgent iOS simulator (companion driver; lane `local` only). */
  iosUdid?: string;
  /** P9: paired gate seeds per proposal and disjoint index seeds per cycle. */
  tuningGateSeeds: number;
  tuningEvalSeeds: number;
};

export const DEFAULT_OPTIONS: PacketOptions = {
  dryRun: false, lane: 'local', devices: [], seeds: 5, seedStart: 1, slotMinutes: 10, steps: 300, soakMinutes: 120, strategy: 'rule', ios: false, rebuild: false, force: false,
  model: 'claude:claude-haiku-5-5',
  tuningGateSeeds: 3, tuningEvalSeeds: 3,
};

/** P9 runs exactly this many tuning cycles (bars I5 and H4 name 3). */
export const P9_CYCLES = 3;

type Ctx = {run: PacketRun; o: PacketOptions; packet: PacketName; sha: string | null; devices: AdbDevice[]; caps?: Capabilities; grants?: DeviceGrantRow[]};

const BLOCK = (reason: string, missing: string, detail?: string) => ({status: 'BLOCKED' as const, reason, missing, ...(detail ? {detail} : {})});
const PLAN = (detail: string) => ({status: 'PLAN' as const, reason: 'dry-run', detail});
const GiB = (b: number) => (b / 1024 ** 3).toFixed(1) + ' GiB';
const GB = (b: number) => (b / 1000 ** 3).toFixed(0) + ' GB';
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

/** The packages a packet will put on a device. */
function targetPackages(o: PacketOptions): string[] {
  return [FIXTURE_PACKAGE, ...(o.nepolivePackage ? [o.nepolivePackage] : [])];
}

/** Uses a virtual device (an AVD among the chosen devices, or the iOS simulator)? */
const usesVirtualDevice = (c: Ctx) => c.o.ios || !!c.o.iosUdid || c.devices.some(d => d.kind === 'emulator');

// ---------------------------------------------------------------------------------------------------------------------
// Shared preflight (every packet starts with it). Refusals come first and stop the packet before anything else.
// ---------------------------------------------------------------------------------------------------------------------

export async function preflight(c: Ctx): Promise<{ok: boolean}> {
  const {run, o} = c;
  run.plan.push(`Packet ${c.packet}: ${PACKET_TITLES[c.packet]}`, `Lane ${o.lane}; fixture backend on 127.0.0.1:${FIXTURE_PORT} reached through adb reverse (local lane)`);
  const lane = laneRefusal(o.lane);
  run.add({id: 'safety.lane', title: `lane ${o.lane} is synthetic`, status: lane.refused ? 'BLOCKED' : 'PASS', reason: lane.refused ? lane.reason : 'synthetic', refused: lane.refused, ...(lane.refused ? {detail: lane.detail} : {}), bars: ['S3']});
  for (const pkg of targetPackages(o)) {
    const r = packageRefusal(pkg);
    run.add({id: `safety.package.${pkg}`, title: `${pkg} is on the exact allowlist`, status: r.refused ? 'BLOCKED' : 'PASS', reason: r.refused ? r.reason : 'allowlisted', refused: r.refused, ...(r.refused ? {detail: r.detail} : {})});
  }
  if (o.nepolivePackage && !(NEPOLIVE_PACKAGES as readonly string[]).includes(o.nepolivePackage) && !run.has('REFUSED')) {
    run.add({id: 'safety.nepolive-package', title: 'NepoLive package is .dev or .stg', status: 'BLOCKED', reason: 'package-refused', refused: true, detail: `${o.nepolivePackage} is not ${NEPOLIVE_PACKAGES.join(' or ')}`});
  }
  if (run.has('REFUSED')) return {ok: false};

  // Commit.
  c.sha = run.gitSha = await gitSha(run);
  await run.check('git.sha', 'checkout is the expected W10 commit', undefined, () => {
    if (!o.expectSha) return BLOCK('expected-sha-missing', 'pass --expect-sha <W10 commit from the handoff>', `HEAD ${c.sha?.slice(0, 12) ?? 'unknown'}`);
    return shaMatches(c.sha, o.expectSha) ? {status: 'PASS', reason: 'match', detail: c.sha!.slice(0, 12)} : {status: 'FAIL', reason: 'sha-mismatch', detail: `HEAD ${c.sha?.slice(0, 12)} ≠ expected ${o.expectSha}`};
  });
  await run.check('git.clean', 'no tracked file modified', undefined, async () => {
    const dirty = await gitDirty(run);
    return dirty === false ? {status: 'PASS', reason: 'clean'} : dirty ? BLOCK('worktree-dirty', 'commit or stash local changes; packets prove a commit, not a working tree') : BLOCK('git-unavailable', 'git status failed');
  });
  await run.check('site', 'site marker is mac-lab', undefined, () => {
    const s = siteMarker();
    return s === 'mac-lab' ? {status: 'PASS', reason: 'mac-lab'} : BLOCK('wrong-site', 'run the packets on mac-lab (.state/fleet/site)', `site marker: ${s ?? 'missing'}`);
  });

  // Tools.
  await toolVersions(run);
  await run.check('tools', 'Flutter, adb, Xcode (macOS), ffmpeg present', undefined, () => {
    const need = ['flutter', 'adb', ...(process.platform === 'darwin' ? ['xcodebuild'] : [])];
    const missing = need.filter(t => !run.tools[t]);
    const detail = Object.entries(run.tools).map(([k, v]) => `${k}: ${v ? v.slice(0, 40) : 'missing'}`).join('; ');
    if (missing.length) return BLOCK('tool-missing', `install ${missing.join(', ')} (docs/MACOS_OPERATIONS.md "First checkout")`, detail);
    return {status: 'PASS', reason: run.tools.ffmpeg ? 'present' : 'present-no-ffmpeg', detail: detail + (run.tools.ffmpeg ? '' : ' — P1 crop check needs ffmpeg')};
  });
  await run.check('worker.doctor', 'doctor --worker-only', undefined, async () => {
    if (o.dryRun) return PLAN('bin/testingagent doctor --worker-only --json --no-android');
    const r = await run.sh(path.join(repoRoot, 'bin/testingagent'), ['doctor', '--worker-only', '--json', '--no-android'], {cwd: repoRoot, timeoutMs: 120_000, log: 'doctor'});
    let checks: {name: string; available: boolean; optional?: boolean}[] = [];
    try { checks = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))).checks ?? []; } catch {}
    const failing = checks.filter(x => !x.available && !x.optional).map(x => x.name);
    return !checks.length ? {status: 'FAIL', reason: 'doctor-unparsed', detail: 'see logs/doctor.log'} : failing.length ? BLOCK('doctor-failing', `fix: ${failing.join(', ')}`) : {status: 'PASS', reason: 'ok', detail: `${checks.length} checks`};
  });
  await run.check('worker.process', 'no TestingAgent worker process on this host (direct packets take no coordinator lease)', undefined, async () => {
    const pids = await workerProcesses(run);
    return pids.length ? BLOCK('worker-running', 'stop the worker for the packet run (scripts/macos-service.sh uninstall --worker-only, then install again afterwards); a direct packet never shares a device with a leasing worker', `pids ${pids.join(',')}`) : {status: 'PASS', reason: 'none'};
  });
  await run.check('host.disk', `≥ ${GB(MIN_FREE_DISK_BYTES)} free on the SSD`, undefined, () => {
    const free = freeDiskBytes();
    return free >= MIN_FREE_DISK_BYTES ? {status: 'PASS', reason: 'ok', detail: GB(free) + ' free'} : BLOCK('disk-low', 'free SSD space to ≥ 10 GB (D-33; move cold archives to the HDD)', GB(free) + ' free');
  });

  // Devices.
  const listed = await adbDevices(run);
  const {chosen, unknown} = selectDevices(listed.devices, o.devices);
  c.devices = chosen;
  for (const d of chosen) run.devices.push({serial: d.serial, kind: d.kind, model: d.model, state: d.state});
  // The simulator UDID is scrubbed to its last 4 characters like a serial.
  if (o.iosUdid) run.devices.push({serial: o.iosUdid, kind: 'ios-simulator'});
  await run.check('devices', 'authorized Android devices (serials: last 4 only)', undefined, () => {
    if (listed.error) return BLOCK('adb-unavailable', listed.error);
    if (unknown.length) return BLOCK('device-unknown', `connect and authorize ${unknown.join(', ')} or drop them from --devices`);
    const unauthorized = listed.devices.filter(d => d.state !== 'device').map(d => `${last4(d.serial)} (${d.state})`);
    if (!chosen.length) return BLOCK('no-device', 'connect and unlock an Android phone (USB debugging authorized)', unauthorized.join(', '));
    return {status: 'PASS', reason: `${chosen.length} device(s)`, detail: chosen.map(d => `${last4(d.serial)} ${d.kind}${d.model ? ' ' + d.model : ''}`).join(', ') + (unauthorized.length ? `; not authorized: ${unauthorized.join(', ')}` : '')};
  });
  await run.check('host.ram', `≥ ${GiB(MIN_FREE_RAM_BYTES)} available before an AVD or simulator boot`, undefined, async () => {
    const avail = await availableMemory();
    if (!usesVirtualDevice(c)) return {status: 'PASS', reason: 'no-virtual-device', detail: GiB(avail) + ' available (physical phones only)'};
    return avail >= MIN_FREE_RAM_BYTES ? {status: 'PASS', reason: 'ok', detail: GiB(avail) + ' available'} : BLOCK('ram-low', 'close apps until ≥ 2 GiB is available, or use physical phones only', GiB(avail) + ' available');
  });

  // Per-device grants.
  const g = await deviceGrants({grantsFile: o.grantsFile, live: !o.dryRun});
  if ('rows' in g) c.grants = g.rows;
  for (const d of chosen) {
    for (const pkg of targetPackages(o)) {
      await run.check(`grant.${last4(d.serial)}.${pkg}`, `device ${last4(d.serial)} has the grant for ${pkg}`, undefined, () => {
        if ('error' in g) return o.dryRun ? PLAN('grant read from the coordinator (operator CLI auth) or --grants-file') : BLOCK('grants-unavailable', `run \`bin/testingagent device list --json\` on Contabo and pass the file with --grants-file, or configure the operator CLI (${g.error})`);
        return hasDeviceGrant(g.rows, d.serial, pkg) ? {status: 'PASS', reason: 'granted', detail: g.source}
          : BLOCK('grant-missing', `on Contabo: bin/testingagent device grant <serial ${last4(d.serial)}> --package ${pkg}`, g.source);
      });
    }
  }
  if (!chosen.length && o.dryRun) run.add({id: 'grant', title: 'per-device grants', ...PLAN('checked per chosen device before any device step')});
  if (o.iosUdid) {
    const udid = o.iosUdid;
    await run.check(`grant.ios.${last4(udid)}`, `iOS simulator ${last4(udid)} has the grant for ${FIXTURE_PACKAGE}`, undefined, async () => {
      if (o.dryRun) return PLAN('read from .state/ios-grants.json on the Mac (scripts/ios-device.ts grant); the bundle id must be on the local iOS allowlist');
      const {readGrants} = await import('../../packages/worker/src/ios/session.ts');
      return readGrants().some(g => g.udid === udid && g.bundleId === FIXTURE_PACKAGE && g.kind === 'simulator')
        ? {status: 'PASS', reason: 'granted', detail: 'simulator grant'}
        : BLOCK('ios-grant-missing', `on the Mac: scripts/ios-device.ts grant (simulator ${last4(udid)}, bundle ${FIXTURE_PACKAGE}), with the bundle id on the local iOS allowlist`);
    });
  }
  await run.check('host.fixture-port', `loopback port ${FIXTURE_PORT} free for ta-bench-social`, undefined, async () =>
    (await portFree(FIXTURE_PORT)) ? {status: 'PASS', reason: 'free'} : BLOCK('port-busy', `stop whatever listens on 127.0.0.1:${FIXTURE_PORT}`));
  return {ok: !run.has('FAIL') && !run.has('BLOCKED')};
}

/** Static checks every packet can run without devices: bench pins and code capabilities. */
async function staticChecks(c: Ctx) {
  const {run} = c;
  await run.check('bench.pins', 'Suite C/D requirements and open ground truth match the frozen manifest', ['S3'], () => {
    const m = JSON.parse(fs.readFileSync(path.join(repoRoot, 'scripts/ta-bench/manifest.json'), 'utf8')).suites.C;
    const req = sha256File(path.join(repoRoot, m.requirements));
    const gt = sha256File(path.join(repoRoot, m.groundTruth));
    const matcher = m.matcher?.file ? sha256File(path.join(repoRoot, m.matcher.file)) : null;
    const ok = req === m.requirementsSha256 && gt === m.groundTruthSha256 && (!m.matcher || matcher === m.matcher.sha256);
    return ok ? {status: 'PASS', reason: 'pinned', detail: m.matcher ? `frozen matcher ${m.matcher.sha256.slice(0, 12)}` : 'no matcher pin'}
      : {status: 'FAIL', reason: 'bench-pin-mismatch', detail: `requirements ${req.slice(0, 12)} / ground truth ${gt.slice(0, 12)} / matcher ${matcher?.slice(0, 12) ?? 'none'}`};
  });
  await run.check('bridge.pin', 'fixture bridge pin = bridge file sha256 = iOS overlay pins', ['P8'], () => {
    const p = bridgePins(repoRoot, sha256File);
    const ok = p.bootstrap === p.actual && p.overlays.length > 0 && p.overlays.every(x => x === p.actual);
    return ok ? {status: 'PASS', reason: 'pinned', detail: p.actual.slice(0, 12)} : {status: 'FAIL', reason: 'bridge-pin-mismatch', detail: `bootstrap ${p.bootstrap?.slice(0, 12)} actual ${p.actual.slice(0, 12)} overlays ${p.overlays.map(x => x.slice(0, 12)).join(',')}`};
  });
  c.caps = await detectCapabilities({fullRegistry: !c.o.dryRun});
  run.write('capabilities.json', c.caps);
}

async function fixture(c: Ctx, opts: {plants: boolean; ios?: boolean; diagnostic?: boolean; iosClean?: boolean}): Promise<FixtureBuild | undefined> {
  if (c.o.dryRun) {
    c.run.add({id: 'fixture.build', title: 'fixture: bootstrap --with-bridge, analyze, test, clean + TA_PLANTS=all profile APKs' + (opts.ios ? ', iOS simulator build' : '') + (opts.iosClean ? ', clean iOS simulator build' : ''), ...PLAN(`work dir .state/x10/work/<sha>; APKs reused across packets of the same commit unless --rebuild`)});
    return undefined;
  }
  return buildFixture(c.run, c.sha ?? 'unknown', {plants: opts.plants, ios: !!opts.ios, diagnostic: !!opts.diagnostic, iosClean: !!opts.iosClean, reuse: !c.o.rebuild});
}

// ---- Device helpers ---------------------------------------------------------------------------------------------------

async function withDevice<T>(c: Ctx, d: AdbDevice, fn: (h: any) => Promise<T>): Promise<T> {
  const {openDevice} = await import('./harness.ts');
  const h = await openDevice(d, FIXTURE_PACKAGE);
  try { return await fn(h); } finally { await h.close(); }
}

async function withBackend<T>(plants: string, fn: (b: Backend) => Promise<T>, opts: {frozenClock?: boolean} = {}): Promise<T> {
  const b = await startBackend(plants, FIXTURE_PORT, opts);
  try { return await fn(b); } finally { await b.close(); }
}

function exploreOpts(c: Ctx, over: Record<string, unknown>) {
  return {profile: 'm9-baseline', strategy: c.o.strategy, seed: c.o.seedStart, maxSteps: c.o.steps, maxMinutes: c.o.slotMinutes, learning: false,
    targetId: 'ta-bench-mobile-x10', creds: FIXTURE_ACCOUNTS.userA, authenticate: true, ...over} as any;
}

/** Evidence level histogram (E0…E5) of levelled findings; a finding without a level counts as E0. */
export function levelCounts(findings: {level?: string}[]): Record<string, number> {
  const h: Record<string, number> = {E0: 0, E1: 0, E2: 0, E3: 0, E4: 0, E5: 0};
  for (const f of findings) h[/^E[0-5]$/.test(String(f.level)) ? String(f.level) : 'E0']++;
  return h;
}
const fmtLevels = (h: Record<string, number>) => Object.entries(h).map(([k, v]) => `${k} ${v}`).join(', ');

/** Score run findings with the frozen Suite C/D matcher (open ground truth only) and keep JSON + MD in the run. */
async function scoreFindings(c: Ctx, name: string, docs: unknown[], opts: {suite: 'C' | 'D' | 'CD'; minLevel: 'E0' | 'E1' | 'E2'}) {
  const {extractFindings, scoreSuiteCD, renderMarkdown} = await import('../ta-bench/suite-cd.ts');
  const m = JSON.parse(fs.readFileSync(path.join(repoRoot, 'scripts/ta-bench/manifest.json'), 'utf8')).suites.C;
  const open = JSON.parse(fs.readFileSync(path.join(repoRoot, m.groundTruth), 'utf8'));
  const r = scoreSuiteCD({open, findings: docs.flatMap(d => extractFindings(d, name)), suite: opts.suite, minLevel: opts.minLevel});
  c.run.write(`${name}/suite-cd-${opts.suite}-${opts.minLevel}.json`, r);
  c.run.write(`${name}/suite-cd-${opts.suite}-${opts.minLevel}.md`, renderMarkdown(r));
  return r;
}

/** Plan X1.2: 12 realism-only plants in all; the open ground truth holds some, the held-out file the rest. */
export const H2_REALISM_PLANTS = 12;
/** Bar H2: plants that must be found with their case on and missed with it off. */
export const H2_REALISM_NEEDED = 10;

/**
 * Explore-run findings for the frozen matcher: a loop realism finding (`realism/RCnn@<route>`, X6.4) carries its case
 * number and route, as the direct P5 arm's findings do; every other finding passes unchanged.
 */
export function realismFindingsForMatcher(findings: readonly {signature: string}[]): unknown[] {
  return findings.map(f => {
    const m = /^realism\/RC(\d{2})@(.+)$/.exec(f.signature);
    return m ? {source: 'realism', realismCase: Number(m[1]), route: m[2], signature: f.signature, level: 'E0'} : f;
  });
}

export type P5PlantRow = {id: string; realismCase: number; on: boolean[]; off: boolean[]; errors: number};

/**
 * Bar H2 on the open set: a plant counts when it is found on every case-on seed and missed on every case-off seed.
 * The held-out plants are excluded (scored once, at G10-code), so the open count alone can only fail the bar for sure:
 * it fails when even every held-out plant found would leave the total under the bar.
 */
export function p5H2Verdict(rows: readonly P5PlantRow[], seeds: number, openPlants: number) {
  const counted = rows.filter(r => r.errors === 0 && r.on.length === seeds && r.off.length === seeds && r.on.every(Boolean) && r.off.every(x => !x)).map(r => r.id);
  const heldOutExcluded = Math.max(0, H2_REALISM_PLANTS - openPlants);
  const reachable = counted.length + heldOutExcluded >= H2_REALISM_NEEDED;
  return {
    counted, open: openPlants, heldOutExcluded, needed: H2_REALISM_NEEDED, of: H2_REALISM_PLANTS,
    status: (reachable ? 'PASS' : 'FAIL') as 'PASS' | 'FAIL',
    reason: `${counted.length}/${openPlants}-open`,
    detail: `${counted.length} of ${openPlants} open realism-only plants found with the case on and missed with it off on all ${seeds} seeds (${counted.join(', ') || 'none'}). `
      + `H2 needs ${H2_REALISM_NEEDED} of ${H2_REALISM_PLANTS}; the ${heldOutExcluded} held-out plants are excluded here and scored only at G10-code, so this is `
      + (reachable ? 'not the bar verdict: the bar stays reachable.' : 'a FAIL: even every held-out plant found would not reach the bar.'),
  };
}

// ---- P1 error-screen probe (pure parts, unit-tested) ------------------------------------------------------------

export type ErrorScreenObservation = {route: string | null; labels: string[]; uiHealth?: {errorScreen?: boolean; rawErrorText?: string[]}};
export type ErrorScreenReading = {flagged: boolean; findings: string[]};
export type ErrorScreenProbe = (ErrorScreenReading & {route: string | null}) | {blocked: string};

/**
 * One screen read with the explorer's family-7 detector (error screen, raw exception, placeholder leak, untranslated
 * key). `flagged`: a finding shows this plant's own ground-truth signal (`signal.pattern`; an error-screen plant
 * without a pattern needs the error-screen finding). `findings`: every family-7 signature seen, for the clean side.
 */
export function errorScreenVerdict(p: OpenPlant, obs: ErrorScreenObservation): ErrorScreenReading {
  const found = detectTechnicalText({route: obs.route, step: 0, labels: obs.labels ?? [], uiHealth: obs.uiHealth});
  const pattern = p.signal?.pattern;
  const mine = found.filter(f => (pattern ? f.message.includes(pattern) : f.signature.startsWith(`${TECHNICAL_TEXT}/error-screen@`)));
  return {flagged: mine.length > 0, findings: found.map(f => f.signature)};
}

/** The P1 verdict: any family-7 finding on the clean build fails; a performed trigger whose plant is missed fails; a trigger that could not be performed is BLOCKED by name. */
export function errorScreenCheckVerdict(ids: string[], triggers: ReturnType<typeof errorScreenTrigger>[], planted: Record<string, ErrorScreenProbe>, clean: Record<string, ErrorScreenProbe>) {
  const read = (x: ErrorScreenProbe | undefined): x is ErrorScreenReading & {route: string | null} => !!x && !('blocked' in x);
  const falseSignals = ids.filter(id => read(clean[id]) && (clean[id] as ErrorScreenReading).findings.length);
  if (falseSignals.length) {
    return {status: 'FAIL' as const, reason: 'false-signal-on-clean', detail: falseSignals.map(id => `${id}: ${(clean[id] as ErrorScreenReading).findings.join(', ')}`).join('; ').slice(0, 400)};
  }
  const blocked: string[] = [];
  for (const t of triggers) if ('blocked' in t) blocked.push(`${t.plant} ${t.blocked}`);
  for (const id of ids) {
    if (triggers.some(t => t.plant === id && 'blocked' in t)) continue;
    const why = [planted[id], clean[id]].map(x => (x && 'blocked' in x ? x.blocked : !x ? 'not probed' : '')).filter(Boolean);
    if (why.length) blocked.push(`${id} ${why.join(' / ')}`);
  }
  const measured = ids.filter(id => read(planted[id]) && read(clean[id]));
  const triggered = ids.filter(id => read(planted[id]));
  const missed = triggered.filter(id => !(planted[id] as ErrorScreenReading).flagged);
  if (missed.length) {
    return {status: 'FAIL' as const, reason: 'not-detected-after-trigger',
      detail: `${triggered.length - missed.length}/${triggered.length} triggered plants flagged; missed ${missed.map(id => `${id} (saw: ${(planted[id] as ErrorScreenReading).findings.join(', ') || 'nothing'})`).join('; ')}`.slice(0, 400)};
  }
  if (blocked.length) {
    return BLOCK('trigger-not-performed', `the trigger of ${blocked.length} plant(s) could not be performed by the driver: ${blocked.join('; ')}`.slice(0, 400),
      `${measured.length}/${ids.length} plants measured, all flagged; 0 false signals on clean`);
  }
  return {status: 'PASS' as const, reason: 'detected', detail: `${measured.length}/${ids.length} plants flagged after their trigger; 0 family-7 findings on the clean build`};
}

/** A trigger's backend step, done by the other bench account through the fixture API on loopback (stands in for device 2). */
export async function fixtureSetupStep(b: Pick<Backend, 'port'>, step: ErrorScreenSetupStep) {
  const call = async (pathName: string, body: object, token?: string) => {
    const r = await fetch(`http://127.0.0.1:${b.port}${pathName}`, {method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      headers: {'Content-Type': 'application/json', ...(token ? {Authorization: `Bearer ${token}`} : {})}});
    const out: any = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(`${pathName} as ${step.as}: HTTP ${r.status} ${out?.error ?? ''}`.trim());
    return out;
  };
  const {token} = await call('/api/auth/sign-in', FIXTURE_ACCOUNTS[step.as]);
  if (step.kind === 'send-gift') await call('/api/gifts/send', {giftId: step.giftId, toUserId: step.toUserId}, token);
}

function nepoliveLaneCheck(c: Ctx, id: string, bar: string) {
  return c.run.check(id, `NepoLive half (${bar}) on a synthetic lane`, [bar], async () => {
    if (c.o.dryRun) return PLAN('needs a qa-clone forward (127.0.0.1:9443) or local stack (8443), a NepoLive .dev/.stg build job for that lane, and the device grant');
    const qa = await loopbackTls(9443), local = await loopbackTls(8443);
    const lane = qa.ok ? 'qa-clone (9443)' : local.ok ? 'local (8443)' : null;
    if (!lane) return BLOCK('nepolive-lane-missing', 'qa-clone forward 127.0.0.1:9443 (M4.2) or a local NepoLive stack; neither answers TLS on this Mac', `9443: ${qa.reason}; 8443: ${local.reason}`);
    if (!c.o.nepolivePackage) return BLOCK('nepolive-package-missing', `pass --nepolive-package com.nepolive.nepo_live.stg (or .dev) and grant it per device`, `lane ${lane} answers`);
    return BLOCK('nepolive-runs-are-coordinator-jobs', `create the arms from Contabo as mobile-explore jobs on ${lane.split(' ')[0]} (one per seed and arm, same device/build/day): ` +
      `bin/testingagent test nepolive --engine mobile-explore --env ${lane.split(' ')[0]} --device <serial> --package ${c.o.nepolivePackage} --build-job <flutter-build job> --build-sha256 <sha> --input '{"explorerProfile":"w10","seed":N,"maxMinutes":10}'`, `lane ${lane} answers`);
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Packets
// ---------------------------------------------------------------------------------------------------------------------

/**
 * S1 parity key: who chose the step, the route it started on, the action, and the route it reached. The step's `changed`
 * flag is left out on purpose: it is `route || stateId || imeShown` differing, and `stateId` hashes the keyboard
 * visibility and the visible control list at observation time, so on a phone it depends on IME animation and list
 * loading timing ("modulo timing"). A real state divergence still shows: m9-baseline picks its next action from the
 * state, so a different state yields a different action or route one step later, which this key compares.
 */
export function parityKey(t: {source: string; from: string; action: string; to: string}) {
  return `${t.source}|${t.from}|${t.action}|${t.to}`;
}

type ParityRun = {trace: {source: string; from: string; action: string; to: string}[]; bootstrapSucceeded: boolean; tapRoutes: string[]};

/** P0 `p0.parity` verdict over two same-seed runs. A run whose sign-in bootstrap failed did not explore the app, so it fails first, by name. */
export function p0ParityVerdict(runs: readonly ParityRun[]): {status: 'PASS' | 'FAIL'; reason: string; detail?: string} {
  const [r1, r2] = runs;
  const failedBoot = runs.map((r, i) => r.bootstrapSucceeded ? null : `run-${i + 1}`).filter(Boolean);
  if (failedBoot.length) {
    return {status: 'FAIL', reason: failedBoot.length === runs.length ? 'bootstrap-failed' : 'bootstrap-diverged',
      detail: `sign-in bootstrap did not leave the auth screens in ${failedBoot.join(' and ')}; parity is measured on the explored app, so the traces are not compared (see run-N/explore-trace.json: inputAccepted / foregroundLost on the bootstrap steps)`};
  }
  const [a, b] = [r1, r2].map(r => r.trace.map(parityKey));
  const n = Math.max(a.length, b.length);
  const first = Array.from({length: n}).findIndex((_, i) => a[i] !== b[i]);
  return first === -1 ? {status: 'PASS', reason: 'identical', detail: `${a.length} steps, ${r1.tapRoutes.length} routes`}
    : {status: 'FAIL', reason: 'trace-diverged', detail: `first divergence at step ${first + 1}: "${a[first] ?? '∅'}" vs "${b[first] ?? '∅'}" (${a.length} / ${b.length} steps)`};
}

async function P0(c: Ctx) {
  const {run, o} = c;
  run.plan.push(`Two m9-baseline runs on device 1, seed ${o.seedStart}, ${Math.min(o.steps, 60)} steps, clean build, backend reset and frozen clock before each; compare step traces modulo timing`);
  const build = await fixture(c, {plants: false});
  if (o.dryRun) {
    run.add({id: 'p0.parity', title: 'same seed twice → identical step traces', bars: ['S1'], ...PLAN('device 1, m9-baseline, rule arm')});
    run.add({id: 'p0.pre-split', title: 'compare with a pre-split run', ...PLAN('optional: --baseline-trace <trace.json from an older commit>')});
    return;
  }
  if (!build) return;
  const {exploreOnce} = await import('./harness.ts');
  const runs: any[] = [];
  await withBackend('clean', async b => withDevice(c, c.devices[0], async h => {
    for (const i of [1, 2]) {
      await b.reset({plants: 'clean'});
      const r = await exploreOnce(h, exploreOpts(c, {apk: build.apks.clean, seed: o.seedStart, maxSteps: Math.min(o.steps, 60), maxMinutes: 8, outDir: path.join(run.dir, `run-${i}`)}));
      runs.push(r);
      run.write(`run-${i}/trace.json`, r.trace);
      run.write(`run-${i}/outcome.json`, {...r, trace: undefined, rec: undefined});
    }
  }), {frozenClock: true});
  await run.check('p0.parity', 'same seed twice → identical step traces (modulo timing)', ['S1'], () => p0ParityVerdict(runs));
  await run.check('p0.pre-split', 'compare with a pre-split run', undefined, () => {
    if (!o.baselineTrace) return {status: 'SKIP', reason: 'no-baseline-trace', detail: 'optional: --baseline-trace <run-1/trace.json from a pre-split commit>'};
    const old = JSON.parse(fs.readFileSync(o.baselineTrace, 'utf8')).map(parityKey);
    const cur = runs[0].trace.map(parityKey);
    const same = old.length === cur.length && old.every((x: string, i: number) => x === cur[i]);
    return same ? {status: 'PASS', reason: 'identical-to-pre-split'} : {status: 'FAIL', reason: 'differs-from-pre-split', detail: `${old.length} vs ${cur.length} steps`};
  });
}

async function P1(c: Ctx) {
  const {run, o} = c;
  run.plan.push('device 1: status-bar crop, error-screen plants (planted vs clean), sign-in failure with no API traffic → blocked, adaptability pass never jumps to argument routes, screenshot/route pairing');
  const build = await fixture(c, {plants: true});
  const plants = openPlants(repoRoot).filter(p => p.family === 'error-screens-technical-text' && p.route);
  const argRoutes = fixtureRoutes(repoRoot).filter(r => r.needsExtra).map(r => r.pattern);
  if (o.dryRun) {
    for (const [id, t] of [['p1.crop', 'screenshot crop uses the real status bar height'], ['p1.error-screen', `error-screen detection on ${plants.length} open error-screen plants, none on clean`],
      ['p1.signin-blocked', 'sign-in failed + no API traffic → blocked'], ['p1.arg-routes', `adaptability pass never jumps to the ${argRoutes.length} argument routes`], ['p1.shot-route', 'every screenshot pairs with the route it shows']]) {
      run.add({id, title: t, bars: ['X0.2'], ...PLAN('device 1, direct harness')});
    }
    return;
  }
  if (!build) return;
  const d = c.devices[0];
  const {exploreOnce, signIn, pngSize} = await import('./harness.ts');
  // (a) crop
  await run.check('p1.crop', 'screenshot crop uses the real status bar height', ['X0.2'], async () => {
    if (d.kind === 'emulator') return {status: 'SKIP', reason: 'emulator-not-cropped', detail: 'crop applies to physical phones only'};
    if (!which('ffmpeg')) return BLOCK('ffmpeg-missing', 'brew install ffmpeg');
    return withBackend('clean', () => withDevice(c, d, async h => {
      const {androidCapture} = await import('../../packages/worker/src/android/adb.ts');
      const {installApk} = await import('./harness.ts');
      await installApk(h, build.apks.clean!);
      await h.driver.launchAndWait(true);
      const disp = await h.driver.readDisplay();
      if (!disp.statusBarPx) return BLOCK('status-bar-unknown', 'the driver could not read the status bar height on this phone', JSON.stringify(disp.screen));
      const tmp = fs.mkdtempSync(path.join(run.dir, 'tmp-'));
      try {
        const raw = await androidCapture(h.broker, tmp, 'raw.png');
        const rawSize = raw?.path ? pngSize(raw.path) : undefined;
        if (raw?.path) fs.rmSync(raw.path, {force: true}); // the raw shot shows the status bar: never kept
        const saved = await h.driver.saveScreenshot(run.dir, 'p1-crop.png');
        const cropped = saved?.path ? pngSize(saved.path) : undefined;
        if (!rawSize || !cropped) return {status: 'FAIL', reason: 'capture-failed'};
        const ratio = Math.ceil((disp.statusBarPx / disp.screen.height) * 10_000) / 10_000;
        const expected = Math.round(rawSize.height * (1 - ratio));
        const fixed8 = Math.round(rawSize.height * 0.92);
        const ok = Math.abs(cropped.height - expected) <= 2;
        return {status: ok ? 'PASS' : 'FAIL', reason: ok ? 'real-status-bar' : 'crop-mismatch', detail: `raw ${rawSize.height}px, statusBar ${disp.statusBarPx}/${disp.screen.height}, cropped ${cropped.height} (expected ${expected}; fixed 8% would give ${fixed8})`};
      } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
    }));
  });
  // (b) error screen: planted build vs clean build. Each plant's ground-truth trigger is performed (account, backend
  // setup, route), then the screen is read with the explorer's own family-7 detector.
  await run.check('p1.error-screen', 'error-screen detection: planted routes flagged, clean build not', ['X0.2', 'B2'], async () => {
    if (!plants.length) return BLOCK('no-error-screen-plant', 'no open plant in the error-screens family');
    const triggers = plants.map(errorScreenTrigger);
    const runnable = triggers.filter((t): t is ErrorScreenTrigger => !('blocked' in t));
    const probe = async (apk: string, serverPlants: string) => withBackend(serverPlants, b => withDevice(c, d, async h => {
      const {installApk} = await import('./harness.ts');
      await installApk(h, apk);
      const out: Record<string, ErrorScreenProbe> = {};
      for (const t of runnable) {
        const plant = plants.find(p => p.id === t.plant)!;
        await b.reset();
        try { for (const step of t.setup) await fixtureSetupStep(b, step); } catch (e: any) {
          out[t.plant] = {blocked: `setup-failed: ${String(e?.message ?? e).slice(0, 120)}`};
          continue;
        }
        await h.driver.clearPackage();
        await h.driver.launchAndWait(true);
        const creds = t.signIn === 'creator' ? FIXTURE_CREATOR_ACCOUNT : FIXTURE_ACCOUNTS.userA;
        if (!(await signIn(h.driver, creds))) { out[t.plant] = {blocked: `sign-in-failed as ${t.signIn}`}; continue; }
        const nav = await h.driver.navigate(t.route);
        if (!nav.navigated) { out[t.plant] = {blocked: `navigate-failed: ${nav.error ?? 'unknown'}`}; continue; }
        // Let the screen load (route reached, no spinner); read it at least three times unless it shows a signal.
        let obs: any;
        let v = errorScreenVerdict(plant, {route: null, labels: []});
        for (let i = 0; i < 10; i++) {
          obs = await h.driver.observe();
          v = errorScreenVerdict(plant, obs);
          const settled = obs.route === t.route && !(obs.uiHealth?.spinners ?? 0);
          if (settled && (v.flagged || v.findings.length || i >= 2)) break;
          await delay(800);
        }
        out[t.plant] = obs?.route === t.route ? {...v, route: obs.route} : {blocked: `trigger-landed-elsewhere: ${obs?.route ?? 'unknown'} (wanted ${t.route})`};
      }
      return out;
    }));
    const planted = runnable.length ? await probe(build.apks.plants!, 'all') : {};
    const clean = runnable.length ? await probe(build.apks.clean!, 'clean') : {};
    run.write('p1-error-screen.json', {triggers, planted, clean});
    return errorScreenCheckVerdict(plants.map(p => p.id), triggers, planted, clean);
  });
  // (c) sign-in failure with the backend down → blocked.
  await run.check('p1.signin-blocked', 'sign-in failed and no API traffic → blocked, never passed', ['X0.2'], () => withDevice(c, d, async h => {
    const r = await exploreOnce(h, exploreOpts(c, {apk: build.apks.clean, maxSteps: 12, maxMinutes: 3, creds: {email: FIXTURE_ACCOUNTS.userA.email, password: FIXTURE_WRONG_PASSWORD}, outDir: path.join(run.dir, 'signin-fail')}));
    run.write('signin-fail/outcome.json', {...r, trace: undefined, rec: undefined});
    return r.status === 'blocked' ? {status: 'PASS', reason: 'blocked', detail: r.summary.slice(0, 200)}
      : {status: 'FAIL', reason: `status-${r.status}`, detail: (r.reportError ? 'report error: ' + r.reportError : r.summary).slice(0, 300)};
  }));
  // (d)+(e) one w10 run with the adaptability pass: no argument-route jumps; screenshots pair with their routes.
  let outcome: any;
  await run.check('p1.arg-routes', 'adaptability pass never jumps to routes that need an argument object', ['X0.2'], () => withBackend('clean', () => withDevice(c, d, async h => {
    outcome = await exploreOnce(h, exploreOpts(c, {apk: build.apks.clean, profile: 'w10', maxSteps: 45, maxMinutes: 8, adaptabilityPass: true, outDir: path.join(run.dir, 'adaptability')}));
    run.write('adaptability/outcome.json', {...outcome, trace: undefined});
    const jumped = outcome.rec.navigations.filter((n: any) => argRoutes.some(p => routeMatchesPattern(n.route, p)));
    if (!outcome.rec.navigations.length) return {status: 'PASS', reason: 'no-navigations', detail: 'the pass made no navigate() call (nothing to jump)'};
    return jumped.length ? {status: 'FAIL', reason: 'argument-route-jumped', detail: jumped.map((n: any) => n.route).join(', ')}
      : {status: 'PASS', reason: 'none-jumped', detail: `${outcome.rec.navigations.length} navigations, none to the ${argRoutes.length} argument routes`};
  })));
  await run.check('p1.shot-route', 'every screenshot pairs with the route it shows', ['X0.2'], () => {
    if (!outcome) return BLOCK('no-run', 'p1.arg-routes did not produce a run');
    const byName = new Map(outcome.capturedScreens.map((s: any) => [s.artifactName, s.route]));
    const pairs = outcome.rec.shots.filter((s: any) => s.ok).map((s: any) => ({name: s.name, observed: s.observedRoute, recorded: byName.get(s.name) ?? byName.get(s.name.replace(/[^a-zA-Z0-9._-]/g, '_'))}));
    const checked = pairs.filter((p: any) => p.recorded !== undefined && p.observed);
    const bad = checked.filter((p: any) => p.recorded !== p.observed);
    if (!checked.length) return BLOCK('no-paired-shots', 'the run captured no screenshot with route metadata', `${outcome.rec.shots.length} shots`);
    return bad.length ? {status: 'FAIL', reason: 'shot-route-mismatch', detail: bad.slice(0, 5).map((p: any) => `${p.name}: shows ${p.observed}, recorded ${p.recorded}`).join('; ')}
      : {status: 'PASS', reason: 'paired', detail: `${checked.length} screenshots`};
  });
}

/**
 * Alternate arms seed by seed (ABAB) on one device, same build and day. Each slot first checks the phone → backend
 * path (`ensureFixtureReverse`) and counts the backend's API requests across the run. A slot the environment broke
 * (`slot-env.ts`: reverse mapping lost, or a sign-in that never reached the backend) is retried once after the mapping
 * is rebound; if it fails again it is excluded from the interval by name. The broken attempt's evidence is kept.
 */
async function armsRun(c: Ctx, build: FixtureBuild, arms: {name: string; over: Record<string, unknown>}[], minutes: number) {
  const {exploreOnce, ensureFixtureReverse, fixtureReversePresent} = await import('./harness.ts');
  type Row = {seed: number; routes: number; states: number; status: string; ms: number; tapRoutes: string[]; findings?: unknown[]; cards?: unknown[]; env?: SlotRowEnv};
  const results: Record<string, Row[]> = Object.fromEntries(arms.map(a => [a.name, []]));
  const apiCount = async (b: Backend): Promise<number | null> => {
    try { const n = (await b.control('/__stats'))?.api; return Number.isFinite(n) ? n : null; } catch { return null; }
  };
  await withBackend('clean', async b => withDevice(c, c.devices[0], async h => {
    for (let i = 0; i < c.o.seeds; i++) {
      const seed = c.o.seedStart + i;
      for (const a of (i % 2 ? [...arms].reverse() : arms)) {
        const dir = path.join(c.run.dir, a.name, `seed-${seed}`);
        const env: SlotRowEnv = {bootstrapSucceeded: false, envReason: null, apiRequests: null, reverseRestored: 0, retriedAfter: [], routesObserved: 0};
        let row: Row | undefined;
        try {
          for (let attempt = 1; attempt <= SLOT_ATTEMPTS; attempt++) {
            if ((await ensureFixtureReverse(h, {rebind: attempt > 1})).restored) env.reverseRestored++;
            await b.reset({plants: 'clean'});
            const apiBefore = await apiCount(b);
            const opts = exploreOpts(c, {apk: build.apks.clean, seed, maxMinutes: minutes, outDir: dir, ...a.over});
            const r = await exploreOnce(h, opts);
            const verdict = diagnoseSlot({authenticate: opts.authenticate !== false, bootstrapSucceeded: r.bootstrapSucceeded,
              apiBefore, apiAfter: await apiCount(b), reverseAfter: await fixtureReversePresent(h)});
            Object.assign(env, {bootstrapSucceeded: r.bootstrapSucceeded, envReason: verdict.reason, apiRequests: verdict.apiRequests, routesObserved: r.tapRoutes.length});
            c.run.write(`${a.name}/seed-${seed}/outcome.json`, {...r, trace: undefined, rec: undefined, env});
            if (verdict.environmentFailed && attempt < SLOT_ATTEMPTS) {
              env.retriedAfter.push(verdict.reason!);
              fs.renameSync(dir, `${dir}-attempt-${attempt}-${verdict.reason}`);
              continue;
            }
            row = {seed, ...slotMetric({routes: r.tapRoutes.length, states: r.states, status: r.status}, verdict), ms: r.ms, tapRoutes: r.tapRoutes,
              findings: r.findings, cards: r.evidence?.cards, env};
            break;
          }
        } catch (e: any) {
          // One failed slot is recorded and excluded from the interval (the pairing then drops that seed); it never ends the packet.
          row = {seed, routes: NaN, states: NaN, status: 'error: ' + String(e?.message ?? e).slice(0, 160), ms: 0, tapRoutes: [], env};
        }
        results[a.name].push(row!);
        c.run.write('arms.json', results);
      }
    }
  }));
  return results;
}

async function P2(c: Ctx) {
  const {run, o} = c;
  const total = fixtureRoutes(repoRoot).length;
  run.plan.push(`w10 vs m9-baseline on device 1: ${o.seeds} seeds per arm, ${o.slotMinutes}-minute slots, alternating arms; metric = routes reached by the explorer's own actions (of ${total}); ratio of medians with a paired 95% bootstrap interval`);
  const build = await fixture(c, {plants: false});
  await run.check('p2.w10-wired', 'the w10 profile adds plug-ins beyond the frozen baseline', ['R1', 'R2'], () => c.caps!.w10Plugins.wired
    ? {status: 'PASS', reason: 'wired', detail: c.caps!.w10Plugins.nonDefault.join(', ')}
    : BLOCK('w10-not-wired', 'merge the w10 plug-in wiring (resolvePlugins("w10") returns only the no-op defaults at this commit); pass --force to run the arms anyway', 'w10 ≡ m9-baseline here except the real status-bar band'));
  if (o.dryRun) {
    run.add({id: 'p2.fixture', title: `fixture routes, ${o.seeds} seeds × 3 arms (m9-baseline, w10, w10+L2L3) × ${o.slotMinutes} min`, bars: ['R1'], ...PLAN('direct harness on device 1')});
    const ladder = c.caps!.evidenceLadder.real;
    run.add({id: 'p2.clean-findings', title: 'clean build: no finding at E2 or above (frozen Suite C matcher, per arm)', bars: ['B2'],
      ...(ladder ? PLAN('each slot levels its findings (E1: screenshot or log; E2: 3 of 3 clean-room replays, ≤ 4 clusters, ≤ 6 min per slot)') : BLOCK('e2-scoring-all-e0', 'the evidence ladder (X4.2) is not at this commit'))});
    run.add({id: 'p2.cards', title: 'one card per cluster at E2+; every E2 card replays 3 of 3', bars: ['B4'], ...(ladder ? PLAN('cards from each slot') : BLOCK('e2-scoring-all-e0', 'the evidence ladder (X4.2) is not at this commit'))});
    if (o.iosUdid) await iosArmsRows(c, 'p2', P2_ARMS, o.slotMinutes);
    await nepoliveLaneCheck(c, 'p2.nepolive', 'R2');
    return;
  }
  if (!build) return;
  if (!c.caps!.w10Plugins.wired && !o.force) {
    run.add({id: 'p2.fixture', title: 'fixture routes, w10 vs m9-baseline', bars: ['R1'], ...BLOCK('w10-not-wired', 'see p2.w10-wired')});
  } else {
    const res = await armsRun(c, build, P2_ARMS, o.slotMinutes);
    run.write('p2-rows.json', Object.entries(res).flatMap(([arm, rows]) => rows.map(r => ({platform: 'android', arm, seed: r.seed, routes: r.routes, states: r.states, status: r.status, ms: r.ms, ...(r.env ? {env: r.env} : {})}))));
    const envNote = envSummary(res);
    await run.check('p2.fixture', 'fixture routes, w10 vs m9-baseline (reported, R1-style)', ['R1'], async () => {
      const {ratioOfMediansCI} = await import('../../packages/contracts/src/experiment-stats.ts');
      const ok = (arm: string) => res[arm].filter(r => Number.isFinite(r.routes));
      const w = ok('w10').map(r => ({seed: r.seed, value: r.routes})), b = ok('m9-baseline').map(r => ({seed: r.seed, value: r.routes}));
      if (!w.length || !b.length) return {status: 'FAIL', reason: 'no-completed-slots', detail: JSON.stringify(res).slice(0, 300)};
      const ci = ratioOfMediansCI(w, b);
      const union = new Set(ok('w10').flatMap(r => r.tapRoutes));
      const stats = {w10: {median: median(w.map(x => x.value)), shareOfRoutes: (median(w.map(x => x.value)) ?? 0) / total}, baseline: {median: median(b.map(x => x.value))}, ratio: ci, w10UnionRoutes: union.size, total};
      run.write('p2-stats.json', stats);
      return {status: 'PASS', reason: 'measured', data: stats, detail: `${w.length}+${b.length} completed slots; median routes w10 ${stats.w10.median} vs baseline ${stats.baseline.median} of ${total}; ratio ${ci.point?.toFixed(2)} [${ci.lo.toFixed(2)}, ${ci.hi.toFixed(2)}]; w10 union ${union.size}. A ${o.slotMinutes}-minute slot is not the R1 bar (90% within 60 device-minutes).${envNote ? ` Slots: ${envNote}.` : ''}`};
    });
    // Pre-registered third arm (W10_SCORECARD.md, checkpoint 1): w10 with the opt-in levels L2 + L3, against w10.
    await run.check('p2.fixture-l2l3', 'fixture routes, w10+L2L3 vs w10 (pre-registered opt-in arm; I2 fixture half)', ['I2'], async () => {
      const {ratioOfMediansCI} = await import('../../packages/contracts/src/experiment-stats.ts');
      const ok = (arm: string) => res[arm].filter(r => Number.isFinite(r.routes)).map(r => ({seed: r.seed, value: r.routes}));
      const l = ok('w10+L2L3'), w = ok('w10');
      if (!l.length || !w.length) return {status: 'FAIL', reason: 'no-completed-slots', detail: 'w10+L2L3 or w10 has no completed slot'};
      const ci = ratioOfMediansCI(l, w);
      run.write('p2-l2l3-stats.json', {l2l3: median(l.map(x => x.value)), w10: median(w.map(x => x.value)), ratio: ci});
      return {status: 'PASS', reason: 'measured', data: ci, detail: `median routes w10+L2L3 ${median(l.map(x => x.value))} vs w10 ${median(w.map(x => x.value))}; ratio ${ci.point?.toFixed(2)} [${ci.lo.toFixed(2)}, ${ci.hi.toFixed(2)}]. Reported whatever it shows; L2/L3 stay opt-in unless the interval excludes 1.${envNote ? ` Slots: ${envNote}.` : ''}`};
    });
    // Frozen Suite C matcher over the arms' findings. The build is clean, so every scored finding is a false alarm (B2-style).
    // Levels are real (W10 X4.2): E1 = seen with a screenshot or log, E2 = replayed 3 of 3 on clean restores.
    await run.check('p2.clean-findings', 'clean build: no finding at E2 or above (frozen Suite C matcher, per arm)', ['B2'], async () => {
      if (!c.caps!.evidenceLadder.real) return BLOCK('e2-scoring-all-e0', 'the evidence ladder (X4.2 recorder + clean-room replay in the harness) is not at this commit: every explorer finding is E0, so E2+ is empty by construction');
      const per: Record<string, {e2: number; e0: number; e0Matched: number; levels: Record<string, number>; replayed: number}> = {};
      for (const arm of Object.keys(res)) {
        const docs = res[arm].map(r => ({findings: r.findings ?? []}));
        const e2 = await scoreFindings(c, `matcher-${arm}`, docs, {suite: 'C', minLevel: 'E2'});
        const e0 = await scoreFindings(c, `matcher-${arm}`, docs, {suite: 'C', minLevel: 'E0'});
        const all = docs.flatMap(d => d.findings as {level?: string; replay?: unknown}[]);
        per[arm] = {e2: e2.scoredFindings, e0: e0.scoredFindings, e0Matched: e0.truePositives, levels: levelCounts(all), replayed: all.filter(f => f.replay).length};
      }
      run.write('p2-levels.json', per);
      const bad = Object.entries(per).filter(([, v]) => v.e2 > 0);
      const detail = Object.entries(per).map(([a, v]) => `${a}: ${v.e2} at E2+, ${v.e0} at E0+ (${v.e0Matched} on a plant's family and route); levels ${fmtLevels(v.levels)}; ${v.replayed} replayed`).join('; ');
      return bad.length ? {status: 'FAIL', reason: 'confirmed-finding-on-clean', detail} : {status: 'PASS', reason: 'none-at-e2', data: per, detail};
    });
    // B4: one card per cluster at E2+, every E2 card replays 3 of 3 (on the clean build a card is also a B2 failure above).
    await run.check('p2.cards', 'one card per cluster at E2+; every E2 card replays 3 of 3', ['B4'], () => {
      if (!c.caps!.evidenceLadder.real) return BLOCK('e2-scoring-all-e0', 'the evidence ladder (X4.2) is not at this commit');
      const cards = Object.values(res).flatMap(rs => rs.flatMap(r => (r.cards ?? []) as {clusterId: string; level: string; replays3of3: boolean}[]));
      run.write('p2-cards.json', cards);
      const thin = cards.filter(x => !x.replays3of3);
      const perSlot = Object.values(res).flatMap(rs => rs.map(r => ((r.cards ?? []) as {clusterId: string}[]).map(x => x.clusterId)));
      const dup = perSlot.filter(ids => new Set(ids).size !== ids.length).length;
      if (thin.length || dup) return {status: 'FAIL', reason: thin.length ? 'card-without-3of3' : 'two-cards-one-cluster', detail: `${thin.length} card(s) without 3 of 3; ${dup} slot(s) with a duplicate cluster card`};
      return {status: 'PASS', reason: cards.length ? `${cards.length}-cards` : 'no-cards', detail: cards.length ? `${cards.length} card(s), all 3 of 3` : 'no finding reached E2 on the clean build (no card)'};
    });
  }
  if (o.iosUdid) await iosArmsRows(c, 'p2', P2_ARMS, o.slotMinutes);
  await nepoliveLaneCheck(c, 'p2.nepolive', 'R2');
}

/** The P2 arms (Android rows, and the iOS rows with `--ios-udid`). */
const P2_ARMS: {name: string; over: Record<string, unknown>}[] = [
  {name: 'm9-baseline', over: {profile: 'm9-baseline'}}, {name: 'w10', over: {profile: 'w10'}}, {name: 'w10+L2L3', over: {profile: 'w10', rankLevels: ['L2', 'L3']}},
];

/**
 * Why an iOS simulator row cannot run here (null: it can): lane `local` only (the simulator reaches the fixture on the
 * Mac's loopback), macOS, one virtual device at a time (no AVD among the chosen devices) and the 2 GiB floor.
 */
export async function iosGuard(c: Pick<Ctx, 'o' | 'devices'>, opts: {checkRam: boolean}): Promise<{reason: string; missing: string; detail?: string} | null> {
  if (c.o.lane !== 'local') return {reason: 'ios-lane-local-only', missing: 'iOS simulator rows run on lane local only (the fixture on the Mac loopback); drop --ios-udid or use --lane local'};
  if (c.devices.some(d => d.kind === 'emulator')) return {reason: 'one-virtual-device', missing: 'an AVD is among the chosen devices: at most one virtual device runs at a time; choose physical phones with --devices for the iOS rows'};
  if (!c.o.dryRun && process.platform !== 'darwin') return {reason: 'not-macos', missing: 'iOS simulator rows run on the Mac (mac-lab)'};
  if (opts.checkRam) {
    const avail = await availableMemory();
    if (avail < MIN_FREE_RAM_BYTES) return {reason: 'ram-low', missing: 'close apps until ≥ 2 GiB is available before the simulator runs', detail: GiB(avail) + ' available'};
  }
  return null;
}

/** The same arms on the iOS simulator through the companion driver, reported as separate rows (`platform: ios`). */
async function iosArmsRows(c: Ctx, prefix: string, arms: {name: string; over: Record<string, unknown>}[], minutes: number) {
  const {run, o} = c;
  const udid = o.iosUdid!;
  run.plan.push(`iOS rows: the same ${arms.length} arms on simulator ${last4(udid)} through the companion driver (core loop, ${o.seeds} seeds, ${minutes}-minute slots), lane local, clean iOS build, reported as rows with platform ios`);
  const blocked = await iosGuard(c, {checkRam: !o.dryRun});
  if (blocked) {
    run.add({id: `${prefix}.ios`, title: `iOS simulator rows (${arms.map(a => a.name).join(', ')})`, bars: ['R1', 'H1'], ...BLOCK(blocked.reason, blocked.missing, blocked.detail)});
    return;
  }
  if (o.dryRun) {
    run.add({id: `${prefix}.ios`, title: `iOS simulator rows: ${arms.length} arms × ${o.seeds} seeds × ${minutes} min (platform: ios)`, bars: ['R1', 'H1'],
      ...PLAN(`clean iOS simulator build (fixture.ios-sim-clean); companion driver on simulator ${last4(udid)}; lane local; ≥ 2 GiB available; no AVD at the same time; grant from .state/ios-grants.json`)});
    return;
  }
  const build = await fixture(c, {plants: false, iosClean: true});
  if (!build?.iosAppClean) {
    run.add({id: `${prefix}.ios`, title: 'iOS simulator rows', bars: ['R1', 'H1'], ...BLOCK('ios-build-missing', 'the clean iOS simulator build failed or was skipped (see fixture.ios-sim-clean)')});
    return;
  }
  const {exploreOnceIos} = await import('./harness-ios.ts');
  const rows: {platform: 'ios'; arm: string; seed: number; routes: number; states: number; status: string; ms: number; reward?: number}[] = [];
  await withBackend('clean', async b => {
    for (let i = 0; i < o.seeds; i++) {
      const seed = o.seedStart + i;
      for (const a of (i % 2 ? [...arms].reverse() : arms)) {
        await b.reset({plants: 'clean'});
        try {
          const r = await exploreOnceIos({udid, bundleId: FIXTURE_PACKAGE, app: build.iosAppClean!, profile: (a.over.profile as any) ?? 'm9-baseline', rankLevels: a.over.rankLevels as any,
            seed, maxSteps: o.steps, maxMinutes: minutes, creds: FIXTURE_ACCOUNTS.userA, authenticate: true, outDir: path.join(run.dir, 'ios', a.name, `seed-${seed}`)});
          rows.push({platform: 'ios', arm: a.name, seed, routes: r.tapRoutes.length, states: r.states, status: r.status, ms: r.ms, ...(r.reward ? {reward: r.reward.total} : {})});
          run.write(`ios/${a.name}/seed-${seed}/outcome.json`, r);
        } catch (e: any) {
          rows.push({platform: 'ios', arm: a.name, seed, routes: NaN, states: NaN, status: 'error: ' + String(e?.message ?? e).slice(0, 160), ms: 0});
        }
        run.write(`${prefix}-ios-rows.json`, rows);
      }
    }
  });
  await run.check(`${prefix}.ios`, `iOS simulator rows: routes per arm (platform: ios)`, ['R1', 'H1'], async () => {
    const {ratioOfMediansCI} = await import('../../packages/contracts/src/experiment-stats.ts');
    const ok = (arm: string) => rows.filter(r => r.arm === arm && Number.isFinite(r.routes)).map(r => ({seed: r.seed, value: r.routes}));
    const w = ok('w10'), b = ok('m9-baseline');
    if (!w.length || !b.length) return {status: 'FAIL', reason: 'no-completed-slots', detail: rows.map(r => `${r.arm}/${r.seed}: ${r.status}`).join('; ').slice(0, 400)};
    const ci = ratioOfMediansCI(w, b);
    const stats = {platform: 'ios', medians: Object.fromEntries(arms.map(a => [a.name, median(ok(a.name).map(x => x.value))])), ratioW10VsBaseline: ci};
    run.write(`${prefix}-ios-stats.json`, stats);
    return {status: 'PASS', reason: 'measured', data: stats, detail: `platform ios: ${arms.map(a => `${a.name} median ${stats.medians[a.name]}`).join(', ')}; w10/m9 ratio ${ci.point?.toFixed(2)} [${ci.lo.toFixed(2)}, ${ci.hi.toFixed(2)}]`};
  });
}

/** P3 arms: off, the plain learner (`learning: true`) and the opt-in tiered learner; each learning arm has its own store. */
export const P3_ARMS = (store: string): {name: string; over: Record<string, unknown>}[] => [
  {name: 'learner-off', over: {learning: false}},
  {name: 'learner-on', over: {learning: true, targetId: store}},
  {name: 'learner-tiered', over: {learning: 'tiered', targetId: store}},
];

async function P3(c: Ctx) {
  const {run, o} = c;
  const minutes = Math.min(o.slotMinutes, 6);
  run.plan.push(`learner off vs on vs tiered (cfg.learning false / true / 'tiered'), m9-baseline profile, device 1, ${o.seeds} seeds per arm, ${minutes}-minute slots; each learning arm keeps its own fresh learner store across its seeds; difference of medians (states, routes) against learner-off with a paired 95% interval, reported whatever it shows`);
  const build = await fixture(c, {plants: false});
  if (o.dryRun) {
    run.add({id: 'p3.fixture', title: `learner on/off on the fixture, ${o.seeds} seeds per arm`, bars: ['I6'], ...PLAN('direct harness on device 1')});
    run.add({id: 'p3.tiered', title: `tiered learner vs off on the fixture, ${o.seeds} seeds per arm`, bars: ['I6'], ...PLAN('direct harness on device 1, same slots as p3.fixture')});
    await nepoliveLaneCheck(c, 'p3.nepolive', 'I6');
    return;
  }
  if (!build) return;
  const store = `x10-p3-${run.id}`;
  const res = await armsRun(c, build, P3_ARMS(store), minutes);
  const {differenceOfMediansCI} = await import('../../packages/contracts/src/experiment-stats.ts');
  const s = (arm: string, k: 'states' | 'routes') => res[arm].filter(r => Number.isFinite(r[k])).map(r => ({seed: r.seed, value: r[k]}));
  const vsOff = (arm: string) => ({states: differenceOfMediansCI(s(arm, 'states'), s('learner-off', 'states')), routes: differenceOfMediansCI(s(arm, 'routes'), s('learner-off', 'routes'))});
  const stats: Record<string, unknown> = {store: `.state/learn/${store}-android.json`, tieredStore: `.state/learn/${store}-tiered-android.json`};
  const armCheck = (id: string, arm: string, title: string) => run.check(id, title, ['I6'], async () => {
    if (!s(arm, 'states').length || !s('learner-off', 'states').length) return {status: 'FAIL', reason: 'no-completed-slots', detail: JSON.stringify(res).slice(0, 300)};
    const {states, routes} = vsOff(arm);
    if (arm === 'learner-on') Object.assign(stats, {states, routes});
    else stats[arm] = {states, routes};
    run.write('p3-stats.json', stats);
    return {status: 'PASS', reason: 'measured', detail: `${arm} vs learner-off: states Δ ${states.point} [${states.lo}, ${states.hi}]; routes Δ ${routes.point} [${routes.lo}, ${routes.hi}] (fixture; I6 itself names NepoLive)${envSummary(res) ? `. Slots: ${envSummary(res)}` : ''}`};
  });
  await armCheck('p3.fixture', 'learner-on', 'learner on/off on the fixture (interval reported whatever it shows)');
  await armCheck('p3.tiered', 'learner-tiered', 'tiered learner vs off on the fixture (interval reported whatever it shows)');
  await nepoliveLaneCheck(c, 'p3.nepolive', 'I6');
}

async function P4(c: Ctx) {
  const {run, o} = c;
  const caps = c.caps!;
  run.plan.push('fixture scenarios (fixtures/ta-bench-mobile/scenarios) across 2 Android phones in same-worker mode through the registered Android scenario driver, 3 of 3 clean restores each; Android + iOS simulator via cross-worker mode; NepoLive scenarios on a synthetic lane only');
  await run.check('p4.devices', 'two Android devices for a pair', ['M2', 'M3'], () => o.dryRun ? PLAN('needs 2 granted Android devices')
    : c.devices.length >= 2 ? {status: 'PASS', reason: `${c.devices.length} devices`} : BLOCK('one-device', 'connect a second Android phone (or one ta-* AVD) and grant it'));
  await run.check('p4.scenario-docs', 'scenario documents validate', ['M2'], async () => {
    const contracts = await import('../../packages/contracts/src/index.ts');
    const dir = path.join(repoRoot, 'targets/nepolive/scenarios');
    const nepo = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => ({f, v: contracts.validateScenario(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))}));
    const bad = [...caps.fixtureScenarios.filter(s => !s.valid).map(s => s.file), ...nepo.filter(n => !n.v.ok).map(n => n.f)];
    return bad.length ? {status: 'FAIL', reason: 'invalid-scenario', detail: bad.join(', ')} : {status: 'PASS', reason: 'valid', detail: `${caps.fixtureScenarios.length} fixture-side, ${nepo.length} NepoLive`};
  });
  await run.check('p4.fixture-scenarios', 'scenarios written against the ta-bench-mobile routes', ['M2'], () => {
    const fit = caps.fixtureScenarios.filter(s => s.routesInFixture && s.valid);
    return fit.length ? {status: 'PASS', reason: `${fit.length} fit`, detail: fit.map(s => s.id).join(', ')}
      : BLOCK('no-fixture-scenarios', 'scenario documents for the ta-bench-mobile app (routes such as /me/wallet, /discover/user/:userId, /inbox/thread/:threadId); the existing fixture scenarios target the in-memory fake-social backend', caps.fixtureScenarios.map(s => `${s.id}: ${s.unknownRoutes.join(' ')}`).join('; '));
  });
  await run.check('p4.android-driver', 'an Android scenario driver adapter is registered', ['M2', 'M3'], () => caps.scenarioDrivers.includes('android')
    ? {status: 'PASS', reason: 'registered'}
    : BLOCK('driver-unavailable', 'registerScenarioDriver("android", …) wrapping AndroidExploreDriver (packages/worker/src/engines/scenario/index.ts): mobile-scenario returns blocked driver-unavailable on devices', `registered: ${caps.scenarioDrivers.join(', ') || 'none'} (${caps.scenarioDriverProbe}; worker start registers: ${caps.workerRegistersScenarioDrivers})`));
  await run.check('p4.cross-worker-ios', 'Android + iOS simulator through cross-worker mode', ['M3', 'M4'], () => caps.scenarioDrivers.includes('ios')
    ? {status: 'PASS', reason: 'registered'}
    : BLOCK('ios-driver-unavailable', 'iOS roles run cross-worker only (a session-mobile child job on the companion host); that needs a fixture iOS grant (scripts/ios-device.ts grant <udid> --bundle-id internal.testingagent.pilot --kind simulator) and the fixture project registered on the coordinator (`bin/testingagent project add --file targets/ta-bench-mobile/project.json`)', `registered: ${caps.scenarioDrivers.join(', ') || 'none'}`));
  await run.check('p4.coordinator-path', 'mobile-scenario jobs can target the fixture through the coordinator', ['M2'], () => caps.fixtureProject
    ? {status: 'PASS', reason: 'project', detail: `${caps.fixtureProject} (register it on Contabo with \`bin/testingagent project add --file targets/ta-bench-mobile/project.json\`; jobs pass --package internal.testingagent.pilot)`}
    : BLOCK('no-fixture-project', 'a targets/<fixture>/project.json with a Flutter target for internal.testingagent.pilot on a synthetic lane, registered with `bin/testingagent project add` on Contabo'));
  await run.check('p4.nepolive', 'NepoLive scenarios on a synthetic lane', ['M3'], async () => {
    if (o.dryRun) return PLAN('qa-clone forward + driver adapter');
    const qa = await loopbackTls(9443);
    return BLOCK('nepolive-scenarios-blocked', [qa.ok ? '' : 'qa-clone forward 127.0.0.1:9443 (M4.2)', caps.scenarioDrivers.includes('android') ? '' : 'Android scenario driver adapter'].filter(Boolean).join(' + ') || 'create mobile-scenario jobs from Contabo on qa-clone');
  });
  await fixtureScenarioRuns(c);
}

/** The fixture scenarios on two granted Android phones (same-worker mode, the registered Android scenario driver). */
async function fixtureScenarioRuns(c: Ctx) {
  const {run, o} = c;
  const caps = c.caps!;
  const docs = caps.fixtureScenarios.filter(s => s.file.startsWith('fixtures/ta-bench-mobile/scenarios/') && s.valid && s.routesInFixture);
  const RESTORES = 3;
  if (o.dryRun) {
    run.add({id: 'p4.fixture-run', title: `${docs.length} fixture scenarios × ${RESTORES} clean restores on 2 Android phones`, bars: ['M2'], ...PLAN('same-worker mode, registered Android scenario driver, clean build, backend reset + app data cleared before each run, fixture probes on loopback')});
    run.add({id: 'p4.clean-false-alarms', title: 'no cross-device finding on the clean runs (frozen Suite D matcher)', bars: ['M1'], ...PLAN('scored from the runs of p4.fixture-run')});
    return;
  }
  const granted = c.devices.filter(d => c.grants && hasDeviceGrant(c.grants, d.serial, FIXTURE_PACKAGE));
  const workerFree = run.checks.find(x => x.id === 'worker.process')?.status === 'PASS';
  const block = !caps.scenarioDrivers.includes('android') ? BLOCK('driver-unavailable', 'see p4.android-driver')
    : !docs.length ? BLOCK('no-fixture-scenarios', 'see p4.fixture-scenarios')
    : granted.length < 2 ? BLOCK('two-granted-devices', `two Android phones with the grant for ${FIXTURE_PACKAGE} (on Contabo: bin/testingagent device grant <serial> --package ${FIXTURE_PACKAGE})`, `${granted.length} granted of ${c.devices.length} chosen`)
    : !workerFree ? BLOCK('worker-running', 'see worker.process') : null;
  if (block) {
    run.add({id: 'p4.fixture-run', title: 'fixture scenarios on 2 Android phones', bars: ['M2'], ...block});
    return;
  }
  const build = await fixture(c, {plants: false});
  if (!build) return;
  const pair = granted.slice(0, 2);
  const {runScenarioJob} = await import('../../packages/worker/src/engines/scenario/index.ts');
  const {registerWorkerScenarioDrivers} = await import('../../packages/worker/src/engines/scenario/android-driver.ts');
  const {fixtureProbes} = await import('./fixture-probes.ts');
  const {installApk} = await import('./harness.ts');
  registerWorkerScenarioDrivers();
  const project = JSON.parse(fs.readFileSync(path.join(repoRoot, caps.fixtureProject ?? 'targets/ta-bench-mobile/project.json'), 'utf8'));
  const results: {scenario: string; restore: number; status: string; summary: string; findings: number; ms: number}[] = [];
  const runs: unknown[] = [];
  await run.check('p4.fixture-run', `fixture scenarios × ${RESTORES} clean restores on 2 Android phones`, ['M2'], () => withBackend('clean', async b => {
    for (const d of pair) await withDevice(c, d, h => installApk(h, build.apks.clean!));
    const probes = fixtureProbes(`http://127.0.0.1:${b.port}`, FIXTURE_SCENARIO_ACCOUNTS);
    for (const doc of docs) {
      const scenario = JSON.parse(fs.readFileSync(path.join(repoRoot, doc.file), 'utf8'));
      const roles: string[] = scenario.roles.map((r: {id: string}) => r.id);
      for (let i = 1; i <= RESTORES; i++) {
        await b.reset({plants: 'clean'});
        const job = {
          id: crypto.randomUUID(), engine: 'mobile-scenario', device_id: pair[0].serial, packageName: FIXTURE_PACKAGE,
          project: {name: project.name, targets: project.targets},
          environment: {name: 'local', kind: 'local', config: {origin: `http://127.0.0.1:${FIXTURE_PORT}`}, safety: {allowClearState: true}},
          input: {scenario, mode: 'same-worker', clearState: true, devices: roles.map((role, k) => ({role, deviceId: pair[k].serial}))},
        };
        const t0 = Date.now();
        try {
          const out = await runScenarioJob(job, undefined, {}, {backend: probes, accounts: FIXTURE_SCENARIO_ACCOUNTS});
          const r = 'result' in out ? out.result : undefined;
          results.push({scenario: doc.id, restore: i, status: r?.verdict ?? 'blocked', summary: (r?.summary ?? ('blocked' in out ? out.blocked.summary : '')).slice(0, 240), findings: r?.findings.length ?? 0, ms: Date.now() - t0});
          run.write(`scenarios/${doc.id}/run-${i}.json`, r ?? ('blocked' in out ? out.blocked : {}));
          if (r) runs.push(r);
        } catch (e: any) {
          results.push({scenario: doc.id, restore: i, status: 'error', summary: String(e?.message ?? e).slice(0, 240), findings: 0, ms: Date.now() - t0});
        }
        run.write('p4-scenarios.json', results);
      }
    }
    const per = docs.map(d => ({id: d.id, passed: results.filter(r => r.scenario === d.id && r.status === 'passed').length}));
    const all = per.every(p => p.passed === RESTORES);
    const detail = per.map(p => `${p.id} ${p.passed}/${RESTORES}`).join(', ') + `; failures: ${results.filter(r => r.status !== 'passed').slice(0, 4).map(r => `${r.scenario}#${r.restore} ${r.status}: ${r.summary}`).join(' | ') || 'none'}`;
    return all ? {status: 'PASS', reason: `${per.length}-scenarios-3-of-3`, detail} : {status: 'FAIL', reason: 'not-3-of-3', detail};
  }));
  await run.check('p4.clean-false-alarms', 'no cross-device finding on the clean runs (frozen Suite D matcher, E0 and up)', ['M1'], async () => {
    const r = await scoreFindings(c, 'matcher-p4', runs, {suite: 'D', minLevel: 'E0'});
    return r.scoredFindings ? {status: 'FAIL', reason: 'false-alarm-on-clean', detail: `${r.scoredFindings} finding(s) on the clean build: ${r.findings.slice(0, 4).map(f => f.signature).join(', ')}`}
      : {status: 'PASS', reason: 'none', detail: `${runs.length} completed clean runs, 0 findings`};
  });
}

async function P5(c: Ctx) {
  const {run, o} = c;
  const plants = realismOnlyPlants(openPlants(repoRoot));
  run.plan.push(`per device: realism gate (physical phones: no Home/app-switch, OD-12); ${plants.length} realism-only open plants × ${o.seeds} paired seeds: case on planted build must fail, same case on clean build must pass (H2 on-arm, H3)`);
  const {realismCasesFor, realismCase, compileSteps} = await import('../../packages/worker/src/engines/flutter/realism/index.ts');
  const gateDevices = o.dryRun && !c.devices.length ? [{serial: 'DRYRUN-PHONE-0000', kind: 'physical' as const, state: 'device'}] : c.devices;
  for (const d of gateDevices) {
    await run.check(`p5.gate.${last4(d.serial)}`, `realism gate on ${d.kind} ${last4(d.serial)}`, ['H2', 'H3'], () => {
      const dev = {physical: d.kind === 'physical', platform: 'android' as const, lane: o.lane};
      const sel = realismCasesFor(dev, {osControl: d.kind === 'emulator'});
      const probe = compileSteps([{op: 'background', holdMs: 1000} as any, {op: 'interrupt', holdMs: 500} as any], dev, {osControl: true});
      const osPress = probe.some((s: any) => s.op === 'os');
      if (dev.physical && (osPress || sel.lifecycleMode !== 'in-app-signal')) return {status: 'FAIL', reason: 'os-press-on-phone', detail: 'a real Home/app-switch press would reach a physical phone (OD-12)'};
      run.write(`p5-gate-${last4(d.serial).slice(1)}.json`, {allowed: sel.allowed.map(x => x.id), refused: sel.refused, lifecycleMode: sel.lifecycleMode});
      return {status: 'PASS', reason: sel.lifecycleMode, detail: `${sel.allowed.length} allowed, ${sel.refused.length} refused; abstract background/interrupt compile to ${osPress ? 'OS presses (emulator)' : 'the in-app lifecycle signal'}`};
    });
  }
  const loopArms = c.caps!.realismInLoop
    ? undefined
    : BLOCK('off-arm-unscorable', 'realism cases are not invoked from the explore loop at this commit (the off arm is a w10 explore run with the case disabled)');
  const build = await fixture(c, {plants: true});
  const loopMinutes = Math.min(o.slotMinutes, 2), loopSteps = Math.min(o.steps, 30), cleanMinutes = Math.min(o.slotMinutes, 6);
  run.plan.push(`explore loop (X6.4): per realism-only open plant, ${o.seeds} paired seeds, w10 with its case on (rate 1) vs off on the planted build, ${loopMinutes}-minute slots from the plant's screen, ABAB; scored by the frozen Suite C/D matcher (H2). Then w10 with every case on (rate 0.3) on the clean build, ${o.seeds} × ${cleanMinutes} min (H3)`);
  if (o.dryRun) {
    run.add({id: 'p5.h2-on', title: `case on: ${plants.length} realism-only plants × ${o.seeds} seeds fail on the planted build`, bars: ['H2'], ...PLAN('direct harness, in-app lifecycle signal, fixture /__faults for class D')});
    run.add({id: 'p5.h3-clean', title: 'same cases on the clean build: no realism-caused finding', bars: ['H3'], ...PLAN('paired with p5.h2-on')});
    run.add({id: 'p5.matcher-on', title: 'case on: realism failures matched to plants by the frozen Suite C matcher', bars: ['H2'], ...PLAN('scored from p5.h2-on')});
    run.add({id: 'p5.h2-off', title: 'case off: plants missed without their case (explore loop, paired seeds)', bars: ['H2'], ...(loopArms ?? PLAN(`w10 explore loop, realism off vs the plant's case on, ${o.seeds} paired seeds × ${plants.length} plants`))});
    run.add({id: 'p5.h2-loop', title: `H2 (open set): plants found with the case on and missed with it off on all ${o.seeds} seeds`, bars: ['H2'], ...(loopArms ?? PLAN(`${plants.length} open realism-only plants; the ${Math.max(0, H2_REALISM_PLANTS - plants.length)} held-out ones are scored only at G10-code`))});
    run.add({id: 'p5.h3-loop', title: `no realism-caused finding on ${o.seeds} clean explore runs with every case on`, bars: ['H3'], ...(loopArms ?? PLAN('w10, realism all, clean build'))});
    return;
  }
  if (!build) return;
  const {realismDriver, signIn, fixtureNetworkShaper} = await import('./harness.ts');
  const {runRealismCase} = await import('../../packages/worker/src/engines/flutter/realism/index.ts');
  const {humanInputFor} = await import('../../packages/worker/src/engines/flutter/explore-human.ts');
  const d = c.devices[0];
  const concrete = (r: string) => r.replace(/:[A-Za-z]+/g, '1');
  const runArm = (apk: string, serverPlants: string) => withBackend(serverPlants, b => withDevice(c, d, async h => {
    const {installApk} = await import('./harness.ts');
    await installApk(h, apk);
    await h.driver.clearPackage();
    await h.driver.launchAndWait(true);
    if (!(await signIn(h.driver, FIXTURE_ACCOUNTS.userA))) throw Error('fixture sign-in failed');
    const out: Record<string, {seed: number; status: string; details: string[]}[]> = {};
    for (const p of plants) {
      const rc = realismCase(String(p.realismCase!.number));
      out[p.id] = [];
      for (let i = 0; i < o.seeds; i++) {
        const seed = o.seedStart + i;
        if (!rc) { out[p.id].push({seed, status: 'missing-case', details: []}); continue; }
        await b.reset({plants: serverPlants});
        await h.driver.launchAndWait(true);
        if (p.route) await h.driver.navigate(concrete(p.route));
        const rd = await realismDriver(h.driver);
        const r = await runRealismCase(rc, {
          device: {physical: d.kind === 'physical', platform: 'android', lane: o.lane}, driver: rd.driver, display: rd.display,
          network: fixtureNetworkShaper(b.control), human: humanInputFor('android', 'human', 'careful', seed),
          inputs: {signIn: {identifier: FIXTURE_ACCOUNTS.userA.email, secret: FIXTURE_ACCOUNTS.userA.password}},
        } as any);
        out[p.id].push({seed, status: r.status, details: r.details.slice(0, 6)});
      }
    }
    return out;
  }));
  const planted = await runArm(build.apks.plants!, 'all');
  const clean = await runArm(build.apks.clean!, 'clean');
  run.write('p5-realism.json', {planted, clean});
  await run.check('p5.h2-on', `case on: realism-only plants found on the planted build (${o.seeds} paired seeds)`, ['H2'], () => {
    const found = plants.filter(p => planted[p.id]?.filter(x => x.status === 'failed').length === o.seeds);
    const notRun = plants.filter(p => !planted[p.id]?.some(x => x.status === 'failed' || x.status === 'passed'));
    return {status: found.length ? 'PASS' : 'FAIL', reason: `${found.length}/${plants.length}-found`, detail: `found on all seeds: ${found.map(p => p.id).join(', ') || 'none'}; not run (refused / not applicable / missing capability): ${notRun.map(p => `${p.id}=${planted[p.id]?.[0]?.status}`).join(', ') || 'none'}. Bar H2 counts 12 realism-only plants incl. held-out; this is the open set only.`};
  });
  await run.check('p5.h3-clean', 'same cases on the clean build: no realism-caused finding (levels reported, B2)', ['H3', 'B2'], () => {
    const fired = plants.filter(p => clean[p.id]?.some(x => x.status === 'failed'));
    // Same level rule as p5.matcher-on: E1 when every paired seed failed, else E0. A realism case run is not a clean-room
    // replay of a recorded recipe, so these findings never reach E2 here (B2 counts E2+ only).
    const levels = levelCounts(fired.map(p => ({level: clean[p.id].filter(x => x.status === 'failed').length === o.seeds ? 'E1' : 'E0'})));
    run.write('p5-clean-levels.json', levels);
    return fired.length ? {status: 'FAIL', reason: 'realism-caused-finding', detail: `${fired.map(p => p.id).join(', ')}; levels ${fmtLevels(levels)} (none at E2+: no clean-room replay in P5)`}
      : {status: 'PASS', reason: 'none', detail: `${plants.length} cases × ${o.seeds} seeds on the clean build; levels ${fmtLevels(levels)}`};
  });
  // Frozen Suite C matcher over the planted arm: a case failure is a finding (family from the case's invariant, route
  // where it ran, E1 when every paired seed failed, else E0). Recall is reported; H2 itself needs the off arm and E2.
  await run.check('p5.matcher-on', 'case on: realism failures matched to plants by the frozen Suite C matcher', ['H2'], async () => {
    const findings = plants.flatMap(p => {
      const fails = planted[p.id]?.filter(x => x.status === 'failed').length ?? 0;
      const route = p.route ? concrete(p.route) : null;
      return fails ? [{source: 'realism', realismCase: p.realismCase!.number, route, signature: `realism/RC${p.realismCase!.number}@${route}`, level: fails === o.seeds ? 'E1' : 'E0'}] : [];
    });
    const r = await scoreFindings(c, 'matcher-p5', [{findings}], {suite: 'CD', minLevel: 'E0'});
    const realismIds = new Set(plants.map(p => p.id));
    const hit = r.foundIds.filter(id => realismIds.has(id));
    return {status: 'PASS', reason: `${hit.length}/${plants.length}-matched`, detail: `${findings.length} case failure(s) → ${hit.length} realism-only plants matched (${hit.join(', ') || 'none'}), ${r.falseAlarms} false alarm(s); levels E0/E1 only (no clean-room replay here)`};
  });

  if (loopArms) {
    for (const id of ['p5.h2-off', 'p5.h2-loop', 'p5.h3-loop']) run.add({id, title: id === 'p5.h3-loop' ? 'clean explore runs with realism on' : 'case on vs off in the explore loop', bars: [id === 'p5.h3-loop' ? 'H3' : 'H2'], ...loopArms});
    return;
  }
  // ---- X6.4: case on vs case off inside the explore loop (paired seeds, same planted build, same start screen) ----
  const {exploreOnce} = await import('./harness.ts');
  type LoopRun = {seed: number; arm: 'on' | 'off'; status: string; findings: unknown[]; realism?: unknown; error?: string};
  const realismEnv = (b: Backend) => ({network: fixtureNetworkShaper(b.control), inputs: {signIn: {identifier: FIXTURE_ACCOUNTS.userA.email, secret: FIXTURE_ACCOUNTS.userA.password}}});
  const loopRuns: Record<string, LoopRun[]> = Object.fromEntries(plants.map(p => [p.id, []]));
  await withBackend('all', b => withDevice(c, d, async h => {
    for (const p of plants) {
      const rcId = `RC${String(p.realismCase!.number).padStart(2, '0')}`;
      for (let i = 0; i < o.seeds; i++) {
        const seed = o.seedStart + i;
        for (const arm of (i % 2 ? ['off', 'on'] : ['on', 'off']) as ('on' | 'off')[]) {
          await b.reset({plants: 'all'});
          try {
            const r = await exploreOnce(h, exploreOpts(c, {
              apk: build.apks.plants!, profile: 'w10', seed, maxSteps: loopSteps, maxMinutes: loopMinutes, lane: o.lane, startRoute: p.route ? concrete(p.route) : undefined,
              realism: arm === 'on' ? {cases: [rcId], rate: 1, seed} : {cases: 'off'}, realismEnv: realismEnv(b),
              outDir: path.join(run.dir, 'loop', p.id, `${arm}-seed-${seed}`),
            }));
            loopRuns[p.id].push({seed, arm, status: r.status, findings: realismFindingsForMatcher(r.findings), realism: r.realism});
          } catch (e: any) {
            loopRuns[p.id].push({seed, arm, status: 'error', findings: [], error: String(e?.message ?? e).slice(0, 160)});
          }
          run.write('p5-loop.json', loopRuns);
        }
      }
    }
  }));
  // Per plant and seed: did the frozen matcher match this plant in that run's findings?
  const table: P5PlantRow[] = [];
  for (const p of plants) {
    const row: P5PlantRow = {id: p.id, realismCase: p.realismCase!.number, on: [], off: [], errors: 0};
    for (const r of loopRuns[p.id]) {
      if (r.status === 'error') { row.errors++; continue; }
      const scored = await scoreFindings(c, `matcher-p5-loop/${p.id}-${r.arm}-${r.seed}`, [{findings: r.findings}], {suite: 'CD', minLevel: 'E0'});
      row[r.arm].push(scored.foundIds.includes(p.id));
    }
    table.push(row);
  }
  run.write('p5-loop-table.json', table);
  await run.check('p5.h2-off', 'case off: plants missed without their case (explore loop, paired seeds)', ['H2'], () => {
    const missedAll = table.filter(t => t.off.length === o.seeds && t.off.every(x => !x));
    const errors = table.reduce((n, t) => n + t.errors, 0);
    return {status: errors ? 'FAIL' : 'PASS', reason: errors ? 'loop-run-errors' : `${missedAll.length}/${plants.length}-missed-off`, data: table,
      detail: table.map(t => `${t.id} (RC${t.realismCase}): found-on ${t.on.filter(Boolean).length}/${t.on.length}, missed-off ${t.off.filter(x => !x).length}/${t.off.length}${t.errors ? `, ${t.errors} error(s)` : ''}`).join('; ')};
  });
  await run.check('p5.h2-loop', `H2 (open set): plants found with the case on and missed with it off on all ${o.seeds} seeds`, ['H2'], () => {
    const v = p5H2Verdict(table, o.seeds, plants.length);
    return {status: v.status, reason: v.reason, data: v, detail: v.detail};
  });
  // H3 in the loop: every case on, clean build; a realism finding there is caused by a case (the build is clean).
  const cleanRuns: LoopRun[] = [];
  await withBackend('clean', b => withDevice(c, d, async h => {
    for (let i = 0; i < o.seeds; i++) {
      const seed = o.seedStart + i;
      await b.reset({plants: 'clean'});
      try {
        const r = await exploreOnce(h, exploreOpts(c, {
          apk: build.apks.clean!, profile: 'w10', seed, maxMinutes: cleanMinutes, lane: o.lane, realism: {cases: 'all', rate: 0.3, seed, maxFirings: 40}, realismEnv: realismEnv(b),
          outDir: path.join(run.dir, 'loop-clean', `seed-${seed}`),
        }));
        cleanRuns.push({seed, arm: 'on', status: r.status, findings: realismFindingsForMatcher(r.findings), realism: r.realism});
      } catch (e: any) {
        cleanRuns.push({seed, arm: 'on', status: 'error', findings: [], error: String(e?.message ?? e).slice(0, 160)});
      }
      run.write('p5-loop-clean.json', cleanRuns);
    }
  }));
  await run.check('p5.h3-loop', `no realism-caused finding on ${o.seeds} clean explore runs with every case on`, ['H3'], () => {
    const errors = cleanRuns.filter(r => r.status === 'error');
    const caused = cleanRuns.flatMap(r => (r.findings as any[]).filter(f => f?.source === 'realism').map(f => `seed ${r.seed}: ${f.signature}`));
    const fired = cleanRuns.reduce((n, r: any) => n + (r.realism?.firings?.filter((f: any) => f.status === 'passed' || f.status === 'failed').length ?? 0), 0);
    if (errors.length) return {status: 'FAIL', reason: 'loop-run-errors', detail: errors.map(r => `seed ${r.seed}: ${r.error}`).join('; ')};
    if (!fired) return {status: 'FAIL', reason: 'no-case-ran', detail: 'no realism case ran to a verdict on the clean runs; H3 cannot be claimed from zero firings'};
    return caused.length ? {status: 'FAIL', reason: 'realism-caused-finding', detail: caused.slice(0, 8).join('; ')}
      : {status: 'PASS', reason: 'none', detail: `${cleanRuns.length} clean runs, ${fired} case(s) ran to a verdict, 0 realism findings`};
  });
}

async function P6(c: Ctx) {
  const {run, o} = c;
  run.plan.push(`${o.soakMinutes} min unattended across every granted device in parallel: back-to-back ${o.slotMinutes}-minute slots (profiles alternate), recovery events, packet memory, reverse mappings released`);
  const build = await fixture(c, {plants: false});
  if (o.dryRun) {
    run.add({id: 'p6.slots', title: '≥ 95% of slots finish or block with a named class', bars: ['A3'], ...PLAN(`${o.soakMinutes} min`)});
    run.add({id: 'p6.memory', title: 'packet memory growth < 20%', bars: ['A3'], ...PLAN('rss sampled every minute')});
    run.add({id: 'p6.recovery', title: 'recovery events logged', bars: ['A3'], ...PLAN('foreground recoveries, app crashes, device losses')});
    run.add({id: 'p6.lease', title: 'no orphaned lease', bars: ['A3'], ...PLAN('reverse mappings and the packet lock released; coordinator leases need coordinator jobs')});
    if (o.iosUdid) {
      const g = await iosGuard(c, {checkRam: false});
      run.add({id: 'p6.ios', title: `iOS simulator soak slots in parallel (platform: ios)`, bars: ['A3'], ...(g ? BLOCK(g.reason, g.missing, g.detail) : PLAN(`companion driver on simulator ${last4(o.iosUdid)}, back-to-back slots, profiles alternate`))});
    }
    return;
  }
  if (!build) return;
  const {exploreOnce, openDevice} = await import('./harness.ts');
  const deadline = Date.now() + o.soakMinutes * 60_000;
  const slots: {device: string; slot: number; status: string; summary: string; ms: number; recoveries: number; crashes: number; error?: string}[] = [];
  const rss: {at: string; rssMiB: number}[] = [];
  const sampler = setInterval(() => rss.push({at: new Date().toISOString(), rssMiB: Math.round(process.memoryUsage().rss / 1024 ** 2)}), 60_000);
  // iOS simulator slots run beside the phones (one virtual device, lane local, 2 GiB floor checked first).
  const iosBlock = o.iosUdid ? await iosGuard(c, {checkRam: true}) : null;
  const iosBuild = o.iosUdid && !iosBlock ? await fixture(c, {plants: false, iosClean: true}) : undefined;
  const iosLoop = async () => {
    if (!o.iosUdid || iosBlock || !iosBuild?.iosAppClean) return;
    const {exploreOnceIos} = await import('./harness-ios.ts');
    for (let slot = 1; Date.now() + 60_000 < deadline; slot++) {
      const minutes = Math.max(1, Math.min(o.slotMinutes, (deadline - Date.now()) / 60_000 - 0.5));
      try {
        const r = await exploreOnceIos({udid: o.iosUdid, bundleId: FIXTURE_PACKAGE, app: iosBuild.iosAppClean, profile: slot % 2 ? 'm9-baseline' : 'w10', seed: o.seedStart + slot,
          maxSteps: o.steps, maxMinutes: minutes, creds: FIXTURE_ACCOUNTS.userA, authenticate: true, outDir: path.join(run.dir, 'ios', `slot-${slot}`)});
        slots.push({device: last4(o.iosUdid), slot, status: r.status, summary: r.summary.slice(0, 160), ms: r.ms, recoveries: r.driverStats.foregroundRecoveries ?? 0, crashes: r.driverStats.appExits ?? 0});
      } catch (e: any) {
        slots.push({device: last4(o.iosUdid), slot, status: 'error', summary: '', ms: 0, recoveries: 0, crashes: 0, error: String(e?.message ?? e).slice(0, 200)});
        await new Promise(r => setTimeout(r, 15_000));
      } finally {
        run.write('p6-slots.json', slots);
      }
    }
  };
  if (o.iosUdid) {
    run.add({id: 'p6.ios', title: 'iOS simulator soak slots in parallel (platform: ios)', bars: ['A3'],
      ...(iosBlock ? BLOCK(iosBlock.reason, iosBlock.missing, iosBlock.detail) : !iosBuild?.iosAppClean ? BLOCK('ios-build-missing', 'the clean iOS simulator build failed or was skipped (see fixture.ios-sim-clean)') : {status: 'PASS' as const, reason: 'scheduled', detail: 'slots are counted in p6.slots with the simulator last 4'})});
  }
  try {
    await withBackend('clean', b => Promise.all([iosLoop(), ...c.devices.map(async d => {
      for (let slot = 1; Date.now() + 60_000 < deadline; slot++) {
        const minutes = Math.max(1, Math.min(o.slotMinutes, (deadline - Date.now()) / 60_000 - 0.5));
        let h: any;
        try {
          h = await openDevice(d, FIXTURE_PACKAGE);
          await b.reset({plants: 'clean'}).catch(() => undefined);
          const r = await exploreOnce(h, exploreOpts(c, {apk: build.apks.clean, seed: o.seedStart + slot, profile: slot % 2 ? 'm9-baseline' : 'w10', maxMinutes: minutes, outDir: path.join(run.dir, last4(d.serial).slice(1), `slot-${slot}`)}));
          slots.push({device: last4(d.serial), slot, status: r.status, summary: r.summary.slice(0, 160), ms: r.ms, recoveries: r.driverStats.foregroundRecoveries ?? 0, crashes: r.driverStats.appCrashes ?? 0});
        } catch (e: any) {
          slots.push({device: last4(d.serial), slot, status: 'error', summary: '', ms: 0, recoveries: 0, crashes: 0, error: String(e?.message ?? e).slice(0, 200)});
          await new Promise(r => setTimeout(r, 15_000));
        } finally {
          await h?.close().catch(() => undefined);
          run.write('p6-slots.json', slots);
        }
      }
    })]));
  } finally { clearInterval(sampler); }
  run.write('p6-rss.json', rss);
  await run.check('p6.slots', '≥ 95% of slots finish or block with a named class', ['A3'], () => {
    const named = slots.filter(s => ['passed', 'failed'].includes(s.status) || (s.status === 'blocked' && s.summary.length > 0));
    const share = slots.length ? named.length / slots.length : 0;
    return {status: share >= 0.95 ? 'PASS' : 'FAIL', reason: `${(share * 100).toFixed(0)}%`, detail: `${named.length}/${slots.length} slots; errors: ${slots.filter(s => s.status === 'error').map(s => s.error).slice(0, 3).join(' | ') || 'none'}`};
  });
  await run.check('p6.memory', 'packet memory growth < 20%', ['A3'], () => {
    if (rss.length < 3) return {status: 'FAIL', reason: 'too-few-samples', detail: `${rss.length} samples`};
    const base = rss[Math.min(5, rss.length - 1)].rssMiB, end = rss.at(-1)!.rssMiB; // after warm-up (5 min)
    const growth = (end - base) / base;
    return {status: growth < 0.2 ? 'PASS' : 'FAIL', reason: `${(growth * 100).toFixed(1)}%`, detail: `${base} → ${end} MiB (packet process; the worker process is not running in direct mode)`};
  });
  await run.check('p6.recovery', 'recovery events logged', ['A3'], () => ({status: 'PASS', reason: 'logged', detail: `foreground recoveries ${slots.reduce((a, s) => a + s.recoveries, 0)}, app crashes ${slots.reduce((a, s) => a + s.crashes, 0)}, slot errors ${slots.filter(s => s.status === 'error').length}`}));
  await run.check('p6.lease', 'no orphaned lease', ['A3'], async () => {
    const {DeviceBroker} = await import('../../packages/worker/src/android/broker.ts');
    const left: string[] = [];
    for (const d of c.devices) {
      const r = await new DeviceBroker(d.serial, FIXTURE_PACKAGE).adb(['reverse', '--list']).catch(() => ({stdout: ''}));
      if (r.stdout.includes(`tcp:${FIXTURE_PORT}`)) left.push(last4(d.serial));
    }
    return left.length ? {status: 'FAIL', reason: 'reverse-left', detail: left.join(', ')}
      : BLOCK('coordinator-lease-unproven', 'direct mode takes no coordinator lease: the coordinator half of "no orphaned lease" needs the soak as coordinator jobs (fixture project on Contabo)', 'packet-side: every reverse mapping released');
  });
}

/** P7 / I4: the plain agent's model on this host: admitted, or the exact missing owner steps (D-29). */
async function plainAgentModelStatus(c: Ctx): Promise<{ok: true; model: string; detail: string} | {ok: false; model: string; reason: string; missing: string; detail: string}> {
  const model = c.o.model;
  const {isSubscriptionModel} = await import('../../packages/contracts/src/models.ts');
  if (!isSubscriptionModel(model)) {
    return {ok: false, model, reason: 'gateway-model-in-direct-mode', detail: `model ${model}`,
      missing: 'packets run in direct mode with no job-scoped gateway token: pass --model claude:claude-haiku-5-5 (D-29) or codex:gpt-6-luna (Class 0 only)'};
  }
  const {hostAdmissionFacts, plainAgentMissingSteps} = await import('../../packages/worker/src/engines/flutter/plain-agent-model.ts');
  const facts = await hostAdmissionFacts(model, {checkSandbox: !c.o.dryRun});
  const missing = plainAgentMissingSteps(model, facts);
  const detail = `model ${model}; sign-in file ${facts.signIn ? 'present' : 'missing'}; sandbox ${facts.sandbox === undefined ? 'not started (dry run)' : facts.sandbox ? 'starts' : 'does not start'}; ` +
    `admission probe ${facts.probe ? 'passed in the window' : 'none in the window'} (presence checks only; this user, ${process.platform})`;
  return missing.length ? {ok: false, model, reason: 'model-not-admitted', missing: missing.join('; '), detail} : {ok: true, model, detail};
}

async function P7(c: Ctx) {
  const {run, o} = c;
  run.plan.push('B3: re-detect the known NepoLive bugs (bugslists/) on a synthetic NepoLive lane (coordinator jobs from Contabo)',
    `I4: on the fixture's planted build, device 1, ${o.seeds} seeds × 3 arms at an equal budget (${o.slotMinutes}-minute slots, ≤ ${o.steps} steps; the plain agent ≤ 1 model call per step): ` +
    `m9-baseline (reference), w10 (full stack), plain-agent (model ${o.model}, prompt plain-agent/v1); every arm's findings scored by the frozen Suite C matcher; confirmed (E2+) and candidate (E0+) defects per device-hour, precision`);
  await run.check('p7.lane', 'synthetic NepoLive lane reachable from this Mac', ['B3'], async () => {
    if (o.dryRun) return PLAN('qa-clone forward 127.0.0.1:9443 or local stack 8443');
    const qa = await loopbackTls(9443), local = await loopbackTls(8443);
    return qa.ok || local.ok ? {status: 'PASS', reason: qa.ok ? 'qa-clone' : 'local'} : BLOCK('nepolive-lane-missing', 'qa-clone forward 127.0.0.1:9443 (M4.2) to a built qa-clone (K3.1–K3.3), or a local NepoLive stack', `9443 ${qa.reason}, 8443 ${local.reason}`);
  });
  await run.check('p7.package', 'NepoLive .dev/.stg package named and granted', ['B3'], () => o.nepolivePackage
    ? (run.has('BLOCKED') && !c.grants ? BLOCK('grants-unavailable', 'see grant checks') : {status: 'PASS', reason: o.nepolivePackage})
    : BLOCK('nepolive-package-missing', 'pass --nepolive-package com.nepolive.nepo_live.stg (or .dev); grant it per device on Contabo'));
  const model = await plainAgentModelStatus(c);
  await run.check('p7.model', 'explorer model admitted for the plain-agent arm on this host (D-29)', ['I4'], () => model.ok
    ? {status: 'PASS', reason: 'admitted', detail: model.detail}
    : BLOCK(model.reason, model.missing, model.detail));
  await run.check('p7.plain-agent', 'plain-agent arm exists (gym arm with its own loop, device runner)', ['I4'], () => c.caps!.plainAgentArm
    ? {status: 'PASS', reason: 'present', detail: 'packages/worker/src/engines/flutter/plain-agent.ts; scripts/x10/harness.ts plainAgentOnce'}
    : BLOCK('plain-agent-arm-missing', 'the plain-agent arm (X7.4) is missing at this commit'));
  await run.check('p7.bugs', 'known NepoLive bug list available', ['B3'], () => {
    const files = fs.readdirSync(path.join(repoRoot, 'bugslists')).filter(f => f.endsWith('.md'));
    return files.length ? {status: 'PASS', reason: `${files.length} list(s)`, detail: files.join(', ')} : BLOCK('no-bug-list', 'bugslists/*.md');
  });
  run.add({id: 'p7.run', title: 'B3 re-detection on NepoLive', bars: ['B3'], ...BLOCK('needs-nepolive-lane-and-jobs',
    'all of: p7.lane, p7.package; then the runs are mobile-explore jobs created from Contabo on qa-clone (they need the NepoLive project, lane credentials in OpenBao and the build job), not a direct packet')});
  await P7Fixture(c, model);
}

/** I4 on the fixture: m9-baseline, w10 (full stack) and the plain agent at an equal budget, frozen Suite C matcher. */
async function P7Fixture(c: Ctx, model: Awaited<ReturnType<typeof plainAgentModelStatus>>) {
  const {run, o} = c;
  const title = `I4 on the fixture: w10 (full stack) vs plain agent, ${o.seeds} seeds × ${o.slotMinutes} min, equal budget; m9-baseline reference`;
  if (!model.ok) {
    run.add({id: 'p7.i4-fixture', title, bars: ['I4'], ...BLOCK(model.reason, model.missing, model.detail)});
    return;
  }
  if (!c.caps!.plainAgentArm) { run.add({id: 'p7.i4-fixture', title, bars: ['I4'], ...BLOCK('plain-agent-arm-missing', 'see p7.plain-agent')}); return; }
  const build = await fixture(c, {plants: true});
  if (o.dryRun) { run.add({id: 'p7.i4-fixture', title, bars: ['I4'], ...PLAN(`direct harness on device 1, planted build and backend (plants all), model ${model.model}`)}); return; }
  if (!build?.apks.plants) return;
  const {exploreOnce, plainAgentOnce} = await import('./harness.ts');
  const {gatewayPlainAgentModel} = await import('../../packages/worker/src/engines/flutter/plain-agent-model.ts');
  const {FAMILIES} = await import('../ta-bench/suite-cd.ts');
  const reportFamilies = FAMILIES.filter(f => f !== 'cross-device' && f !== 'release-parity');
  type ArmRun = {seed: number; ms: number; status: string; steps: number; routes: number; findings: unknown[]; plainAgent?: unknown; error?: string};
  const arms = ['m9-baseline', 'w10', 'plain-agent'] as const;
  const res: Record<string, ArmRun[]> = Object.fromEntries(arms.map(a => [a, []]));
  await withBackend('all', async b => withDevice(c, c.devices[0], async h => {
    for (let i = 0; i < o.seeds; i++) {
      const seed = o.seedStart + i;
      for (const arm of (i % 2 ? [...arms].reverse() : arms)) {
        await b.reset({plants: 'all'});
        const outDir = path.join(run.dir, arm, `seed-${seed}`);
        try {
          if (arm === 'plain-agent') {
            const r = await plainAgentOnce(h, {apk: build.apks.plants!, seed, maxSteps: o.steps, maxMinutes: o.slotMinutes, creds: FIXTURE_ACCOUNTS.userA, lane: o.lane,
              model: gatewayPlainAgentModel({model: model.model}), reportFamilies, outDir});
            res[arm].push({seed, ms: r.ms, status: r.status, steps: r.steps, routes: r.routes.length, findings: r.findings, plainAgent: r.plainAgent, ...(r.error ? {error: r.error} : {})});
            run.write(`${arm}/seed-${seed}/outcome.json`, r);
          } else {
            const r = await exploreOnce(h, exploreOpts(c, {apk: build.apks.plants, seed, maxMinutes: o.slotMinutes, profile: arm, outDir}));
            res[arm].push({seed, ms: r.ms, status: r.status, steps: r.steps, routes: r.tapRoutes.length, findings: r.findings});
            run.write(`${arm}/seed-${seed}/outcome.json`, {...r, trace: undefined, rec: undefined});
          }
        } catch (e: any) {
          res[arm].push({seed, ms: 0, status: 'error', steps: 0, routes: NaN, findings: [], error: String(e?.message ?? e).slice(0, 200)});
        }
        run.write('p7-arms.json', res);
      }
    }
  }));
  await run.check('p7.i4-fixture', title, ['I4'], async () => {
    const {ratioOfMediansCI, differenceOfMediansCI} = await import('../../packages/contracts/src/experiment-stats.ts');
    const refused = res['plain-agent'].filter(r => r.status === 'refused');
    if (refused.length) return BLOCK('plain-agent-refused', 'see plain-agent/seed-*/outcome.json: the model was not admitted (or the lane refused) when the slot started', `${refused.length} refused slot(s): ${refused[0].error ?? ''}`.slice(0, 300));
    const per: Record<string, {seeds: {seed: number; e0: number; e2: number}[]; precision: number[]; errors: number}> = {};
    for (const arm of arms) {
      per[arm] = {seeds: [], precision: [], errors: res[arm].filter(r => r.status === 'error').length};
      for (const r of res[arm].filter(x => x.status !== 'error' && x.ms > 0)) {
        const e0 = await scoreFindings(c, `matcher-${arm}/seed-${r.seed}`, [{findings: r.findings}], {suite: 'C', minLevel: 'E0'});
        const e2 = await scoreFindings(c, `matcher-${arm}/seed-${r.seed}`, [{findings: r.findings}], {suite: 'C', minLevel: 'E2'});
        const hours = r.ms / 3_600_000;
        per[arm].seeds.push({seed: r.seed, e0: e0.truePositives / hours, e2: e2.truePositives / hours});
        if (e0.scoredFindings > 0) per[arm].precision.push(e0.truePositives / e0.scoredFindings);
      }
    }
    const s = (arm: string, k: 'e0' | 'e2') => per[arm].seeds.map(x => ({seed: x.seed, value: x[k]}));
    if (!s('w10', 'e0').length || !s('plain-agent', 'e0').length) return {status: 'FAIL', reason: 'no-completed-slots', detail: JSON.stringify(Object.fromEntries(arms.map(a => [a, res[a].map(r => r.error ?? r.status)]))).slice(0, 400)};
    const e2 = ratioOfMediansCI(s('w10', 'e2'), s('plain-agent', 'e2'));
    const e0 = ratioOfMediansCI(s('w10', 'e0'), s('plain-agent', 'e0'));
    const prec = per['w10'].precision.length && per['plain-agent'].precision.length ? differenceOfMediansCI(per['w10'].precision, per['plain-agent'].precision) : null;
    const stats = {arms: per, confirmedE2Ratio: e2, candidateE0Ratio: e0, precisionDiff: prec, model: model.model, promptVersion: 'plain-agent/v1'};
    run.write('p7-i4-stats.json', stats);
    const f = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : Number.isFinite(x) ? x.toFixed(2) : String(x));
    return {status: 'PASS', reason: 'measured', data: stats, detail: `w10 / plain-agent defects per device-hour: E2+ ${f(e2.point)} [${f(e2.lo)}, ${f(e2.hi)}], E0+ ${f(e0.point)} [${f(e0.lo)}, ${f(e0.hi)}]; ` +
      `precision Δ ${prec ? `${f(prec.point)} [${f(prec.lo)}, ${f(prec.hi)}]` : 'n/a'}. Bar I4 needs the E2+ ratio ≥ 2 with precision no lower; explorer findings are E0 at this commit until the reproducer gate levels them. Reported whatever it shows.`};
  });
}

async function P8(c: Ctx) {
  const {run, o} = c;
  run.plan.push('bridge extensions on a device with the new pin; crash classifier on a clean run (no false crash); learning on/off once, same seed and length');
  const build = await fixture(c, {plants: false});
  const need = ['stepSnapshot', 'uiHealth', 'setDisplayOverrides', 'lifecycle', 'routes', 'navigate', 'screenshot', 'tap'];
  if (o.dryRun) {
    run.add({id: 'p8.bridge', title: `bridge extensions present: ${need.join(', ')}`, bars: ['P8'], ...PLAN('device 1, fixture clean build')});
    run.add({id: 'p8.crash-clean', title: 'crash classifier: clean run → none', bars: ['ENH-1'], ...PLAN('pid-scoped logcat of the run')});
    run.add({id: 'p8.crash-real', title: 'crash classifier on a real crash (diagnostic build, uncaught Dart error)', bars: ['ENH-1'], ...(diagnosticPlants(repoRoot).length ? PLAN('device 1, diagnostics-only plants build, tap the About diagnostic row, pid-scoped logcat') : BLOCK('no-crash-trigger', 'diagnostics-only plants in the open ground truth (key diagnostic)'))});
    run.add({id: 'p8.hang', title: 'hang classifier on a 12 s UI freeze (diagnostic build)', bars: ['ENH-1'], ...PLAN('device 1, tap the freeze row, input during the freeze, pid-scoped logcat')});
    run.add({id: 'p8.learning', title: 'learning on/off, same seed and length', bars: ['I6'], ...PLAN('fixture; NepoLive half blocked like P3')});
    return;
  }
  if (!build) return;
  const {exploreOnce, installApk} = await import('./harness.ts');
  const d = c.devices[0];
  await run.check('p8.bridge', 'bridge extensions present on the device build', ['P8'], () => withBackend('clean', () => withDevice(c, d, async h => {
    await installApk(h, build.apks.clean!);
    await h.driver.launchAndWait(true);
    const bridge = await h.driver.ensureBridge(16_000);
    if (!bridge) return {status: 'FAIL', reason: 'bridge-unavailable'};
    const missing = need.filter(n => !bridge.hasExtension(n));
    return missing.length ? {status: 'FAIL', reason: 'extension-missing', detail: missing.join(', ')} : {status: 'PASS', reason: 'all-present', detail: need.join(', ')};
  })));
  await run.check('p8.crash-clean', 'crash classifier: clean run → no app crash', ['ENH-1'], () => withBackend('clean', () => withDevice(c, d, async h => {
    const r = await exploreOnce(h, exploreOpts(c, {apk: build.apks.clean, maxSteps: 30, maxMinutes: 4, outDir: path.join(run.dir, 'crash-clean')}));
    const {classifyCrash, isAppCrashKind} = await import('../../packages/worker/src/engines/flutter/crash-classifier.ts');
    await h.driver.refreshPids();
    const logs = await Promise.all([...h.driver.pids].map((pid: string) => h.driver.epochAppLog(pid, 10_000).catch(() => ({stdout: ''}))));
    const v = classifyCrash({logcat: logs.map((l: any) => l.stdout).join('\n'), packageName: FIXTURE_PACKAGE, pid: h.driver.currentPid});
    run.write('crash-clean/verdict.json', {kind: v.kind, reason: v.reason, runStatus: r.status, appCrashes: r.driverStats.appCrashes});
    return isAppCrashKind(v.kind) ? {status: 'FAIL', reason: 'false-crash', detail: v.reason} : {status: 'PASS', reason: v.kind, detail: `run ${r.status}, ${r.steps} steps`};
  })));
  await diagnosticCrashChecks(c, d);
  const res = await withBackend('clean', b => withDevice(c, d, async h => {
    const out: Record<string, any> = {};
    for (const learning of [false, true]) {
      await b.reset({plants: 'clean'});
      const r = await exploreOnce(h, exploreOpts(c, {apk: build.apks.clean, learning, targetId: `x10-p8-${run.id}`, maxMinutes: 6, outDir: path.join(run.dir, `learning-${learning ? 'on' : 'off'}`)}));
      out[learning ? 'on' : 'off'] = {states: r.states, routes: r.tapRoutes.length, status: r.status};
    }
    return out;
  }));
  run.write('p8-learning.json', res);
  run.add({id: 'p8.learning', title: 'learning on/off, same seed and length (one pair; I6 needs 5 seeds, see P3)', bars: ['I6'], status: 'PASS', reason: 'measured',
    detail: `off: ${res.off.states} states / ${res.off.routes} routes; on: ${res.on.states} / ${res.on.routes}`});
  await nepoliveLaneCheck(c, 'p8.nepolive', 'I6');
}

/** P8: the diagnostics-only plants on a device: an uncaught Dart error and a 12 s UI freeze, classified from logcat. */
async function diagnosticCrashChecks(c: Ctx, d: AdbDevice) {
  const {run} = c;
  const diag = diagnosticPlants(repoRoot);
  const crash = diag.find(p => p.expect?.classifier === 'flutter-unhandled'), hang = diag.find(p => p.expect?.classifier === 'anr');
  if (!crash || !hang) {
    run.add({id: 'p8.crash-real', title: 'crash classifier on a real crash', bars: ['ENH-1'], ...BLOCK('no-crash-trigger', 'diagnostics-only plants in the open ground truth (key diagnostic)')});
    return;
  }
  const build = await fixture(c, {plants: false, diagnostic: true});
  if (!build?.apks.diagnostic) return;
  const {installApk, signIn} = await import('./harness.ts');
  const {classifyCrash, isAppCrashKind} = await import('../../packages/worker/src/engines/flutter/crash-classifier.ts');
  /** Open the diagnostic row's screen, tap the row, then read the app's own pid-scoped logcat. */
  const trigger = (p: typeof crash, afterTap: (h: any, row: any) => Promise<Record<string, unknown>>) => withBackend('clean', () => withDevice(c, d, async h => {
    await installApk(h, build.apks.diagnostic!);
    await h.driver.clearPackage();
    await h.driver.launchAndWait(true);
    if (!(await signIn(h.driver, FIXTURE_ACCOUNTS.userA))) throw Error('fixture sign-in failed');
    const nav = await h.driver.navigate(p.route);
    if (!nav.navigated) throw Error(`could not open ${p.route}: ${nav.error ?? 'unknown'}`);
    const label = diagnosticLabel(p)!;
    const row = (await h.driver.observe()).actions.find((a: any) => a.label?.includes(label));
    if (!row) return {missing: `row "${label}" not on ${p.route}`};
    await h.driver.refreshPids();
    const pid = h.driver.currentPid;
    await h.driver.act({kind: 'tap', actionId: row.id, label: row.label, center: row.center, selector: row.selector}, row);
    const extra = await afterTap(h, row);
    const log = pid ? await h.driver.epochAppLog(pid, 15_000).catch(() => ({stdout: ''})) : {stdout: ''};
    return {pid, extra, verdict: classifyCrash({logcat: log.stdout, packageName: FIXTURE_PACKAGE, pid})};
  }));
  await run.check('p8.crash-real', 'crash classifier on a real crash (diagnostic build, uncaught Dart error)', ['ENH-1'], async () => {
    const r: any = await trigger(crash, async () => { await delay(2500); return {}; });
    if (r.missing) return {status: 'FAIL', reason: 'diagnostic-row-missing', detail: r.missing};
    run.write('crash-real/verdict.json', {kind: r.verdict.kind, reason: r.verdict.reason, excerptLines: r.verdict.excerpt.length});
    return isAppCrashKind(r.verdict.kind) && r.verdict.kind === crash.expect?.classifier ? {status: 'PASS', reason: r.verdict.kind, detail: r.verdict.reason}
      : {status: 'FAIL', reason: `classified-${r.verdict.kind}`, detail: `expected ${crash.expect?.classifier}: ${r.verdict.reason}`};
  });
  await run.check('p8.hang', 'hang classifier on a 12 s UI freeze (diagnostic build)', ['ENH-1'], async () => {
    const r: any = await trigger(hang, async (h, row) => {
      // Input while frozen (an ANR needs undelivered input), through the broker's allowlisted `input tap`.
      await delay(1000);
      const t0 = Date.now();
      await h.broker.adb(['shell', 'input', 'tap', String(Math.round(row.center[0])), String(Math.round(row.center[1]))]).catch(() => undefined);
      await delay((hang.expect?.freezeMs ?? 12_000) + 4000);
      return {inputSentMsAfterTap: 1000, waitedMs: Date.now() - t0};
    });
    if (r.missing) return {status: 'FAIL', reason: 'diagnostic-row-missing', detail: r.missing};
    run.write('hang/verdict.json', {kind: r.verdict.kind, reason: r.verdict.reason, excerptLines: r.verdict.excerpt.length, ...r.extra});
    if (r.verdict.kind === 'anr') return {status: 'PASS', reason: 'anr', detail: r.verdict.reason};
    if (r.verdict.kind === 'none') return BLOCK('no-system-anr', 'a fixture build whose Flutter engine runs Dart on the Android main thread (merged platform and UI threads, default from Flutter 3.29): with separate threads a Dart freeze never blocks Android input, so no ANR exists to classify', 'the classifier correctly reported none for the freeze on this build');
    return {status: 'FAIL', reason: `classified-${r.verdict.kind}`, detail: r.verdict.reason};
  });
}

// ---- P9: fixture-tier tuning cycles (bars I5 and H4) -------------------------------------------------------------

/** Slots P9 runs at most: the cycle-0 index runs, then per cycle the base, ≤ 3 candidates and the index runs. */
export function p9SlotBudget(gateSeeds: number, evalSeeds: number, cycles = P9_CYCLES) {
  return evalSeeds + cycles * (gateSeeds * 4 + evalSeeds);
}

/** I5: no cycle falls (its index vs the previous cycle is not entirely below 1) and at least one rises (entirely above 1). */
export function i5Verdict(cycles: {cycle: number; index: {vsPrevious: {point: number; lo: number; hi: number}}}[]) {
  const fell = cycles.filter(x => x.index.vsPrevious.hi < 1).map(x => x.cycle);
  const rose = cycles.filter(x => x.index.vsPrevious.lo > 1).map(x => x.cycle);
  return {met: cycles.length >= P9_CYCLES && !fell.length && rose.length > 0, fell, rose};
}

/** H4 (the tuning half): ≥ 1 change adopted and ≥ 1 rejected over the cycles. RL4 on a run is not part of this packet. */
export function h4Verdict(cycles: {adopted: unknown; proposals: {verdict: string}[]}[]) {
  const adopted = cycles.filter(x => x.adopted).length;
  const rejected = cycles.reduce((a, x) => a + x.proposals.filter(p => p.verdict === 'reject').length, 0);
  return {met: cycles.length >= P9_CYCLES && adopted >= 1 && rejected >= 1, adopted, rejected};
}

async function P9(c: Ctx) {
  const {run, o} = c;
  const minutes = Math.min(o.slotMinutes, 5);
  const gateSeeds = o.tuningGateSeeds, evalSeeds = o.tuningEvalSeeds;
  const boundsFile = path.join(repoRoot, 'scripts/harness2/w10-tuning-bounds.json');
  const bounds = JSON.parse(fs.readFileSync(boundsFile, 'utf8'));
  const boundsSha = sha256File(boundsFile);
  const slots = p9SlotBudget(gateSeeds, evalSeeds);
  run.plan.push(`tuning loop v3 at Tier F on device 1: the fixture's planted build (TA_PLANTS=all) and backend plants all; ${P9_CYCLES} cycles back to back, ≤ 3 proposals per cycle inside the locked bounds ${bounds.version}; ` +
    `gate on ${gateSeeds} paired seeds (routes ratio, plants found, precision: outside measures, never reward); Intelligence Index with its 95% interval per cycle on ${evalSeeds} disjoint seeds; rollback drill; ` +
    `adopted and rejected changes written as owner cards (OD-11 safe default: nothing is applied); stack: w10, all five ranking levels, human mode; ≤ ${slots} slots × ${minutes} min`);
  await run.check('p9.bounds', 'tuning bounds: the locked file, valid, read only', ['I5', 'H4'], async () => {
    const {validateBounds} = await import('../../packages/contracts/src/tuning-registry.ts');
    const locked = JSON.parse(fs.readFileSync(path.join(repoRoot, 'scripts/harness2/locked-files.json'), 'utf8')).files as string[];
    if (!locked.includes('scripts/harness2/w10-tuning-bounds.json')) return {status: 'FAIL', reason: 'bounds-not-locked', detail: 'scripts/harness2/w10-tuning-bounds.json is not in locked-files.json'};
    try { validateBounds(bounds); } catch (e: any) { return {status: 'FAIL', reason: 'bounds-invalid', detail: String(e?.message ?? e).slice(0, 300)}; }
    return {status: 'PASS', reason: 'locked', detail: `${bounds.version}, ${bounds.params.length} parameters, sha256 ${boundsSha.slice(0, 12)}`};
  });
  const build = await fixture(c, {plants: true});
  if (o.dryRun) {
    run.add({id: 'p9.cycles', title: `${P9_CYCLES} tuning cycles recorded (Tier F)`, bars: ['I5', 'H4'], ...PLAN(`≤ ${slots} slots × ${minutes} min on device 1 (≈ ${Math.round(slots * (minutes + 1) / 60 * 10) / 10} h with install and sign-in)`)});
    run.add({id: 'p9.index', title: 'Intelligence Index per cycle with its 95% interval: no fall, a significant rise in ≥ 1 cycle', bars: ['I5'], ...PLAN(`index vs cycle 0 and vs the previous cycle; paired bootstrap over ${evalSeeds} index seeds`)});
    run.add({id: 'p9.changes', title: '≥ 1 change adopted and ≥ 1 rejected', bars: ['H4'], ...PLAN('rejected changes become anti-patterns and are never proposed again; RL4 on a run is not part of this packet')});
    run.add({id: 'p9.cards', title: 'every adopted and rejected change written as an owner card (OD-11)', bars: ['H4'], ...PLAN('tuning/cards/cycle<N>-<key>.json (awaiting-owner) and cycle<N>-<key>-rejected.json')});
    run.add({id: 'p9.rollback', title: 'rollback drill: defaults restored, adopted version reapplied, out-of-bounds and unknown changes refused', bars: ['I5'], ...PLAN('tuning registry copy; the bounds file is never written')});
    return;
  }
  if (!build?.apks.plants) return;
  const {exploreOnce} = await import('./harness.ts');
  const {runTuning, tuningMarkdown} = await import('../harness2/tuning-loop-v3.ts');
  const {RANK_LEVELS} = await import('../../packages/worker/src/engines/flutter/explore-rank.ts');
  const {extractFindings, scoreSuiteCD} = await import('../ta-bench/suite-cd.ts');
  const m = JSON.parse(fs.readFileSync(path.join(repoRoot, 'scripts/ta-bench/manifest.json'), 'utf8')).suites.C;
  const open = JSON.parse(fs.readFileSync(path.join(repoRoot, m.groundTruth), 'utf8'));
  const outDir = path.join(run.dir, 'tuning');
  const slotLog: Record<string, unknown>[] = [];
  const valuesTag = (v: Record<string, number>) => crypto.createHash('sha256').update(JSON.stringify(Object.entries(v).sort())).digest('hex').slice(0, 8);
  const report = await withBackend('all', b => withDevice(c, c.devices[0], h => runTuning({
    cycles: P9_CYCLES, gateSeeds, evalSeeds, shapes: ['fixture'], tier: 'F', rejectedCards: true,
    stack: 'w10 profile on the fixture (planted build, backend plants all), all five ranking levels, human mode (persona careful), the twelve X4 check families, Android driver on device 1',
    note: `Tier F. Gate seeds 1..${gateSeeds} and index seeds 5001..${5000 + evalSeeds}: disjoint. Plants found = open plants matched by the frozen Suite C matcher at E0 (explorer findings carry no higher level); held-out plants are never read. Cost is 0 (no model calls).`,
    runner: async (values, _shapes, seeds) => {
      const out = [];
      for (const seed of seeds) {
        let r: any;
        for (let attempt = 1; attempt <= 2 && !r; attempt++) {
          await b.reset({plants: 'all'});
          try {
            r = await exploreOnce(h, exploreOpts(c, {apk: build.apks.plants, profile: 'w10', seed, maxMinutes: minutes, rankLevels: [...RANK_LEVELS], human: {mode: 'human', persona: 'careful'}, tuning: values,
              outDir: path.join(run.dir, 'slots', `${valuesTag(values)}-seed-${seed}`)}));
          } catch (e: any) {
            slotLog.push({values, seed, attempt, error: String(e?.message ?? e).slice(0, 200)});
            if (attempt === 2) throw e;
          }
        }
        const score = scoreSuiteCD({open, findings: extractFindings({findings: r.findings}, `p9-${seed}`), suite: 'C', minLevel: 'E0'});
        const row = {shape: 'fixture', seed, routes: r.tapRoutes.length, plantsFound: score.found, reachablePlants: score.plants, findings: score.scoredFindings, falseFindings: score.falseAlarms, simMs: r.ms};
        slotLog.push({values, ...row, status: r.status, reward: r.reward?.total ?? null});
        run.write('p9-slots.json', slotLog);
        out.push(row);
      }
      return out;
    },
  }, outDir)));
  run.write('tuning/tuning.json', report);
  run.write('tuning/tuning.md', tuningMarkdown(report));
  run.write('tuning/anti-patterns.json', report.antiPatterns);
  await run.check('p9.cycles', `${P9_CYCLES} tuning cycles recorded (Tier F)`, ['I5', 'H4'], () => report.cycles.length === P9_CYCLES
    ? {status: 'PASS', reason: 'recorded', detail: `${report.cycles.length} cycles, ${slotLog.filter(x => !('error' in x)).length} slots, wall ${(report.wallMs / 60_000).toFixed(0)} min`}
    : {status: 'FAIL', reason: 'cycles-missing', detail: `${report.cycles.length} of ${P9_CYCLES}`});
  await run.check('p9.index', 'Intelligence Index per cycle with its 95% interval: no fall, a significant rise in ≥ 1 cycle', ['I5'], () => {
    const v = i5Verdict(report.cycles);
    const detail = report.cycles.map(x => `cycle ${x.cycle}: vs previous ${x.index.vsPrevious.point.toFixed(3)} [${x.index.vsPrevious.lo.toFixed(3)}, ${x.index.vsPrevious.hi.toFixed(3)}], vs cycle 0 ${x.index.vsCycle0.point.toFixed(3)} [${x.index.vsCycle0.lo.toFixed(3)}, ${x.index.vsCycle0.hi.toFixed(3)}]`).join('; ');
    return v.met ? {status: 'PASS', reason: 'i5-met', detail} : {status: 'FAIL', reason: v.fell.length ? 'index-fell' : 'no-significant-rise', detail: `${detail}${v.fell.length ? `; fell in cycle ${v.fell.join(', ')}` : ''}`};
  });
  await run.check('p9.changes', '≥ 1 change adopted and ≥ 1 rejected', ['H4'], () => {
    const v = h4Verdict(report.cycles);
    const detail = `${v.adopted} adopted, ${v.rejected} rejected; anti-patterns ${report.antiPatterns.join(', ') || 'none'}. RL4 on a run is not part of this packet.`;
    return v.met ? {status: 'PASS', reason: 'h4-tuning-met', detail} : {status: 'FAIL', reason: v.adopted ? 'none-rejected' : 'none-adopted', detail};
  });
  await run.check('p9.cards', 'every adopted and rejected change written as an owner card (OD-11)', ['H4'], () => {
    const cards = fs.existsSync(path.join(outDir, 'cards')) ? fs.readdirSync(path.join(outDir, 'cards')) : [];
    const want = report.cycles.reduce((a, x) => a + (x.adopted ? 1 : 0) + x.proposals.filter(p => p.verdict === 'reject').length, 0);
    return cards.length === want ? {status: 'PASS', reason: 'written', detail: `${cards.length} cards (${cards.filter(f => !f.endsWith('-rejected.json')).length} awaiting the owner)`}
      : {status: 'FAIL', reason: 'cards-missing', detail: `${cards.length} cards for ${want} decisions`};
  });
  await run.check('p9.rollback', 'rollback drill: defaults restored, adopted version reapplied, out-of-bounds and unknown changes refused', ['I5'], () => {
    const d = report.rollbackDrill;
    const ok = d.restoredDefaults && d.reapplied && d.outOfBoundsRefused && d.unknownRefused && sha256File(boundsFile) === boundsSha;
    return ok ? {status: 'PASS', reason: 'drill-passed', detail: `v${d.fromVersion} → v${d.toVersion} → reapplied; bounds file unchanged`} : {status: 'FAIL', reason: 'drill-failed', detail: JSON.stringify({...d, versions: undefined, boundsUnchanged: sha256File(boundsFile) === boundsSha})};
  });
}

const BODIES: Record<Exclude<PacketName, 'preflight'>, (c: Ctx) => Promise<void>> = {P0, P1, P2, P3, P4, P5, P6, P7, P8, P9};

/** Packets that need at least two devices or a device at all. */
const NEEDS_DEVICE = new Set<PacketName>(['P0', 'P1', 'P2', 'P3', 'P5', 'P6', 'P8', 'P9']);

export async function runPacket(run: PacketRun, packet: PacketName, o: PacketOptions): Promise<void> {
  const c: Ctx = {run, o, packet, sha: null, devices: []};
  const pre = await preflight(c);
  if (run.has('REFUSED')) return;
  await staticChecks(c);
  if (packet === 'preflight') {
    const caps = c.caps!;
    run.add({id: 'caps.summary', title: 'code capabilities at this commit', status: 'PASS', reason: 'detected',
      detail: `w10 plug-ins ${caps.w10Plugins.wired ? caps.w10Plugins.nonDefault.join('+') : 'not wired'}; scenario drivers ${caps.scenarioDrivers.join(',') || 'none'}; realism in loop ${caps.realismInLoop} (${caps.realismProbe}); fixture project ${caps.fixtureProject ?? 'none'}; Suite C matcher ${caps.suiteCMatcher}; evidence ladder ${caps.evidenceLadder.real ? 'real (E0–E2 levelled, clean-room replay)' : 'not at this commit (all E0)'}; plain agent ${caps.plainAgentArm}; fixture scenarios ${caps.fixtureScenarios.filter(x => x.valid && x.routesInFixture).length}`});
    return;
  }
  if (!o.dryRun && !pre.ok && NEEDS_DEVICE.has(packet)) {
    run.add({id: `${packet.toLowerCase()}.body`, title: 'device steps', ...BLOCK('preflight-blocked', 'clear the BLOCKED/FAIL preflight checks above, then re-run')});
    return;
  }
  await BODIES[packet](c);
}
