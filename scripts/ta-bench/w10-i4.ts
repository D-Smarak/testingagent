// W10 X7.4 — bar I4 comparison pipeline on the gym (Tier S): the full W10 stack against the plain agent at an equal
// budget (same steps and device minutes per slot; the plain agent's model think time is charged to the device clock).
//
//   npx tsx scripts/ta-bench/w10-i4.ts                       # 30 seeds × 5 shapes, 10,000 resamples
//   npx tsx scripts/ta-bench/w10-i4.ts --seeds 10 --resamples 2000 --out /tmp/i4
//
// On the gym the plain agent's model is SCRIPTED (a seeded heuristic, no network): these numbers test the comparison
// pipeline, they do not measure a real model and never count for bar I4. Bar I4 counts the fixture/device runs of packet
// P7 with the admitted explorer model (D-29), graded by the frozen Suite C matcher.
//
// Pre-registered reading of bar I4 (W10_SCORECARD.md): full-stack / plain-agent defects per device-hour, ratio of
// medians over paired seeds, 95% bootstrap interval lower bound > 2 (`decideExperimentSamples`, threshold 2); and
// precision no lower: the 95% interval of the precision difference (full − plain) is not entirely below 0 and its point
// is ≥ 0. On the gym "defects" are fired plants a check (or the agent's report) matched on route and symptom.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  decideExperimentSamples, deriveSeed, differenceOfMediansCI, median, mulberry32, ratio, ratioOfMediansCI, DEFAULT_RESAMPLES, DEFAULT_STATS_SEED,
  type Interval, type SampleDecision, type SeedSample,
} from '../../packages/contracts/src/experiment-stats.ts';
import {getArm} from '../../packages/worker/src/gym/arms.ts';
import {PLAIN_AGENT_ARM, PLAIN_AGENT_GYM_LATENCY_MS, registerPlainAgentArm} from '../../packages/worker/src/gym/plain-agent-arm.ts';
import {runGymSlot, type GymRunMetrics} from '../../packages/worker/src/gym/run.ts';
import {registerW10Arms} from '../../packages/worker/src/gym/w10-arms.ts';
import {PLAIN_AGENT_PROMPT_VERSION, plainAgentPromptSha256} from '../../packages/worker/src/engines/flutter/plain-agent.ts';
import {cachedShape, GYM_SHAPE_NAMES, shapeSha256, type GymShapeName} from './gym/shapes.ts';

registerW10Arms();
registerPlainAgentArm();

export const I4_FULL_ARM = 'full-stack';
export const I4_RATIO_THRESHOLD = 2;

export type I4Options = {seeds: number; seedStart?: number; shapes?: GymShapeName[]; resamples?: number; statsSeed?: number; fullArm?: string; plainArm?: string; minSamples?: number};

/** Confirmed (oracle-matched) defects per simulated device-hour. */
export const defectsPerDeviceHour = (r: GymRunMetrics) => (r.simMs > 0 ? r.plantsFound / (r.simMs / 3_600_000) : 0);
/** Matched findings / all findings; NaN (dropped by the statistics) when the run reported nothing. */
export const precisionOf = (r: GymRunMetrics) => (r.findings > 0 ? (r.findings - r.falseFindings) / r.findings : NaN);

export type I4ArmSummary = {arm: string; runs: number; defectsPerDeviceHourMedian: number | null; precisionMedian: number | null; plantsFound: number; findings: number; falseFindings: number;
  routesMedian: number | null; stopReasons: Record<string, number>; modelCalls?: number; answers?: Record<string, number>};
export type I4Report = {
  meta: {task: 'X7.4 I4 (Tier S)'; createdAt: string; tier: 'S'; seeds: number[]; shapes: {name: string; sha256: string}[]; resamples: number; statsSeed: number;
    full: string; plain: string; promptVersion: string; promptSha256: string; modelLatencyMs: number; note: string};
  full: I4ArmSummary;
  plain: I4ArmSummary;
  defectsRatio: Interval;
  /**
   * Secondary (reported, not the decision): pooled rate ratio, total defects / total device-hours per arm, with a seeded
   * paired bootstrap over (shape, seed). The pre-registered median ratio is 1 whenever most slots of both arms find
   * nothing; the pooled rate still shows the difference.
   */
  pooledDefectsRatio: Interval;
  precisionDiff: Interval | null;
  decision: SampleDecision;
  precisionNoLower: boolean | null;
  bar: 'met' | 'not met' | 'inconclusive';
  reading: string;
  wallMs: number;
};

const key = (shapeIdx: number, seed: number) => shapeIdx * 100_000 + seed;

