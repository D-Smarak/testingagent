import type pg from 'pg';
import {decide, LEGACY_LOCAL_ENVIRONMENT, safetyPolicySchema, scenarioLaneDecision, validateScenario, type Engine, type EnvironmentKind, type PolicyDecision, type SafetyPolicy} from '../../../../packages/contracts/src/index.ts';
import {executionSettings} from '../db/settings.ts';

type Querier = pg.Pool | pg.PoolClient;

export type ResolvedEnvironment = {id: string | null; name: string; kind: EnvironmentKind; safety: SafetyPolicy; config: any};

/** Phase 1 projects run in an implicit local environment with their historical permissions. */
export async function resolveEnvironment(q: Querier, project: {id: string; config: any; schema_version?: number}, requested?: string): Promise<ResolvedEnvironment> {
  if ((project.schema_version ?? 1) < 2 && project.config?.schemaVersion !== 2) {
    if (requested) throw Object.assign(Error('Phase 1 projects have no named environments'), {statusCode: 400});
    return {id: null, name: 'legacy-local', kind: 'local', safety: LEGACY_LOCAL_ENVIRONMENT.safety, config: null};
  }
  const rows = (await q.query('SELECT * FROM environments WHERE project_id=$1 ORDER BY name', [project.id])).rows;
  const row = requested ? rows.find(r => r.name === requested) : rows.length === 1 ? rows[0] : undefined;
  if (!row) throw Object.assign(Error(requested ? `Unknown environment ${requested}` : 'Environment is required for this project'), {statusCode: 400});
  return {id: row.id, name: row.name, kind: row.kind, safety: safetyPolicySchema.parse(row.config.safety ?? {}), config: row.config};
}

export async function decideJob(q: Querier, env: ResolvedEnvironment, engine: Engine, project: any, input: Record<string, unknown>): Promise<PolicyDecision> {
  // mobile-explore defaults clearState to true when omitted (mobileExploreInputSchema); reflect that here so
  // coordinator admission stays fail-closed on environments with allowClearState=false.
  const clearState = engine === 'mobile-explore' ? input.clearState !== false : input.clearState === true;
  const decision = decide(
    env.kind,
    env.safety,
    {
      engine,
      repairPolicy: engine === 'repair' ? project.config?.repairPolicy : undefined,
      clearState,
      mutatingHttp: input.mutatingHttp === true,
    },
    await executionSettings(q),
  );
  if (!decision.allowed) return decision;
  // W10 X5: multi-device scenarios (accounts messaging each other) run on synthetic lanes only, at creation and lease.
  if (engine === 'mobile-scenario') {
    const v = validateScenario((input as any)?.scenario);
    if (!v.ok) return {allowed: false, code: 'scenario-invalid', reason: `Invalid scenario: ${v.errors.slice(0, 3).map(e => `${e.path}: ${e.message}`).join('; ')}`};
    const lane = scenarioLaneDecision(v.scenario, env);
    if (!lane.allowed) return {allowed: false, code: lane.code, reason: lane.reason};
  }
  return decision;
}
