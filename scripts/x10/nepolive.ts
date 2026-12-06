#!/usr/bin/env node
/**
 * W10 on NepoLive (D-43): the G10 bars that compare explorer arms or run scenarios, as coordinator jobs.
 *
 * D-43 (owner, 2026-12-06: "Yes use W10 on nepolive removing prev app") removed the bench fixture app and its direct-mode
 * proof packets. Every W10 device bar now runs on NepoLive: the `prod_phase1` build under `com.nepolive.nepo_live.dev`
 * (D-38) on the Mac emulators, against `staging-live` with the test accounts (D-36), or against `qa-clone` where a bar
 * needs Class 0 data or a clean restore. The runs are ordinary coordinator jobs (`mobile-explore`, `mobile-scenario`):
 * the coordinator leases the device, resolves the account role and enforces every lane rule; this script never reads an
 * account, a secret or a device serial file.
 *
 *   node_modules/.bin/tsx scripts/x10/nepolive.ts plan  <bar>                       # what runs, where, and what is missing
 *   node_modules/.bin/tsx scripts/x10/nepolive.ts run   <bar> --device emulator-5556 --build-job <uuid> --build-sha256 <sha>
 *        [--env staging-live|qa-clone] [--role user1] [--seeds 5] [--slot-minutes 10] [--state <file>] [--dry-run]
 *   node_modules/.bin/tsx scripts/x10/nepolive.ts score <state file>                # recompute the bar from a state file
 *
 * Scenario bars (M2, M3) take `--devices a,b` (one per scenario role, in role order) instead of `--device`.
 * Evidence: `.state/reports/fleet/W10/nepolive/<bar>/<run-id>/` (git-ignored): `state.json`, `score.json`, `summary.md`.
 * Only counts leave the run (routes, states, actions per minute, API operations, finding counts): no screen text, no
 * account and no tester data, so the summary may be copied into the scorecard (S3).
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {differenceOfMediansCI, median, ratioOfMediansCI} from '../../packages/contracts/src/experiment-stats.ts';
import {mobileExploreInputSchema, type W10ArmOverride} from '../../packages/contracts/src/mobile-explore.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const NEPOLIVE_PACKAGES = ['com.nepolive.nepo_live.dev', 'com.nepolive.nepo_live.stg'] as const;
export const LANES = ['staging-live', 'qa-clone'] as const;
export type Lane = typeof LANES[number];
/** Staging test-account roles (`targets/nepolive/project.json` staging-live accounts). */
export const STAGING_ROLES = ['user1', 'user2', 'host1', 'host2', 'seller1', 'seller2'] as const;

export type Arm = {name: string; profile: 'm9-baseline' | 'w10'; w10Arm?: W10ArmOverride};
export type Metric = 'routes' | 'states' | 'actionsPerMinute' | 'apiOps' | 'candidateDefectsPerHour';
export type Comparison = {candidate: string; baseline: string; metric: Metric; effect: 'ratio' | 'difference'; need?: number; paired?: boolean};
export type ExploreBar = {
  kind: 'explore'; bar: string; title: string; lanes: readonly Lane[]; seeds: number; slotMinutes: number;
  arms: (tag: string) => Arm[]; comparisons: Comparison[]; notes: string[];
};
export type ScenarioBar = {kind: 'scenario'; bar: string; title: string; lanes: readonly Lane[]; dir: string; repeats: number; notes: string[]};
export type BarSpec = ExploreBar | ScenarioBar;

/** I2's levels; each is measured against the `w10` profile with no level (the I2 Tier S decision). */
export const RANK_LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;

/** I6 arms: learner off, plain learner, opt-in tiered learner (m9-baseline profile, as the fixture P3 ran); each learning arm has its own store. */
export const I6_ARMS = (tag: string): Arm[] => [
  {name: 'learner-off', profile: 'm9-baseline', w10Arm: {learning: false}},
  {name: 'learner-on', profile: 'm9-baseline', w10Arm: {learning: true, learnerStore: tag}},
  {name: 'learner-tiered', profile: 'm9-baseline', w10Arm: {learning: 'tiered', learnerStore: tag}},
];

