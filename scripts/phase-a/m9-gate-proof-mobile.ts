// Live two-sided proof of the mobile Clean-Room Reproducer Gate on a granted device (0 model calls):
//  A — a candidate whose replay deterministically fails at step 1 → must be CONFIRMED (reproduced 2/2);
//  B — a candidate claiming a Flutter error its replay never raises → must be REFUSED (→ flake_telemetry 'unreproducible').
//   npx tsx scripts/phase-a/m9-gate-proof-mobile.ts --serial emulator-5554
import fs from 'node:fs';
import path from 'node:path';
import {adminApi} from '../../packages/cli/src/api.ts';
import {state} from '../../apps/coordinator/src/config.ts';
import {recordExperiment} from './m9-experiments.ts';

const serial = process.argv[process.argv.indexOf('--serial') + 1];
const pkg = 'com.nepolive.nepo_live.dev';
const yaml = (extra: string) => `appId: ${pkg}\nname: M9 gate proof\n---\n- launchApp\n${extra}`;
const candidates = [
  {id: 'gate-proof-a', surface: 'mobile', defectClass: 'control-visibility', route: '/signin', probeKey: 'android gate-proof-a', summary: 'Expected control is never shown',
    replayYaml: yaml('- assertVisible: "TA-M9-GATE-PROOF-ABSENT-LABEL"\n'), signal: {kind: 'step-failure', stepIndex: 1}},
  {id: 'gate-proof-b', surface: 'mobile', defectClass: 'framework-exception', route: '/signin', probeKey: 'android gate-proof-b', summary: 'Claimed Flutter exception during launch',
    replayYaml: yaml('- pressKey: BACK\n'), signal: {kind: 'flutter-error', pattern: 'TA-M9-NEVER-RAISED'}},
];
const project = (await adminApi('/projects')).find((p: any) => p.name === 'nepolive');
const job = await adminApi('/jobs', {projectId: project.id, engine: 'repro-gate-mobile', environment: 'local', deviceId: serial, packageName: pkg, maxAttempts: 1,
  input: {candidates, attempts: 2}});
let j: any;
for (let i = 0; i < 900; i++) {
  j = await adminApi('/jobs/' + job.id, undefined, undefined, 60_000).catch(() => ({status: 'running'}));
  if (!['queued', 'running'].includes(j.status)) break;
  await new Promise(r => setTimeout(r, 2000));
}
const verdicts = j.result?.details?.verdicts ?? [];
const a = verdicts.find((v: any) => v.candidateId === 'gate-proof-a'), b = verdicts.find((v: any) => v.candidateId === 'gate-proof-b');
const flake = (await adminApi('/projects/nepolive/flake-telemetry?limit=20')).find((f: any) => f.job_id === job.id);
const out = {jobId: job.id, status: j.status, summary: j.result?.summary, verdicts, flakeTelemetryRow: flake?.id ?? null};
fs.writeFileSync(path.join(state, 'reports/phase-a/M9/9d-reproducer-gate-mobile.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await recordExperiment({key: 'm9.9d.reproducer-gate.mobile-live' + (process.env.TA_VERSION ?? ''), component: 'reproducer-gate', projectName: 'nepolive', ...(process.env.TA_PARENT ? {parentExperimentId: process.env.TA_PARENT} : {}),
  hypothesis: 'On a granted device the clean-room gate confirms a deterministically reproducing candidate and refuses one whose claimed signal does not reproduce (routed to flake_telemetry), with 0 model calls.',
  baseline: {confirmedTrue: 0, refusedFalse: 0}, candidate: {confirmedTrue: a?.reproduced ? 1 : 0, refusedFalse: b && !b.reproduced ? 1 : 0, flakeRecorded: flake ? 1 : 0,
    modelCalls: (a?.modelCalls ?? 0) + (b?.modelCalls ?? 0)},
  bars: [{metric: 'confirmedTrue', better: 'higher', min: 1}, {metric: 'refusedFalse', better: 'higher', min: 1}, {metric: 'flakeRecorded', better: 'higher', min: 1}, {metric: 'modelCalls', better: 'lower', max: 0}]});
