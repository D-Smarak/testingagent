// Harness² v2 closed loop for the `locator-weights` component:
//   Diagnose → Propose up to 3 orthogonal mutations → Offline gate on the frozen live corpus → (optional) live A/B arm
//   → Pareto verdict persisted in Postgres `experiment_runs`; rejected mutations become `anti_pattern` memories and are
//   never re-proposed. Winners are `candidate_ready` promotion cards only: this script never edits locked code.
//
//   npx tsx scripts/harness2/experiment-loop.ts --project ta-bench-shop --cycles 3 [--live --fixture-url http://127.0.0.1:18480]
//
// Proposer: deterministic and diagnosis-driven (documented honestly — no model proposes mutations in this version).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {adminApi} from '../../packages/cli/src/api.ts';
import {root, state} from '../../apps/coordinator/src/config.ts';
import {
  decoysFor, DEFAULT_SIGNAL_WEIGHTS, fingerprintFromCandidate, LOCATOR_THRESHOLDS, normalizeWeights, resolveFromCache, SIGNALS, structuralRescue,
  type CausalSignalWeights, type LiveCandidate,
} from '../../packages/contracts/src/index.ts';
import {recordExperiment} from '../phase-a/m9-experiments.ts';

const arg = (n: string, d?: string) => (process.argv.includes('--' + n) ? process.argv[process.argv.indexOf('--' + n) + 1] : d);
const project = arg('project', 'ta-bench-shop')!;
const cycles = Math.min(5, Number(arg('cycles', '3')));
const live = process.argv.includes('--live');
const corpusFile = path.join(root, 'tests/golden', arg('corpus', 'locator-corpus-v1.json')!);
const outDir = path.join(state, 'reports/phase-a/M9');

// ---- frozen corpus (sha256-locked) ----
const corpusText = fs.readFileSync(corpusFile, 'utf8');
const lock = fs.readFileSync(corpusFile.replace(/\.json$/, '.sha256'), 'utf8').trim();
if (crypto.createHash('sha256').update(corpusText).digest('hex') !== lock) throw Error('Frozen locator corpus sha256 mismatch: refusing to evaluate');
const corpus = JSON.parse(corpusText) as {pages: {route: string; viewport: {width: number; height: number}; v1: LiveCandidate[]; v2: LiveCandidate[]}[]};

type Arm = {id: string; weights: CausalSignalWeights; thresholds: {hit: number; margin: number}; note: string};
const signature = (a: Arm) => crypto.createHash('sha256').update(JSON.stringify([SIGNALS.map(s => a.weights[s].toFixed(3)), a.thresholds.hit.toFixed(3), a.thresholds.margin.toFixed(3)])).digest('hex').slice(0, 16);

/** Offline metrics on the frozen corpus. A wrong-index hit (a tap on the wrong control) is the critical failure. */
export function evaluate(arm: Arm & {rescue?: boolean}) {
  let targets = 0, noDriftHit = 0, driftHit = 0, falseHit = 0, driftAmbiguous = 0, driftMiss = 0;
  for (const p of corpus.pages) {
    for (const c of p.v1) {
      if (!c.text && !c.label && !c.identifier) continue;
      targets++;
      const entry = {primary: fingerprintFromCandidate(c, p.viewport), weights: arm.weights, alternatives: decoysFor(c.index, p.v1, p.viewport, arm.weights)};
      const same = resolveFromCache(entry, p.v1, p.viewport, arm.thresholds);
      if (same.status === 'hit' && same.index === c.index) noDriftHit++;
      if (same.status === 'hit' && same.index !== c.index) falseHit++;
      let drift = resolveFromCache(entry, p.v2, p.viewport, arm.thresholds);
      if (drift.status !== 'hit' && arm.rescue) {
        const idx = structuralRescue(entry, p.v2, p.viewport);
        if (idx !== null) drift = {...drift, status: 'hit', index: idx};
      }
      if (drift.status === 'hit' && drift.index === c.index) driftHit++;
      else if (drift.status === 'hit') falseHit++;
      else if (drift.status === 'ambiguous') driftAmbiguous++;
      else driftMiss++;
    }
  }
  const r = (n: number) => (targets ? Number((n / targets).toFixed(4)) : 0);
  return {targets, noDriftHitRate: r(noDriftHit), driftHitRate: r(driftHit), falseHits: falseHit, driftAmbiguousRate: r(driftAmbiguous), driftMissRate: r(driftMiss)};
}