/** Pooled rate ratio (Σ defects / Σ hours, full over plain), percentile bootstrap over paired runs. */
export function pooledRateRatioCI(full: readonly GymRunMetrics[], plain: readonly GymRunMetrics[], o: {resamples: number; seed: number; level?: number}): Interval {
  const level = o.level ?? 0.95;
  const byKey = new Map(plain.map((r) => [`${r.shape}:${r.seed}`, r]));
  const pairs = full.flatMap((f) => { const p = byKey.get(`${f.shape}:${f.seed}`); return p ? [[f, p] as const] : []; });
  const rate = (rs: readonly (readonly [GymRunMetrics, GymRunMetrics])[], i: 0 | 1) => {
    const hours = rs.reduce((n, x) => n + x[i].simMs, 0) / 3_600_000;
    return hours > 0 ? rs.reduce((n, x) => n + x[i].plantsFound, 0) / hours : 0;
  };
  const point = pairs.length ? ratio(rate(pairs, 0), rate(pairs, 1)) : null;
  const rng = mulberry32(deriveSeed(o.seed, 'i4-pooled-rate'));
  const stats: number[] = [];
  for (let r = 0; r < o.resamples && pairs.length; r++) {
    const pick = Array.from({length: pairs.length}, () => pairs[(rng() * pairs.length) | 0]);
    stats.push(ratio(rate(pick, 0), rate(pick, 1)) as number);
  }
  stats.sort((a, b) => a - b);
  const at = (q: number) => (stats.length ? stats[Math.min(stats.length - 1, Math.max(0, Math.floor(q * stats.length)))] : NaN);
  return {point, lo: at((1 - level) / 2), hi: at(1 - (1 - level) / 2 - 1 / Math.max(1, stats.length)), level, resamples: o.resamples, seed: o.seed, paired: true};
}

function summary(arm: string, runs: GymRunMetrics[]): I4ArmSummary {
  const stops: Record<string, number> = {};
  for (const r of runs) stops[r.stopReason] = (stops[r.stopReason] ?? 0) + 1;
  const pa = runs.filter((r) => r.plainAgent);
  const answers: Record<string, number> = {};
  for (const r of pa) for (const [k, v] of Object.entries(r.plainAgent!.answers)) answers[k] = (answers[k] ?? 0) + v;
  return {
    arm, runs: runs.length, defectsPerDeviceHourMedian: median(runs.map(defectsPerDeviceHour)), precisionMedian: median(runs.map(precisionOf)),
    plantsFound: runs.reduce((n, r) => n + r.plantsFound, 0), findings: runs.reduce((n, r) => n + r.findings, 0), falseFindings: runs.reduce((n, r) => n + r.falseFindings, 0),
    routesMedian: median(runs.map((r) => r.routes)), stopReasons: stops,
    ...(pa.length ? {modelCalls: pa.reduce((n, r) => n + r.plainAgent!.modelCalls, 0), answers} : {}),
  };
}

export async function runI4Gym(o: I4Options): Promise<{report: I4Report; runs: Record<string, GymRunMetrics[]>}> {
  const t0 = performance.now();
  const shapes = o.shapes ?? [...GYM_SHAPE_NAMES];
  const seeds = Array.from({length: o.seeds}, (_, i) => (o.seedStart ?? 1) + i);
  const resamples = o.resamples ?? DEFAULT_RESAMPLES, statsSeed = o.statsSeed ?? DEFAULT_STATS_SEED;
  const fullName = o.fullArm ?? I4_FULL_ARM, plainName = o.plainArm ?? PLAIN_AGENT_ARM;
  const runs: Record<string, GymRunMetrics[]> = {[fullName]: [], [plainName]: []};
  for (const name of [fullName, plainName]) {
    const arm = getArm(name);
    for (const s of shapes) {
      const shape = cachedShape(s);
      await arm.prepare?.(shape);
      for (const seed of seeds) runs[name].push(await runGymSlot({shape, arm, seed}));
    }
  }
  const samples = (rs: GymRunMetrics[], f: (r: GymRunMetrics) => number): SeedSample[] => rs.map((r) => ({seed: key(shapes.indexOf(r.shape as GymShapeName), r.seed), value: f(r)}));
  const fullD = samples(runs[fullName], defectsPerDeviceHour), plainD = samples(runs[plainName], defectsPerDeviceHour);
  const defectsRatio = ratioOfMediansCI(fullD, plainD, {resamples, seed: statsSeed});
  const pooledDefectsRatio = pooledRateRatioCI(runs[fullName], runs[plainName], {resamples, seed: statsSeed});
  const decision = decideExperimentSamples({bar: {metric: 'confirmed defects per device-hour (full / plain)', better: 'higher', effect: 'ratio', threshold: I4_RATIO_THRESHOLD},
    attempts: [{attemptId: 'gym-scripted-plain-agent', candidate: fullD, baseline: plainD}], resamples, seed: statsSeed, minSamples: o.minSamples});
  // Precision is defined only for runs that reported something; pairing then uses the seeds both arms have.
  const fullP = samples(runs[fullName], precisionOf).filter((s) => Number.isFinite(s.value));
  const plainP = samples(runs[plainName], precisionOf).filter((s) => Number.isFinite(s.value));
  const both = new Set(fullP.map((s) => s.seed).filter((k) => plainP.some((p) => p.seed === k)));
  const fp = fullP.filter((s) => both.has(s.seed)), pp = plainP.filter((s) => both.has(s.seed));
  const precisionDiff = fp.length && pp.length ? differenceOfMediansCI(fp, pp, {resamples, seed: statsSeed}) : null;
  const precisionNoLower = precisionDiff ? (precisionDiff.point ?? 0) >= 0 && precisionDiff.hi >= 0 : null;
  const bar: I4Report['bar'] = decision.verdict === 'win' && precisionNoLower === true ? 'met' : decision.verdict === 'inconclusive' || precisionNoLower === null ? 'inconclusive' : 'not met';
  const report: I4Report = {
    meta: {task: 'X7.4 I4 (Tier S)', createdAt: new Date().toISOString(), tier: 'S', seeds, shapes: shapes.map((s) => ({name: s, sha256: shapeSha256(cachedShape(s))})), resamples, statsSeed,
      full: fullName, plain: plainName, promptVersion: PLAIN_AGENT_PROMPT_VERSION, promptSha256: plainAgentPromptSha256(), modelLatencyMs: PLAIN_AGENT_GYM_LATENCY_MS,
      note: 'Gym with a SCRIPTED plain-agent model: tests the comparison pipeline only; bar I4 counts only the fixture/device runs of packet P7 with the admitted explorer model.'},
    full: summary(fullName, runs[fullName]), plain: summary(plainName, runs[plainName]),
    defectsRatio, pooledDefectsRatio, precisionDiff, decision, precisionNoLower, bar,
    reading: `ratio ${decision.verdict} (${decision.reason}); precision ${precisionNoLower === null ? 'undefined (an arm reported nothing)' : precisionNoLower ? 'no lower' : 'lower'}`,
    wallMs: Math.round(performance.now() - t0),
  };
  return {report, runs};
}

