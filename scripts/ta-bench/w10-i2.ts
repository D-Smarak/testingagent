// W10 X7 — bar I2 on the gym (Tier S): each ranking level against its ablation, plus human vs fast mode and the
// full stack against the frozen baseline.
//
//   npx tsx scripts/ta-bench/w10-i2.ts                       # 30 seeds × 5 shapes, 10,000 resamples
//   npx tsx scripts/ta-bench/w10-i2.ts --seeds 10 --resamples 2000 --out /tmp/i2
//
// L1–L4 act inside a run: arm `all-levels` vs `no-lN`, paired seeds. L0 chooses the next *slot* of a campaign, so a
// single run cannot measure it: it is measured with the campaign planner over 12-slot campaigns (Thompson sampling vs
// uniform rotation, the same per-slot explorer, shared reward memory across the slots of a campaign).
//
// Decision rule (plan rule 5, Appendix G): a level stays on only if the 95% bootstrap interval of its primary metric
// (routes reached) excludes no effect on the better side; attempt 1 is the level as built (cold, per run); attempt 2,
// only for a level that missed, is one genuine change (warm start from statistics pooled over disjoint training slots,
// the coordinator `learn_stats` regime). Two misses ⇒ rejected and switched off by default. Simulator results select
// and reject ideas; only fixture and device results count for bars that name them.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  bootstrapMedianCI, decideExperimentSamples, deriveSeed, differenceOfMediansCI, median, ratioOfMediansCI,
  DEFAULT_RESAMPLES, DEFAULT_STATS_SEED, type Interval, type SampleDecision, type SeedSample,
} from '../../packages/contracts/src/experiment-stats.ts';
import {RewardMemory, type LearnStat} from '../../packages/contracts/src/reward.ts';
import {resolvePlugins, type RankLevel} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {normalizeRoute} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {CampaignPlanner, RANK_LEVELS} from '../../packages/worker/src/engines/flutter/explore-rank.ts';
import {areaArms, buildW10PluginSet} from '../../packages/worker/src/engines/flutter/explore-w10.ts';
import {getArm} from '../../packages/worker/src/gym/arms.ts';
import {createGym} from '../../packages/worker/src/gym/gym-driver.ts';
import {runExploreLoop} from '../../packages/worker/src/gym/gym-explore.ts';
import {defaultSlot, runGymSlot, type GymRunMetrics} from '../../packages/worker/src/gym/run.ts';
import type {GymShape} from '../../packages/worker/src/gym/shape-model.ts';
import {GYM_EXCLUDED_FAMILIES, gymSymptomChecks, registerW10Arms, trainingPool, type PreparedArm, type W10ArmSpec} from '../../packages/worker/src/gym/w10-arms.ts';
import {cachedShape, GYM_SHAPE_NAMES, shapeSha256, type GymShapeName} from './gym/shapes.ts';

registerW10Arms();

export type I2Options = {seeds: number; seedStart?: number; shapes?: GymShapeName[]; resamples?: number; statsSeed?: number; campaignSlots?: number};

type Metric = 'routes' | 'plantsFound' | 'rewardPerDeviceMinute';
const key = (shapeIdx: number, seed: number) => shapeIdx * 100_000 + seed;

/** Runs of one arm over shapes × seeds (with the arm's `prepare`, e.g. its warm-start pool). */
export async function armRuns(armName: string, shapes: readonly GymShapeName[], seeds: readonly number[]): Promise<GymRunMetrics[]> {
  const arm = getArm(armName) as PreparedArm;
  const out: GymRunMetrics[] = [];
  for (const s of shapes) {
    const shape = cachedShape(s);
    await arm.prepare?.(shape);
    for (const seed of seeds) out.push(await runGymSlot({shape, arm, seed}));
  }
  return out;
}

