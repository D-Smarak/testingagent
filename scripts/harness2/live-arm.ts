// Harness² v2 live paired A/B for one candidate_ready locator-weights experiment (identical fixture reset, flow, budget).
//   npx tsx scripts/harness2/live-arm.ts --experiment <id> [--project ta-bench-shop]
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {adminApi} from '../../packages/cli/src/api.ts';
import {root, state} from '../../apps/coordinator/src/config.ts';
import {recordExperiment} from '../phase-a/m9-experiments.ts';

const arg = (n: string, d?: string) => (process.argv.includes('--' + n) ? process.argv[process.argv.indexOf('--' + n) + 1] : d);
const id = arg('experiment')!, project = arg('project', 'ta-bench-shop')!;
const exp = (await adminApi('/experiments?component=locator-weights&limit=200')).find((e: any) => e.id === id);
// Rescue is judged on its purpose: fewer model calls in the drifted heal run, with no loss of success.
if (!exp || exp.verdict !== 'candidate_ready') throw Error('Need a candidate_ready locator-weights experiment');
const mechanism = exp.delta_summary?.mechanism as string | undefined;
const {weights, thresholds} = mechanism ? {weights: undefined, thresholds: undefined} : JSON.parse(exp.candidate_diff);
const outDir = path.join(state, 'reports/phase-a/M9');
for (const which of process.argv.includes('--record-only') ? [] : ['baseline', 'candidate']) {
  await fetch('http://127.0.0.1:18480/__reset', {method: 'POST'});
  execFileSync('npx', ['tsx', 'scripts/phase-a/m9-locator-bench.ts', '--surface', 'web', '--project', project, '--only-cache', '--no-record', '--out', `9d-harness2-live-${which}.json`,
    ...(which === 'candidate' ? (mechanism === 'structural-rescue' ? ['--structural-rescue'] : ['--use-env-weights']) : [])],
    {cwd: root, env: {...process.env, ...(weights ? {TA_LOCATOR_WEIGHTS: JSON.stringify(weights), TA_LOCATOR_THRESHOLDS: JSON.stringify(thresholds)} : {})}, stdio: 'inherit', timeout: 30 * 60_000});
}
const read = (w: string) => JSON.parse(fs.readFileSync(path.join(outDir, `9d-harness2-live-${w}.json`), 'utf8')).arms.cache;
const A = read('baseline'), B = read('candidate');
const m = (x: any) => ({healRunHitRate: x.heal.hitRate, healRunModelCalls: x.heal.modelCalls, warmAllHitRate: x.warmAll.hitRate, healRunSuccess: x.heal.successRate, warmV2Success: x.warmV2.successRate,
  cachedP50: x.warmAll.cachedResolveMs.p50});
await recordExperiment({
  key: `m9.9d.harness2.locator-weights.live.${exp.experiment_key.split('.').pop()}${arg('version') ?? ''}`, component: 'locator-weights', projectName: project, parentExperimentId: id,
  hypothesis: `Live paired A/B on the drifted ta-bench-shop flow (identical reset, flow and budget, $0 free-only) for ${exp.experiment_key}.`,
  baseline: m(A), candidate: m(B),
  bars: [mechanism === 'structural-rescue' ? {metric: 'healRunModelCalls', better: 'lower', minRelativeGain: 0.2} : {metric: 'healRunHitRate', better: 'higher', minRelativeGain: 0.01},
    {metric: 'healRunModelCalls', better: 'lower', mustNotRegress: true},
    {metric: 'warmAllHitRate', better: 'higher', mustNotRegress: true}, {metric: 'healRunSuccess', better: 'higher', mustNotRegress: true}, {metric: 'warmV2Success', better: 'higher', mustNotRegress: true}],
  ownerGate: true, candidateDiff: exp.candidate_diff, extraDelta: {stage: 'live'}, verdictOverride: 'pivoted',
});
console.log(JSON.stringify({baseline: m(A), candidate: m(B)}, null, 2));
