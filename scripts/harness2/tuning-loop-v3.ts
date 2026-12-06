// W10 X7.1 — tuning loop v3 (Tier S gate), generalised from `scripts/harness2/experiment-loop.ts`.
//
//   npx tsx scripts/harness2/tuning-loop-v3.ts                     # 3 cycles back to back on the gym
//   npx tsx scripts/harness2/tuning-loop-v3.ts --cycles 3 --gate-seeds 20 --eval-seeds 30 --out /tmp/tuning
//
// Per cycle: propose up to 3 numeric changes to registered parameters (seeded search; a move the last cycle found
// harmful is followed by the opposite move first — a pattern search) (X7.2 registry, locked bounds file
// `scripts/harness2/w10-tuning-bounds.json`) → simulator gate on paired seeds with bootstrap intervals → adopt the best
// passing change or reject. Rejected changes become anti-patterns (signature `key=value`) and are never proposed again.
// Judged only on outside measures: routes reached and plants found (gym oracle) and precision (findings matched to a
// fired plant); never on reward. Proposals are deterministic (seeded search, no model calls).
//
// P-1 / OD-11 safe default: an adopted change is written as an owner card under `<out>/cards/`; this script never
// edits code, config or a locked file. The next cycle explores around the adopted values in its own registry copy.
// Tier S by default (the gym). A device tier passes its own `runner` (the fixture packet P9 was removed by D-43; a
// NepoLive runner is not built yet, see scripts/x10/nepolive.ts `plan I5`); the gate, the index, the anti-patterns, the cards and the rollback drill are the same code for both tiers.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {deriveSeed, differenceOfMediansCI, median, mulberry32, ratioOfMediansCI, DEFAULT_RESAMPLES, DEFAULT_STATS_SEED, type Interval, type SeedSample} from '../../packages/contracts/src/experiment-stats.ts';
import {intelligenceIndex, type IntelligenceInputs} from '../../packages/contracts/src/reward.ts';
import {changeSignature, TuningRegistry, type TuningVersion} from '../../packages/contracts/src/tuning-registry.ts';
import {RANK_LEVELS} from '../../packages/worker/src/engines/flutter/explore-rank.ts';
import type {W10Tuning} from '../../packages/worker/src/engines/flutter/explore-w10.ts';
import type {GymArm} from '../../packages/worker/src/gym/arms.ts';
import {runGymSlot, type GymRunMetrics} from '../../packages/worker/src/gym/run.ts';
import {gymW10Plugins, type W10ArmSpec} from '../../packages/worker/src/gym/w10-arms.ts';
import {cachedShape, GYM_SHAPE_NAMES, type GymShapeName} from '../ta-bench/gym/shapes.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const BOUNDS_FILE = path.join(repoRoot, 'scripts/harness2/w10-tuning-bounds.json');

/** What the gate and the index read from one run (a gym slot or a fixture slot on a device). */
export type TuningRunMetrics = Pick<GymRunMetrics, 'shape' | 'seed' | 'routes' | 'plantsFound' | 'reachablePlants' | 'findings' | 'falseFindings' | 'simMs'>;
/** Runs the tuning stack with `values` over shapes × seeds. Default: gym slots (Tier S). */
export type TuningRunner = (values: Record<string, number>, shapes: readonly string[], seeds: readonly number[]) => Promise<TuningRunMetrics[]>;

export type TuningOptions = {
  cycles?: number; gateSeeds?: number; evalSeeds?: number; shapes?: string[]; resamples?: number; statsSeed?: number; proposalSeed?: number;
  /** Anti-patterns carried in from earlier runs (signatures). */
  antiPatterns?: string[];
  bounds?: unknown;
  /** Tier F (fixture on a device): the packet's runner. Default: the gym (Tier S). */
  runner?: TuningRunner;
  tier?: 'S' | 'F';
  /** Stack and note for the report (default: the Tier S text). */
  stack?: string;
  note?: string;
  /** Also write an owner card for every rejected change (default: adopted changes only). */
  rejectedCards?: boolean;
};

/** The stack the loop tunes: every ranking level on, human model in human mode, so every registered knob acts. */
export const tuningSpec = (values: Record<string, number>): W10ArmSpec => ({levels: RANK_LEVELS, human: {mode: 'human', persona: 'careful'}, tuning: values as W10Tuning});

const GATE_SEED_BASE = 1, EVAL_SEED_BASE = 5001;

