// W10 X1.4 — league table: arms × gym shapes × seeds, with seeded bootstrap intervals (X0.5, plan Appendix G).
//
//   npx tsx scripts/ta-bench/league.ts --seeds 30
//   npx tsx scripts/ta-bench/league.ts --seeds 30 --arms m9-baseline,w10-defaults,shuffle-l2 --shapes nepolive,maze
//   npx tsx scripts/ta-bench/league.ts --arms-module ./my-arms.ts --arms m9-baseline,full-stack   # later tracks
//   npx tsx scripts/ta-bench/league.ts --record   # also write experiment_runs rows through the admin API (optional)
//
// Writes league.json and league.md to .state/reports/fleet/W10/X1.4/ (or --out). Simulator results select and reject
// ideas; only fixture and device results count for bars that name them (Appendix G).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {
  decideExperimentSamples, differenceOfMediansCI, median, ratioOfMediansCI, bootstrapMedianCI, deriveSeed,
  DEFAULT_RESAMPLES, DEFAULT_STATS_SEED, type Interval, type SampleDecision, type SeedSample,
} from '../../packages/contracts/src/experiment-stats.ts';
import type {ExperimentRunInput} from '../../packages/contracts/src/experiments.ts';
import {BASELINE_ARM, getArm, listArms} from '../../packages/worker/src/gym/arms.ts';
import {runGymSlot, type GymRunMetrics} from '../../packages/worker/src/gym/run.ts';
import {cachedShape, GYM_SHAPE_NAMES, shapeSha256, type GymShapeName} from './gym/shapes.ts';

export type LeagueOptions = {
  seeds: number;
  seedStart?: number;
  shapes?: GymShapeName[];
  arms?: string[];
  baseline?: string;
  maxSteps?: number;
  minutes?: number;
  resamples?: number;
  statsSeed?: number;
};

const METRICS = ['routes', 'routesPerDeviceHour', 'plantsFound'] as const;
type Metric = typeof METRICS[number];

export type ArmShapeRow = {
  shape: string;
  arm: string;
  n: number;
  reachableRoutes: number;
  reachablePlants: number;
  medians: Record<Metric | 'routeShare' | 'actionsPerMinute' | 'apiOps' | 'falseFindings', number | null>;
  ci: Record<Metric, Interval>;
  vsBaseline?: {
    routesRatio: Interval;
    routesPerDeviceHourRatio: Interval;
    plantsFoundDifference: Interval;
    decision: SampleDecision;
  };
};

export type League = {
  meta: {
    task: 'X1.4'; createdAt: string; seeds: number[]; shapes: {name: string; sha256: string}[]; arms: {name: string; profile: string; description: string; reference?: boolean}[];
    baseline: string; slot: {maxSteps: number; minutes: number}; resamples: number; statsSeed: number;
  };
  throughput: {runs: number; simulatedSteps: number; wallMs: number; stepsPerSecond: number};
  rows: ArmShapeRow[];
  runs: GymRunMetrics[];
};

const samples = (runs: GymRunMetrics[], metric: Metric): SeedSample[] => runs.map((r) => ({seed: r.seed, value: r[metric]}));

