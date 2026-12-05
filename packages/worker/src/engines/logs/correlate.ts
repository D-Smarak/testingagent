import {classifyFindings, isCorrelatedServerLine, logCorrelationInputSchema, type EngineResult} from '../../../../contracts/src/index.ts';
import {evidence, evidenceDir} from '../../runtime.ts';
import {captureWindowLogs, type LogRunner} from '../../shared/logs.ts';
import type {EngineContext} from '../types.ts';

/**
 * W11 `log-correlate`: runs on the environment's host site for a device job that ran elsewhere (`remote-host`). Reads
 * the container logs of the source job's window, keeps the correlated/error lines (redacted), and labels each finding
 * frontend/backend/unknown. It is an annotation: it passes when it ran, and a failed log read is reported, not hidden.
 */
export async function logCorrelate(job: any, signal?: AbortSignal, _ctx?: EngineContext, deps: {runner?: LogRunner; dir?: string} = {}): Promise<EngineResult> {
  const input = logCorrelationInputSchema.parse(job.input ?? {});
  const dir = deps.dir ?? evidenceDir(job.id);
  const window = {sinceIso: input.sinceIso, untilIso: input.untilIso};
  const logs = await captureWindowLogs(job.environment, window, dir, line => isCorrelatedServerLine(line, input.runIds, input.paths),
    {signal, runner: deps.runner});
  const status = logs?.status ?? 'not-configured';
  const lines = logs?.lines ?? [];
  const available = status === 'matched' || status === 'no-matching-lines';
  const classifications = classifyFindings(input.findings, lines, available);
  const counts = {frontend: 0, backend: 0, unknown: 0};
  for (const c of classifications) counts[c.side]++;
  return {
    status: logs ? 'passed' : 'blocked',
    summary: `Correlated ${lines.length} server log line(s) for job ${input.sourceJobId} (${status}); findings: ${counts.backend} backend, ${counts.frontend} frontend, ${counts.unknown} unknown`,
    evidence: logs && lines.length && !deps.dir ? [await evidence(logs.file)] : [],
    details: {sourceJobId: input.sourceJobId, window, correlatedLogStatus: status, correlatedLogLines: lines.length,
      ...(logs?.failures.length ? {correlatedLogFailures: logs.failures} : {}), findingSides: classifications, findingSideCounts: counts},
  } as EngineResult;
}