const runCache = new Map<string, GymRunMetrics[]>();
/** Runs of the tuning stack with `values` over shapes × seeds (cached by values and seeds). */
export async function suiteRuns(values: Record<string, number>, shapes: readonly GymShapeName[], seeds: readonly number[]): Promise<GymRunMetrics[]> {
  const k = JSON.stringify([Object.entries(values).sort(), shapes, seeds[0], seeds.length]);
  const hit = runCache.get(k);
  if (hit) return hit;
  const spec = tuningSpec(values);
  const arm: GymArm = {name: 'tuning-v3', profile: 'w10', description: 'tuning stack', plugins: (ctx) => gymW10Plugins(spec, ctx).plugins};
  const out: GymRunMetrics[] = [];
  for (const s of shapes) for (const seed of seeds) out.push(await runGymSlot({shape: cachedShape(s), arm, seed}));
  runCache.set(k, out);
  return out;
}

/** Per-seed suite scores: Σ over shapes of routes normalised by the reference's per-shape median; Σ plants; precision. */
function suiteScores(runs: TuningRunMetrics[], ref: TuningRunMetrics[], shapes: readonly string[]) {
  const med = new Map(shapes.map((s) => [s, median(ref.filter((r) => r.shape === s).map((r) => r.routes)) || 1]));
  const bySeed = new Map<number, {routes: number; plants: number; findings: number; true: number}>();
  for (const r of runs) {
    const t = bySeed.get(r.seed) ?? {routes: 0, plants: 0, findings: 0, true: 0};
    t.routes += r.routes / med.get(r.shape)!;
    t.plants += r.plantsFound;
    t.findings += r.findings;
    t.true += r.findings - r.falseFindings;
    bySeed.set(r.seed, t);
  }
  const seeds = [...bySeed.keys()].sort((a, b) => a - b);
  return {
    routes: seeds.map((seed) => ({seed, value: bySeed.get(seed)!.routes})),
    plants: seeds.map((seed) => ({seed, value: bySeed.get(seed)!.plants})),
    precision: seeds.map((seed) => { const t = bySeed.get(seed)!; return {seed, value: t.findings ? t.true / t.findings : 1}; }),
  };
}

export type GateResult = {
  change: {key: string; from: number; to: number}; signature: string;
  routesRatio: Interval; plantsDiff: Interval; precisionDiff: Interval;
  medians: {routesBase: number | null; routesCand: number | null; plantsBase: number | null; plantsCand: number | null; precisionBase: number | null; precisionCand: number | null};
  verdict: 'adopt' | 'reject' | 'pass-not-best'; reason: string;
};

/** The simulator gate: adopt iff routes or plants improve (interval beyond no effect) and nothing gets worse. */
export function gate(change: GateResult['change'], base: TuningRunMetrics[], cand: TuningRunMetrics[], shapes: readonly string[], resamples: number, statsSeed: number): GateResult {
  const b = suiteScores(base, base, shapes), c = suiteScores(cand, base, shapes);
  const sig = changeSignature(change.key, change.to);
  const o = (m: string) => ({resamples, seed: deriveSeed(statsSeed, `${sig}|${m}`)});
  const routesRatio = ratioOfMediansCI(c.routes, b.routes, o('routes'));
  const plantsDiff = differenceOfMediansCI(c.plants, b.plants, o('plants'));
  const precisionDiff = differenceOfMediansCI(c.precision, b.precision, o('precision'));
  const better = routesRatio.lo > 1 || plantsDiff.lo > 0;
  const worse = routesRatio.hi < 1 || plantsDiff.hi < 0 || precisionDiff.hi < 0;
  const why = [`routes ratio ${routesRatio.point?.toFixed(3)} [${routesRatio.lo.toFixed(3)}, ${routesRatio.hi.toFixed(3)}]`,
    `plants Δ ${plantsDiff.point} [${plantsDiff.lo}, ${plantsDiff.hi}]`, `precision Δ ${precisionDiff.point?.toFixed(3)} [${precisionDiff.lo.toFixed(3)}, ${precisionDiff.hi.toFixed(3)}]`].join('; ');
  const med = (xs: SeedSample[]) => median(xs.map((x) => x.value));
  return {
    change, signature: sig, routesRatio, plantsDiff, precisionDiff,
    medians: {routesBase: med(b.routes), routesCand: med(c.routes), plantsBase: med(b.plants), plantsCand: med(c.plants), precisionBase: med(b.precision), precisionCand: med(c.precision)},
    verdict: better && !worse ? 'adopt' : 'reject',
    reason: (better && !worse ? 'gate passed: ' : worse ? 'gate failed (worse on an outside measure): ' : 'gate failed (no interval beyond no effect): ') + why,
  };
}

