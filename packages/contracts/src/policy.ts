import {ENGINE_POLICY, type Engine} from './engines.ts';
import {PRODUCTION_CEILING, type EnvironmentKind, type SafetyPolicy} from './environment.ts';

export type PolicyRequest = {
  engine: Engine;
  repairPolicy?: 'report' | 'branch' | 'integrate';
  clearState?: boolean;
  mutatingHttp?: boolean;
};
export type ExecutionSettings = {productionEnabled: boolean};
export type PolicyDecision = {allowed: true} | {allowed: false; code: string; reason: string};

/** The effective policy never exceeds the production ceiling, whatever was stored. */
export function effectivePolicy(kind: EnvironmentKind, declared: SafetyPolicy): SafetyPolicy {
  if (kind !== 'production') return declared;
  return {
    ...declared,
    allowMutatingHttp: false,
    allowFuzz: false,
    allowRace: false,
    allowLoad: false,
    allowFaultInjection: false,
    allowClearState: false,
    allowedRepairPolicies: declared.allowedRepairPolicies.filter(p => (PRODUCTION_CEILING.allowedRepairPolicies as readonly string[]).includes(p)),
    maxRequestsPerMinute: Math.min(declared.maxRequestsPerMinute, PRODUCTION_CEILING.maxRequestsPerMinute),
    requireCanaryAccounts: true,
  };
}

const deny = (code: string, reason: string): PolicyDecision => ({allowed: false, code, reason});

/** Single decision function used by the coordinator (job creation and lease) and the worker (engine entry). */
export function decide(kind: EnvironmentKind, declared: SafetyPolicy, request: PolicyRequest, execution: ExecutionSettings): PolicyDecision {
  if (kind === 'production' && !execution.productionEnabled)
    return deny('production-execution-disabled', 'Production execution is disabled in Phase A');
  const policy = effectivePolicy(kind, declared);
  const cls = ENGINE_POLICY[request.engine];
  if (!cls) return deny('unknown-engine', 'Unknown engine');
  if (request.engine === 'investigate' && (kind !== 'local' || request.mutatingHttp || request.clearState))
    return deny('investigation-scope', 'Investigations require a local environment and read-only probes');
  if (request.engine === 'ws-scenario' && (kind !== 'local' || !policy.allowMutatingHttp))
    return deny('websocket-scenario-scope', 'WebSocket scenarios require an approved mutating local environment');
  if (request.engine === 'android-profile' && (kind !== 'local' || request.clearState))
    return deny('android-profile-scope', 'Android profiling requires a local granted device');
  if (cls === 'destructive') {
    const flag = {'api-fuzz': policy.allowFuzz, 'api-race': policy.allowRace, load: policy.allowLoad, 'fault-injection': policy.allowFaultInjection}[request.engine as string];
    if (!flag) return deny('destructive-engine-blocked', `Engine ${request.engine} is not permitted in a ${kind} environment`);
  }
  if (cls === 'mutating' && kind === 'production')
    return deny('mutating-engine-blocked', `Engine ${request.engine} may mutate data and is not permitted in production`);
  if (request.mutatingHttp && !policy.allowMutatingHttp) return deny('mutating-http-blocked', 'Mutating HTTP is not permitted in this environment');
  if (request.clearState && !policy.allowClearState) return deny('clear-state-blocked', 'clearState is not permitted in this environment');
  if (request.repairPolicy && !policy.allowedRepairPolicies.includes(request.repairPolicy))
    return deny('repair-policy-blocked', `Repair policy ${request.repairPolicy} is not permitted in a ${kind} environment`);
  return {allowed: true};
}

/**
 * C1 `developer` tokens (OD-10 unanswered, safe default): `decide()` must allow the job AND the engine must be
 * observe-class in `ENGINE_POLICY`, without mutating HTTP, clearState or a repair policy. Mutating, destructive,
 * device, source and model engines are refused for a developer in every environment.
 */
export function decideObserveOnly(kind: EnvironmentKind, declared: SafetyPolicy, request: PolicyRequest, execution: ExecutionSettings): PolicyDecision {
  const decision = decide(kind, declared, request, execution);
  if (!decision.allowed) return decision;
  const cls = ENGINE_POLICY[request.engine];
  if (cls !== 'observe' || request.mutatingHttp || request.clearState || request.repairPolicy)
    return deny('developer-observe-only', `A developer token may start only observe-class checks; ${request.engine} is ${cls}${request.mutatingHttp ? ' with mutating HTTP' : ''}${request.clearState ? ' with clearState' : ''}`);
  return decision;
}
