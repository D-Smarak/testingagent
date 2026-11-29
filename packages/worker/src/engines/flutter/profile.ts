import {z} from 'zod';
import {setTimeout as delay} from 'node:timers/promises';
import {DeviceBroker} from '../../android/broker.ts';
import {parseAvdName} from '../../android/avd.ts';
import {resolveDeviceProfile, type ResolvedDeviceProfile} from '../../android/device-profile.ts';
import {latestAndroidFrame} from '../../android/diagnostics.ts';
import {jobPackage} from '../../android/policy.ts';
import {evidenceDir, logEvidence} from '../../runtime.ts';
import type {EngineContext} from '../types.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

const inputSchema = z.strictObject({
  seconds: z.number().int().min(1).max(30).default(5),
  operation: z.enum(['observe', 'cold-start']).default('observe'),
  perfetto: z.boolean().default(false),
});

export type JankHistogram = {
  totalFrames: number;
  jankyFrames: number;
  jankyPct: number;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  vsyncMisses: number;
  buckets: {
    under8ms: number;
    ms8to16: number;
    ms16to33: number;
    ms33to66: number;
    over66ms: number;
  };
  source: 'framestats' | 'summary' | 'none';
};

const percentile = (sorted: number[], p: number): number | null => {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Number(sorted[idx].toFixed(2));
};

/**
 * Parse `dumpsys gfxinfo <pkg> framestats` into a jank histogram (janky frames %, p50/p90/p95/p99 ms,
 * vsync misses, and latency buckets). Uses per-frame `---PROFILEDATA---` rows first, falling back to
 * Android's text summary headers when no new frames rendered inside the window.
 */
export function gfxinfoJankHistogram(gfx: string, sinceNs = 0): JankHistogram {
  const emptyBuckets = {under8ms: 0, ms8to16: 0, ms16to33: 0, ms33to66: 0, over66ms: 0};
  const durationsMs: number[] = [];
  let rowVsyncMisses = 0;
  let columns: string[] = [];

  for (const line of gfx.split('\n')) {
    if (line.startsWith('Flags,')) {
      columns = line.trim().split(',');
      continue;
    }
    if (line.trim() === '---PROFILEDATA---') {
      columns = [];
      continue;
    }
    if (!columns.length || !/^0,/.test(line)) continue;
    const values = line.split(',').map(Number);
    const intended = values[columns.indexOf('IntendedVsync')];
    const vsync = values[columns.indexOf('Vsync')];
    const completed = values[columns.indexOf('FrameCompleted')];
    if (!Number.isFinite(intended) || !Number.isFinite(completed) || intended < sinceNs || completed <= intended || completed >= Number.MAX_SAFE_INTEGER) {
      continue;
    }
    const ms = (completed - intended) / 1e6;
    durationsMs.push(ms);
    if (Number.isFinite(vsync) && vsync - intended > 1_000_000) rowVsyncMisses++;
  }

  const summaryMissed = Number(/Number Missed Vsync:\s*(\d+)/i.exec(gfx)?.[1] ?? '0');

  if (durationsMs.length > 0) {
    const sorted = [...durationsMs].sort((a, b) => a - b);
    const buckets = {...emptyBuckets};
    let jankyFrames = 0;
    for (const ms of sorted) {
      if (ms > 16.67) jankyFrames++;
      if (ms < 8) buckets.under8ms++;
      else if (ms <= 16.67) buckets.ms8to16++;
      else if (ms <= 33.33) buckets.ms16to33++;
      else if (ms <= 66.67) buckets.ms33to66++;
      else buckets.over66ms++;
    }
    return {
      totalFrames: sorted.length,
      jankyFrames,
      jankyPct: Number(((jankyFrames / sorted.length) * 100).toFixed(2)),
      p50Ms: percentile(sorted, 0.50),
      p90Ms: percentile(sorted, 0.90),
      p95Ms: percentile(sorted, 0.95),
      p99Ms: percentile(sorted, 0.99),
      // For windowed profiles (sinceNs > 0), use only per-row vsync misses so lifetime counters don't leak in.
      vsyncMisses: sinceNs > 0 ? rowVsyncMisses : Math.max(rowVsyncMisses, summaryMissed),
      buckets,
      source: 'framestats',
    };
  }

  const totalMatch = sinceNs === 0 ? /Total frames rendered:\s*(\d+)/i.exec(gfx) : null;
  if (totalMatch && Number(totalMatch[1]) > 0) {
    const totalFrames = Number(totalMatch[1]);
    const jankyMatch = /Janky frames:\s*(\d+)/i.exec(gfx);
    const jankyFrames = jankyMatch ? Number(jankyMatch[1]) : 0;
    const pct = (label: string) => {
      const m = new RegExp(`${label} percentile:\\s*(\\d+(?:\\.\\d+)?)ms`, 'i').exec(gfx);
      return m ? Number(Number(m[1]).toFixed(2)) : null;
    };
    return {
      totalFrames,
      jankyFrames,
      jankyPct: Number(((jankyFrames / totalFrames) * 100).toFixed(2)),
      p50Ms: pct('50th'),
      p90Ms: pct('90th'),
      p95Ms: pct('95th'),
      p99Ms: pct('99th'),
      vsyncMisses: summaryMissed,
      buckets: emptyBuckets,
      source: 'summary',
    };
  }

  return {
    totalFrames: 0,
    jankyFrames: 0,
    jankyPct: 0,
    p50Ms: null,
    p90Ms: null,
    p95Ms: null,
    p99Ms: null,
    vsyncMisses: sinceNs > 0 ? 0 : summaryMissed,
    buckets: emptyBuckets,
    source: 'none',
  };
}