/** Diagnosis-driven, orthogonal proposals: each moves a different axis (threshold, structural signals, lexical signals). */
function propose(base: Arm, diag: ReturnType<typeof evaluate>, cycle: number, banned: Set<string>): Arm[] {
  const w = base.weights;
  const step = 0.05 * (1 + (cycle % 3));
  const ideas: Arm[] = [
    {id: `c${cycle}-threshold`, weights: w, thresholds: {hit: Number(Math.max(0.6, base.thresholds.hit - step).toFixed(3)), margin: base.thresholds.margin},
      note: `lower hit threshold by ${step.toFixed(2)} (drift misses ${diag.driftMissRate})`},
    {id: `c${cycle}-structural`, weights: normalizeWeights({...w, position: w.position + step, neighborhood: w.neighborhood + step, text: Math.max(0.05, w.text - step)}),
      thresholds: base.thresholds, note: `shift ${step.toFixed(2)} weight from text to position+neighborhood (renamed labels keep their place)`},
    {id: `c${cycle}-identity`, weights: normalizeWeights({...w, identifier: w.identifier + step, role: w.role + step / 2, label: Math.max(0.05, w.label - step / 2)}),
      thresholds: {hit: base.thresholds.hit, margin: Number(Math.min(0.2, base.thresholds.margin + 0.02).toFixed(3))},
      note: `raise identifier/role weights and widen the collision margin (+0.02)`},
  ];
  return ideas.filter(a => !banned.has(signature(a)));
}

const projectExists = (await adminApi('/projects')).some((p: any) => p.name === project);
if (!projectExists) throw Error('Unknown project ' + project);
const memories = await adminApi(`/projects/${project}/execution-memory?limit=500`).catch(() => []);
const banned = new Set<string>(memories.filter((m: any) => m.kind === 'anti_pattern' && m.payload?.component === 'locator-weights').map((m: any) => m.fingerprint.replace(/^locator-weights:/, '')));
let baseline: Arm = {id: 'baseline', weights: DEFAULT_SIGNAL_WEIGHTS.web, thresholds: {hit: LOCATOR_THRESHOLDS.hit, margin: LOCATOR_THRESHOLDS.margin}, note: 'locked defaults'};
const report: any = {project, corpus: path.relative(root, corpusFile), corpusSha256: lock, startedAt: new Date().toISOString(), cycles: []};
let parent: string | undefined;