/**
 * The bars this script runs. Arms keep memory carry-over off (`carryOver: false`) so that the seeds of an arm are
 * independent samples; the pre-registered metric is the job's `details.uniqueRoutes` (routes reached by the explorer's own
 * actions; `sweepAllRoutes` stays off).
 */
export const BARS: Record<string, BarSpec> = {
  R2: {kind: 'explore', bar: 'R2', title: 'median routes per 10-minute slot: w10 ≥ 3× the frozen m9-baseline, same device, build and day, 5 seeds per arm',
    lanes: ['staging-live', 'qa-clone'], seeds: 5, slotMinutes: 10,
    arms: () => [{name: 'm9-baseline', profile: 'm9-baseline'}, {name: 'w10', profile: 'w10', w10Arm: {carryOver: false}}],
    comparisons: [{candidate: 'w10', baseline: 'm9-baseline', metric: 'routes', effect: 'ratio', need: 3}], notes: []},
  R5: {kind: 'explore', bar: 'R5', title: 'fast mode on Android: ≥ 25 actions per minute (w10, human mode off)',
    lanes: ['staging-live', 'qa-clone'], seeds: 5, slotMinutes: 10,
    arms: () => [{name: 'w10-fast', profile: 'w10', w10Arm: {carryOver: false, human: {mode: 'fast', persona: 'careful'}}}],
    comparisons: [], notes: ['The 99% agreement on sampled OS-input steps is not reported by a mobile-explore job; that half stays open.',
      'The headless half (40 actions/minute) has no NepoLive headless runner (plan P-5, not adopted).']},
  I2: {kind: 'explore', bar: 'I2', title: 'each ranking level L0–L4 against the w10 profile without it, 10 runs per arm',
    lanes: ['qa-clone', 'staging-live'], seeds: 10, slotMinutes: 10,
    arms: () => [{name: 'w10', profile: 'w10', w10Arm: {carryOver: false, rankLevels: []}},
      ...RANK_LEVELS.map(l => ({name: `w10+${l}`, profile: 'w10' as const, w10Arm: {carryOver: false, rankLevels: [l]}}))],
    comparisons: RANK_LEVELS.map(l => ({candidate: `w10+${l}`, baseline: 'w10', metric: 'routes' as const, effect: 'difference' as const, paired: true})),
    notes: ['A level stays on only if its interval excludes zero (bar text); the gym half (30 seeds × 5 shapes) is unchanged.']},
  I3: {kind: 'explore', bar: 'I3', title: 'full stack vs the frozen baseline: 2× routes and 1.5× confirmed defects per device-hour',
    lanes: ['qa-clone', 'staging-live'], seeds: 5, slotMinutes: 10,
    arms: () => [{name: 'm9-baseline', profile: 'm9-baseline'}, {name: 'w10', profile: 'w10', w10Arm: {carryOver: false}}],
    comparisons: [{candidate: 'w10', baseline: 'm9-baseline', metric: 'routes', effect: 'ratio', need: 2},
      {candidate: 'w10', baseline: 'm9-baseline', metric: 'candidateDefectsPerHour', effect: 'ratio'}],
    notes: ['Confirmed (E2) defects need a clean-room replay 3 of 3 (repro-gate, qa-clone with clearState); a mobile-explore job reports candidate findings only, so the 1.5× half is reported on candidates and stays open until the E2 replays run.']},
  I6: {kind: 'explore', bar: 'I6', title: 'NepoLive learner on and off, 5 seeds per arm, reported with its interval whatever it shows',
    lanes: ['staging-live', 'qa-clone'], seeds: 5, slotMinutes: 6,
    arms: I6_ARMS,
    comparisons: [{candidate: 'learner-on', baseline: 'learner-off', metric: 'states', effect: 'difference', paired: true},
      {candidate: 'learner-on', baseline: 'learner-off', metric: 'routes', effect: 'difference', paired: true},
      {candidate: 'learner-tiered', baseline: 'learner-off', metric: 'states', effect: 'difference', paired: true},
      {candidate: 'learner-tiered', baseline: 'learner-off', metric: 'routes', effect: 'difference', paired: true}],
    notes: ['Each learning arm writes its own store (`learn/<target>-<run tag>[-tiered]-android.json` on the worker), fresh per run.']},
  H3: {kind: 'explore', bar: 'H3', title: 'no finding caused by a realism case on 5 clean runs (every case on)',
    lanes: ['qa-clone'], seeds: 5, slotMinutes: 6,
    arms: () => [{name: 'w10-realism-all', profile: 'w10', w10Arm: {carryOver: false, realism: {cases: 'all', rate: 0.15, maxFirings: 12}}}],
    comparisons: [], notes: ['qa-clone only: the realism catalogue refuses non-synthetic lanes. Realism-caused findings are read from the job evidence (`w10-explorer.json`, realism summary); the 99% screen-change half is not yet measured.']},
  M2: {kind: 'scenario', bar: 'M2', title: 'every NepoLive staging scenario passes 3 of 3 (one AVD per scenario role: 2, or 3 for the last-item race)', lanes: ['staging-live'],
    dir: 'targets/nepolive/scenarios-staging', repeats: 3,
    notes: ['Staging keeps app data (D-36: clearState=false): each repeat is a cold start of the signed-in test accounts, not a clean restore. The clean-restore form is M3 on qa-clone.']},
  M3: {kind: 'scenario', bar: 'M3', title: '8 NepoLive scenarios pass 3 of 3 on one device pair (clean restores)', lanes: ['qa-clone'],
    dir: 'targets/nepolive/scenarios', repeats: 3, notes: ['3 of them also on Android + iOS simulator: the iOS role runs cross-worker and needs an allowlisted NepoLive iOS bundle id (not yet on the iOS grant list).']},
};

