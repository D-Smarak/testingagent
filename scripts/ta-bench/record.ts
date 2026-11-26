// Record the latest ta-bench suite results in experiment_runs (component `benchmark`).
import fs from 'node:fs';
import path from 'node:path';
import {state} from '../../apps/coordinator/src/config.ts';
import {recordExperiment} from '../phase-a/m9-experiments.ts';

const dir = path.join(state, 'reports/phase-a/M9');
const b = JSON.parse(fs.readFileSync(path.join(dir, 'ta-bench-suite-b.json'), 'utf8'));
const [m8, m9] = Object.values(b.arms) as any[];
await recordExperiment({
  key: 'm9.9e.ta-bench.suite-b', component: 'benchmark', projectName: 'ta-bench-shop',
  hypothesis: 'On an external fixture with 6 planted defects, the M9 stack (engines + requirement oracles via the developer session + clean-room gate) reaches >= 90% precision with higher recall than M8 engines alone, at $0.',
  baseline: {recall: m8.recall, precision: m8.precision, truePositives: m8.truePositives},
  candidate: {recall: m9.recall, precision: m9.precision, truePositives: m9.truePositives, reproducibility3of3: m9.gate.reproducibility3of3, costUsd: b.m9.costUsd, locatorHitRate: b.m9.locatorHitRate},
  bars: [{metric: 'precision', better: 'higher', min: 0.9}, {metric: 'recall', better: 'higher', minRelativeGain: 0.5}, {metric: 'costUsd', better: 'lower', max: 0}],
  extraDelta: {missed: ['TB-05 (emoji-only button has a computed accessible name; plant arguably not a WCAG violation)']},
});
const a = JSON.parse(fs.readFileSync(path.join(dir, 'ta-bench-suite-a.json'), 'utf8'));
await recordExperiment({
  key: 'm9.9e.ta-bench.suite-a', component: 'benchmark', projectName: 'nepolive',
  hypothesis: 'Suite A (NepoLive catalog reconciliation, strict matching): how many of the 10 known leads TestingAgent has confirmed evidence for.',
  baseline: {leads: a.leads}, candidate: {covered: a.covered, recall: a.recall},
  bars: [{metric: 'recall', better: 'higher', min: 0.5}],
  reasonPrefix: 'baseline-establishing run; precision not scored',
});
