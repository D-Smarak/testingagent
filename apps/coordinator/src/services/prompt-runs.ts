import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import {applyFeatureKnowledge, chooseDevices, DEFAULT_IOS_SIMULATOR, planIosExplore, planPrompt, type FeatureBrief, type FeatureCatalogue, promptRunConcurrent, testAccountUsername, validateScenario, type ChosenDevice, type PromptDeviceRow, type PromptEffort, type PromptPlan, type PromptPlatform, type Scenario} from '../../../../packages/contracts/src/index.ts';
import {root} from '../config.ts';
import {audit} from './audit.ts';
import {featureReachCounts, loadFeatureCatalogue} from './feature-knowledge.ts';
import {createJob} from './job-create.ts';

/**
 * D-42 item 2 — a dashboard prompt becomes a real run. The plan is deterministic (`planPrompt`); devices follow D-42
 * item 4 (`chooseDevices`); the build is the newest passed build of the planned package for the environment. Every job
 * goes through the single creation path (`createJob`: policy, data class, allowlist, per-device grant), all or nothing.
 *
 * A two-user run (D-42 item 7) is one linked run: one `mobile-explore` job per account, each told its peer (role and
 * test username) so that messaging and calling reach only the other test account, plus, when a reviewed staging
 * scenario covers a planned area with exactly these accounts, one `mobile-scenario` job that drives both devices at
 * once (real two-device coordination: barriers and cross-device checks). Jobs are linked by `input.promptRun.id` and
 * by the idempotency key `prompt-run:<run id>:<n>`.
 *
 * Side by side (D-42 device slots): when the workers holding the devices have enough device job slots
 * (`TESTINGAGENT_DEVICE_JOB_CONCURRENCY`, reported as `deviceJobConcurrency`) or the devices are on different workers,
 * the explore jobs carry `promptRun.together` and start at the same time (the lease waits until every part's device is
 * free), so a message or a call can be answered live. Otherwise they run one after another, as before.
 *
 * When a run cannot start, the answer names the reason and the fix; nothing is created.
 */

export type PromptRunRequest = {text: string; platformHint?: PromptPlatform; effort?: PromptEffort; dryRun?: boolean};
export type PromptRunJob = {id: string; engine: string; role: string | null; deviceId: string | null; peer?: string | null; scenarioId?: string};
export type PromptBuild = {jobId: string; sha256: string; packageName: string | null; createdAt: string | null};
export type PromptRunResult =
  | {status: 'web'; plan: PromptPlan}
  | {status: 'planned' | 'started'; plan: PromptPlan; runId: string; devices: ChosenDevice[]; build: PromptBuild; jobs: PromptRunJob[]; notes: string[]}
  | {status: 'refused'; plan: PromptPlan; reason: string; fix: string; notes: string[]};

export type PromptRunDeps = {
  /** Reviewed scenario documents for a project and lane (default: `targets/<project>/scenarios-staging|scenarios/*.json`). */
  loadScenarios?: (project: string, environment: string) => unknown[];
  now?: () => number;
  createJob?: typeof createJob;
  /** D-43: the project's product feature catalogue (default: `.state/knowledge/<project>/features.json`, absent = none). */
  loadFeatures?: (project: string) => FeatureCatalogue | undefined;
};

const fail = (plan: PromptPlan, reason: string, fix: string, notes: string[] = []): PromptRunResult => ({status: 'refused', plan, reason, fix, notes});
const SAFE_SLUG = /^[a-z0-9][a-z0-9-]{0,60}$/;

/** Reviewed scenarios from the repository (read-only; a bad file is skipped, never fatal). */
export function repoScenarios(project: string, environment: string): unknown[] {
  if (!SAFE_SLUG.test(project)) return [];
  const dir = path.join(root, 'targets', project, environment === 'staging-live' ? 'scenarios-staging' : 'scenarios');
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter(f => /^[a-z0-9][a-z0-9-]*\.json$/.test(f) && f !== 'labels.json').sort(); } catch { return []; }
  return files.flatMap(f => { try { return [JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))]; } catch { return []; } });
}