export function profileMetrics({logs, since, memory, top}: {logs: string; since: number; memory: string; top?: {pid: string; output: string}}) {
  const phases = logs.split('\n').flatMap(line => {
    const at = Number(line.trim().split(/\s+/, 1)[0]);
    const record = /\bTA_FRAME_PHASES_US (\d+),(\d+),(\d+)\s*$/.exec(line);
    if (!Number.isFinite(at) || at < since || !record) return [];
    const [buildUs, rasterUs, totalUs] = record.slice(1).map(Number);
    return [{offsetMs: Math.round((at - since) * 1_000), buildUs, rasterUs, totalUs}];
  });
  const p95 = (phase: 'buildUs' | 'rasterUs' | 'totalUs') => {
    const ms = phases.map(row => row[phase] / 1000).sort((a, b) => a - b);
    return ms.length ? Number(ms[Math.ceil(ms.length * .95) - 1].toFixed(2)) : undefined;
  };
  const pss = /TOTAL PSS:\s*(\d+)/.exec(memory)?.[1] ?? /^\s*TOTAL\s+(\d+)\s+/m.exec(memory)?.[1];
  let cpuColumn = -1, cpuPercent: number | undefined;
  for (const line of top?.output.split('\n') ?? []) {
    // Toybox can render the CPU sort column as S[%CPU], even though each row has two fields.
    const fields = line.trim().replace(/\bS\[(%CPU|CPU%)\]/, 'S $1').split(/\s+/);
    if (fields[0] === 'PID') cpuColumn = fields.findIndex(value => value === '%CPU' || value === 'CPU%');
    else if (cpuColumn >= 0 && fields[0] === top?.pid && /^\d+(?:\.\d+)?%?$/.test(fields[cpuColumn] ?? ''))
      cpuPercent = Number(fields[cpuColumn].replace('%', ''));
  }
  return {frames: phases.length, buildP95Ms: p95('buildUs'), rasterP95Ms: p95('rasterUs'), totalP95Ms: p95('totalUs'),
    pssKiB: pss === undefined ? undefined : Number(pss), cpuPercent, timeline: phases};
}

export type ProfileTargetResolution =
  | {ok: true; deviceKind: 'avd' | 'physical'; profile: string; resolvedProfile?: ResolvedDeviceProfile}
  | {ok: false; reason: string};

/**
 * Physical-device parity resolver: accepts TestingAgent-owned `ta-*` AVDs (enforcing the strict `^ta-`
 * guard on emulators) AND authorized physical Android devices (deriving profile via `resolveDeviceProfile`).
 */
export async function resolveProfileTarget(broker: DeviceBroker): Promise<ProfileTargetResolution> {
  if (/^emulator-\d+$/.test(broker.serial)) {
    const declared = await broker.adb(['emu', 'avd', 'name'], {timeout: 5000});
    const avd = parseAvdName(declared.stdout);
    if (declared.code !== 0 || !avd || !/^ta-[a-z0-9-]+$/.test(avd)) {
      return {ok: false, reason: 'The running emulator is outside the TestingAgent AVD grant'};
    }
    return {ok: true, deviceKind: 'avd', profile: avd};
  }
  const state = await broker.adb(['get-state'], {timeout: 5000}).catch(() => ({code: 1, stdout: '', stderr: ''}));
  if (state.code !== 0 || state.stdout.trim() !== 'device') {
    return {ok: false, reason: 'Physical Android device is not connected or not authorized'};
  }
  const resolved = await resolveDeviceProfile(broker);
  return {ok: true, deviceKind: 'physical', profile: resolved.id, resolvedProfile: resolved};
}