export async function runLeague(opts: LeagueOptions): Promise<League> {
  const shapes = opts.shapes ?? [...GYM_SHAPE_NAMES];
  const baseline = opts.baseline ?? BASELINE_ARM;
  const arms = [...new Set([baseline, ...(opts.arms ?? listArms().map((a) => a.name))])].map(getArm);
  const seeds = Array.from({length: opts.seeds}, (_, i) => (opts.seedStart ?? 1) + i);
  const maxSteps = opts.maxSteps ?? 45, minutes = opts.minutes ?? 5;
  const resamples = opts.resamples ?? DEFAULT_RESAMPLES;
  const statsSeed = opts.statsSeed ?? DEFAULT_STATS_SEED;
  const runs: GymRunMetrics[] = [];
  const t0 = performance.now();
  for (const shape of shapes) for (const arm of arms) {
    await arm.prepare?.(cachedShape(shape));
    for (const seed of seeds) runs.push(await runGymSlot({shape: cachedShape(shape), arm, seed, slot: {maxSteps, budgetMs: Math.round(minutes * 60_000)}}));
  }
  const wallMs = performance.now() - t0;
  const simulatedSteps = runs.reduce((n, r) => n + r.steps + r.bootstrapSteps, 0);

  const rows: ArmShapeRow[] = [];
  for (const shape of shapes) {
    const base = runs.filter((r) => r.shape === shape && r.arm === baseline);
    for (const arm of arms) {
      const mine = runs.filter((r) => r.shape === shape && r.arm === arm.name);
      const ciSeed = (m: string) => deriveSeed(statsSeed, `${shape}|${arm.name}|${m}`);
      const pick = (k: keyof GymRunMetrics) => median(mine.map((r) => r[k] as number));
      const row: ArmShapeRow = {
        shape, arm: arm.name, n: mine.length, reachableRoutes: mine[0]?.reachableRoutes ?? 0, reachablePlants: mine[0]?.reachablePlants ?? 0,
        medians: {routes: pick('routes'), routesPerDeviceHour: pick('routesPerDeviceHour'), plantsFound: pick('plantsFound'), routeShare: pick('routeShare'),
          actionsPerMinute: pick('actionsPerMinute'), apiOps: pick('apiOps'), falseFindings: pick('falseFindings')},
        ci: Object.fromEntries(METRICS.map((m) => [m, bootstrapMedianCI(mine.map((r) => r[m]), {resamples, seed: ciSeed(m)})])) as Record<Metric, Interval>,
      };
      if (arm.name !== baseline) {
        const o = (m: string) => ({resamples, seed: ciSeed(`vs:${m}`)});
        row.vsBaseline = {
          routesRatio: ratioOfMediansCI(samples(mine, 'routes'), samples(base, 'routes'), o('routes')),
          routesPerDeviceHourRatio: ratioOfMediansCI(samples(mine, 'routesPerDeviceHour'), samples(base, 'routesPerDeviceHour'), o('rph')),
          plantsFoundDifference: differenceOfMediansCI(samples(mine, 'plantsFound'), samples(base, 'plantsFound'), o('plants')),
          decision: decideExperimentSamples({bar: {metric: 'routes', better: 'higher', effect: 'ratio'}, attempts: [{attemptId: `${arm.name}@${shape}`, baseline: samples(base, 'routes'), candidate: samples(mine, 'routes')}], resamples, seed: statsSeed}),
        };
      }
      rows.push(row);
    }
  }
  return {
    meta: {
      task: 'X1.4', createdAt: new Date().toISOString(), seeds, shapes: shapes.map((s) => ({name: s, sha256: shapeSha256(cachedShape(s))})),
      arms: arms.map((a) => ({name: a.name, profile: a.profile, description: a.description, ...(a.reference ? {reference: true} : {})})),
      baseline, slot: {maxSteps, minutes}, resamples, statsSeed,
    },
    throughput: {runs: runs.length, simulatedSteps, wallMs: Math.round(wallMs), stepsPerSecond: Math.round(simulatedSteps / (wallMs / 1000))},
    rows, runs,
  };
}

const f = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? 'n/a' : Number.isFinite(x) ? x.toFixed(d) : String(x));
const ci = (i: Interval, d = 1) => `[${f(i.lo, d)}, ${f(i.hi, d)}]`;

export function leagueMarkdown(l: League): string {
  const out: string[] = [];
  out.push(`# W10 X1.4 — gym league table`, '');
  out.push(`- Created: ${l.meta.createdAt}. Seeds: ${l.meta.seeds.length} (${l.meta.seeds[0]}–${l.meta.seeds.at(-1)}), paired across arms. Slot: ${l.meta.slot.maxSteps} steps / ${l.meta.slot.minutes} simulated minutes.`);
  out.push(`- Intervals: 95% percentile bootstrap, ${l.meta.resamples} seeded resamples (stats seed ${l.meta.statsSeed}); ratios and differences resample seeds as pairs.`);
  out.push(`- Throughput: ${l.throughput.simulatedSteps} simulated steps in ${(l.throughput.wallMs / 1000).toFixed(2)} s wall = **${l.throughput.stepsPerSecond} steps/s** (${l.throughput.runs} runs).`);
  out.push(`- Simulator results select and reject ideas; only fixture and device results count for bars that name them (Appendix G).`, '');
  out.push('| Shape | sha256 (12) |', '|---|---|', ...l.meta.shapes.map((s) => `| ${s.name} | \`${s.sha256.slice(0, 12)}\` |`), '');
  out.push('| Arm | Profile | Description |', '|---|---|---|', ...l.meta.arms.map((a) => `| ${a.name}${a.reference ? ' (reference)' : ''} | ${a.profile} | ${a.description} |`), '');
  for (const shape of l.meta.shapes.map((s) => s.name)) {
    const rows = l.rows.filter((r) => r.shape === shape);
    out.push(`## ${shape} (reachable routes ${rows[0]?.reachableRoutes}, reachable plants ${rows[0]?.reachablePlants})`, '');
    out.push('| Arm | n | Routes median [95% CI] | Route share | Routes / device-hour [CI] | Plants found [CI] | Actions/min | API ops | False findings | Routes ratio vs baseline [CI] | Plants Δ [CI] | Verdict |');
    out.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
      const vs = r.vsBaseline;
      out.push(`| ${r.arm} | ${r.n} | ${f(r.medians.routes)} ${ci(r.ci.routes)} | ${f((r.medians.routeShare ?? 0) * 100)}% | ${f(r.medians.routesPerDeviceHour, 0)} ${ci(r.ci.routesPerDeviceHour, 0)} | ${f(r.medians.plantsFound)} ${ci(r.ci.plantsFound)} | ${f(r.medians.actionsPerMinute)} | ${f(r.medians.apiOps, 0)} | ${f(r.medians.falseFindings, 0)} | ${vs ? `${f(vs.routesRatio.point, 2)} ${ci(vs.routesRatio, 2)}` : '—'} | ${vs ? `${f(vs.plantsFoundDifference.point)} ${ci(vs.plantsFoundDifference)}` : '—'} | ${vs ? vs.decision.verdict + (vs.decision.attempts.some((x) => x.harmful) ? ' (worse)' : '') : 'baseline'} |`);
    }
    out.push('');
  }
  return out.join('\n');
}

