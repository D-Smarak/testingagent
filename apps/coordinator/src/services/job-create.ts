import crypto from 'node:crypto';
import type pg from 'pg';
import {applyTestType, ENGINE_POLICY, fixtureLeases, iosExploreInputSchema, isIOSDeviceEngine, knowledgePromptBlock, investigationInputSchema, investigationPlan, jobSchema, laneOf, planScenarioJob, targetMismatch, websocketScenarioInputSchema} from '../../../../packages/contracts/src/index.ts';
import {audit} from './audit.ts';
import {assertDevicePackage, assertIOSDeviceBundle, isDeviceEngine, jobPackage} from './devices.ts';
import {defaultFeatureBrief} from './feature-knowledge.ts';
import {declaredLeasesSchema} from './leases.ts';
import {decideJob, jobDataClass, resolveEnvironment} from './policy.ts';

/** C1: the developer token that starts a job (recorded in the policy snapshot; restricts it to observe-class). */
export type DeveloperActor = {tokenId: string; name: string};
import {bindSecrets, resolveSecretInput} from './session-secrets.ts';

/**
 * The single job-creation path (admin API, CI runs and the scheduler): schema, environment policy, device package
 * and grant checks, a policy snapshot and the worker lane. A denial is audited and returned, never thrown past it.
 */
