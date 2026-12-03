// W10 X5.4 bar M5 (Tier S only): three explorers in one campaign, duplicate cell visits ≤ 25%.
//   node_modules/.bin/tsx scripts/x10/m5-three-explorers.ts [--seeds 10] [--seed-start 1] [--waves 2] [--slot-minutes 5]
// Each campaign runs end to end through the real coordinator campaign engine (scripts/ta-bench/campaign-sim/campaign-sim.ts): the
// planner partitions the world-graph frontier (seeded from the Feature Map on the first wave) across 3 devices.
//
// Pre-registered (written before the first run of this script):
//  - unit: one campaign = 3 devices × `waves` slots on one gym shape and seed;
//  - primary metric: duplicate share of explore-phase cells (after sign-in), `duplicateVisitShare` over each device's
//    distinct cells across the whole campaign; secondary: the same per wave (concurrent explorers only);
//  - arms: `partitioned` (start on the part's route, stay in its regions), `start-only` (start there, no fence),
//    `unpartitioned` (every slot starts at home: the control); same shapes, seeds and slots;
//  - verdict: M5 "met (Tier S)" only if the upper end of the 95% bootstrap interval (10,000 seeded resamples) of the
//    `partitioned` median is ≤ 0.25; coverage (distinct explore cells, routes) is reported next to it so a lower
//    duplicate share bought by exploring less is visible.
// Simulator results select and reject ideas; this bar has no fixture or device half in the plan, but Tier S is still
// not a device result.
import fs from 'node:fs';
import path from 'node:path';
import {bootstrapMedianCI, DEFAULT_RESAMPLES, DEFAULT_STATS_SEED, median, ratioOfMediansCI, type SeedSample} from '../../packages/contracts/src/experiment-stats.ts';
import {GYM_SHAPE_NAMES, buildShape, shapeSha256} from '../ta-bench/gym/shapes.ts';
import {runCampaignE2E, type SimArm} from '../ta-bench/campaign-sim/campaign-sim.ts';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const nSeeds = Number(arg('seeds', '10')), seedStart = Number(arg('seed-start', '1'));
const waves = Number(arg('waves', '2')), slotMinutes = Number(arg('slot-minutes', '5'));
const out = path.resolve(arg('out', '.state/reports/fleet/W10/X2.4/m5'));
const ARMS: SimArm[] = ['partitioned', 'start-only', 'unpartitioned'];
const seeds = Array.from({length: nSeeds}, (_, i) => seedStart + i);

type Row = {arm: SimArm; shape: string; seed: number; dup: number; dupByWave: number[]; cells: number; routes: number; reachable: number; fenceReturns: number; campaign: string};
const rows: Row[] = [];
const t0 = performance.now();
for (const [si, name] of GYM_SHAPE_NAMES.entries()) {
  const shape = buildShape(name);
  for (const seed of seeds) for (const arm of ARMS) {
    const r = await runCampaignE2E({shape, seed: 1000 * si + seed, devices: 3, waves, slotMinutes, arm});
    rows.push({arm, shape: name, seed, dup: r.coverage.duplicateCellShare, dupByWave: r.coverage.duplicateCellShareByWave, cells: r.coverage.distinctExploreCells,
      routes: r.coverage.routes, reachable: r.coverage.reachableRoutes, fenceReturns: r.coverage.fenceReturns, campaign: String(r.campaign?.status)});
  }
  console.log(`${name}: done (${rows.length} campaigns, ${Math.round(performance.now() - t0)} ms)`);
}

