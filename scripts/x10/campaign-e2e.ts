// W10 X2.4 (bar A2, Tier S): one campaign end to end per gym shape, with no manual step after "build ready".
//   node_modules/.bin/tsx scripts/x10/campaign-e2e.ts [--seed 20261203] [--shapes nepolive,maze] [--devices 3] [--waves 2] [--slot-minutes 5]
// Writes .state/reports/fleet/W10/X2.4/campaign-e2e/<shape>/{coverage.json,findings-ranked.json,report.md} and summary.json.
// Real coordinator services run against an in-memory database and simulated workers (see scripts/ta-bench/campaign-sim/campaign-sim.ts).
import fs from 'node:fs';
import path from 'node:path';
import {GYM_SHAPE_NAMES, buildShape, type GymShapeName} from '../ta-bench/gym/shapes.ts';
import {runCampaignE2E} from '../ta-bench/campaign-sim/campaign-sim.ts';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const seed = Number(arg('seed', '20261203'));
const shapes = arg('shapes', GYM_SHAPE_NAMES.join(',')).split(',') as GymShapeName[];
const out = path.resolve(arg('out', '.state/reports/fleet/W10/X2.4/campaign-e2e'));
const devices = Number(arg('devices', '3')), waves = Number(arg('waves', '2')), slotMinutes = Number(arg('slot-minutes', '5'));

const rows = [];
for (const name of shapes) {
  if (!GYM_SHAPE_NAMES.includes(name)) throw new Error(`unknown shape ${name}`);
  const r = await runCampaignE2E({shape: buildShape(name), seed, devices, waves, slotMinutes, outDir: path.join(out, name)});
  const row = {shape: name, campaign: r.campaign?.status, manualSteps: r.automation.manualStepsAfterBuildReady, jobs: r.automation.jobsByEngine, slots: r.slots.length,
    slotsFinished: r.slots.filter(s => s.status === 'finished').length, routes: r.coverage.routes, reachable: r.coverage.reachableRoutes, cells: r.coverage.worldCells,
    candidates: r.pipeline.candidates, confirmed: r.pipeline.confirmed, incidents: r.pipeline.incidents, quarantinedReplays: r.pipeline.quarantinedReplays, diagnoses: r.pipeline.diagnoses,
    clusters: r.ranked.length, plantsFoundE0: r.coverage.plantsFoundE0, plantsFired: r.coverage.plantsFired, duplicateCellShare: Number(r.coverage.duplicateCellShare.toFixed(3)), wallMs: r.meta.wallMs};
  rows.push(row);
  console.log(JSON.stringify(row));
}
fs.mkdirSync(out, {recursive: true});
fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify({task: 'W10 X2.4 campaign e2e (A2)', tier: 'S', seed, devices, waves, slotMinutes, createdAt: new Date().toISOString(), rows}, null, 2) + '\n');
const bad = rows.filter(r => r.campaign !== 'finished' || r.manualSteps !== 0);
console.log(`${rows.length - bad.length}/${rows.length} campaigns finished with no manual step → ${path.relative(process.cwd(), out)}`);
if (bad.length) process.exit(1);
