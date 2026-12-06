import fs from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {classifyFindings, isCorrelatedServerLine, LOG_CORRELATION_MARGIN_MS, logCorrelationInputSchema, type EngineResult, type FindingClassification} from '../../../../contracts/src/index.ts';
import {workerConfig} from '../../config.ts';
import {evidence, evidenceDir} from '../../runtime.ts';
import {captureWindowLogs, type LogRunner} from '../../shared/logs.ts';
import type {EngineContext} from '../types.ts';

/** One budget for all container reads of a correlation (each read keeps its own 30 s limit); the engine allows 5 min. */
const CAPTURE_BUDGET_MS = 4 * 60_000;
const SAVED_LINES = 2000;

/**
 * W11 `log-correlate`: runs on the environment's host site for a device job that ran elsewhere (`remote-host`). Reads
 * the container logs of the source job's window, keeps the correlated/error lines (redacted), and labels each finding
 * frontend/backend/unknown. It is an annotation: it passes when it ran, and a failed log read is reported, not hidden.
 * Y4.1: a finding with a time is joined only to the server lines near that time (and its endpoint or run id), and
 * carries a short redacted server line (`serverExcerpt`) for the dashboard.
 */
export async function logCorrelate(job: any, signal?: AbortSignal, _ctx?: EngineContext, deps: {runner?: LogRunner; dir?: string; site?: string} = {}): Promise<EngineResult> {
  const host = job.environment?.config?.hostSite;
  if (!host || host !== (deps.site ?? workerConfig.site) || job.device_id || job.environment?.config?.logs?.kind !== 'container')
    throw Error('Log correlation requires the container host and no device');
  const input = logCorrelationInputSchema.parse(job.input ?? {});
  const dir = deps.dir ?? evidenceDir(job.id);
  const window = {sinceIso: input.sinceIso, untilIso: input.untilIso};
  // Container engines return the logs already present. Wait for the end margin so late server errors can arrive.
  const waitMs = Date.parse(window.untilIso) - Date.now();
  if (waitMs > 2 * LOG_CORRELATION_MARGIN_MS) throw Error('Log window ends too far in the future');
  if (waitMs > 0) await delay(waitMs, undefined, {signal});
  // Y4.1: before, one 30 s budget was shared by up to ten sequential container reads, so on a busy window the last
  // containers were reported `aborted` and the whole status `unavailable`.
  const captureTimeout = AbortSignal.timeout(CAPTURE_BUDGET_MS);
  const captureSignal = signal ? AbortSignal.any([signal, captureTimeout]) : captureTimeout;
  const runIds = input.runIds.map(id => id.toLowerCase());
  const logs = await captureWindowLogs(job.environment, window, dir, line => isCorrelatedServerLine(line, runIds, input.paths),
    {signal: captureSignal, runner: deps.runner, maxLines: SAVED_LINES});
  const status = logs?.status ?? 'not-configured';
  const all = logs?.all ?? [];
  // Every container was read: the size cap of the saved file no longer makes the logs count as incomplete.
  const available = status === 'matched' || status === 'no-matching-lines';
  const joined = classifyFindings(input.findings, all, available, runIds);
  const {lines, classifications} = logs ? saveJoinedLines(logs.file, all, joined) : {lines: [] as string[], classifications: joined};
  const counts = {frontend: 0, backend: 0, unknown: 0};
  for (const c of classifications) counts[c.side]++;
  const withServerLine = classifications.filter(c => c.serverExcerpt).length;
  return {
    status: logs ? 'passed' : 'blocked',
    summary: `Correlated ${all.length} server log line(s) (${lines.length} saved) for job ${input.sourceJobId} (${status}); findings: ${counts.backend} backend, ${counts.frontend} frontend, ${counts.unknown} unknown; ${withServerLine} carry a server line`,
    evidence: logs && lines.length ? [await evidence(logs.file)] : [],
    details: {sourceJobId: input.sourceJobId, window, correlatedLogStatus: status, correlatedLogLines: lines.length, correlatedLogTotalLines: all.length,
      ...(logs ? {correlatedLogContainersRead: logs.read} : {}),
      ...(logs?.failures.length ? {correlatedLogFailures: logs.failures} : {}), findingSides: classifications, findingSideCounts: counts,
      findingsWithServerLine: withServerLine},
  };
}

/**
 * Write the evidence file: every server line a finding points to, then the latest other lines up to `max`, in log order.
 * The findings' line pointers are renumbered to the saved file.
 */
export function saveJoinedLines(file: string, all: readonly string[], joined: FindingClassification[], max = SAVED_LINES) {
  const keep = new Set([...new Set(joined.flatMap(c => c.serverLines))].sort((a, b) => a - b).slice(0, max));
  for (let i = all.length - 1; i >= 0 && keep.size < max; i--) keep.add(i);
  const order = [...keep].sort((a, b) => a - b);
  const position = new Map(order.map((index, at) => [index, at]));
  const lines = order.map(index => all[index]);
  fs.writeFileSync(file, lines.join('\n'), {mode: 0o600});
  const classifications = joined.map(c => ({...c, serverLines: c.serverLines.filter(i => position.has(i)).map(i => position.get(i)!)}));
  return {lines, classifications};
}