/** Bounded package-scoped profiling on a TestingAgent `ta-*` AVD or authorized physical Android device. */
export async function androidProfile(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {seconds, operation, perfetto} = inputSchema.parse(job.input ?? {});
  if (!isLoopbackKind(job.environment?.kind) || !job.device_id)
    return {status: 'blocked' as const, summary: 'Profiling requires a local granted Android device or TestingAgent AVD', evidence: []};
  const pkg = jobPackage(job);
  const broker = new DeviceBroker(job.device_id, pkg, ctx.guard, signal);
  const target = await resolveProfileTarget(broker);
  if (!target.ok) return {status: 'blocked' as const, summary: target.reason, evidence: []};
  const {profile, deviceKind} = target;

  if (operation === 'observe') await broker.assertForeground();
  else {
    const stopped = await broker.adb(['shell', 'am', 'force-stop', pkg], {timeout: 5000});
    if (stopped.code !== 0) return {status: 'blocked' as const, summary: 'The granted package could not be stopped for cold-start measurement', evidence: []};
  }
  const time = await broker.adb(['shell', 'date', '+%s'], {timeout: 5000});
  const since = Number(time.stdout.trim());
  if (time.code !== 0 || !Number.isFinite(since) || since < 1)
    return {status: 'blocked' as const, summary: 'Device clock unavailable for the profile window', evidence: []};

  let gfxBaselineNs = 0;
  if (perfetto) {
    const baseGfx = await broker.adb(['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats'], {timeout: 5000}).catch(() => ({code: 1, stdout: ''}));
    if (baseGfx.code === 0) gfxBaselineNs = latestAndroidFrame(baseGfx.stdout) + 1;
  }

  if (operation === 'cold-start') await broker.launch();
  await delay(seconds * 1000, undefined, {signal});
  await broker.assertForeground();
  const top = await broker.sampleCpu();
  const memory = await broker.adb(['shell', 'dumpsys', 'meminfo', pkg], {timeout: 5000});
  const found = await broker.adb(['shell', 'pidof', pkg], {timeout: 5000});
  const pids = found.stdout.trim().split(/\s+/).filter(p => /^\d{1,10}$/.test(p));
  const pid = (top?.pid && pids.includes(top.pid) ? top.pid : pids[0]) ?? '';
  const logcat = found.code === 0 && pid
    ? await broker.adb(['logcat', '-d', '-v', 'epoch', '--pid=' + pid, '-s', 'flutter'], {timeout: 5000}) : undefined;
  const {timeline, ...metrics} = profileMetrics({logs: logcat?.code === 0 ? logcat.stdout : '', since,
    memory: memory.code === 0 ? memory.stdout : '', top: top?.pid === pid ? top : undefined});

  let jankHistogram: JankHistogram | undefined;
  let perfettoAvailable: boolean | undefined;
  let perfettoPath: string | null = null;
  let perfettoBoundary: string | undefined;
  if (perfetto) {
    const [gfxRes, perfBin] = await Promise.all([
      broker.adb(['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats'], {timeout: 5000}).catch(() => ({code: 1, stdout: ''})),
      broker.adb(['shell', 'which', 'perfetto'], {timeout: 5000}).catch(() => ({code: 1, stdout: ''})),
    ]);
    jankHistogram = gfxinfoJankHistogram(gfxRes.code === 0 ? gfxRes.stdout : '', gfxBaselineNs);
    const binPath = perfBin.code === 0 ? perfBin.stdout.trim().split('\n')[0]?.trim() : '';
    perfettoAvailable = Boolean(binPath && binPath.startsWith('/'));
    perfettoPath = perfettoAvailable ? binPath : null;
    perfettoBoundary = perfettoAvailable
      ? 'Perfetto binary is present on device; TestingAgent captures strictly package-scoped gfxinfo framestats + Flutter phase timelines without mutating global trace daemon state'
      : 'Perfetto binary is unavailable on this device; captured package-scoped gfxinfo framestats + Flutter phase timeline instead';
  }

  const complete = metrics.frames > 0 && metrics.pssKiB !== undefined && metrics.cpuPercent !== undefined;
  const report = {
    profile,
    deviceKind,
    packageName: pkg,
    operation,
    windowSeconds: seconds,
    ...metrics,
    ...(perfetto ? {perfettoRequested: true, perfettoAvailable, perfettoPath, perfettoBoundary, jankHistogram} : {}),
    boundary: complete ? undefined : 'The observation window did not contain every Flutter frame phase, memory and CPU sample',
  };
  const dir = evidenceDir(job.id);
  const evidence = [await logEvidence(dir, 'android-profile.json', JSON.stringify(report, null, 2))];
  if (timeline.length) {
    const frames = timeline.slice(0, 1000);
    evidence.push(await logEvidence(dir, 'android-profile-frames.json', JSON.stringify({frames, omitted: timeline.length - frames.length})));
  }
  if (perfetto) {
    const timelineDoc = {
      profile,
      deviceKind,
      packageName: pkg,
      operation,
      windowSeconds: seconds,
      perfettoRequested: true,
      perfettoAvailable,
      perfettoPath,
      perfettoBoundary,
      jankHistogram,
      flutterFramePhases: timeline.slice(0, 1000),
      omittedFlutterFrames: Math.max(0, timeline.length - 1000),
    };
    evidence.push(await logEvidence(dir, 'android-profile-timeline.json', JSON.stringify(timelineDoc, null, 2)));
  }
  return {status: complete ? 'passed' as const : 'blocked' as const, summary: report.boundary ?? 'Captured package-scoped Android profile metrics',
    details: report, assertions: [], evidence};
}