/**
 * Deterministic proposals: moves of 1–3 grid steps of registered parameters, seeded per cycle, never an anti-pattern, never the
 * current value, inside the bounds; at most one per parameter, and (when possible) at least one ranker and one human
 * parameter per cycle.
 */
export function propose(reg: TuningRegistry, cycle: number, banned: ReadonlySet<string>, seed: number, max = 3,
  /** Moves the last cycle showed to be harmful (interval entirely worse): the opposite move is tried first (pattern search). */
  harmful: readonly {key: string; from: number; to: number}[] = []): {key: string; from: number; to: number}[] {
  const rng = mulberry32(deriveSeed(seed, `cycle-${cycle}`));
  const cur = reg.current().values;
  const moves: {key: string; from: number; to: number; component: string}[] = [];
  const out: typeof moves = [];
  for (const h of harmful) {
    const to = Math.round((cur[h.key] - (h.to - h.from)) * 1e9) / 1e9;
    const p = reg.param(h.key);
    if (!p || out.length >= max || out.some((o) => o.key === h.key) || reg.check({[h.key]: to}).length || banned.has(changeSignature(h.key, to))) continue;
    out.push({key: h.key, from: cur[h.key], to, component: p.component});
  }
  for (const p of reg.bounds.params) for (const dir of [-1, 1]) for (const k of [1, 2, 3]) {
    const to = Math.round((cur[p.key] + dir * k * p.step) * 1e9) / 1e9;
    if (reg.check({[p.key]: to}).length || banned.has(changeSignature(p.key, to))) continue;
    moves.push({key: p.key, from: cur[p.key], to, component: p.component});
  }
  for (let i = moves.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [moves[i], moves[j]] = [moves[j], moves[i]]; }
  for (const want of ['ranker', 'human']) { if (out.some((o) => o.component === want)) continue; const m = moves.find((x) => x.component === want && !out.some((o) => o.key === x.key)); if (m && out.length < max) out.push(m); }
  for (const m of moves) if (out.length < max && !out.some((o) => o.key === m.key)) out.push(m);
  return out.map(({key, from, to}) => ({key, from, to}));
}

/** Index inputs from runs (means over runs; gym plant recall stands in for held-out recall at Tier S). */
export function indexInputs(runs: TuningRunMetrics[]): IntelligenceInputs {
  const hours = runs.reduce((a, r) => a + r.simMs, 0) / 3_600_000;
  const findings = runs.reduce((a, r) => a + r.findings, 0), trueF = runs.reduce((a, r) => a + r.findings - r.falseFindings, 0);
  return {
    heldOutRecall: runs.reduce((a, r) => a + r.plantsFound / Math.max(1, r.reachablePlants), 0) / Math.max(1, runs.length),
    precision: findings ? trueF / findings : 1,
    routesPerDeviceHour: hours > 0 ? runs.reduce((a, r) => a + r.routes, 0) / hours : 0,
    confirmedDefectsPerDeviceHour: hours > 0 ? runs.reduce((a, r) => a + r.plantsFound, 0) / hours : 0,
    costPerDeviceHour: 0,
  };
}

/** Paired bootstrap interval (over seeds; each seed carries its shapes) of index(current vs reference). */
export function indexCI(cur: TuningRunMetrics[], ref: TuningRunMetrics[], resamples: number, seed: number): {point: number; lo: number; hi: number} {
  const seeds = [...new Set(ref.map((r) => r.seed))].sort((a, b) => a - b);
  const byC = new Map(seeds.map((s) => [s, cur.filter((r) => r.seed === s)])), byR = new Map(seeds.map((s) => [s, ref.filter((r) => r.seed === s)]));
  const point = intelligenceIndex(indexInputs(cur), indexInputs(ref)).index;
  const rng = mulberry32(seed >>> 0);
  const stats: number[] = [];
  for (let i = 0; i < resamples; i++) {
    const c: TuningRunMetrics[] = [], r: TuningRunMetrics[] = [];
    for (let j = 0; j < seeds.length; j++) { const s = seeds[(rng() * seeds.length) | 0]; c.push(...byC.get(s)!); r.push(...byR.get(s)!); }
    stats.push(intelligenceIndex(indexInputs(c), indexInputs(r)).index);
  }
  stats.sort((a, b) => a - b);
  return {point, lo: stats[Math.floor(0.025 * resamples)], hi: stats[Math.ceil(0.975 * resamples) - 1]};
}

