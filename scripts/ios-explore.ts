#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {Command, Option} from 'commander';
import {root, state} from '../packages/worker/src/runtime.ts';
import {exploreIos} from '../packages/worker/src/ios/explore-ios.ts';
import {assertGranted, type IosDeviceKind} from '../packages/worker/src/ios/session.ts';

/** Run the C6 companion explorer on a granted iPhone (USB tunnel) or TestingAgent simulator. */
const program = new Command()
  .requiredOption('--udid <udid>')
  .requiredOption('--bundle-id <id>')
  .addOption(new Option('--kind <kind>').choices(['simulator', 'physical']).makeOptionMandatory())
  .addOption(new Option('--lane <lane>').choices(['staging-live', 'qa-clone', 'local']).makeOptionMandatory())
  .option('--steps <n>', 'Maximum steps', '40')
  .option('--minutes <n>', 'Maximum minutes', '6')
  .option('--seed <n>', 'Jitter PRNG seed (recorded for replay)')
  .option('--out <dir>', 'Evidence directory (default .state/reports/fleet/W4/C6/explore-<time>)');
program.parse();
const o = program.opts();
assertGranted(o.udid, o.bundleId);
const project = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
// The mobile (Flutter) target's explorer config: never the web target's, whose deny list is for a different UI.
const explorer = project.targets.find((t: any) => t.kind === 'flutter' && t.explorer?.denyActionPattern)?.explorer;
if (!explorer) throw Error('No Flutter explorer config with a denyActionPattern in targets/nepolive/project.json');
const outDir = o.out ?? path.join(state, 'reports/fleet/W4/C6', 'explore-' + new Date().toISOString().replace(/[:.]/g, '-'));
const summary = await exploreIos({
  udid: o.udid, bundleId: o.bundleId, kind: o.kind as IosDeviceKind, lane: o.lane,
  maxSteps: Number(o.steps), maxMinutes: Number(o.minutes), seed: o.seed ? Number(o.seed) : undefined,
  denyActionPattern: explorer.denyActionPattern, outDir,
  learnFile: path.join(state, 'learn', `nepolive-ios-${o.lane}.json`),
  sampleInputs: ['nepal', 'test', '123'],
});
console.log(JSON.stringify({outDir, steps: summary.steps, states: summary.graph.uniqueStates, routes: summary.graph.uniqueRoutes, findings: summary.findings.length, apiOps: summary.apiOps.length, learning: summary.learning}, null, 2));
