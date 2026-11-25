import {z} from 'zod';

/**
 * M9 Overengineer → Measure A/B → Keep or Pivot. Every optimization is recorded as an `experiment_runs` row with its
 * measured baseline and candidate metrics; the verdict comes from `decideExperiment()` so an arm is never kept by hand.
 */
export const EXPERIMENT_COMPONENTS = ['protocol', 'locator-weights', 'explorer-guidance', 'compaction', 'target-skills', 'memory-distillation',
  'system-one-threshold', 'anti-flake', 'reproducer-gate', 'transport', 'benchmark'] as const;
export const EXPERIMENT_VERDICTS = ['running', 'candidate_ready', 'adopted', 'rejected', 'pivoted'] as const;

const metrics = z.record(z.string().max(80), z.union([z.number(), z.string().max(400), z.boolean(), z.null()]));

export const experimentRunInputSchema = z.object({
  experimentKey: z.string().regex(/^[a-z0-9][a-z0-9._:-]{2,119}$/),
  component: z.enum(EXPERIMENT_COMPONENTS),
  hypothesis: z.string().min(8).max(2000),
  projectName: z.string().max(120).optional(),
  parentExperimentId: z.string().uuid().optional(),
  baselineMetrics: metrics,
  candidateMetrics: metrics,
  deltaSummary: z.record(z.string().max(80), z.unknown()),
  candidateDiff: z.string().max(200_000).optional(),
  verdict: z.enum(EXPERIMENT_VERDICTS),
  reason: z.string().max(4000).optional(),
}).strict();
export type ExperimentRunInput = z.infer<typeof experimentRunInputSchema>;

/** A pass bar on one metric: `lower`/`higher` is better; `max`/`min` are absolute bars; `minRelativeGain` is vs baseline. */
export type MetricBar = {metric: string; better: 'lower' | 'higher'; max?: number; min?: number; minRelativeGain?: number; mustNotRegress?: boolean};

export type ExperimentDecision = {
  verdict: 'adopted' | 'candidate_ready' | 'rejected';
  passed: string[];
  failed: string[];
  deltas: Record<string, {baseline: number | null; candidate: number | null; relativeGain: number | null}>;
  reason: string;
};

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Decide keep-or-pivot from measured metrics. Any failed bar or regression ⇒ `rejected` (the caller records why and
 * tries an orthogonal arm). All bars met ⇒ `adopted` for infrastructure the implementer owns, or `candidate_ready` when
 * `ownerGate` is set (Harness² mutations, healed flows): those wait for owner approval and are never self-applied.
 */
export function decideExperiment(baseline: Record<string, unknown>, candidate: Record<string, unknown>, bars: MetricBar[],
  opts: {ownerGate?: boolean; regressionTolerance?: number} = {}): ExperimentDecision {
  const passed: string[] = [], failed: string[] = [];
  const deltas: ExperimentDecision['deltas'] = {};
  const tolerance = opts.regressionTolerance ?? 0.05;
  for (const bar of bars) {
    const b = num(baseline[bar.metric]), c = num(candidate[bar.metric]);
    const gain = b === null || c === null || b === 0 ? null : bar.better === 'lower' ? (b - c) / Math.abs(b) : (c - b) / Math.abs(b);
    deltas[bar.metric] = {baseline: b, candidate: c, relativeGain: gain === null ? null : Number(gain.toFixed(4))};
    const problems: string[] = [];
    if (c === null) problems.push('not measured');
    else {
      if (bar.max !== undefined && c > bar.max) problems.push(`${c} > max ${bar.max}`);
      if (bar.min !== undefined && c < bar.min) problems.push(`${c} < min ${bar.min}`);
      if (bar.minRelativeGain !== undefined && (gain === null || gain < bar.minRelativeGain))
        problems.push(`gain ${gain === null ? 'n/a' : (gain * 100).toFixed(1) + '%'} < ${(bar.minRelativeGain * 100).toFixed(0)}%`);
      if (bar.mustNotRegress && gain !== null && gain < -tolerance) problems.push(`regressed ${(gain * 100).toFixed(1)}%`);
    }
    (problems.length ? failed : passed).push(problems.length ? `${bar.metric}: ${problems.join('; ')}` : bar.metric);
  }
  const ok = failed.length === 0 && passed.length > 0;
  return {
    verdict: ok ? (opts.ownerGate ? 'candidate_ready' : 'adopted') : 'rejected',
    passed, failed, deltas,
    reason: ok ? `All ${passed.length} bar(s) met` : `Failed: ${failed.join(' | ')}`,
  };
}

/** Nearest-rank percentile of a numeric sample (p in 0..100). Empty ⇒ null. */
export function percentile(values: number[], p: number): number | null {
  const sorted = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[rank].toFixed(2));
}

export function summarizeLatencies(values: number[]) {
  const ok = values.filter(v => Number.isFinite(v));
  return {n: ok.length, p50: percentile(ok, 50), p95: percentile(ok, 95), max: ok.length ? Number(Math.max(...ok).toFixed(2)) : null,
    mean: ok.length ? Number((ok.reduce((a, b) => a + b, 0) / ok.length).toFixed(2)) : null};
}