/** Optional: one `experiment_runs` row per (non-baseline arm, shape). No database is needed to build them. */
export function leagueExperimentRows(l: League): ExperimentRunInput[] {
  const verdict = (d: SampleDecision): ExperimentRunInput['verdict'] => (d.verdict === 'win' ? 'candidate_ready' : d.verdict === 'reject' ? 'rejected' : 'running');
  const num = (x: number | null) => (x === null || !Number.isFinite(x) ? null : Number(x.toFixed(4)));
  return l.rows.filter((r) => r.vsBaseline).map((r): ExperimentRunInput => {
    const base = l.rows.find((b) => b.shape === r.shape && b.arm === l.meta.baseline)!;
    const vs = r.vsBaseline!;
    const metrics = (x: ArmShapeRow) => ({routesMedian: num(x.medians.routes), routesPerDeviceHourMedian: num(x.medians.routesPerDeviceHour), plantsFoundMedian: num(x.medians.plantsFound), seeds: x.n});
    return {
      experimentKey: `w10.x1.4.gym.${r.arm}.${r.shape}`.toLowerCase().replace(/[^a-z0-9._:-]/g, '-').slice(0, 120),
      component: 'benchmark' as const,
      hypothesis: `On the ta-gym ${r.shape} shape, arm ${r.arm} reaches more routes than ${l.meta.baseline} in a ${l.meta.slot.maxSteps}-step / ${l.meta.slot.minutes}-minute slot (paired seeds).`,
      baselineMetrics: metrics(base),
      candidateMetrics: metrics(r),
      deltaSummary: {
        routesRatio: {point: num(vs.routesRatio.point), lo: num(vs.routesRatio.lo), hi: num(vs.routesRatio.hi)},
        routesPerDeviceHourRatio: {point: num(vs.routesPerDeviceHourRatio.point), lo: num(vs.routesPerDeviceHourRatio.lo), hi: num(vs.routesPerDeviceHourRatio.hi)},
        plantsFoundDifference: {point: num(vs.plantsFoundDifference.point), lo: num(vs.plantsFoundDifference.lo), hi: num(vs.plantsFoundDifference.hi)},
        resamples: l.meta.resamples, statsSeed: l.meta.statsSeed, shapeSha256: l.meta.shapes.find((s) => s.name === r.shape)?.sha256, tier: 'S',
      },
      verdict: verdict(vs.decision),
      reason: vs.decision.reason.slice(0, 4000),
    };
  });
}

/** Post the rows to the coordinator's `/experiments` admin route. Only used with `--record`; needs a running coordinator. */
export async function recordLeague(rows: ExperimentRunInput[], post?: (pathName: string, body: unknown) => Promise<unknown>): Promise<number> {
  const send = post ?? (await import('../../packages/cli/src/api.ts')).adminApi as (p: string, b: unknown) => Promise<unknown>;
  for (const row of rows) await send('/experiments', row);
  return rows.length;
}

export function writeLeague(l: League, outDir: string): {json: string; md: string} {
  fs.mkdirSync(outDir, {recursive: true});
  const json = path.join(outDir, 'league.json'), md = path.join(outDir, 'league.md');
  fs.writeFileSync(json, JSON.stringify(l, null, 2) + '\n');
  fs.writeFileSync(md, leagueMarkdown(l) + '\n');
  return {json, md};
}

function parseArgs(argv: string[]) {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const list = (k: string) => get(k)?.split(',').map((s) => s.trim()).filter(Boolean);
  const modules: string[] = [];
  argv.forEach((a, i) => { if (a === '--arms-module' && argv[i + 1]) modules.push(argv[i + 1]); });
  return {
    seeds: Number(get('--seeds') ?? 30), seedStart: Number(get('--seed-start') ?? 1), shapes: list('--shapes') as GymShapeName[] | undefined,
    arms: list('--arms'), baseline: get('--baseline'), maxSteps: Number(get('--steps') ?? 45), minutes: Number(get('--minutes') ?? 5),
    resamples: Number(get('--resamples') ?? DEFAULT_RESAMPLES), statsSeed: Number(get('--stats-seed') ?? DEFAULT_STATS_SEED),
    out: get('--out'), record: argv.includes('--record'), modules,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const a = parseArgs(process.argv.slice(2));
  for (const m of a.modules) await import(pathToFileURL(path.resolve(m)).href);
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const out = a.out ? path.resolve(a.out) : path.join(repoRoot, '.state/reports/fleet/W10/X1.4');
  const league = await runLeague(a);
  const files = writeLeague(league, out);
  console.log(leagueMarkdown(league));
  console.log(`\nwrote ${files.json}\nwrote ${files.md}`);
  if (a.record) console.log(`recorded ${await recordLeague(leagueExperimentRows(league))} experiment_runs rows`);
}