const f = (x: number | null | undefined, d = 2) => (x === null || x === undefined ? 'n/a' : Number.isFinite(x) ? x.toFixed(d) : String(x));
const ci = (i: Interval | null, d = 2) => (i ? `${f(i.point, d)} [${f(i.lo, d)}, ${f(i.hi, d)}]` : 'n/a');

export function i4Markdown(r: I4Report): string {
  const row = (s: I4ArmSummary) => `| ${s.arm} | ${s.runs} | ${f(s.defectsPerDeviceHourMedian, 2)} | ${f(s.precisionMedian, 3)} | ${s.plantsFound} | ${s.findings} (${s.falseFindings} false) | ${f(s.routesMedian, 1)} | ${Object.entries(s.stopReasons).map(([k, v]) => `${k} ${v}`).join(', ')} | ${s.modelCalls ?? '—'} |`;
  return [
    '# W10 X7.4 — bar I4 pipeline on the gym (Tier S)', '',
    `- Created ${r.meta.createdAt}; seeds ${r.meta.seeds[0]}–${r.meta.seeds.at(-1)} (${r.meta.seeds.length}) × shapes ${r.meta.shapes.map((s) => `${s.name} \`${s.sha256.slice(0, 12)}\``).join(', ')}.`,
    `- Arms: \`${r.meta.full}\` vs \`${r.meta.plain}\` (prompt ${r.meta.promptVersion}, sha256 \`${r.meta.promptSha256.slice(0, 12)}\`, ${r.meta.modelLatencyMs} ms simulated think time per call). 95% percentile bootstrap, ${r.meta.resamples} resamples, stats seed ${r.meta.statsSeed}. Wall ${(r.wallMs / 1000).toFixed(1)} s.`,
    `- **${r.meta.note}**`, '',
    '| Arm | Runs | Defects / device-hour (median) | Precision (median) | Plants found | Findings | Routes (median) | Stops | Model calls |', '|---|---|---|---|---|---|---|---|---|',
    row(r.full), row(r.plain), '',
    `- Defects per device-hour, full / plain: ${ci(r.defectsRatio, 3)}; decision vs threshold ${I4_RATIO_THRESHOLD}: **${r.decision.verdict}** (${r.decision.reason}).`,
    `- Secondary (not the decision): pooled rate, Σ defects / Σ device-hours, full / plain: ${ci(r.pooledDefectsRatio, 3)}.`,
    `- Precision, full − plain: ${ci(r.precisionDiff, 3)}; no lower: ${r.precisionNoLower === null ? 'n/a' : r.precisionNoLower ? 'yes' : 'no'}.`,
    `- Pipeline reading (not the bar): **${r.bar}** — ${r.reading}.`, '',
  ].join('\n');
}

function arg(argv: string[], k: string) { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; }

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const out = path.resolve(arg(argv, '--out') ?? path.join(repoRoot, '.state/reports/fleet/W10/X7.4'));
  const {report, runs} = await runI4Gym({seeds: Number(arg(argv, '--seeds') ?? 30), resamples: Number(arg(argv, '--resamples') ?? DEFAULT_RESAMPLES),
    shapes: arg(argv, '--shapes')?.split(',') as GymShapeName[] | undefined});
  fs.mkdirSync(out, {recursive: true});
  fs.writeFileSync(path.join(out, 'i4-gym.json'), JSON.stringify({report, runs}, null, 1) + '\n');
  fs.writeFileSync(path.join(out, 'i4-gym.md'), i4Markdown(report));
  console.log(i4Markdown(report));
  console.log(`wrote ${path.join(out, 'i4-gym.json')}\nwrote ${path.join(out, 'i4-gym.md')}`);
}