const id = (r: Row) => GYM_SHAPE_NAMES.indexOf(r.shape as any) * 1000 + r.seed;
const samples = (arm: SimArm, f: (r: Row) => number): SeedSample[] => rows.filter(r => r.arm === arm).map(r => ({seed: id(r), value: f(r)}));
const opts = {resamples: DEFAULT_RESAMPLES, seed: DEFAULT_STATS_SEED};
const perArm = Object.fromEntries(ARMS.map(arm => {
  const xs = rows.filter(r => r.arm === arm);
  const waveDup = xs.flatMap(r => r.dupByWave);
  return [arm, {campaigns: xs.length, finished: xs.filter(r => r.campaign === 'finished').length,
    duplicateShare: bootstrapMedianCI(xs.map(r => r.dup), opts), duplicateShareWithinWave: bootstrapMedianCI(waveDup, opts),
    medianExploreCells: median(xs.map(r => r.cells)), medianRoutes: median(xs.map(r => r.routes)), fenceReturnsMedian: median(xs.map(r => r.fenceReturns)),
    byShape: Object.fromEntries(GYM_SHAPE_NAMES.map(s => [s, {medianDup: median(xs.filter(r => r.shape === s).map(r => r.dup)), medianCells: median(xs.filter(r => r.shape === s).map(r => r.cells))}]))}];
}));
const vsControl = {
  duplicateShareRatio: ratioOfMediansCI(samples('partitioned', r => r.dup), samples('unpartitioned', r => r.dup), opts),
  exploreCellsRatio: ratioOfMediansCI(samples('partitioned', r => r.cells), samples('unpartitioned', r => r.cells), opts),
  routesRatio: ratioOfMediansCI(samples('partitioned', r => r.routes), samples('unpartitioned', r => r.routes), opts),
  startOnlyDuplicateShareRatio: ratioOfMediansCI(samples('start-only', r => r.dup), samples('unpartitioned', r => r.dup), opts),
};
const primary = perArm.partitioned.duplicateShare;
const verdict = primary.hi <= 0.25 ? 'met (Tier S only)' : 'not met (Tier S)';
const report = {
  meta: {bar: 'M5', tier: 'S (simulator, gym shapes)', createdAt: new Date().toISOString(), shapes: GYM_SHAPE_NAMES.map(n => ({name: n, sha256: shapeSha256(buildShape(n))})), seeds,
    devices: 3, waves, slotMinutes, arms: ARMS, primary: 'duplicate share of explore-phase cells per campaign (median, 95% bootstrap CI)', target: '≤ 0.25 (upper CI bound)',
    wallMs: Math.round(performance.now() - t0)},
  verdict, perArm, vsControl, rows,
};
fs.mkdirSync(out, {recursive: true});
fs.writeFileSync(path.join(out, 'm5.json'), JSON.stringify(report, null, 2) + '\n');
const pct = (x: number | null) => (x == null ? 'n/a' : `${(100 * x).toFixed(1)}%`);
const ci = (i: {point: number | null; lo: number; hi: number}, f = pct) => `${f(i.point)} [${f(i.lo)}, ${f(i.hi)}]`;
const num = (x: number | null) => (x == null ? 'n/a' : x.toFixed(2));
const md = [
  `# M5 — three explorers in one campaign (Tier S only)`, '',
  `${GYM_SHAPE_NAMES.length} gym shapes × ${seeds.length} seeds × ${ARMS.length} arms; 3 devices × ${waves} waves of ${slotMinutes}-minute slots per campaign.`, '',
  '| Arm | Campaigns | Duplicate share, median [95% CI] | Within one wave | Median explore cells | Median routes |', '|---|---|---|---|---|---|',
  ...ARMS.map(a => `| ${a} | ${perArm[a].finished}/${perArm[a].campaigns} | ${ci(perArm[a].duplicateShare)} | ${ci(perArm[a].duplicateShareWithinWave)} | ${perArm[a].medianExploreCells} | ${perArm[a].medianRoutes} |`), '',
  `Partitioned vs control (paired by shape and seed): duplicate share ratio ${ci(vsControl.duplicateShareRatio, num)}, explore cells ratio ${ci(vsControl.exploreCellsRatio, num)}, routes ratio ${ci(vsControl.routesRatio, num)}.`,
  `Start-only vs control: duplicate share ratio ${ci(vsControl.startOnlyDuplicateShareRatio, num)}.`, '',
  '| Shape | partitioned dup | start-only dup | unpartitioned dup | partitioned cells | unpartitioned cells |', '|---|---|---|---|---|---|',
  ...GYM_SHAPE_NAMES.map(s => `| ${s} | ${pct(perArm.partitioned.byShape[s].medianDup)} | ${pct(perArm['start-only'].byShape[s].medianDup)} | ${pct(perArm.unpartitioned.byShape[s].medianDup)} | ${perArm.partitioned.byShape[s].medianCells} | ${perArm.unpartitioned.byShape[s].medianCells} |`), '',
  `**Verdict: ${verdict}** (pre-registered: upper CI bound of the partitioned median ≤ 25%).`,
];
fs.writeFileSync(path.join(out, 'm5.md'), md.join('\n') + '\n');
console.log(md.join('\n'));
