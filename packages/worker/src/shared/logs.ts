import {containerEngine} from '../platform/container.ts';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {CORRELATED_LOG_NAME} from '../../../contracts/src/log-correlation.ts';
import {run} from '../runtime.ts';
import {redactText} from './redact.ts';

const UUID = /^[a-f0-9-]{36}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const UTC_LOG_TIMESTAMP = z.iso.datetime();
/** Engines that launch an installed APK, so the app's requests carry the BUILD job's compiled `TA_RUN_ID`. */
const APP_LAUNCH_ENGINES = new Set(['mobile-flow', 'mobile-explore']);

/** The build's run id and the job's own time window: build-id lines only count when they fall inside it. */
export type BuildCorrelation = {runId: string; sinceIso: string; untilIso: string};
export type CorrelationMatch = 'job' | 'build' | 'job+build' | 'none';

/**
 * A Flutter APK sends the run id it was BUILT with (`--dart-define=TA_RUN_ID=<flutter-build job id>`, a compile-time
 * const in the overlay), not the id of the later mobile-flow/mobile-explore job that runs it. For those jobs, also
 * search for the build's id, bounded to this job's [start, end] window. Other engines: undefined (job id only).
 */
export function appBuildCorrelation(job: any, startedAtMs: number, endedAtMs: number): BuildCorrelation | undefined {
  const buildId = job?.input?.buildJobId;
  if (!APP_LAUNCH_ENGINES.has(job?.engine) || typeof buildId !== 'string' || !UUID.test(buildId) || buildId === job.id) return undefined;
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs) || endedAtMs < startedAtMs) return undefined;
  return {runId: buildId, sinceIso: new Date(startedAtMs).toISOString(), untilIso: new Date(endedAtMs).toISOString()};
}

/** Process runner used to read container logs; injectable so tests never spawn a container engine. */
export type LogRunner = (command: string, args: string[], opts: {timeout?: number; signal?: AbortSignal; reportTruncation?: boolean}) =>
  Promise<{code: number; stdout: string; stderr: string; truncated?: boolean}>;

/** One container whose logs could not be read; `reason` is secret-free (exit code or error class, never stderr). */
export type LogReadFailure = {container: string; reason: string};

/**
 * `matched`: every declared container was read and at least one line matched. `no-matching-lines`: every container
 * was read and nothing matched. `unavailable`: at least one container could not be read, so an empty result is NOT
 * an all-clear (lines from the containers that were read are still reported). `not-configured`: no container log
 * source (or no valid run id), so nothing was attempted.
 */
export type LogReadStatus = 'matched' | 'no-matching-lines' | 'unavailable' | 'not-configured';

/**
 * The single engine-selection rule for backend log reads: an environment that declares `podman` or `docker` gets it;
 * `auto` (the schema default) or anything else follows the worker's configured engine (`TESTINGAGENT_CONTAINER_ENGINE`).
 */
export function logEngine(source: any): 'podman' | 'docker' {
  return source?.engine === 'docker' || source?.engine === 'podman' ? source.engine : containerEngine();
}

/**
 * Read each declared container (at most 10, names validated) using the selected engine or the approved helper.
 * The helper requires both UTC window bounds. A non-zero exit or spawn error is recorded as a failure with a short
 * reason. Raw stdout+stderr is only passed to `visit`.
 * With `split` and an `until`, a read whose output hit the runner's capture limit is read again as two half windows
 * (in time order, down to `split.minMs`, at most `split.maxCalls` reads per container), so a busy container's window is
 * read whole instead of being reported as cut off. The cut-off read itself is not visited (its lines are read again).
 */
export async function readContainerLogs(
  source: any,
  since: string,
  visit: (container: string, text: string) => void,
  opts: {timeoutMs: number; signal?: AbortSignal; runner?: LogRunner; until?: string; reportTruncation?: boolean; split?: {minMs: number; maxCalls: number}},
): Promise<{engine: 'podman' | 'docker'; read: string[]; failures: LogReadFailure[]}> {
  const engine = logEngine(source);
  const runner = opts.runner ?? run;
  const helper = source?.helper === 'ta-staging-logs';
  const {until} = opts;
  const read: string[] = [];
  const failures: LogReadFailure[] = [];
  for (const name of (source?.containers ?? []).slice(0, 10)) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(name)) continue;
    if (helper && (!until || !UTC_LOG_TIMESTAMP.safeParse(since).success || !UTC_LOG_TIMESTAMP.safeParse(until).success || Date.parse(since) > Date.parse(until))) {
      failures.push({container: name, reason: 'helper requires a valid UTC log window'});
      continue;
    }
    const windows: [string, string | undefined][] = [[since, until]];
    let calls = 0, ok = true;
    while (windows.length) {
      const [from, to] = windows.shift()!;
      if (opts.signal?.aborted) {
        failures.push({container: name, reason: 'aborted'});
        ok = false;
        break;
      }
      const args = helper ? ['-n', '/usr/local/sbin/ta-staging-logs', name, from, to!] : ['logs', '--since', from, ...(to ? ['--until', to] : []), name];
      let r: Awaited<ReturnType<LogRunner>>;
      calls++;
      try {
        r = await runner(helper ? 'sudo' : engine, args, {
          timeout: opts.timeoutMs, signal: opts.signal, ...(opts.reportTruncation || opts.split ? {reportTruncation: true} : {}),
        });
      } catch (e: any) {
        failures.push({container: name, reason: `spawn failed (${String(e?.code ?? e?.name ?? 'Error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'Error'})`});
        ok = false;
        continue;
      }
      const start = Date.parse(from), end = to ? Date.parse(to) : NaN;
      if (r.truncated && r.code === 0 && opts.split && Number.isFinite(start) && Number.isFinite(end) && end - start >= 2 * opts.split.minMs &&
          calls + windows.length + 2 <= opts.split.maxCalls) {
        const mid = new Date(Math.floor((start + end) / 2)).toISOString();
        windows.unshift([from, mid], [mid, to!]);
        continue;
      }
      // Lines are still scanned on a failed exit (as before): a timed-out read can carry partial output.
      visit(name, r.stdout + '\n' + r.stderr);
      if (r.code !== 0) {
        failures.push({container: name, reason: opts.signal?.aborted ? 'aborted' : `exit code ${r.code}`});
        ok = false;
      }
      if ((opts.reportTruncation || opts.split) && r.truncated) {
        failures.push({container: name, reason: 'container output exceeded the capture limit'});
        ok = false;
      }
    }
    if (ok) read.push(name);
  }
  return {engine, read, failures};
}

