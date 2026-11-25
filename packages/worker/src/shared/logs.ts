import {containerEngine} from '../platform/container.ts';
import fs from 'node:fs';
import path from 'node:path';
import {run} from '../runtime.ts';
import {redactText} from './redact.ts';

/**
 * Backend log lines for one correlation id (X-TestingAgent-Run), read once from the environment's declared log
 * source and written redacted into the job directory for the job-scoped MCP tool. Read-only; bounded.
 */
export async function captureCorrelatedLogs(env: any, runId: string, dir: string, opts: {since?: string; maxLines?: number; signal?: AbortSignal} = {}) {
  const source = env?.config?.logs;
  if (!source || source.kind !== 'container' || !/^[a-f0-9-]{36}$/.test(runId)) return undefined;
  const engine = source.engine === 'docker' || source.engine === 'podman' ? source.engine : containerEngine();
  const lines: string[] = [];
  for (const name of (source.containers ?? []).slice(0, 10)) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) continue;
    if (opts.signal?.aborted) break;
    const r = await run(engine, ['logs', '--since', opts.since ?? '72h', name], {timeout: 30_000, signal: opts.signal});
    for (const line of (r.stdout + '\n' + r.stderr).split('\n')) if (line.includes(runId)) lines.push(`[${name}] ${redactText(line).slice(0, 2000)}`);
  }
  const file = path.join(dir, 'correlated-logs.txt');
  fs.writeFileSync(file, lines.slice(-(opts.maxLines ?? 500)).join('\n'));
  return {file, runId, lines: lines.length};
}