/** Reviewed scenarios that fit the plan: a planned area, exactly the planned accounts, the planned lane, valid. */
export function scenariosForPlan(plan: Pick<PromptPlan, 'areas' | 'roles' | 'environment'>, docs: unknown[]): Scenario[] {
  const areas = new Set(plan.areas.map(a => a.id));
  const roles = [...plan.roles].sort().join(',');
  const out: Scenario[] = [];
  for (const doc of docs) {
    const v = validateScenario(doc);
    if (!v.ok) continue;
    const s = v.scenario;
    if (!areas.has(s.feature) || !s.lanes.includes(plan.environment)) continue;
    if (s.roles.some(r => r.platform !== 'android' || r.id !== r.account)) continue;
    if (s.roles.map(r => r.account).sort().join(',') !== roles) continue;
    if (!out.some(o => o.feature === s.feature)) out.push(s);
  }
  return out.slice(0, 2);
}

/** Bodies of the run's jobs (pure; tested). Explore jobs first (they install the build and sign each account in), then scenarios. */
export function promptRunJobBodies(plan: PromptPlan, ctx: {projectId: string; runId: string; devices: ChosenDevice[]; build: PromptBuild; scenarios: Scenario[]; seed: number; together?: boolean;
  /** D-43: the feature brief (target features, inactive-by-design ones) every explore job of the run carries. */
  featureBrief?: FeatureBrief}) {
  const goalsFor = (role: string) => {
    const peer = plan.peerMessaging ? plan.roles.filter(r => r !== role) : [];
    const peerGoal = peer.length ? [`Message and call only the other test account ${peer.map(r => plan.usernames[r] ? '@' + plan.usernames[r] : r).join(', ')}; never anyone else`] : [];
    return [plan.text, ...peerGoal, ...plan.areas.map(a => a.goal)].map(g => g.slice(0, 240)).filter(g => g.length >= 4).slice(0, 12);
  };
  const staging = plan.environmentKind === 'staging';
  // D-42: the scenario's accounts' test usernames (the worker types them for `{{secret:<account>.username}}`), only the
  // staging test-account names the peer gate accepts.
  const scenarioUsernames = (s: Scenario) => {
    const out: Record<string, string> = {};
    for (const account of new Set(s.roles.map(r => r.account))) {
      const name = plan.usernames[account];
      if (name && testAccountUsername(account) === name) out[account] = name;
    }
    return Object.keys(out).length ? {usernames: out} : {};
  };
  const bodies: {body: Record<string, any>; role: string | null; peer: string | null; scenarioId?: string}[] = [];
  plan.roles.forEach((role, i) => {
    const device = ctx.devices[i]!;
    const peerRole = plan.peerMessaging ? plan.roles.find(r => r !== role) ?? null : null;
    const peerName = peerRole ? plan.usernames[peerRole] : undefined;
    bodies.push({role, peer: peerRole, body: {
      projectId: ctx.projectId, engine: 'mobile-explore', environment: plan.environment, targetId: plan.targetId, deviceId: device.id, packageName: ctx.build.packageName ?? plan.packageName,
      maxAttempts: 1, idempotencyKey: `prompt-run:${ctx.runId}:${i}`,
      input: {
        buildJobId: ctx.build.jobId, buildSha256: ctx.build.sha256, explorerProfile: 'w10', strategy: plan.strategy, maxMinutes: plan.maxMinutes, seed: ctx.seed + i,
        ...(staging ? {clearState: false} : {}), authRole: role, persona: 'default', goals: goalsFor(role),
        ...(peerRole && peerName ? {peer: {role: peerRole, username: peerName}} : {}),
        promptRun: {id: ctx.runId, role, roles: plan.roles, areas: plan.areas.map(a => a.id), text: plan.text.slice(0, 500), ...(ctx.together ? {together: true} : {})},
        ...(ctx.featureBrief ? {featureBrief: ctx.featureBrief} : {}),
      },
    }});
  });
  ctx.scenarios.forEach((s, k) => {
    const devices = s.roles.map(r => ({role: r.id, deviceId: ctx.devices[plan.roles.indexOf(r.account)]!.id}));
    bodies.push({role: null, peer: null, scenarioId: s.id, body: {
      projectId: ctx.projectId, engine: 'mobile-scenario', environment: plan.environment, deviceId: devices[0]!.deviceId, packageName: ctx.build.packageName ?? plan.packageName,
      maxAttempts: 1, idempotencyKey: `prompt-run:${ctx.runId}:s${k}`,
      input: {scenario: s, mode: 'same-worker', devices, seed: ctx.seed, ...(staging ? {clearState: false} : {}), ...scenarioUsernames(s)},
    }});
  });
  return bodies;
}