/** Bars with no runnable NepoLive form yet: what each needs (shown by `plan`). */
export const NOT_RUNNABLE: Record<string, string> = {
  R1: 'a NepoLive campaign (scripts/w11/night.ts, one device, 60 device-minutes) scored against the reachable-route ledger (R3); argument routes reached by tapping are read from the job routes',
  R3: 'a NepoLive campaign of ≤ 6 device-hours (scripts/w11/night.ts) and the route ledger with unreachable routes excluded by file and line',
  R4: 'the same campaign; the API operation list the Flutter client references (X2.3) as the denominator',
  A1: 'scripts/w11/night.ts for 8 h (slot outcome classes, orphaned leases from the coordinator) plus the five recovery drills',
  A3: 'scripts/w11/night.ts for 2 h on the device host',
  I4: 'a plain-agent arm as a coordinator job (it exists in the gym and as a worker module, not as a mobile-explore strategy); Class 0 (qa-clone) for a model that sees the screen',
  I5: 'tuning-loop-v3 with a runner that queues NepoLive jobs (the device runner was the fixture packet P9)',
  H4: 'as I5',
  B1: 'a NepoLive build with sealed planted defects (12, one per class), a NepoLive change through T3 Code (D-40) on a qa-clone build',
  M1: 'planted cross-device defects in a qa-clone NepoLive build (T3 Code, D-40); the clean half runs as M2/M3',
  H2: 'realism-only planted defects in a qa-clone NepoLive build (T3 Code, D-40)',
};

export type PlannedJob = {key: string; arm: string; seed: number; body: Record<string, unknown>};
export type RunOptions = {projectId: string; env: Lane; packageName: string; targetId: string; device: string; role: string; buildJobId: string; buildSha256: string;
  seeds?: number; slotMinutes?: number; tag: string};

/** Refusals before any job: the lane, the package and the staging account rule. */
export function refusal(spec: BarSpec, o: {env: string; packageName: string; role?: string}): string | null {
  if (!(LANES as readonly string[]).includes(o.env)) return `lane ${o.env} is not a W10 NepoLive lane (${LANES.join(', ')}); production is never used`;
  if (!spec.lanes.includes(o.env as Lane)) return `${spec.bar} runs on ${spec.lanes.join(' or ')}, not ${o.env}`;
  if (!(NEPOLIVE_PACKAGES as readonly string[]).includes(o.packageName)) return `package ${o.packageName} is not ${NEPOLIVE_PACKAGES.join(' or ')}`;
  if (o.env === 'staging-live' && o.role !== undefined && !(STAGING_ROLES as readonly string[]).includes(o.role)) return `staging-live signs in with a test-account role (${STAGING_ROLES.join(', ')}), not ${o.role}`;
  return null;
}

