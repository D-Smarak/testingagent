import type pg from 'pg';
import {dataClassOf, decide, iosExploreAuthRole, iosExploreLaneDecision, isIOSDeviceEngine, testAccountsOnly, decideObserveOnly, LEGACY_LOCAL_ENVIRONMENT, matchHostRule, maxDataClass, safetyPolicySchema, scenarioLaneDecision, validateScenario, type DataClass, type Engine, type EnvironmentKind, type PolicyDecision, type SafetyPolicy} from '../../../../packages/contracts/src/index.ts';
import {executionSettings, protectedHosts} from '../db/settings.ts';

type Querier = pg.Pool | pg.PoolClient;

export type ResolvedEnvironment = {id: string | null; name: string; kind: EnvironmentKind; safety: SafetyPolicy; config: any; dataClass: DataClass};

/** Phase 1 projects run in an implicit local environment with their historical permissions. */
export async function resolveEnvironment(q: Querier, project: {id: string; config: any; schema_version?: number}, requested?: string): Promise<ResolvedEnvironment> {
  if ((project.schema_version ?? 1) < 2 && project.config?.schemaVersion !== 2) {
    if (requested) throw Object.assign(Error('Phase 1 projects have no named environments'), {statusCode: 400});
    return {id: null, name: 'legacy-local', kind: 'local', safety: LEGACY_LOCAL_ENVIRONMENT.safety, config: null, dataClass: 0};
  }
  const rows = (await q.query('SELECT * FROM environments WHERE project_id=$1 ORDER BY name', [project.id])).rows;
  const row = requested ? rows.find(r => r.name === requested) : rows.length === 1 ? rows[0] : undefined;
  if (!row) throw Object.assign(Error(requested ? `Unknown environment ${requested}` : 'Environment is required for this project'), {statusCode: 400});
  return {id: row.id, name: row.name, kind: row.kind, safety: safetyPolicySchema.parse(row.config.safety ?? {}), config: row.config, dataClass: dataClassOf(row.kind, row.config?.dataClass)};
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ids = (...values: unknown[]) => [...new Set(values.flat(3).filter((v): v is string => typeof v === 'string' && UUID.test(v)))].slice(0, 50);

/**
 * The data class of the evidence a job is built from (CONTRACTS.md §6 inheritance): the referenced jobs and the
 * jobs behind the referenced incidents. A referenced job in a Class 1 environment is Class 1 even if its own row
 * predates the column. Returns 0 when nothing is referenced.
 */
export async function evidenceDataClass(q: Querier, projectId: string, refs: {jobIds?: unknown[]; incidentIds?: unknown[]}): Promise<DataClass> {
  const jobIds = ids(refs.jobIds ?? []);
  const incidentIds = ids(refs.incidentIds ?? []);
  if (!jobIds.length && !incidentIds.length) return 0;
  const rows = (await q.query(
    `SELECT j.data_class, e.kind, e.config->'dataClass' AS declared FROM jobs j LEFT JOIN environments e ON e.id=j.environment_id
     WHERE j.project_id=$1 AND (j.id=ANY($2::uuid[]) OR j.id IN (
       SELECT unnest(ARRAY[i.job_id, i.last_job_id]) FROM incidents i WHERE i.project_id=$1 AND i.id=ANY($3::uuid[])))`,
    [projectId, jobIds, incidentIds],
  )).rows;
  return maxDataClass(...rows.flatMap(r => [r.data_class, r.kind ? dataClassOf(r.kind, r.declared) : 0]));
}

/** Evidence references in a job input (incident ids for diagnose/repair, source job ids for review engines). */
export function inputEvidenceRefs(input: Record<string, unknown> | undefined, parentJobId?: string | null) {
  const i = input ?? {};
  return {jobIds: [i.sourceJobId, i.sourceJobIds, parentJobId], incidentIds: [i.incidentId, i.incidentIds]} as {jobIds: unknown[]; incidentIds: unknown[]};
}

/** The job's data class at creation: the environment's class, raised by any Class 1 evidence it references. */
export async function jobDataClass(q: Querier, env: ResolvedEnvironment, projectId: string, input: Record<string, unknown> | undefined, parentJobId?: string | null): Promise<DataClass> {
  if (env.dataClass === 1) return 1;
  return maxDataClass(env.dataClass, await evidenceDataClass(q, projectId, inputEvidenceRefs(input, parentJobId)));
}

/** The first protected host a project's manifest points at: environment origins, web allowlists, or a Phase 1 base URL. */
export function protectedHostHit(config: any, hosts: string[]): {origin: string; rule: string} | undefined {
  const origins = [config?.baseUrl, ...(config?.environments ?? []).flatMap((e: any) => [e.origin, e.fixtures?.mailbox?.mailpit]),
    ...(config?.targets ?? []).flatMap((t: any) => [...(t.firstPartyOrigins ?? []), ...(t.explorer?.allowedThirdPartyOrigins ?? []), ...(t.pages?.firstPartyOrigins ?? []), ...(t.health ?? [])])];
  for (const origin of origins) {
    const rule = typeof origin === 'string' && URL.canParse(origin) ? matchHostRule(origin, hosts) : undefined;
    if (rule) return {origin: new URL(origin).origin, rule};
  }
  return undefined;
}

export async function decideJob(q: Querier, env: ResolvedEnvironment, engine: Engine, project: any, input: Record<string, unknown>, dataClass?: DataClass, opts: {observeOnly?: boolean} = {}): Promise<PolicyDecision> {
  // Checked at creation and again at lease, against the stored environment and the project's current manifest.
  const hit = protectedHostHit({...project.config, environments: [...(project.config?.environments ?? []), ...(env.config ? [env.config] : [])]}, await protectedHosts(q));
  if (hit) return {allowed: false, code: 'protected-host', reason: `${hit.origin} is protected on this install (${hit.rule}); no job may target it`};
  // mobile-explore defaults clearState to true when omitted (mobileExploreInputSchema); reflect that here so
  // coordinator admission stays fail-closed on environments with allowClearState=false.
  const clearState = engine === 'mobile-explore' ? input.clearState !== false : input.clearState === true;
  // C1: developer-started jobs (and their lease-time re-check) additionally require an observe-class engine.
  const decision = (opts.observeOnly ? decideObserveOnly : decide)(
    env.kind,
    env.safety,
    {
      engine,
      repairPolicy: engine === 'repair' ? project.config?.repairPolicy : undefined,
      clearState,
      mutatingHttp: input.mutatingHttp === true,
      dataClass: maxDataClass(env.dataClass, dataClass),
      testAccountsOnly: testAccountsOnly(env.config?.accounts),
    },
    await executionSettings(q),
  );
  if (!decision.allowed) return decision;
  // D-42: the iOS explorer's lane (bundle scope incl. D-28, simulator device, staging origin and test account), at
  // creation and at lease. The bundle and device were written into the input by job creation.
  if (isIOSDeviceEngine(engine)) {
    const lane = iosExploreLaneDecision({environmentKind: env.kind, origin: env.config?.origin, accounts: env.config?.accounts,
      authRole: iosExploreAuthRole(project.config, env.name, input as {authRole?: string}), bundleId: input.bundleId, deviceId: input.deviceId});
    if (!lane.allowed) return {allowed: false, code: lane.code, reason: lane.reason};
  }
  // W10 X5: multi-device scenarios (accounts messaging each other) run on synthetic lanes only, at creation and lease.
  if (engine === 'mobile-scenario') {
    const v = validateScenario((input as any)?.scenario);
    if (!v.ok) return {allowed: false, code: 'scenario-invalid', reason: `Invalid scenario: ${v.errors.slice(0, 3).map(e => `${e.path}: ${e.message}`).join('; ')}`};
    const lane = scenarioLaneDecision(v.scenario, env, {testAccountsOnly: testAccountsOnly(env.config?.accounts), clearState: (input as any)?.clearState === true});
    if (!lane.allowed) return {allowed: false, code: lane.code, reason: lane.reason};
  }
  return decision;
}
