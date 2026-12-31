import {gateVerdict, signalReproduced, type GateVerdict, type ReproCandidate} from '../../../../contracts/src/index.ts';
import {DeviceBroker} from '../../android/broker.ts';
import {flutterErrorCounts} from '../../android/diagnostics.ts';
import {restoreFixtureIfLeased} from '../../shared/fixture-reset.ts';
import {executeReplayWithAuth} from './promotion.ts';

/**
 * M9 Clean-Room Reproducer Gate — Flutter/Android candidates (Harness²-locked). Each attempt replays the shrunk
 * Maestro-subset YAML exported by mobile-explore with 0 model calls on the granted device, from cleared app data
 * (environment policy `allowClearState`). A database fixture restore (`fixtures.restore`) runs only when the job holds
 * the exclusive `fixture:` lease. Signals: the replay failing at the defect step, a Flutter error, or an app crash.
 */
export async function mobileCleanRoomReproduce(job: any, c: ReproCandidate, opts: {attempts?: number; signal?: AbortSignal}): Promise<GateVerdict & {restored: boolean}> {
  if (!c.replayYaml) return {...gateVerdict(c.id, []), restored: false, reason: 'candidate has no shrunk replay'};
  const pkg = job.packageName;
  const results: {reproduced: boolean; modelCalls: number; error?: string}[] = [];
  let restored = false;
  for (let i = 0; i < (opts.attempts ?? 2); i++) {
    try {
      restored = (await restoreFixtureIfLeased(job, opts.signal)) || restored;
      const broker = new DeviceBroker(job.device_id, pkg, undefined, opts.signal);
      const since = Number((await broker.adb(['shell', 'date', '+%s'])).stdout.trim()) || Math.floor(Date.now() / 1000);
      const r = await executeReplayWithAuth({serial: job.device_id, pkg, yamlText: c.replayYaml, clearState: job.environment?.safety?.allowClearState === true,
        links: (job.project?.targets ?? []).find((t: any) => t.kind === 'flutter')?.deepLinks, signal: opts.signal});
      const pids = (await broker.adb(['shell', 'pidof', pkg])).stdout.trim().split(/\s+/).filter(p => /^\d+$/.test(p));
      const logs = await Promise.all(pids.map(pid => broker.adb(['logcat', '--pid=' + pid, '-d', '-v', 'epoch', '-s', 'flutter:V', 'AndroidRuntime:E'])));
      const counts = flutterErrorCounts(logs.map(l => l.stdout).join('\n'), since);
      const flutterErrors = Object.entries(counts).filter(([, n]) => n > 0).map(([k]) => k);
      results.push({reproduced: signalReproduced(c.signal, {http: [], texts: [], consoleErrors: [], failedStepIndex: r.passed ? null : Math.max(0, r.stepsRan),
        flutterErrors, crashed: pids.length === 0}), modelCalls: 0});
    } catch (e: any) {
      results.push({reproduced: false, modelCalls: 0, error: String(e?.message ?? e).slice(0, 160)});
    }
  }
  return {...gateVerdict(c.id, results), restored};
}