/** The `mobile-explore` jobs of an explore bar, interleaved by seed (seed 1: every arm, seed 2: every arm, …) to spread drift over the day. */
export function planExploreJobs(spec: ExploreBar, o: RunOptions): PlannedJob[] {
  const seeds = o.seeds ?? spec.seeds, minutes = o.slotMinutes ?? spec.slotMinutes, arms = spec.arms(o.tag);
  const out: PlannedJob[] = [];
  for (let i = 0; i < seeds; i++) {
    const seed = 20261206 + i;
    for (const arm of arms) {
      const input = {buildJobId: o.buildJobId, buildSha256: o.buildSha256, explorerProfile: arm.profile, maxMinutes: minutes, seed,
        clearState: o.env !== 'staging-live', authRole: o.role, sweepAllRoutes: false, exportDartTest: false, updateMemory: false, autoUxReview: false,
        ...(arm.w10Arm ? {w10Arm: arm.w10Arm} : {})};
      mobileExploreInputSchema.parse(input);
      out.push({key: `${arm.name}#${seed}`, arm: arm.name, seed,
        body: {projectId: o.projectId, engine: 'mobile-explore', deviceId: o.device, environment: o.env, packageName: o.packageName, targetId: o.targetId, input}});
    }
  }
  return out;
}

/** The `mobile-scenario` jobs of a scenario bar: every scenario of the directory that lists the lane, `repeats` times. */
export function planScenarioJobs(spec: ScenarioBar, o: Omit<RunOptions, 'device' | 'role' | 'buildJobId' | 'buildSha256' | 'tag'> & {devices: string[]}, root = repo): PlannedJob[] {
  const dir = path.join(root, spec.dir);
  const docs = fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'labels.json').sort().map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    .filter(s => Array.isArray(s.lanes) && s.lanes.includes(o.env));
  const out: PlannedJob[] = [];
  for (const s of docs) {
    const roles: string[] = s.roles.map((r: any) => r.id);
    if (roles.length > o.devices.length) throw Error(`${s.id} needs ${roles.length} devices (roles ${roles.join(', ')}); pass --devices with one per role`);
    for (let k = 1; k <= spec.repeats; k++) {
      out.push({key: `${s.id}#${k}`, arm: s.id, seed: k, body: {projectId: o.projectId, engine: 'mobile-scenario', deviceId: o.devices[0], environment: o.env, packageName: o.packageName, targetId: o.targetId,
        input: {scenario: s, mode: 'same-worker', devices: roles.map((role, i) => ({role, deviceId: o.devices[i]})), clearState: o.env !== 'staging-live'}}});
    }
  }
  return out;
}

export type Row = {key: string; arm: string; seed: number; jobId?: string; status?: string; metrics?: Partial<Record<Metric, number>>; minutes?: number; errorClass?: string};

/** Counts from a finished job (`GET /api/v1/jobs/:id`): never screen text, accounts or tester data. */
export function metricsOf(job: any): {status: string; metrics: Partial<Record<Metric, number>>; minutes?: number; errorClass?: string} {
  const r = job?.result ?? {}, d = r.details ?? {};
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined);
  const minutes = num(d.durationSeconds) !== undefined ? d.durationSeconds / 60 : undefined;
  const findings = num(d.confirmedDefectsCount);
  const metrics: Partial<Record<Metric, number>> = {};
  if (num(d.uniqueRoutes) !== undefined) metrics.routes = d.uniqueRoutes;
  if (num(d.uniqueAbstractStates) !== undefined) metrics.states = d.uniqueAbstractStates;
  if (num(d.actionsPerMinute) !== undefined) metrics.actionsPerMinute = d.actionsPerMinute;
  if (num(d.uniqueApiOpsCount) !== undefined) metrics.apiOps = d.uniqueApiOpsCount;
  if (findings !== undefined && minutes) metrics.candidateDefectsPerHour = findings / (minutes / 60);
  return {status: String(job?.status ?? 'unknown'), metrics, ...(minutes !== undefined ? {minutes} : {}), ...(typeof d.errorClass === 'string' ? {errorClass: d.errorClass} : {})};
}