/** Per-run values normalised by the per-shape median of the reference runs (so shapes pool on one scale). */
function normalised(runs: GymRunMetrics[], ref: GymRunMetrics[], shapes: readonly string[], metric: Metric): SeedSample[] {
  const med = new Map(shapes.map((s) => [s, median(ref.filter((r) => r.shape === s).map((r) => r[metric])) ?? 0]));
  return runs.map((r) => ({seed: key(shapes.indexOf(r.shape), r.seed), value: (med.get(r.shape) || 1) > 0 ? r[metric] / (med.get(r.shape) || 1) : r[metric]}));
}
const raw = (runs: GymRunMetrics[], shapes: readonly string[], metric: Metric): SeedSample[] => runs.map((r) => ({seed: key(shapes.indexOf(r.shape), r.seed), value: r[metric]}));

export type AttemptReport = {
  attemptId: string; on: string; off: string;
  perShape: {shape: string; routesOn: number | null; routesOff: number | null; routesRatio: Interval; plantsOn: number | null; plantsOff: number | null; plantsDiff: Interval;
    rewardPerMinOn: number | null; rewardPerMinOff: number | null}[];
  pooled: {routesRatio: Interval; plantsDiff: Interval; rewardPerMinDiff: Interval; routesMedianOn: number | null; routesMedianOff: number | null;
    /** Secondary (reported, not the decision): per-seed suite score Σ_shapes routes ÷ ablation per-shape median, ratio of medians over seeds. */
    suiteRoutesRatio: Interval};
};

/** Per-seed suite score: Σ over shapes of routes normalised by the reference's per-shape median. */
function suite(runs: GymRunMetrics[], ref: GymRunMetrics[], shapes: readonly string[]): SeedSample[] {
  const med = new Map(shapes.map((s) => [s, median(ref.filter((r) => r.shape === s).map((r) => r.routes)) || 1]));
  const by = new Map<number, number>();
  for (const r of runs) by.set(r.seed, (by.get(r.seed) ?? 0) + r.routes / med.get(r.shape)!);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([seed, value]) => ({seed, value}));
}

