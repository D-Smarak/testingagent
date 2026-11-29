import {containerEngine} from '../platform/container.ts';
import fs from 'node:fs';
import path from 'node:path';
import {run} from '../runtime.ts';
import {redactText} from './redact.ts';

/** Process runner used to read container logs; injectable so tests never spawn a container engine. */
export type LogRunner = (command: string, args: string[], opts: {timeout?: number; signal?: AbortSignal}) => Promise<{code: number; stdout: string; stderr: string}>;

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
 * Read `<engine> logs --since <since> <name>` for each declared container (at most 10, names validated) and hand the
 * combined stdout+stderr to `visit`. Never throws for a failed read: a non-zero exit or a spawn error is recorded as
 * a failure with a short reason. The raw text is only passed to `visit`; it is never stored or logged here.
 */
export async function readContainerLogs(
  source: any,
  since: string,
  visit: (container: string, text: string) => void,
  opts: {timeoutMs: number; signal?: AbortSignal; runner?: LogRunner},
): Promise<{engine: 'podman' | 'docker'; read: string[]; failures: LogReadFailure[]}> {
  const engine = logEngine(source);
  const runner = opts.runner ?? run;
  const read: string[] = [];
  const failures: LogReadFailure[] = [];
  for (const name of (source?.containers ?? []).slice(0, 10)) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_.-]+$/.test(name)) continue;
    if (opts.signal?.aborted) {
      failures.push({container: name, reason: 'aborted'});
      continue;
    }
    let r: {code: number; stdout: string; stderr: string};
    try {
      r = await runner(engine, ['logs', '--since', since, name], {timeout: opts.timeoutMs, signal: opts.signal});
    } catch (e: any) {
      failures.push({container: name, reason: `spawn failed (${String(e?.code ?? e?.name ?? 'Error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'Error'})`});
      continue;
    }
    // Lines are still scanned on a failed exit (as before): a timed-out read can carry partial output.
    visit(name, r.stdout + '\n' + r.stderr);
    if (r.code === 0) read.push(name);
    else failures.push({container: name, reason: opts.signal?.aborted ? 'aborted' : `exit code ${r.code}`});
  }
  return {engine, read, failures};
}

export function logReadStatus(failures: LogReadFailure[], matched: number): LogReadStatus {
  return failures.length ? 'unavailable' : matched > 0 ? 'matched' : 'no-matching-lines';
}

/**
 * Backend log lines for one correlation id (X-TestingAgent-Run), read once from the environment's declared log
 * source and written redacted into the job directory for the job-scoped MCP tool. Read-only; bounded.
 */
export async function captureCorrelatedLogs(env: any, runId: string, dir: string, opts: {since?: string; maxLines?: number; signal?: AbortSignal; runner?: LogRunner} = {}) {
  const source = env?.config?.logs;
  if (!source || source.kind !== 'container' || !/^[a-f0-9-]{36}$/.test(runId)) return undefined;
  const lines: string[] = [];
  const {failures} = await readContainerLogs(source, opts.since ?? '72h', (name, text) => {
    for (const line of text.split('\n')) if (line.includes(runId)) lines.push(`[${name}] ${redactText(line).slice(0, 2000)}`);
  }, {timeoutMs: 30_000, signal: opts.signal, runner: opts.runner});
  const file = path.join(dir, 'correlated-logs.txt');
  fs.writeFileSync(file, lines.slice(-(opts.maxLines ?? 500)).join('\n'));
  return {file, runId, lines: lines.length, status: logReadStatus(failures, lines.length), failures};
}