if (process.argv.includes('--mechanism') && arg('mechanism') === 'structural-rescue') {
  // Cycle 4 (orthogonal mechanism, not a weight tweak): same locked weights/thresholds + structural rescue on miss.
  const base = evaluate(baseline), cand = evaluate({...baseline, rescue: true});
  const prior = (await adminApi('/experiments?component=locator-weights&limit=200')).find((e: any) => e.experiment_key.includes('.live.'));
  const rec = await recordExperiment({key: 'm9.9d.harness2.locator-mechanism.cycle4.structural-rescue', component: 'locator-weights', projectName: project, ...(prior ? {parentExperimentId: prior.id} : {}), // gitleaks:allow (experiment ledger key, not a credential)
    hypothesis: 'Orthogonal to weight tuning (which did not transfer live): after a cache miss, heal a renamed target deterministically when exactly one same-role candidate shares its unique neighbourhood, with 0 false hits.',
    baseline: {driftHitRate: base.driftHitRate, noDriftHitRate: base.noDriftHitRate, falseHits: base.falseHits}, candidate: {driftHitRate: cand.driftHitRate, noDriftHitRate: cand.noDriftHitRate, falseHits: cand.falseHits},
    bars: [{metric: 'falseHits', better: 'lower', max: 0}, {metric: 'noDriftHitRate', better: 'higher', mustNotRegress: true, min: base.noDriftHitRate}, {metric: 'driftHitRate', better: 'higher', minRelativeGain: 0.05}],
    ownerGate: true, candidateDiff: 'mechanism: structuralRescue() after resolveFromCache miss (packages/contracts/src/locator-cache.ts)', extraDelta: {stage: 'offline', mechanism: 'structural-rescue'}, verdictOverride: 'pivoted'});
  report.cycles.push({cycle: 4, mechanism: 'structural-rescue', baseline: base, candidate: cand, verdict: rec.verdict, experimentId: rec.row.id});
  fs.writeFileSync(path.join(outDir, '9d-self-improve-cycle4.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({base, cand, verdict: rec.verdict}, null, 2));
  process.exit(0);
}

for (let cycle = 1; cycle <= cycles; cycle++) {
  const base = evaluate(baseline);
  const candidates = propose(baseline, base, cycle, banned).map(a => ({arm: a, metrics: evaluate(a)}));
  const cycleLog: any = {cycle, baseline: {arm: baseline, metrics: base}, candidates: [], winner: null};
  // Offline gate: 0 false hits, no regression on undrifted replay, and a real gain on drift.
  const passing = candidates.filter(c => c.metrics.falseHits === 0 && c.metrics.noDriftHitRate >= base.noDriftHitRate && c.metrics.driftHitRate > base.driftHitRate);
  for (const c of candidates) {
    const ok = passing.includes(c);
    const rec = await recordExperiment({
      key: `m9.9d.harness2.locator-weights.cycle${cycle}.${c.arm.id}`, component: 'locator-weights', projectName: project, ...(parent ? {parentExperimentId: parent} : {}),
      hypothesis: `Offline gate on the frozen live corpus: ${c.arm.note}.`,
      baseline: {driftHitRate: base.driftHitRate, noDriftHitRate: base.noDriftHitRate, falseHits: base.falseHits, driftAmbiguousRate: base.driftAmbiguousRate},
      candidate: {driftHitRate: c.metrics.driftHitRate, noDriftHitRate: c.metrics.noDriftHitRate, falseHits: c.metrics.falseHits, driftAmbiguousRate: c.metrics.driftAmbiguousRate},
      bars: [{metric: 'falseHits', better: 'lower', max: 0}, {metric: 'noDriftHitRate', better: 'higher', mustNotRegress: true, min: base.noDriftHitRate},
        {metric: 'driftHitRate', better: 'higher', minRelativeGain: 0.01}],
      ownerGate: true, candidateDiff: JSON.stringify({weights: c.arm.weights, thresholds: c.arm.thresholds}, null, 1), extraDelta: {stage: 'offline', armSignature: signature(c.arm)},
      verdictOverride: 'pivoted', reasonPrefix: ok ? 'offline gate passed' : 'offline gate failed — structurally different hypothesis next',
    });
    cycleLog.candidates.push({arm: c.arm, metrics: c.metrics, verdict: rec.verdict, experimentId: rec.row.id});
    if (!ok) {
      banned.add(signature(c.arm));
      await adminApi(`/projects/${project}/execution-memory`, {kind: 'anti_pattern', surface: 'harness2', fingerprint: `locator-weights:${signature(c.arm)}`,
        payload: {component: 'locator-weights', note: c.arm.note, falseHits: c.metrics.falseHits, driftHitRate: c.metrics.driftHitRate, noDriftHitRate: c.metrics.noDriftHitRate}}).catch(() => undefined);
    }
  }
  const winner = passing.sort((a, b) => b.metrics.driftHitRate - a.metrics.driftHitRate || a.metrics.driftAmbiguousRate - b.metrics.driftAmbiguousRate)[0];
  if (winner) {
    cycleLog.winner = winner.arm.id;
    parent = cycleLog.candidates.find((c: any) => c.arm.id === winner.arm.id)?.experimentId;
    // The next cycle explores around the offline winner (the committed defaults stay untouched until owner approval).
    baseline = {...winner.arm, id: `baseline-after-cycle${cycle}`};
  }
  report.cycles.push(cycleLog);
  console.log(`cycle ${cycle}: baseline drift ${base.driftHitRate} → ${winner ? winner.arm.id + ' ' + winner.metrics.driftHitRate : 'no winner'}; rejected ${candidates.length - passing.length}`);
}

if (live) {
  // Live A/B arm for the final offline winner vs the locked defaults: the drifted web flow through real sessions.
  const {execFileSync} = await import('node:child_process');
  const final = report.cycles.map((c: any) => c.candidates.find((x: any) => x.arm.id === c.winner)).filter(Boolean).at(-1);
  if (final) {
    const env = {...process.env, TA_LOCATOR_WEIGHTS: JSON.stringify(final.arm.weights), TA_LOCATOR_THRESHOLDS: JSON.stringify(final.arm.thresholds)};
    report.live = {arm: final.arm.id, note: 'see 9d-harness2-live-*.json'};
    for (const which of ['baseline', 'candidate'])
      execFileSync('npx', ['tsx', 'scripts/phase-a/m9-locator-bench.ts', '--surface', 'web', '--project', project, '--only-cache', '--no-record', '--out', `9d-harness2-live-${which}.json`,
        ...(which === 'candidate' ? ['--use-env-weights'] : [])], {cwd: root, env, stdio: 'inherit', timeout: 30 * 60_000});
    const read = (w: string) => JSON.parse(fs.readFileSync(path.join(outDir, `9d-harness2-live-${w}.json`), 'utf8')).arms.cache;
    const A = read('baseline'), B = read('candidate');
    const metrics = (x: any) => ({healRunHitRate: x.heal.hitRate, healRunModelCalls: x.heal.modelCalls, warmAllHitRate: x.warmAll.hitRate, healRunSuccess: x.heal.successRate, warmV2Success: x.warmV2.successRate});
    const rec = await recordExperiment({
      key: `m9.9d.harness2.locator-weights.live.${final.arm.id}`, component: 'locator-weights', projectName: project, parentExperimentId: final.experimentId,
      hypothesis: `Live paired A/B on the drifted ta-bench-shop flow (identical fixture reset, flow and budget, $0 free-only): ${final.arm.note}.`,
      baseline: metrics(A), candidate: metrics(B),
      bars: [{metric: 'healRunHitRate', better: 'higher', minRelativeGain: 0.01}, {metric: 'healRunModelCalls', better: 'lower', mustNotRegress: true},
        {metric: 'warmAllHitRate', better: 'higher', mustNotRegress: true}, {metric: 'healRunSuccess', better: 'higher', mustNotRegress: true}, {metric: 'warmV2Success', better: 'higher', mustNotRegress: true}],
      ownerGate: true, candidateDiff: JSON.stringify({weights: final.arm.weights, thresholds: final.arm.thresholds}, null, 1), extraDelta: {stage: 'live'}, verdictOverride: 'pivoted',
    });
    report.live = {...report.live, verdict: rec.verdict, baseline: metrics(A), candidate: metrics(B), experimentId: rec.row.id};
  }
}
report.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(outDir, '9d-self-improve-experiments.json'), JSON.stringify(report, null, 2));
console.log('Wrote ' + path.join(outDir, '9d-self-improve-experiments.json'));