export type ComparisonResult = Comparison & {n: {candidate: number; baseline: number}; point: number | null; lo: number | null; hi: number | null; meets?: boolean};

/** Score an explore bar: per-arm medians, and each comparison with its 95% bootstrap interval (paired by seed where declared). */
export function scoreExplore(spec: ExploreBar, rows: readonly Row[], tag = 'score') {
  const done = rows.filter(r => r.status === 'passed' || r.status === 'failed');
  const arms = spec.arms(tag).map(a => a.name);
  const medians: Record<string, Partial<Record<Metric, number | null>>> = {};
  const metrics: Metric[] = ['routes', 'states', 'actionsPerMinute', 'apiOps', 'candidateDefectsPerHour'];
  for (const a of arms) medians[a] = Object.fromEntries(metrics.map(m => [m, median(done.filter(r => r.arm === a && r.metrics?.[m] !== undefined).map(r => r.metrics![m]!))]));
  const sample = (arm: string, m: Metric) => done.filter(r => r.arm === arm && r.metrics?.[m] !== undefined).map(r => ({seed: r.seed, value: r.metrics![m]!}));
  const comparisons: ComparisonResult[] = spec.comparisons.map(c => {
    const cand = sample(c.candidate, c.metric), base = sample(c.baseline, c.metric);
    const n = {candidate: cand.length, baseline: base.length};
    if (!cand.length || !base.length) return {...c, n, point: null, lo: null, hi: null};
    const ci = (c.effect === 'ratio' ? ratioOfMediansCI : differenceOfMediansCI)(cand, base, {paired: c.paired ? undefined : false}); // paired by seed when both arms have the same seeds
    return {...c, n, point: ci.point, lo: ci.lo, hi: ci.hi, ...(c.need !== undefined ? {meets: ci.point !== null && ci.point >= c.need} : {})};
  });
  const excluded = rows.filter(r => r.status && r.status !== 'passed' && r.status !== 'failed').map(r => `${r.key}: ${r.status}${r.errorClass ? ` (${r.errorClass})` : ''}`);
  return {bar: spec.bar, slots: {planned: rows.length, measured: done.length, excluded}, medians, comparisons};
}

/** Score a scenario bar: per scenario, how many of its repeats passed. */
export function scoreScenarios(spec: ScenarioBar, rows: readonly Row[]) {
  const by: Record<string, {passed: number; runs: number; statuses: string[]}> = {};
  for (const r of rows) {
    const e = (by[r.arm] ??= {passed: 0, runs: 0, statuses: []});
    e.runs++; if (r.status === 'passed') e.passed++;
    e.statuses.push(r.status ?? 'not-run');
  }
  const all = Object.values(by);
  return {bar: spec.bar, scenarios: by, allPass: all.length > 0 && all.every(e => e.runs >= spec.repeats && e.passed === e.runs)};
}