export function logReadStatus(failures: LogReadFailure[], matched: number): LogReadStatus {
  return failures.length ? 'unavailable' : matched > 0 ? 'matched' : 'no-matching-lines';
}

/**
 * Backend log lines for one correlation id (X-TestingAgent-Run), read once from the environment's declared log
 * source and written redacted into the job directory for the job-scoped MCP tool. Read-only; bounded.
 * With `opts.build`, the shared reader is bounded to that window (`--since/--until`) and lines carrying the build's id
 * are kept too, marked `[build-run]`; `matchedBy` says which id matched so build-scoped lines are never read as
 * step-scoped proof. Other jobs reusing the same build in the same window cannot be told apart.
 */
export async function captureCorrelatedLogs(env: any, runId: string, dir: string, opts: {since?: string; maxLines?: number; signal?: AbortSignal; runner?: LogRunner; build?: BuildCorrelation} = {}) {
  const source = env?.config?.logs;
  if (!source || source.kind !== 'container' || !UUID.test(runId)) return undefined;
  const b = opts.build;
  const build = b && UUID.test(b.runId) && b.runId !== runId && ISO.test(b.sinceIso) && ISO.test(b.untilIso) ? b : undefined;
  const lines: string[] = [];
  let jobLines = 0, buildLines = 0;
  const {failures} = await readContainerLogs(source, build ? build.sinceIso : opts.since ?? '72h', (name, text) => {
    for (const line of text.split('\n')) {
      if (line.includes(runId)) {
        lines.push(`[${name}] ${redactText(line).slice(0, 2000)}`);
        jobLines++;
      } else if (build && line.includes(build.runId)) {
        lines.push(`[${name}] [build-run] ${redactText(line).slice(0, 2000)}`);
        buildLines++;
      }
    }
  }, {timeoutMs: 30_000, signal: opts.signal, runner: opts.runner, until: build?.untilIso});
  const file = path.join(dir, CORRELATED_LOG_NAME);
  fs.writeFileSync(file, lines.slice(-(opts.maxLines ?? 500)).join('\n'));
  const matchedBy: CorrelationMatch = jobLines && buildLines ? 'job+build' : jobLines ? 'job' : buildLines ? 'build' : 'none';
  return {file, runId, lines: lines.length, status: logReadStatus(failures, lines.length), failures, jobLines, buildLines, matchedBy,
    ...(build ? {buildRunId: build.runId, window: {sinceIso: build.sinceIso, untilIso: build.untilIso}} : {})};
}

/**
 * W11 cross-site correlation: read the declared containers for an explicit [since, until] window (ISO times) and keep the
 * lines `keep` accepts, redacted, in `<dir>/correlated-logs.txt` (the last `maxLines`). Read-only; the raw text never
 * leaves here. `all` holds every kept line (redacted) for classification; the caller may rewrite the file.
 * Y4.1: a busy container is read in smaller time slices instead of failing on the capture limit.
 */
export async function captureWindowLogs(env: any, window: {sinceIso: string; untilIso: string}, dir: string, keep: (line: string) => boolean,
  opts: {maxLines?: number; signal?: AbortSignal; runner?: LogRunner; timeoutMs?: number} = {}) {
  const source = env?.config?.logs;
  if (!source || source.kind !== 'container' || !ISO.test(window.sinceIso) || !ISO.test(window.untilIso)) return undefined;
  const lines: string[] = [];
  const {read, failures} = await readContainerLogs(source, window.sinceIso, (name, text) => {
    for (const line of text.split('\n')) if (line.trim() && keep(line)) lines.push(`[${name}] ${redactText(line).slice(0, 2000)}`);
  }, {timeoutMs: opts.timeoutMs ?? 30_000, signal: opts.signal, runner: opts.runner, until: window.untilIso, reportTruncation: true,
    split: {minMs: 60_000, maxCalls: 16}});
  const kept = lines.slice(-(opts.maxLines ?? 500));
  const file = path.join(dir, CORRELATED_LOG_NAME);
  fs.writeFileSync(file, kept.join('\n'), {mode: 0o600});
  return {file, lines: kept, all: lines, total: lines.length, status: logReadStatus(failures, lines.length), read, failures};
}