export type CycleReport = {
  cycle: number; baseVersion: number; baseValues: Record<string, number>; proposals: GateResult[]; adopted: GateResult | null; versionAfter: number;
  index: {vsCycle0: {point: number; lo: number; hi: number}; vsPrevious: {point: number; lo: number; hi: number}; inputs: IntelligenceInputs; components: Record<string, number>};
  card?: string;
};

export type TuningReport = {
  meta: {task: 'X7.1/X7.2 tuning loop v3'; tier: 'S' | 'F'; createdAt: string; boundsVersion: string; shapes: string[]; gateSeeds: number[]; evalSeeds: number[]; resamples: number; statsSeed: number;
    proposalSeed: number; stack: string; note: string};
  cycle0: {inputs: IntelligenceInputs};
  cycles: CycleReport[];
  antiPatterns: string[];
  rollbackDrill: {fromVersion: number; toVersion: number; restoredDefaults: boolean; reapplied: boolean; outOfBoundsRefused: boolean; unknownRefused: boolean; versions: TuningVersion[]};
  registry: ReturnType<TuningRegistry['toJSON']>;
  wallMs: number;
};

export async function runTuning(opts: TuningOptions = {}, outDir?: string): Promise<TuningReport> {
  const t0 = performance.now();
  const bounds = opts.bounds ?? JSON.parse(fs.readFileSync(BOUNDS_FILE, 'utf8'));
  const reg = new TuningRegistry(bounds);
  const shapes: string[] = opts.shapes ?? [...GYM_SHAPE_NAMES];
  const tier = opts.tier ?? 'S';
  // The runner's results are cached by values and seeds inside this run (a cycle's base often equals the last one).
  const cache = new Map<string, Promise<TuningRunMetrics[]>>();
  const suite: TuningRunner = opts.runner
    ? (values, sh, seeds) => {
      const k = JSON.stringify([Object.entries(values).sort(), sh, [...seeds]]);
      if (!cache.has(k)) cache.set(k, opts.runner!(values, sh, seeds));
      return cache.get(k)!;
    }
    : (values, sh, seeds) => suiteRuns(values, sh as GymShapeName[], seeds);
  const gateSeeds = Array.from({length: opts.gateSeeds ?? 20}, (_, i) => GATE_SEED_BASE + i);
  const evalSeeds = Array.from({length: opts.evalSeeds ?? 30}, (_, i) => EVAL_SEED_BASE + i);
  const resamples = opts.resamples ?? DEFAULT_RESAMPLES, statsSeed = opts.statsSeed ?? DEFAULT_STATS_SEED, proposalSeed = opts.proposalSeed ?? 0x7a11;
  const banned = new Set(opts.antiPatterns ?? []);
  const cycles = opts.cycles ?? 3;
  const eval0 = await suite(reg.current().values, shapes, evalSeeds);
  let prevEval = eval0;
  const reports: CycleReport[] = [];
  let harmfulLast: {key: string; from: number; to: number}[] = [];
  if (outDir) fs.mkdirSync(path.join(outDir, 'cards'), {recursive: true});

  for (let cycle = 1; cycle <= cycles; cycle++) {
    const base = reg.current();
    const baseRuns = await suite(base.values, shapes, gateSeeds);
    const proposals: GateResult[] = [];
    for (const change of propose(reg, cycle, banned, proposalSeed, 3, harmfulLast)) {
      const cand = await suite({...base.values, [change.key]: change.to}, shapes, gateSeeds);
      proposals.push(gate(change, baseRuns, cand, shapes, resamples, statsSeed));
    }
    const passing = proposals.filter((p) => p.verdict === 'adopt').sort((a, b) => (b.routesRatio.point ?? 0) - (a.routesRatio.point ?? 0) || (b.plantsDiff.point ?? 0) - (a.plantsDiff.point ?? 0));
    const winner = passing[0] ?? null;
    for (const p of passing.slice(1)) { p.verdict = 'pass-not-best'; p.reason = 'passed the gate but another change won this cycle (not an anti-pattern; may be proposed again): ' + p.reason; }
    for (const p of proposals) if (p.verdict === 'reject') banned.add(p.signature);
    harmfulLast = proposals.filter((p) => p.verdict === 'reject' && (p.routesRatio.hi < 1 || p.plantsDiff.hi < 0)).map((p) => p.change);
    let card: string | undefined;
    if (winner) {
      const res = reg.apply({[winner.change.key]: winner.change.to}, `cycle ${cycle}: ${winner.reason}`, {cycle, signature: winner.signature});
      if (!res.ok) throw Error('registry refused a gated change: ' + JSON.stringify(res.refused));
      if (outDir) {
        card = path.join(outDir, 'cards', `cycle${cycle}-${winner.change.key}.json`);
        fs.writeFileSync(card, JSON.stringify({status: 'awaiting-owner', decision: 'P-1 safe default: not applied to live config', tier, component: 'w10-tuning',
          change: winner.change, gate: winner, registryVersion: res.version, needs: tier === 'S' ? 'fixture (Tier F) and device cycles before any live use' : 'the owner (OD-11 open: every change waits as a card)'}, null, 2) + '\n');
      }
    }
    if (outDir && opts.rejectedCards) {
      for (const p of proposals.filter((x) => x.verdict === 'reject')) {
        fs.writeFileSync(path.join(outDir, 'cards', `cycle${cycle}-${p.change.key}-rejected.json`), JSON.stringify({status: 'rejected', decision: 'gate failed: recorded as an anti-pattern, never proposed again', tier,
          component: 'w10-tuning', change: p.change, antiPattern: p.signature, gate: p}, null, 2) + '\n');
      }
    }
    const evalRuns = await suite(reg.current().values, shapes, evalSeeds);
    const vs0 = indexCI(evalRuns, eval0, Math.min(resamples, 4000), deriveSeed(statsSeed, `index-c${cycle}-0`));
    const vsPrev = indexCI(evalRuns, prevEval, Math.min(resamples, 4000), deriveSeed(statsSeed, `index-c${cycle}-prev`));
    const full = intelligenceIndex(indexInputs(evalRuns), indexInputs(eval0));
    reports.push({cycle, baseVersion: base.version, baseValues: base.values, proposals, adopted: winner, versionAfter: reg.current().version,
      index: {vsCycle0: vs0, vsPrevious: vsPrev, inputs: indexInputs(evalRuns), components: full.components}, ...(card ? {card: path.relative(outDir ?? '.', card)} : {})});
    prevEval = evalRuns;
  }

  // Rollback drill: restore the bounds defaults, check them, reapply the adopted version; refusals for bad changes.
  const before = reg.current();
  const restored = reg.rollback(0, 'rollback drill: restore bounds defaults');
  const restoredDefaults = reg.bounds.params.every((p) => restored.values[p.key] === p.default);
  const re = reg.rollback(before.version, 'rollback drill: reapply the adopted version');
  const reapplied = JSON.stringify(re.values) === JSON.stringify(before.values);
  const oob = reg.apply({l2C: 99}, 'drill: out of bounds');
  const unknown = reg.apply({rewardNewCell: 2} as Record<string, number>, 'drill: unknown parameter');
  return {
    meta: {task: 'X7.1/X7.2 tuning loop v3', tier, createdAt: new Date().toISOString(), boundsVersion: reg.bounds.version, shapes, gateSeeds, evalSeeds, resamples, statsSeed, proposalSeed,
      stack: opts.stack ?? 'w10 profile, all five ranking levels on, human mode (persona careful), X4 checks minus accessibility + gym symptom checks',
      note: opts.note ?? 'Tier S only. Gate seeds 1..N and index seeds 5001..: disjoint. Gym plant recall stands in for held-out recall; plants are E1 matches (no clean-room replay in the gym); cost is 0 (no model calls). Fixture (Tier F) cycles are still needed for I5 and H4.'},
    cycle0: {inputs: indexInputs(eval0)}, cycles: reports, antiPatterns: [...banned].sort(),
    rollbackDrill: {fromVersion: before.version, toVersion: 0, restoredDefaults, reapplied, outOfBoundsRefused: !oob.ok, unknownRefused: !unknown.ok, versions: reg.history().slice(-2)},
    registry: reg.toJSON(), wallMs: Math.round(performance.now() - t0),
  };
}