function attemptReport(attemptId: string, on: string, off: string, onRuns: GymRunMetrics[], offRuns: GymRunMetrics[], shapes: readonly string[], resamples: number, statsSeed: number): AttemptReport {
  const o = (salt: string) => ({resamples, seed: deriveSeed(statsSeed, `${attemptId}|${salt}`)});
  const perShape = shapes.map((shape) => {
    const a = onRuns.filter((r) => r.shape === shape), b = offRuns.filter((r) => r.shape === shape);
    const ss = (xs: GymRunMetrics[], m: Metric) => xs.map((r) => ({seed: r.seed, value: r[m]}));
    return {
      shape,
      routesOn: median(a.map((r) => r.routes)), routesOff: median(b.map((r) => r.routes)), routesRatio: ratioOfMediansCI(ss(a, 'routes'), ss(b, 'routes'), o(`${shape}|routes`)),
      plantsOn: median(a.map((r) => r.plantsFound)), plantsOff: median(b.map((r) => r.plantsFound)), plantsDiff: differenceOfMediansCI(ss(a, 'plantsFound'), ss(b, 'plantsFound'), o(`${shape}|plants`)),
      rewardPerMinOn: median(a.map((r) => r.rewardPerDeviceMinute)), rewardPerMinOff: median(b.map((r) => r.rewardPerDeviceMinute)),
    };
  });
  return {
    attemptId, on, off, perShape,
    pooled: {
      routesRatio: ratioOfMediansCI(normalised(onRuns, offRuns, shapes, 'routes'), normalised(offRuns, offRuns, shapes, 'routes'), o('pooled|routes')),
      plantsDiff: differenceOfMediansCI(raw(onRuns, shapes, 'plantsFound'), raw(offRuns, shapes, 'plantsFound'), o('pooled|plants')),
      rewardPerMinDiff: differenceOfMediansCI(raw(onRuns, shapes, 'rewardPerDeviceMinute'), raw(offRuns, shapes, 'rewardPerDeviceMinute'), o('pooled|reward')),
      routesMedianOn: median(onRuns.map((r) => r.routes)), routesMedianOff: median(offRuns.map((r) => r.routes)),
      suiteRoutesRatio: ratioOfMediansCI(suite(onRuns, offRuns, shapes), suite(offRuns, offRuns, shapes), o('suite|routes')),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// L0 at slot level: campaigns.
// ---------------------------------------------------------------------------------------------------------------

/**
 * Feature areas of a shape, as a project's Feature Map would list them: tab roots when the app has a tab bar, else
 * the first path segments with the most directly navigable routes (at most 6). Start route = the area's shortest.
 */
export function featureAreas(shape: GymShape): {area: string; start: string}[] {
  const tabs = shape.routes.filter((r) => r.tabRoot && !r.needsArg);
  if (tabs.length >= 2) return tabs.slice(0, 6).map((r) => ({area: r.pattern, start: r.pattern}));
  const groups = new Map<string, string[]>();
  for (const r of shape.routes) {
    if (r.needsArg || r.pattern.includes(':')) continue;
    const seg = '/' + (r.pattern.split('/')[1] ?? '');
    groups.set(seg, [...(groups.get(seg) ?? []), r.pattern]);
  }
  return [...groups.entries()].filter(([, rs]) => rs.length >= 2).sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).slice(0, 6)
    .map(([area, rs]) => ({area, start: [...rs].sort((x, y) => x.length - y.length || (x < y ? -1 : 1))[0]}));
}

export type CampaignResult = {shape: string; seed: number; l0: boolean; slots: number; routes: number; reachable: number; routeShare: number; plantsFound: number;
  rewardPerDeviceMinute: number; armPulls: Record<string, number>};

/** One campaign of `slots` slots on a shape: L0 on = Thompson sampling over feature areas, off = uniform rotation. */
export async function runCampaign(shape: GymShape, seed: number, o: {l0: boolean; slots: number; spec: W10ArmSpec; warm?: readonly LearnStat[]; floor?: number}): Promise<CampaignResult> {
  const areas = featureAreas(shape);
  const arms = areaArms(areas.map((a) => a.area));
  const planner = new CampaignPlanner(arms, {seed: deriveSeed(seed, 'l0'), enabled: o.l0, floor: o.floor});
  const memory = new RewardMemory();
  const routes = new Set<string>(), plants = new Set<string>();
  const pulls: Record<string, number> = {};
  let reward = 0, minutes = 0, reachable = 0;
  for (let i = 0; i < o.slots; i++) {
    const armKey = planner.choose();
    pulls[armKey] = (pulls[armKey] ?? 0) + 1;
    const area = areas[arms.findIndex((a) => a.key === armKey)];
    const slotSeed = deriveSeed(seed, `slot-${i}`);
    const set = buildW10PluginSet({driverKind: 'gym', seed: slotSeed, config: {levels: o.spec.levels, human: o.spec.human ?? {mode: 'fast'}, tuning: o.spec.tuning},
      extraChecks: gymSymptomChecks(), excludeCheckFamilies: GYM_EXCLUDED_FAMILIES, learnStats: o.warm ? [...o.warm] : undefined,
      ledger: {runId: `${shape.name}:${seed}:${i}`, buildId: shape.name, campaignId: `${shape.name}:${seed}`, memory}});
    const gym = createGym(shape, slotSeed);
    const res = await runExploreLoop(resolvePlugins('w10', gym.driver, set.plugins), {...defaultSlot(shape), seed: slotSeed, startRoute: area?.start, idle: (ms) => gym.driver.idle(ms)});
    const summary = set.reward.finish();
    const devMin = Math.max(1e-6, res.elapsedMs / 60_000);
    planner.observe(armKey, summary.total, devMin);
    reward += summary.total;
    minutes += devMin;
    for (const r of gym.oracle.visitedRoutes()) routes.add(r);
    const fired = new Set(gym.oracle.firedPlantIds());
    for (const p of shape.plants) if (fired.has(p.id) && res.findings.some((f) => f.family === p.symptom && f.route === normalizeRoute(p.route))) plants.add(p.id);
    reachable = gym.oracle.reachable.size;
    await gym.driver.close();
  }
  return {shape: shape.name, seed, l0: o.l0, slots: o.slots, routes: routes.size, reachable, routeShare: routes.size / Math.max(1, reachable), plantsFound: plants.size,
    rewardPerDeviceMinute: reward / Math.max(1e-6, minutes), armPulls: pulls};
}

// ---------------------------------------------------------------------------------------------------------------
// The I2 measurement.
// ---------------------------------------------------------------------------------------------------------------

export type LevelVerdict = {level: RankLevel; decision: SampleDecision; attempts: AttemptReport[]; verdict: 'on' | 'rejected' | 'inconclusive'; note?: string};
export type I2Report = {
  meta: {task: 'X7-integrate I2'; createdAt: string; tier: 'S'; seeds: number[]; shapes: {name: string; sha256: string}[]; resamples: number; statsSeed: number; slot: {maxSteps: number; minutes: number};
    campaignSlots: number; primary: string; note: string};
  levels: LevelVerdict[];
  human: AttemptReport;
  wallMs: number;
};

const ALL = RANK_LEVELS;

export async function runI2(opts: I2Options): Promise<{report: I2Report; runs: Record<string, GymRunMetrics[]>; campaigns: CampaignResult[]}> {
  const t0 = performance.now();
  const shapes = opts.shapes ?? [...GYM_SHAPE_NAMES];
  const seeds = Array.from({length: opts.seeds}, (_, i) => (opts.seedStart ?? 1) + i);
  const resamples = opts.resamples ?? DEFAULT_RESAMPLES, statsSeed = opts.statsSeed ?? DEFAULT_STATS_SEED;
  const slots = opts.campaignSlots ?? 12;
  const runs: Record<string, GymRunMetrics[]> = {};
  const get = async (arm: string) => (runs[arm] ??= await armRuns(arm, shapes, seeds));
  const bar = {metric: 'routes (normalised per shape)', better: 'higher' as const, effect: 'ratio' as const};
  const levels: LevelVerdict[] = [];

  for (const level of ['L1', 'L2', 'L3', 'L4'] as const) {
    const lc = level.toLowerCase();
    const a1 = attemptReport(`${level}-cold`, 'all-levels', `no-${lc}`, await get('all-levels'), await get(`no-${lc}`), shapes, resamples, statsSeed);
    const attempts = [a1];
    const toAttempt = (a: AttemptReport, on: GymRunMetrics[], off: GymRunMetrics[]) => ({attemptId: a.attemptId,
      candidate: normalised(on, off, shapes, 'routes'), baseline: normalised(off, off, shapes, 'routes')});
    const sa = [toAttempt(a1, runs['all-levels'], runs[`no-${lc}`])];
    const first = decideExperimentSamples({bar, attempts: sa, resamples, seed: statsSeed});
    if (first.verdict !== 'win') {
      const a2 = attemptReport(`${level}-warm`, 'all-levels-warm', `no-${lc}-warm`, await get('all-levels-warm'), await get(`no-${lc}-warm`), shapes, resamples, statsSeed);
      attempts.push(a2);
      sa.push(toAttempt(a2, runs['all-levels-warm'], runs[`no-${lc}-warm`]));
    }
    const decision = decideExperimentSamples({bar, attempts: sa, resamples, seed: statsSeed});
    levels.push({level, decision, attempts, verdict: decision.verdict === 'win' ? 'on' : decision.verdict === 'reject' ? 'rejected' : 'inconclusive'});
  }

  // L0: campaigns (Thompson vs rotation), same per-slot explorer (all of L1–L4 on, cold).
  const campaigns: CampaignResult[] = [];
  const spec: W10ArmSpec = {levels: ALL};
  const campaignAttempt = async (attemptId: string, warm: boolean) => {
    const on: CampaignResult[] = [], off: CampaignResult[] = [];
    for (const s of shapes) {
      const shape = cachedShape(s);
      const pool = warm ? await trainingPool(shape, spec) : undefined;
      for (const seed of seeds) {
        on.push(await runCampaign(shape, seed, {l0: true, slots, spec, warm: pool}));
        off.push(await runCampaign(shape, seed, {l0: false, slots, spec, warm: pool}));
      }
    }
    campaigns.push(...on.map((c) => ({...c, attempt: attemptId}) as CampaignResult), ...off.map((c) => ({...c, attempt: attemptId}) as CampaignResult));
    const asRuns = (cs: CampaignResult[]) => cs.map((c) => ({shape: c.shape, seed: c.seed, routes: c.routes, plantsFound: c.plantsFound, rewardPerDeviceMinute: c.rewardPerDeviceMinute}) as unknown as GymRunMetrics);
    return {report: attemptReport(attemptId, 'campaign Thompson (L0 on)', 'campaign uniform rotation (L0 off)', asRuns(on), asRuns(off), shapes, resamples, statsSeed), on: asRuns(on), off: asRuns(off)};
  };
  const c1 = await campaignAttempt('L0-campaign-cold', false);
  const l0Attempts = [c1.report];
  const l0Samples = [{attemptId: c1.report.attemptId, candidate: normalised(c1.on, c1.off, shapes, 'routes'), baseline: normalised(c1.off, c1.off, shapes, 'routes')}];
  if (decideExperimentSamples({bar, attempts: l0Samples, resamples, seed: statsSeed}).verdict !== 'win') {
    const c2 = await campaignAttempt('L0-campaign-warm', true);
    l0Attempts.push(c2.report);
    l0Samples.push({attemptId: c2.report.attemptId, candidate: normalised(c2.on, c2.off, shapes, 'routes'), baseline: normalised(c2.off, c2.off, shapes, 'routes')});
  }
  const l0Decision = decideExperimentSamples({bar: {...bar, metric: 'campaign routes (union over slots, normalised per shape)'}, attempts: l0Samples, resamples, seed: statsSeed});
  levels.unshift({level: 'L0', decision: l0Decision, attempts: l0Attempts, verdict: l0Decision.verdict === 'win' ? 'on' : l0Decision.verdict === 'reject' ? 'rejected' : 'inconclusive',
    note: `Measured at slot level: ${slots}-slot campaigns per (shape, seed); a single run has one slot, so L0 cannot act inside it.`});

  const human = attemptReport('human-vs-fast', 'human-mode', 'fast-mode', await get('human-mode'), await get('fast-mode'), shapes, resamples, statsSeed);
  const slot = defaultSlot(cachedShape(shapes[0]));
  return {
    report: {
      meta: {task: 'X7-integrate I2', createdAt: new Date().toISOString(), tier: 'S', seeds, shapes: shapes.map((s) => ({name: s, sha256: shapeSha256(cachedShape(s))})), resamples, statsSeed,
        slot: {maxSteps: slot.maxSteps, minutes: slot.budgetMs / 60_000}, campaignSlots: slots,
        primary: 'routes reached (oracle route log), normalised by the ablation arm\'s per-shape median and pooled over shapes; ratio of medians, paired seeds',
        note: 'Tier S (simulator) only: selects and rejects ideas. The fixture half of bar I2 (10 runs per arm on Tier F) is still needed.'},
      levels, human, wallMs: Math.round(performance.now() - t0),
    },
    runs, campaigns,
  };
}

const f = (x: number | null | undefined, d = 2) => (x === null || x === undefined ? 'n/a' : Number.isFinite(x) ? x.toFixed(d) : String(x));
const ci = (i: Interval, d = 2) => `${f(i.point, d)} [${f(i.lo, d)}, ${f(i.hi, d)}]`;

export function i2Markdown(r: I2Report): string {
  const out: string[] = [`# W10 X7 — bar I2 on the gym (Tier S)`, ''];
  out.push(`- Created ${r.meta.createdAt}; seeds ${r.meta.seeds[0]}–${r.meta.seeds.at(-1)} (${r.meta.seeds.length}) × shapes ${r.meta.shapes.map((s) => `${s.name} \`${s.sha256.slice(0, 12)}\``).join(', ')}; slot ${r.meta.slot.maxSteps} steps / ${r.meta.slot.minutes} min; L0 campaigns of ${r.meta.campaignSlots} slots.`);
  out.push(`- Primary metric: ${r.meta.primary}. 95% percentile bootstrap, ${r.meta.resamples} resamples, stats seed ${r.meta.statsSeed}. Wall ${(r.wallMs / 1000).toFixed(1)} s.`);
  out.push(`- ${r.meta.note}`, '');
  out.push('| Level | Attempt | On vs off | Routes median on / off | Routes ratio [95% CI] (pooled, primary) | Suite routes ratio [CI] (secondary) | Plants Δ [CI] | Reward/device-min Δ [CI] | Outcome |', '|---|---|---|---|---|---|---|---|---|');
  for (const l of r.levels) for (const a of l.attempts) {
    const o = l.decision.attempts.find((x) => x.attemptId === a.attemptId);
    out.push(`| ${l.level} | ${a.attemptId} | ${a.on} vs ${a.off} | ${f(a.pooled.routesMedianOn, 1)} / ${f(a.pooled.routesMedianOff, 1)} | ${ci(a.pooled.routesRatio, 3)} | ${ci(a.pooled.suiteRoutesRatio, 3)} | ${ci(a.pooled.plantsDiff, 1)} | ${ci(a.pooled.rewardPerMinDiff, 2)} | ${o?.outcome ?? '—'}${o?.harmful ? ' (harmful)' : ''} |`);
  }
  out.push('', '| Level | Verdict | Reason |', '|---|---|---|');
  for (const l of r.levels) out.push(`| ${l.level} | **${l.verdict}** | ${l.decision.reason}${l.note ? ' ' + l.note : ''} |`);
  out.push('', '## Per shape', '');
  for (const l of r.levels) for (const a of l.attempts) {
    out.push(`### ${l.level} — ${a.attemptId}`, '', '| Shape | Routes on / off | Routes ratio [CI] | Plants on / off | Plants Δ [CI] | Reward/min on / off |', '|---|---|---|---|---|---|');
    for (const p of a.perShape) out.push(`| ${p.shape} | ${f(p.routesOn, 1)} / ${f(p.routesOff, 1)} | ${ci(p.routesRatio)} | ${f(p.plantsOn, 1)} / ${f(p.plantsOff, 1)} | ${ci(p.plantsDiff, 1)} | ${f(p.rewardPerMinOn)} / ${f(p.rewardPerMinOff)} |`);
    out.push('');
  }
  const h = r.human;
  out.push('## Human mode vs fast mode (all levels on)', '', `Pooled routes ratio ${ci(h.pooled.routesRatio, 3)}; plants Δ ${ci(h.pooled.plantsDiff, 1)}; reward/device-min Δ ${ci(h.pooled.rewardPerMinDiff)}.`, '');
  out.push('| Shape | Routes human / fast | Ratio [CI] | Plants human / fast |', '|---|---|---|---|');
  for (const p of h.perShape) out.push(`| ${p.shape} | ${f(p.routesOn, 1)} / ${f(p.routesOff, 1)} | ${ci(p.routesRatio)} | ${f(p.plantsOn, 1)} / ${f(p.plantsOff, 1)} |`);
  return out.join('\n') + '\n';
}

function arg(argv: string[], k: string) { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; }

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const out = path.resolve(arg(argv, '--out') ?? path.join(repoRoot, '.state/reports/fleet/W10/X7-integrate'));
  const {report, runs, campaigns} = await runI2({seeds: Number(arg(argv, '--seeds') ?? 30), resamples: Number(arg(argv, '--resamples') ?? DEFAULT_RESAMPLES),
    campaignSlots: Number(arg(argv, '--slots') ?? 12), shapes: arg(argv, '--shapes')?.split(',') as GymShapeName[] | undefined});
  fs.mkdirSync(out, {recursive: true});
  fs.writeFileSync(path.join(out, 'i2.json'), JSON.stringify({report, campaigns, runs: Object.fromEntries(Object.entries(runs).map(([k, v]) => [k, v.map(({foundPlantIds, ...r}) => ({...r, foundPlantIds}))]))}, null, 1) + '\n');
  fs.writeFileSync(path.join(out, 'i2.md'), i2Markdown(report));
  console.log(i2Markdown(report));
  console.log(`wrote ${path.join(out, 'i2.json')}\nwrote ${path.join(out, 'i2.md')}`);
  void bootstrapMedianCI;
}
