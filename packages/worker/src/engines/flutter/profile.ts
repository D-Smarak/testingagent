import {z} from 'zod';
import {setTimeout as delay} from 'node:timers/promises';
import {DeviceBroker} from '../../android/broker.ts';
import {parseAvdName} from '../../android/avd.ts';
import {jobPackage} from '../../android/policy.ts';
import {evidenceDir, logEvidence} from '../../runtime.ts';
import type {EngineContext} from '../types.ts';

const inputSchema = z.strictObject({seconds: z.number().int().min(1).max(30).default(5),
  operation: z.enum(['observe', 'cold-start']).default('observe')});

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

/** Bounded observation of a granted package on a TestingAgent AVD. */
export async function androidProfile(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {seconds, operation} = inputSchema.parse(job.input);
  if (job.environment?.kind !== 'local' || !/^emulator-\d+$/.test(job.device_id ?? ''))
    return {status: 'blocked' as const, summary: 'Profiling requires a TestingAgent-owned local AVD', evidence: []};
  const pkg = jobPackage(job);
  const broker = new DeviceBroker(job.device_id, pkg, ctx.guard, signal);
  const declared = await broker.adb(['emu', 'avd', 'name'], {timeout: 5000});
  const profile = parseAvdName(declared.stdout);
  if (declared.code !== 0 || !profile || !/^ta-[a-z0-9-]+$/.test(profile))
    return {status: 'blocked' as const, summary: 'The running emulator is outside the TestingAgent AVD grant', evidence: []};
  if (operation === 'observe') await broker.assertForeground();
  else {
    const stopped = await broker.adb(['shell', 'am', 'force-stop', pkg], {timeout: 5000});
    if (stopped.code !== 0) return {status: 'blocked' as const, summary: 'The granted package could not be stopped for cold-start measurement', evidence: []};
  }
  const time = await broker.adb(['shell', 'date', '+%s'], {timeout: 5000});
  const since = Number(time.stdout.trim());
  if (time.code !== 0 || !Number.isFinite(since) || since < 1)
    return {status: 'blocked' as const, summary: 'Device clock unavailable for the profile window', evidence: []};
  if (operation === 'cold-start') await broker.launch();
  await delay(seconds * 1000, undefined, {signal});
  await broker.assertForeground();
  const top = await broker.sampleCpu();
  const memory = await broker.adb(['shell', 'dumpsys', 'meminfo', pkg], {timeout: 5000});
  const found = await broker.adb(['shell', 'pidof', pkg], {timeout: 5000});
  const pid = found.stdout.trim();
  const logcat = found.code === 0 && /^\d{1,10}$/.test(pid)
    ? await broker.adb(['logcat', '-d', '-v', 'epoch', '--pid=' + pid, '-s', 'flutter'], {timeout: 5000}) : undefined;
  const {timeline, ...metrics} = profileMetrics({logs: logcat?.code === 0 ? logcat.stdout : '', since,
    memory: memory.code === 0 ? memory.stdout : '', top: top?.pid === pid ? top : undefined});
  const complete = metrics.frames > 0 && metrics.pssKiB !== undefined && metrics.cpuPercent !== undefined;
  const report = {profile, packageName: pkg, operation, windowSeconds: seconds, ...metrics,
    boundary: complete ? undefined : 'The observation window did not contain every Flutter frame phase, memory and CPU sample'};
  const dir = evidenceDir(job.id);
  const evidence = [await logEvidence(dir, 'android-profile.json', JSON.stringify(report, null, 2))];
  if (timeline.length) {
    const frames = timeline.slice(0, 1000);
    evidence.push(await logEvidence(dir, 'android-profile-frames.json', JSON.stringify({frames, omitted: timeline.length - frames.length})));
  }
  return {status: complete ? 'passed' as const : 'blocked' as const, summary: report.boundary ?? 'Captured package-scoped Android profile metrics',
    details: report, assertions: [], evidence};
}
