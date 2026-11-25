// Shared M9 helper: decide keep-or-pivot from measured metrics (packages/contracts decideExperiment) and persist the
// trial to Postgres `experiment_runs` through the admin API. Every M9 benchmark calls this; verdicts are never typed by hand.
import {adminApi} from '../../packages/cli/src/api.ts';
import {decideExperiment, type MetricBar} from '../../packages/contracts/src/index.ts';

export async function recordExperiment(opts: {
  key: string; component: string; hypothesis: string; projectName?: string; parentExperimentId?: string;
  baseline: Record<string, number | string | boolean | null>; candidate: Record<string, number | string | boolean | null>;
  bars: MetricBar[]; ownerGate?: boolean; candidateDiff?: string; extraDelta?: Record<string, unknown>; verdictOverride?: 'pivoted'; reasonPrefix?: string;
}) {
  const decision = decideExperiment(opts.baseline, opts.candidate, opts.bars, {ownerGate: opts.ownerGate});
  const verdict = opts.verdictOverride && decision.verdict === 'rejected' ? opts.verdictOverride : decision.verdict;
  const row = await adminApi('/experiments', {
    experimentKey: opts.key, component: opts.component, hypothesis: opts.hypothesis,
    ...(opts.projectName ? {projectName: opts.projectName} : {}), ...(opts.parentExperimentId ? {parentExperimentId: opts.parentExperimentId} : {}),
    baselineMetrics: opts.baseline, candidateMetrics: opts.candidate,
    deltaSummary: {bars: opts.bars, deltas: decision.deltas, passed: decision.passed, failed: decision.failed, ...opts.extraDelta},
    ...(opts.candidateDiff ? {candidateDiff: opts.candidateDiff} : {}),
    verdict, reason: (opts.reasonPrefix ? opts.reasonPrefix + ' — ' : '') + decision.reason,
  });
  console.log(`[experiment] ${opts.key}: ${verdict} (${decision.reason})`);
  return {row, decision, verdict};
}