export function summaryMarkdown(spec: BarSpec, score: any, meta: Record<string, unknown>): string {
  const lines = [`# W10 ${spec.bar} on NepoLive (D-43)`, '', spec.title, '', ...Object.entries(meta).map(([k, v]) => `- ${k}: ${v}`), ''];
  if (spec.kind === 'explore') {
    lines.push(`Slots: ${score.slots.measured} measured of ${score.slots.planned}${score.slots.excluded.length ? `; excluded: ${score.slots.excluded.join('; ')}` : ''}`, '', '| Arm | routes | states | actions/min | API ops | candidate defects/h |', '|---|---|---|---|---|---|');
    for (const [arm, m] of Object.entries<any>(score.medians)) lines.push(`| ${arm} | ${m.routes ?? '–'} | ${m.states ?? '–'} | ${m.actionsPerMinute ?? '–'} | ${m.apiOps ?? '–'} | ${m.candidateDefectsPerHour?.toFixed?.(2) ?? '–'} |`);
    if (score.comparisons.length) {
      lines.push('', '| Comparison | metric | effect | point [95% CI] | n | bar |', '|---|---|---|---|---|---|');
      for (const c of score.comparisons as ComparisonResult[]) lines.push(`| ${c.candidate} vs ${c.baseline} | ${c.metric} | ${c.effect} | ${c.point === null ? '–' : `${c.point.toFixed(2)} [${c.lo!.toFixed(2)}, ${c.hi!.toFixed(2)}]`} | ${c.n.candidate}/${c.n.baseline} | ${c.need === undefined ? 'reported' : c.meets ? `≥ ${c.need}: met` : `≥ ${c.need}: not met`} |`);
    }
  } else {
    lines.push('| Scenario | passed | statuses |', '|---|---|---|');
    for (const [id, e] of Object.entries<any>(score.scenarios)) lines.push(`| ${id} | ${e.passed} of ${e.runs} | ${e.statuses.join(', ')} |`);
    lines.push('', `All pass: ${score.allPass ? 'yes' : 'no'}`);
  }
  return [...lines, '', ...spec.notes.map(n => `- ${n}`), ''].join('\n');
}

const TERMINAL = new Set(['passed', 'failed', 'blocked', 'cancelled', 'interrupted']);
type Client = {createJob(body: Record<string, unknown>): Promise<{id: string}>; getJob(id: string): Promise<any>; projectId?(name: string): Promise<string>};

