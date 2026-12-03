/**
 * Family 6 — performance and memory: frame times, start-up time, memory growth over repeated visits.
 * Plants: a list that janks (≥10% of frames over budget); a frozen frame; a slow cold start; a leak on open/close.
 * Decoys: one janky warm-up frame when a screen opens (shader compile); memory that rises on the first visit (cache
 * warm-up) and then stays flat.
 */
import type {CheckFinding} from '../explore-driver.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';

export const PERFORMANCE = 'performance';

export type FrameSample = {buildMs: number; rasterMs: number};
export type PerformanceInput = {
  frames?: {route: string | null; step?: number; frames: FrameSample[]; refreshHz?: number; warmupFrames?: number}[];
  startup?: {kind: 'cold' | 'warm'; ms: number}[];
  /** One sample per open/close cycle of a route, taken after the route closed (post-GC when the driver can). */
  memory?: {route: string | null; visit: number; mb: number}[];
  thresholds?: Partial<typeof DEFAULT_PERF_THRESHOLDS>;
};

export const DEFAULT_PERF_THRESHOLDS = {jankRatio: 0.1, minJankyFrames: 3, frozenMs: 700, coldStartMs: 5000, warmStartMs: 2000, leakMbPerVisit: 1.5, minVisits: 5};

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Least-squares slope of y over x. */
export function slope(points: [number, number][]): number {
  const n = points.length;
  if (n < 2) return 0;
  const mx = points.reduce((s, p) => s + p[0], 0) / n, my = points.reduce((s, p) => s + p[1], 0) / n;
  const num = points.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0), den = points.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return den === 0 ? 0 : num / den;
}

export function detectPerformance(input: PerformanceInput): CheckFinding[] {
  const t = {...DEFAULT_PERF_THRESHOLDS, ...input.thresholds};
  const out: CheckFinding[] = [];
  for (const s of input.frames ?? []) {
    const budget = 1000 / (s.refreshHz ?? 60);
    const frames = s.frames.slice(s.warmupFrames ?? 3);
    const worst = frames.map(f => Math.max(f.buildMs, f.rasterMs));
    const janky = worst.filter(ms => ms > budget).length;
    const frozen = worst.filter(ms => ms >= t.frozenMs).length;
    if (frozen) out.push(finding(PERFORMANCE, 'frozen-frame', 'high', `${frozen} frame(s) took ≥${t.frozenMs} ms (worst ${Math.round(Math.max(...worst))} ms)`, s.route, s.step ?? 0));
    if (frames.length && janky >= t.minJankyFrames && janky / frames.length >= t.jankRatio) {
      out.push(finding(PERFORMANCE, 'jank', 'medium', `${janky} of ${frames.length} frames (${Math.round((100 * janky) / frames.length)}%) over the ${budget.toFixed(1)} ms budget`, s.route, s.step ?? 0));
    }
  }
  for (const kind of ['cold', 'warm'] as const) {
    const xs = (input.startup ?? []).filter(s => s.kind === kind).map(s => s.ms);
    if (!xs.length) continue;
    const m = median(xs), limit = kind === 'cold' ? t.coldStartMs : t.warmStartMs;
    if (m > limit) out.push(finding(PERFORMANCE, `slow-${kind}-start`, kind === 'cold' ? 'high' : 'medium', `Median ${kind} start ${Math.round(m)} ms over ${xs.length} launch(es) exceeds ${limit} ms`, null, 0));
  }
  const byRoute = new Map<string, {route: string | null; pts: [number, number][]}>();
  for (const m of input.memory ?? []) {
    const k = String(m.route);
    byRoute.set(k, {route: m.route, pts: [...(byRoute.get(k)?.pts ?? []), [m.visit, m.mb]]});
  }
  for (const {route, pts} of byRoute.values()) {
    const sorted = [...pts].sort((a, b) => a[0] - b[0]).slice(1); // first visit is cache warm-up
    if (sorted.length + 1 < t.minVisits) continue;
    const k = slope(sorted);
    const rises = sorted.slice(1).filter((p, i) => p[1] > sorted[i][1]).length;
    if (k >= t.leakMbPerVisit && rises >= Math.ceil((sorted.length - 1) * 0.75)) {
      out.push(finding(PERFORMANCE, 'memory-growth', 'high', `Memory grows ${k.toFixed(2)} MB per visit over ${sorted.length + 1} open/close cycles (${sorted[0][1]} → ${sorted[sorted.length - 1][1]} MB)`, route, 0));
    }
  }
  return dedupe(out);
}

export const performanceFamily: CheckFamily<PerformanceInput> = {
  n: 6, family: PERFORMANCE, title: 'Performance and memory',
  analyze: detectPerformance,
  // Batch-only: frame timings, launch timings and memory samples come from the bridge/VM service after a pass.
  createCheck: () => ({family: PERFORMANCE}),
};