/** Newest passed build of `packageName` for the environment (flutter-build or verified import). */
async function newestBuild(db: pg.Pool | pg.PoolClient, projectId: string, environment: string, packages: string[]): Promise<PromptBuild | undefined> {
  const rows = (await db.query(
    `SELECT j.id,j.created_at,j.result->'details' AS d FROM jobs j JOIN environments e ON e.id=j.environment_id
     WHERE j.project_id=$1 AND e.name=$2 AND j.engine IN ('flutter-build','apk-import') AND j.status='passed' AND j.result->'details'->>'sha256' IS NOT NULL
     ORDER BY j.created_at DESC LIMIT 50`, [projectId, environment])).rows;
  for (const pkg of packages) {
    const r = rows.find((x: any) => x.d?.packageName === pkg);
    if (r) return {jobId: r.id, sha256: r.d.sha256, packageName: pkg, createdAt: r.created_at ? new Date(r.created_at).toISOString() : null};
  }
  return undefined;
}

export async function startPromptRun(db: pg.Pool, project: any, req: PromptRunRequest, actor: string, deps: PromptRunDeps = {}): Promise<PromptRunResult> {
  let plan = planPrompt(req.text, project, {platformHint: req.platformHint, effort: req.effort});
  if (plan.engine === 'web') return {status: 'web', plan};
  // D-43: prompt words -> product features (and their areas); the brief goes into every explore job of the run.
  let featureBrief: FeatureBrief | undefined;
  const catalogue = plan.text ? (deps.loadFeatures ?? loadFeatureCatalogue)(String(project.name ?? '')) : undefined;
  if (catalogue) {
    let reachCounts: Record<string, number> = {};
    try { reachCounts = await featureReachCounts(db, project.id); } catch { /* catalogue order only */ }
    ({plan, brief: featureBrief} = applyFeatureKnowledge(plan, catalogue, project.config?.featureMap, {reachCounts}));
  }
  if (!plan.text) return fail(plan, 'The request is empty.', 'Describe what to test, for example "Test messaging between two users on two emulators".');
  if (plan.platform === 'ios') return startIosPromptRun(db, project, plan, req, actor, deps);
  if (!plan.targetId) return fail(plan, `This project has no Android app target for ${plan.environment}.`, 'Add a Flutter target for this environment to the project manifest.');
  if (!plan.packageName) return fail(plan, 'No allowlisted app package for this target.', 'Add a flavor whose package is on the Android allowlist to the target.');
  if (plan.roles.length < plan.deviceCount)
    return fail(plan, `${plan.environment} has ${plan.roles.length} usable test account(s) but the run needs ${plan.deviceCount} (one per device).`,
      `Add test accounts to the ${plan.environment} environment (OpenBao refs under a test/ path), or ask for fewer users.`);
  if (plan.peerMessaging && plan.environmentKind === 'staging' && plan.roles.some(r => !plan.usernames[r]))
    return fail(plan, 'A two-user staging run needs the test usernames of both accounts to keep messages and calls between them.', 'Use the staging test accounts user1 and user2 (usernames ta_w11_user1 and ta_w11_user2).');

  const notes: string[] = [];
  // Build: the planned flavor first (D-38 prod_phase1 on staging), then the target's other flavors.
  const target = (project.config?.targets ?? []).find((t: any) => t.id === plan.targetId);
  const flavorPkgs = Object.values(target?.flavors ?? {}).map((f: any) => String(f?.packageName ?? '')).filter(Boolean);
  const build = await newestBuild(db, project.id, plan.environment, [plan.packageName, ...flavorPkgs.filter(p => p !== plan.packageName)]);
  if (!build) return fail(plan, `No ready build of ${plan.packageName} for ${plan.environment}.`,
    plan.environmentKind === 'staging'
      ? `Build the ${plan.flavor ?? 'prod_phase1'} app on mac-lab and register it for ${plan.environment} (Upload build with environment ${plan.environment}, or the CLI build import), then start the run again.`
      : 'Build the app (Rebuild app) or upload a build, then start the run again.');
  if (build.packageName !== plan.packageName) notes.push(`No ${plan.packageName} build for ${plan.environment}; using the newest ${build.packageName} build instead`);
  const pkg = build.packageName!;

  // Devices (D-42 item 4).
  const rows = (await db.query(
    `SELECT d.*, w.name AS worker_name, w.capabilities->'deviceJobConcurrency' AS worker_device_slots,
       COALESCE(json_agg(g.package_name) FILTER (WHERE g.package_name IS NOT NULL),'[]') AS grants
     FROM devices d LEFT JOIN workers w ON w.id=d.worker_id LEFT JOIN device_package_grants g ON g.device_id=d.id GROUP BY d.id, w.name, w.capabilities`)).rows as (PromptDeviceRow & {worker_device_slots?: unknown})[];
  const choice = chooseDevices(rows, {count: plan.deviceCount, platform: 'android', packageName: pkg, prefer: plan.devicePreference, host: plan.host, nowMs: (deps.now ?? Date.now)()});
  notes.push(...choice.notes);
  if (!choice.ok) return fail(plan, choice.reason, choice.fix, notes);

  // Two-device coordination: reviewed scenarios for these accounts, when both devices are on one worker.
  let scenarios: Scenario[] = [];
  if (plan.peerMessaging) {
    const docs = (deps.loadScenarios ?? repoScenarios)(String(project.name ?? ''), plan.environment);
    scenarios = scenariosForPlan(plan, docs);
    if (scenarios.length && new Set(choice.devices.map(d => d.worker)).size > 1) {
      notes.push('The devices are on different workers; the scripted two-device check is left out (it drives both devices from one host)');
      scenarios = [];
    }
    if (scenarios.length) notes.push(`Also runs the reviewed two-device check${scenarios.length > 1 ? 's' : ''} ${scenarios.map(s => s.id).join(', ')} after the explorations (both devices at once)`);
    else notes.push('No reviewed two-device scenario covers these areas; the accounts reach each other through the explorations only');
    if (plan.areas.some(a => /call/i.test(a.goal))) notes.push('Calls: the explorer may start a call to the peer; the other account can only answer it when both run side by side, and no scripted check answers it yet');
  }
  // D-42 device slots: side by side when every worker holding the devices has a slot per device.
  const slotsOf = (id: string) => { const n = Number(rows.find(r => r.id === id)?.worker_device_slots); return Number.isInteger(n) ? n : 1; };
  const together = plan.deviceCount > 1 && promptRunConcurrent(choice.devices.map(d => ({worker: d.worker, slots: slotsOf(d.id)})));
  if (plan.deviceCount > 1) notes.push(together
    ? 'Both accounts start at the same time on their own devices (one device job per device on the worker), so messages and calls can be answered live'
    : 'The device jobs run one after another on a worker (it has one device job slot; set TESTINGAGENT_DEVICE_JOB_CONCURRENCY=2 on it to run them side by side); messages sent by the first account are waiting for the second');

  const runId = crypto.randomUUID();
  const seed = Math.floor((deps.now ?? Date.now)() / 1000) % 2_000_000_000;
  const bodies = promptRunJobBodies(plan, {projectId: project.id, runId, devices: choice.devices, build, scenarios, seed, together, featureBrief});
  if (req.dryRun) return {status: 'planned', plan, runId, devices: choice.devices, build, jobs: bodies.map(b => ({id: '', engine: b.body.engine, role: b.role, deviceId: b.body.deviceId, peer: b.peer, ...(b.scenarioId ? {scenarioId: b.scenarioId} : {})})), notes};

  const create = deps.createJob ?? createJob;
  const created: PromptRunJob[] = [];
  const undo = async () => { if (created.length) await db.query("UPDATE jobs SET status='cancelled', updated_at=now() WHERE id = ANY($1::uuid[]) AND status='queued'", [created.map(c => c.id)]); };
  for (const b of bodies) {
    let r: any;
    try { r = await create(db, b.body, actor); } catch (e: any) { r = {denied: {error: String(e?.message ?? e).slice(0, 300), code: e?.code ?? 'create-failed'}}; }
    if (r.denied) {
      await undo();
      const what = b.body.engine === 'mobile-scenario' ? `the two-device check ${b.scenarioId}` : `the ${b.role} job on ${b.body.deviceId}`;
      return fail(plan, `Policy refused ${what}: ${r.denied.error}`, fixForDenial(r.denied.code, b.body.deviceId, pkg), notes);
    }
    created.push({id: r.job.id, engine: b.body.engine, role: b.role, deviceId: b.body.deviceId, peer: b.peer, ...(b.scenarioId ? {scenarioId: b.scenarioId} : {})});
  }
  await audit(db, actor, 'prompt-run.started', project.name, {runId, environment: plan.environment, roles: plan.roles, devices: choice.devices.map(d => d.id), areas: plan.areas.map(a => a.id), jobs: created.map(c => c.id)});
  return {status: 'started', plan, runId, devices: choice.devices, build, jobs: created, notes};
}