/** One job at a time on the bar's device(s); resumable from the state file (a row with a job id is re-attached, never started twice). */
export async function runJobs(jobs: PlannedJob[], state: {rows: Row[]}, client: Client, o: {save: () => void; log: (s: string) => void; pollMs: number; sleep: (ms: number) => Promise<void>; timeoutMs: (j: PlannedJob) => number; now: () => number}) {
  for (const j of jobs) {
    let row = state.rows.find(r => r.key === j.key);
    if (!row) { row = {key: j.key, arm: j.arm, seed: j.seed}; state.rows.push(row); }
    if (row.status && TERMINAL.has(row.status)) continue;
    if (!row.jobId) { row.jobId = (await client.createJob(j.body)).id; o.save(); o.log(`queued ${j.key} job ${row.jobId}`); }
    const deadline = o.now() + o.timeoutMs(j);
    for (;;) {
      const job = await client.getJob(row.jobId);
      if (TERMINAL.has(job.status)) { Object.assign(row, metricsOf(job)); o.save(); o.log(`${j.key} ${row.status}`); break; }
      if (o.now() > deadline) { row.status = 'lost'; o.save(); o.log(`${j.key} lost (no terminal status in time)`); break; }
      await o.sleep(o.pollMs);
    }
  }
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, barArg, ...rest] = argv;
  const {values: v} = parseArgs({args: rest, options: {
    device: {type: 'string'}, devices: {type: 'string'}, 'build-job': {type: 'string'}, 'build-sha256': {type: 'string'}, env: {type: 'string', default: 'staging-live'},
    role: {type: 'string', default: 'user1'}, package: {type: 'string', default: 'com.nepolive.nepo_live.dev'}, target: {type: 'string'}, project: {type: 'string', default: 'nepolive'},
    seeds: {type: 'string'}, 'slot-minutes': {type: 'string'}, state: {type: 'string'}, 'dry-run': {type: 'boolean', default: false},
  }, allowPositionals: true});
  const fail = (m: string) => { console.error('w10-nepolive: ' + m); return 2; };
  if (cmd === 'score') {
    const st = JSON.parse(fs.readFileSync(String(barArg), 'utf8'));
    const spec = BARS[st.bar];
    if (!spec) return fail(`unknown bar in state file: ${st.bar}`);
    const score = spec.kind === 'explore' ? scoreExplore(spec, st.rows, st.tag) : scoreScenarios(spec, st.rows);
    console.log(summaryMarkdown(spec, score, {state: barArg}));
    return 0;
  }
  const bar = String(barArg ?? '').toUpperCase();
  if (cmd === 'plan' && NOT_RUNNABLE[bar]) { console.log(`${bar}: not runnable by this script yet. Needs: ${NOT_RUNNABLE[bar]}`); return 0; }
  const spec = BARS[bar];
  if (!spec || (cmd !== 'plan' && cmd !== 'run')) return fail(`usage: plan|run <${Object.keys(BARS).join('|')}> … | score <state file>; plan also names ${Object.keys(NOT_RUNNABLE).join(', ')}`);
  const env = v.env!, packageName = v.package!;
  const why = refusal(spec, {env, packageName, role: spec.kind === 'explore' ? v.role : undefined});
  if (why) { console.error('REFUSED ' + why); return 3; }
  const targetId = v.target ?? (env === 'staging-live' ? 'nepolive-android-stg' : 'nepolive-android');
  const tag = `w10-${spec.bar.toLowerCase()}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  const dry = v['dry-run'] || cmd === 'plan';
  let projectId = '00000000-0000-4000-8000-000000000000';
  const client: Client = dry ? new (await import('../w11/night-client.ts')).SimClient(() => Date.now(), 0) : await (await import('../w11/night-client.ts')).realClient();
  if (!dry) projectId = await client.projectId!(v.project!);
  let jobs: PlannedJob[];
  if (spec.kind === 'explore') {
    if (!v.device || !/^[A-Za-z0-9._:-]{3,80}$/.test(v.device)) return fail('--device <serial> is required (one device per explore bar: same device, build and day)');
    const buildJobId = v['build-job'] ?? (dry ? '00000000-0000-4000-8000-000000000001' : ''), buildSha256 = v['build-sha256'] ?? (dry ? '0'.repeat(64) : '');
    if (!/^[a-f0-9-]{36}$/.test(buildJobId) || !/^[a-f0-9]{64}$/.test(buildSha256)) return fail('--build-job <uuid> and --build-sha256 <64 hex> are required');
    jobs = planExploreJobs(spec, {projectId, env: env as Lane, packageName, targetId, device: v.device, role: v.role!, buildJobId, buildSha256, tag,
      ...(v.seeds ? {seeds: Number(v.seeds)} : {}), ...(v['slot-minutes'] ? {slotMinutes: Number(v['slot-minutes'])} : {})});
  } else {
    const devices = (v.devices ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (!devices.length) return fail('--devices a,b (one per scenario role, in role order) is required');
    jobs = planScenarioJobs(spec, {projectId, env: env as Lane, packageName, targetId, devices});
  }
  console.log(`${spec.bar}: ${spec.title}\nlane ${env}, package ${packageName}, target ${targetId}, ${jobs.length} jobs, one at a time`);
  for (const n of spec.notes) console.log('note: ' + n);
  if (cmd === 'plan') { for (const j of jobs) console.log(`  ${j.key}`); return 0; }
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(repo, '.state/reports/fleet/W10/nepolive', spec.bar, `${dry ? 'dry-' : ''}${runId}`);
  const stateFile = path.resolve(v.state ?? path.join(out, 'state.json'));
  fs.mkdirSync(path.dirname(stateFile), {recursive: true});
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {bar: spec.bar, tag, env, packageName, targetId, rows: [] as Row[]};
  if (state.bar !== spec.bar) return fail(`state file ${stateFile} is for ${state.bar}`);
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + '\n');
  await runJobs(jobs, state, client, {save, log: s => console.log(s), pollMs: dry ? 1 : 15_000, sleep: ms => new Promise(r => setTimeout(r, ms)), now: () => Date.now(),
    timeoutMs: j => ((j.body.input as any)?.maxMinutes ?? 30) * 60_000 + 15 * 60_000});
  const score = spec.kind === 'explore' ? scoreExplore(spec, state.rows, state.tag) : scoreScenarios(spec, state.rows);
  fs.mkdirSync(out, {recursive: true});
  fs.writeFileSync(path.join(out, 'score.json'), JSON.stringify(score, null, 2) + '\n');
  const md = summaryMarkdown(spec, score, {lane: env, package: packageName, target: targetId, dry: dry ? 'yes (no coordinator)' : 'no', state: path.relative(repo, stateFile)});
  fs.writeFileSync(path.join(out, 'summary.md'), md);
  console.log(md);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(e); process.exit(1); });
