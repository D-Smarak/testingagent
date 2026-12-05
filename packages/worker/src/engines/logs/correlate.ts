import {setTimeout as delay} from 'node:timers/promises';
import {classifyFindings, isCorrelatedServerLine, LOG_CORRELATION_MARGIN_MS, logCorrelationInputSchema, type EngineResult} from '../../../../contracts/src/index.ts';
import {workerConfig} from '../../config.ts';
import {evidence, evidenceDir} from '../../runtime.ts';
import {captureWindowLogs, type LogRunner} from '../../shared/logs.ts';
import type {EngineContext} from '../types.ts';

/**
 * W11 `log-correlate`: runs on the environment's host site for a device job that ran elsewhere (`remote-host`). Reads
 * the container logs of the source job's window, keeps the correlated/error lines (redacted), and labels each finding
 * frontend/backend/unknown. It is an annotation: it passes when it ran, and a failed log read is reported, not hidden.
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
  const captureTimeout = AbortSignal.timeout(30_000);
  const captureSignal = signal ? AbortSignal.any([signal, captureTimeout]) : captureTimeout;
  const runIds = input.runIds.map(id => id.toLowerCase());
  const logs = await captureWindowLogs(job.environment, window, dir, line => isCorrelatedServerLine(line, runIds, input.paths),
    {signal: captureSignal, runner: deps.runner});
  const status = logs?.status ?? 'not-configured';
  const lines = logs?.lines ?? [];
  const available = logs?.total === lines.length && (status === 'matched' || status === 'no-matching-lines');
  const classifications = classifyFindings(input.findings, lines, available);
  const counts = {frontend: 0, backend: 0, unknown: 0};
  for (const c of classifications) counts[c.side]++;
  return {
    status: logs ? 'passed' : 'blocked',
    summary: `Correlated ${lines.length} server log line(s) for job ${input.sourceJobId} (${status}); findings: ${counts.backend} backend, ${counts.frontend} frontend, ${counts.unknown} unknown`,
    evidence: logs && lines.length ? [await evidence(logs.file)] : [],
    details: {sourceJobId: input.sourceJobId, window, correlatedLogStatus: status, correlatedLogLines: lines.length,
      ...(logs?.failures.length ? {correlatedLogFailures: logs.failures} : {}), findingSides: classifications, findingSideCounts: counts},
  };
}