/** The device rows the planners read: device, owning worker, and the grants of each device. */
const DEVICE_ROWS = `SELECT d.*, w.name AS worker_name, w.capabilities->'deviceJobConcurrency' AS worker_device_slots,
       COALESCE(json_agg(g.package_name) FILTER (WHERE g.package_name IS NOT NULL),'[]') AS grants
     FROM devices d LEFT JOIN workers w ON w.id=d.worker_id LEFT JOIN device_package_grants g ON g.device_id=d.id GROUP BY d.id, w.name, w.capabilities`;

/**
 * D-42: an iOS prompt becomes one `ios-explore` job: the D-28 build on the project's staging environment, on the granted
 * `ta-iphone` simulator (or another granted `ta-*` simulator) of the Mac (`planIosExplore`). The app build is the one
 * installed on the simulator; the job goes through `createJob` (iOS lane, grant, policy, data class) like every other.
 * Refused, with the fix, when no granted ta-* simulator is connected.
 */
async function startIosPromptRun(db: pg.Pool, project: any, plan: PromptPlan, req: PromptRunRequest, actor: string, deps: PromptRunDeps): Promise<PromptRunResult> {
  const rows = (await db.query(DEVICE_ROWS)).rows as PromptDeviceRow[];
  const ios = planIosExplore({goal: plan.text, effort: req.effort, project: project.config, devices: rows as any[], now: (deps.now ?? Date.now)()});
  if (!ios.ok) return fail(plan, ios.reason,
    `Start ${DEFAULT_IOS_SIMULATOR} on the Mac (the worker keeps it booted) and allow TestingAgent on it for the iOS build (iOS tab or Devices page), then start the run again.`);
  const notes = [`iOS: the app build installed on ${ios.deviceName}; ${ios.job.environment} (D-28: its backend is staging-live); rule walker, app data kept`];
  if (plan.deviceCount > 1) notes.push('iOS runs use one simulator for now; the other users of the request are not started');
  const runId = crypto.randomUUID();
  const devices: ChosenDevice[] = [{id: ios.job.deviceId, kind: 'simulator', worker: (rows.find(r => r.id === ios.job.deviceId) as any)?.worker_name ?? null, label: ios.deviceName}];
  const build: PromptBuild = {jobId: '', sha256: '', packageName: ios.job.packageName, createdAt: null};
  const body = {projectId: project.id, ...ios.job, maxAttempts: 1, idempotencyKey: `prompt-run:${runId}:0`};
  if (req.dryRun) return {status: 'planned', plan, runId, devices, build, jobs: [{id: '', engine: 'ios-explore', role: null, deviceId: ios.job.deviceId, peer: null}], notes};
  let r: any;
  try { r = await (deps.createJob ?? createJob)(db, body, actor); } catch (e: any) { r = {denied: {error: String(e?.message ?? e).slice(0, 300), code: e?.code ?? 'create-failed'}}; }
  if (r.denied) return fail(plan, `Policy refused the iOS job on ${ios.deviceName}: ${r.denied.error}`, fixForDenial(r.denied.code, ios.job.deviceId, ios.job.packageName), notes);
  await audit(db, actor, 'prompt-run.started', project.name, {runId, environment: ios.job.environment, roles: [], devices: [ios.job.deviceId], areas: plan.areas.map(a => a.id), jobs: [r.job.id]});
  return {status: 'started', plan, runId, devices, build, jobs: [{id: r.job.id, engine: 'ios-explore', role: null, deviceId: ios.job.deviceId, peer: null}], notes};
}

/** A plain fix for the common policy denials. */
export function fixForDenial(code: string | undefined, deviceId: string, pkg: string): string {
  switch (code) {
    case 'package-denied': case 'device-grant-missing':
      return `Allow TestingAgent on ${deviceId} for ${pkg} (Devices page), then start the run again.`;
    case 'production-execution-disabled': return 'Production runs stay disabled; pick a test environment (staging-live, qa-clone or local).';
    case 'staging-test-accounts-required': case 'staging-device-scope': case 'scenario-staging-scope':
      return 'Staging device runs need test accounts only and clearState=false; check the staging-live accounts in the project manifest.';
    case 'lane-engine-blocked': return 'This kind of test is not allowed in this environment (CONTRACTS.md §4); pick another environment.';
    default: return 'Read the reason above; if it names a setting or a device, fix that and start the run again. Report it to the contabo agent if it looks like a TestingAgent error.';
  }
}