export async function createJob(db: pg.Pool | pg.PoolClient, body: unknown, actor: string, extra: {scheduleRunId?: string; parentJobId?: string; developer?: DeveloperActor} = {}) {
  const job = jobSchema.parse(applyTestType(body));
  if (job.engine === 'log-correlate')
    return {denied: {error: 'Log correlation is queued automatically for a completed device job', code: 'internal-engine'}};
  const project = (await db.query('SELECT * FROM projects WHERE id=$1', [job.projectId])).rows[0];
  if (!project) throw Object.assign(Error('Unknown project'), {statusCode: 400});
  const env = await resolveEnvironment(db, project, job.environment);
  // D-42: `ios-explore` input is strict (no secrets, no clearState, rule walker only); the bundle id and the device go
  // into the input so `decideJob` checks the iOS lane (bundle scope, staging origin, test account) here and at lease.
  if (isIOSDeviceEngine(job.engine)) {
    const parsed = iosExploreInputSchema.safeParse(job.input);
    if (!parsed.success) throw Object.assign(Error('Invalid ios-explore input: ' + (parsed.error.issues[0]?.path.join('.') || '') + ' ' + parsed.error.issues[0]?.message), {statusCode: 400});
    job.input = {...parsed.data, bundleId: job.packageName ?? null, deviceId: job.deviceId ?? null};
  }
  // Data class (CONTRACTS.md §6): from the environment and the evidence the job references, never from the job's claim.
  const dataClass = await jobDataClass(db, env, project.id, job.input as Record<string, unknown>, extra.parentJobId);
  const developer = extra.developer;
  const decision = await decideJob(db, env, job.engine, project, job.input, dataClass, {observeOnly: Boolean(developer)});
  if (!decision.allowed) {
    await audit(db, actor, 'policy.denied', project.name, {engine: job.engine, environment: env.name, kind: env.kind, dataClass, code: decision.code});
    return {denied: {error: decision.reason, code: decision.code}};
  }
  const mismatch = targetMismatch(job.engine, (project.config?.targets ?? []).find((t: any) => t.id === job.targetId));
  if (mismatch) return {denied: {error: mismatch, code: 'target-kind-mismatch'}};
  // C1: a developer token never attaches (or re-attaches) session/project secrets.
  if (developer && ((job.input as any)?.secrets !== undefined || (job.input as any)?.sessionSecrets !== undefined)) {
    await audit(db, actor, 'policy.denied', project.name, {engine: job.engine, environment: env.name, kind: env.kind, code: 'developer-secrets-denied'});
    return {denied: {error: 'A developer token may not attach secrets to a job', code: 'developer-secrets-denied'}};
  }
  if (job.engine === 'investigate') {
    const input = investigationInputSchema.parse(job.input);
    if (job.deviceId || job.targetId || !investigationPlan(project.config?.investigations ?? [], input))
      throw Object.assign(Error('Select an unambiguous reviewed investigation recipe without a device or target override'), {statusCode: 400});
    job.input = input;
  }
  if (job.engine === 'ws-scenario') {
    const {scenario} = websocketScenarioInputSchema.parse(job.input);
    const targets = (project.config?.targets ?? []).filter((t: any) => t.kind === 'api' && t.environment === env.name &&
      (!job.targetId || t.id === job.targetId) && t.websocketScenarios?.some((s: any) => s.id === scenario));
    if (job.deviceId || targets.length !== 1)
      throw Object.assign(Error('Select one reviewed WebSocket scenario in this local environment'), {statusCode: 400});
    job.targetId = targets[0].id;
    job.maxAttempts = 1;
  }
  // W10 X5.2: a multi-device scenario binds every role once; its accounts become exclusive account leases, taken with
  // its devices in one sorted all-or-nothing acquisition at lease time.
  let scenarioDevices: string[] = [];
  if (job.engine === 'mobile-scenario') {
    const plan = planScenarioJob(job.input, job.deviceId, env.name);
    scenarioDevices = plan.deviceIds.filter(id => id !== job.deviceId);
    const declared = declaredLeasesSchema.parse([...(plan.input.resourceLeases ?? []).filter(l => !plan.accountLeases.some(a => a.name === l.name)), ...plan.accountLeases]);
    job.input = {...(job.input as any), resourceLeases: declared};
  }
  let packageName: string | undefined;
  if (isIOSDeviceEngine(job.engine)) {
    try {
      packageName = await assertIOSDeviceBundle(db, job.engine, job.deviceId, job.packageName);
    } catch (e: any) {
      await audit(db, actor, 'policy.denied', project.name, {engine: job.engine, deviceId: job.deviceId, packageName: job.packageName, code: e.code || 'package-denied'});
      throw e;
    }
  } else if (isDeviceEngine(job.engine)) {
    try {
      packageName = await assertDevicePackage(db, job.deviceId, jobPackage(job.engine, job.packageName, project.config));
      for (const id of scenarioDevices) await assertDevicePackage(db, id, packageName);
      // Physical Android devices have full parity for android-profile; only reject non-ta-* emulators.
      if (job.engine === 'android-profile' && (await db.query(
        "SELECT id FROM devices WHERE id=$1 AND kind='emulator' AND COALESCE(avd_name, '') NOT LIKE 'ta-%'", [job.deviceId])).rowCount)
        throw Object.assign(Error('Android profiling on emulators requires a TestingAgent-owned ta-* AVD'), {statusCode: 403});
    } catch (e: any) {
      await audit(db, actor, 'policy.denied', project.name, {engine: job.engine, deviceId: job.deviceId, packageName: job.packageName ?? project.config?.packageName, code: e.code || 'package-denied'});
      throw e;
    }
  }
  // Per-session/project secrets: ids in, names-only refs out (values stay in OpenBao and resolve on the worker).
  const attached = await resolveSecretInput(db, project, job.engine, job.input);
  job.input = attached.input;
  // Owner-authored knowledge items (Knowledge page) reach the explorers through the job input, scoped by platform and
  // environment. Composed here so every creation path (dashboard, CLI, scheduler) gets the same block.
  const surface = job.engine === 'mobile-explore' ? 'android' : job.engine === 'web' && (job.input as any)?.mode === 'explore' ? 'web' : undefined;
  if (surface && (job.input as any)?.teamKnowledge === undefined) {
    const items = (await db.query(
      `SELECT category,term,definition,examples FROM knowledge_items WHERE project_id=$1 AND enabled AND platform_scope IN ('any',$2) AND environment_scope IN ('any',$3)
       ORDER BY array_position(ARRAY['known-behavior','rule','terminology','navigation','test-data'], category), term LIMIT 40`, [project.id, surface, env.name])).rows;
    const block = knowledgePromptBlock(items);
    if (block) job.input = {...(job.input as any), teamKnowledge: block};
  }
  // D-43: a mobile exploration without a feature brief (scheduled runs, W10 arms) gets the default one when the host has
  // the project's product feature catalogue: every mobile area, the features earlier runs reached least first.
  if (job.engine === 'mobile-explore' && job.input && typeof job.input === 'object' && (job.input as any).featureBrief === undefined) {
    const brief = await defaultFeatureBrief(db, project);
    if (brief) job.input = {...(job.input as any), featureBrief: brief};
  }
  // A saved state is never restored under a running job: exclusive for the job that restores, shared for the others.
  if (env.config?.fixtures?.restore?.beforeTestTypes) {
    const all = (await db.query('SELECT name,kind,config FROM environments WHERE project_id=$1 ORDER BY name', [project.id])).rows;
    const leases = fixtureLeases(project.name, job.engine, job.testType, env, all);
    const others = declaredLeasesSchema.parse((job.input as any)?.resourceLeases ?? []).filter(l => !leases.some(f => f.name === l.name && (f.mode === 'exclusive' || l.mode === 'shared')));
    if (leases.length) job.input = {...(job.input as any), resourceLeases: declaredLeasesSchema.parse([...others, ...leases])};
  }
  const snapshot = {environment: env.name, kind: env.kind, dataClass, engineClass: ENGINE_POLICY[job.engine], packageName, decidedAt: new Date().toISOString(), actor,
    ...(developer ? {observeOnly: true, startedBy: {role: 'developer', tokenId: developer.tokenId, name: developer.name}} : {})};
  const id = crypto.randomUUID();
  const inserted = await db.query(
    `INSERT INTO jobs(id,project_id,engine,input,device_id,max_attempts,environment_id,target_id,scenario_id,idempotency_key,policy_snapshot,lane,schedule_run_id,parent_job_id,data_class,test_type)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (project_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`,
    [id, job.projectId, job.engine, job.input, job.deviceId || null, job.maxAttempts, env.id, job.targetId ?? null, job.scenarioId ?? null, job.idempotencyKey ?? null, snapshot, laneOf(job.engine), extra.scheduleRunId ?? null, extra.parentJobId ?? null, dataClass, job.testType ?? null],
  );
  if (inserted.rowCount) {
    if (!(await bindSecrets(db, id, attached.bind))) {
      await db.query('DELETE FROM jobs WHERE id=$1', [id]);
      throw Object.assign(Error('A session secret was claimed by another session; create it again'), {statusCode: 409});
    }
    if (attached.refs.length) await audit(db, actor, 'session-secret.attached', id, {names: attached.refs.map(r => r.name)});
    return {job: inserted.rows[0]};
  }
  return {job: {...(await db.query('SELECT * FROM jobs WHERE project_id=$1 AND idempotency_key=$2', [job.projectId, job.idempotencyKey])).rows[0], deduplicated: true}};
}