const f = (x: number | null | undefined, d = 3) => (x === null || x === undefined ? 'n/a' : x.toFixed(d));
export function tuningMarkdown(r: TuningReport): string {
  const out = [`# W10 X7.1/X7.2 — tuning loop v3 ${r.meta.tier === 'F' ? 'on the fixture (Tier F)' : 'on the gym (Tier S)'}`, ''];
  out.push(`- Created ${r.meta.createdAt}; bounds \`${r.meta.boundsVersion}\`; shapes ${r.meta.shapes.join(', ')}; gate seeds ${r.meta.gateSeeds[0]}–${r.meta.gateSeeds.at(-1)}; index seeds ${r.meta.evalSeeds[0]}–${r.meta.evalSeeds.at(-1)}; ${r.meta.resamples} resamples; wall ${(r.wallMs / 1000).toFixed(1)} s.`);
  out.push(`- Stack: ${r.meta.stack}.`, `- ${r.meta.note}`, '');
  out.push('| Cycle | Index vs cycle 0 [95% CI] | Index vs previous [95% CI] | Adopted | Rejected (anti-patterns) |', '|---|---|---|---|---|');
  for (const c of r.cycles) out.push(`| ${c.cycle} | ${f(c.index.vsCycle0.point)} [${f(c.index.vsCycle0.lo)}, ${f(c.index.vsCycle0.hi)}] | ${f(c.index.vsPrevious.point)} [${f(c.index.vsPrevious.lo)}, ${f(c.index.vsPrevious.hi)}] | ${c.adopted ? `\`${c.adopted.signature}\` (from ${c.adopted.change.from})` : '—'} | ${c.proposals.filter((p) => p.verdict === 'reject').map((p) => `\`${p.signature}\``).join(', ') || '—'} |`);
  out.push('');
  for (const c of r.cycles) {
    out.push(`## Cycle ${c.cycle} (registry v${c.baseVersion} → v${c.versionAfter})`, '', '| Change | Routes (suite) base → cand | Routes ratio [CI] | Plants base → cand | Plants Δ [CI] | Precision Δ [CI] | Verdict |', '|---|---|---|---|---|---|---|');
    for (const p of c.proposals) out.push(`| \`${p.change.key}\` ${p.change.from} → ${p.change.to} | ${f(p.medians.routesBase, 2)} → ${f(p.medians.routesCand, 2)} | ${f(p.routesRatio.point)} [${f(p.routesRatio.lo)}, ${f(p.routesRatio.hi)}] | ${p.medians.plantsBase} → ${p.medians.plantsCand} | ${p.plantsDiff.point} [${p.plantsDiff.lo}, ${p.plantsDiff.hi}] | ${f(p.precisionDiff.point)} [${f(p.precisionDiff.lo)}, ${f(p.precisionDiff.hi)}] | ${p.verdict} |`);
    out.push('', `Index components vs cycle 0: ${Object.entries(c.index.components).map(([k, v]) => `${k} ${v}`).join(', ')}.`, '');
  }
  const d = r.rollbackDrill;
  out.push('## Rollback drill', '', `From v${d.fromVersion} to v${d.toVersion}: defaults restored **${d.restoredDefaults}**, adopted version reapplied **${d.reapplied}**, out-of-bounds change refused **${d.outOfBoundsRefused}**, unknown (reward) parameter refused **${d.unknownRefused}**.`, '');
  out.push(`Anti-patterns (never proposed again): ${r.antiPatterns.map((a) => `\`${a}\``).join(', ') || 'none'}.`);
  return out.join('\n') + '\n';
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const out = path.resolve(get('--out') ?? path.join(repoRoot, '.state/reports/fleet/W10/X7-integrate/tuning'));
  const prior = get('--anti-patterns');
  const report = await runTuning({cycles: Number(get('--cycles') ?? 3), gateSeeds: Number(get('--gate-seeds') ?? 20), evalSeeds: Number(get('--eval-seeds') ?? 30),
    resamples: Number(get('--resamples') ?? DEFAULT_RESAMPLES), antiPatterns: prior ? JSON.parse(fs.readFileSync(prior, 'utf8')) : undefined}, out);
  fs.writeFileSync(path.join(out, 'tuning.json'), JSON.stringify(report, null, 1) + '\n');
  fs.writeFileSync(path.join(out, 'tuning.md'), tuningMarkdown(report));
  fs.writeFileSync(path.join(out, 'anti-patterns.json'), JSON.stringify(report.antiPatterns, null, 1) + '\n');
  console.log(tuningMarkdown(report));
}
