import {ENGINE_POLICY, type Engine, type EnginePolicyClass} from './engines.ts';
import {PRODUCTION_CEILING, dataClassOf, isLoopbackKind, maxDataClass, type DataClass, type EnvironmentKind, type SafetyPolicy} from './environment.ts';

export type PolicyRequest = {
  engine: Engine;
  repairPolicy?: 'report' | 'branch' | 'integrate';
  clearState?: boolean;
  mutatingHttp?: boolean;
  /**
   * The job's data class as the coordinator derived it (environment kind plus inherited evidence, CONTRACTS.md §6).
   * Never the job's own claim. Omitted: the environment kind's class.
   */
  dataClass?: DataClass;
  /**
   * D-36: every account the job signs in with is a canary/test account ref (`testAccountsOnly(environment.config.accounts)`).
   * Derived by the coordinator and re-derived by the worker, never the job's claim. Omitted: false (fail closed).
   * Required for every device and mutating engine on a `staging` lane.
   */
  testAccountsOnly?: boolean;
};
export type ExecutionSettings = {productionEnabled: boolean};
export type PolicyDecision = {allowed: true} | {allowed: false; code: string; reason: string};

/**
 * The `staging-live` ceiling (CONTRACTS.md §4 plus the W11 amendment, D-36): canary/test accounts only, ≤ 120 req/min per
 * device, ≤ 600 req/min for the whole fleet (`STAGING_FLEET_MAX_REQUESTS_PER_MINUTE`, enforced by the coordinator's
 * staging health gate). Fuzz, race, load, fault injection and clearState stay off; mutating HTTP follows the
 * environment's own flag (a declared `false` stays `false`).
 */
export const STAGING_CEILING = {
  maxRequestsPerMinute: 120,
  requireCanaryAccounts: true,
  allowedRepairPolicies: ['report'] as const,
};

export const STAGING_FLEET_MAX_REQUESTS_PER_MINUTE = 600;

/** Canary/test account refs (OD-16): an OpenBao ref under `targets/` with a `canary` or `test` path segment. */
const TEST_ACCOUNT_REF = /^bao:testingagent\/targets\/(?:[a-z0-9_-]+\/)*(?:canary|test)(?:[/_-][a-z0-9_/-]*)?$/;
export const isTestAccountRef = (ref: unknown): boolean => typeof ref === 'string' && TEST_ACCOUNT_REF.test(ref);
/** True only when the environment declares at least one account and every one is a canary/test ref. */
export function testAccountsOnly(accounts: unknown): boolean {
  const refs = accounts && typeof accounts === 'object' ? Object.values(accounts as Record<string, unknown>) : [];
  return refs.length > 0 && refs.every(isTestAccountRef);
}

/** The effective policy never exceeds the production (or staging) ceiling, whatever was stored. */
export function effectivePolicy(kind: EnvironmentKind, declared: SafetyPolicy): SafetyPolicy {
  if (kind !== 'production' && kind !== 'staging') return declared;
  const ceiling = kind === 'production' ? PRODUCTION_CEILING : STAGING_CEILING;
  return {
    ...declared,
    allowMutatingHttp: kind === 'staging' ? declared.allowMutatingHttp : false,
    allowFuzz: false,
    allowRace: false,
    allowLoad: false,
    allowFaultInjection: false,
    allowClearState: false,
    allowedRepairPolicies: declared.allowedRepairPolicies.filter(p => (ceiling.allowedRepairPolicies as readonly string[]).includes(p)),
    maxRequestsPerMinute: Math.min(declared.maxRequestsPerMinute, ceiling.maxRequestsPerMinute),
    requireCanaryAccounts: true,
  };
}

/**
 * The engine × lane matrix of docs/fleet/CONTRACTS.md §4, as data. A cell is:
 *  'allow'  – permitted (still subject to the per-environment safety flags below),
 *  'flags'  – permitted only when the environment's own safety flag for that engine is on,
 *  'deny'   – refused whatever the flags say,
 *  string[] – only these engines of the class are permitted.
 * The `staging` column is fixed by contract; per-environment flags may make any cell stricter, never looser.
 * `production` is not a matrix column: it keeps the production ceiling and stays disabled (`productionEnabled=false`).
 */
type LaneCell = 'allow' | 'flags' | 'deny' | readonly Engine[];
export const LANE_MATRIX: Readonly<Record<'local' | 'qa' | 'staging', Readonly<Record<EnginePolicyClass, LaneCell>>>> = {
  local: {observe: 'allow', mutating: 'allow', destructive: 'flags', device: 'allow', source: 'allow', model: 'allow'},
  qa: {observe: 'allow', mutating: 'allow', destructive: 'flags', device: 'allow', source: ['flutter-build'], model: 'allow'},
  staging: {
    observe: 'allow',
    // W11 amendment (D-36): test accounts only (checked in decide()).
    mutating: ['api-authz', 'api-coverage', 'api-oracles', 'ws-scenario', 'session-web', 'repro-gate'],
    destructive: 'deny',
    // D-28 + D-36: the iOS explorer runs against staging-live with the D-28 build (bundle, site and device rules in
    // `iosExploreLaneDecision`, ios-explore.ts), test accounts only and clearState=false like every staging device engine.
    device: ['mobile-explore', 'mobile-flow', 'mobile-scenario', 'session-mobile', 'repro-gate-mobile', 'install', 'ios-explore'],
    source: ['flutter-build'], model: ['diagnose'],
  },
};
/** A Class 1 job may run only these model engines (CONTRACTS.md §4 model row: "`diagnose` only, as a Class 1 job"). */
export const CLASS1_MODEL_ENGINES: readonly Engine[] = ['diagnose'];

const deny = (code: string, reason: string): PolicyDecision => ({allowed: false, code, reason});

/** Single decision function used by the coordinator (job creation and lease) and the worker (engine entry). */
export function decide(kind: EnvironmentKind, declared: SafetyPolicy, request: PolicyRequest, execution: ExecutionSettings): PolicyDecision {
  if (kind === 'production' && !execution.productionEnabled)
    return deny('production-execution-disabled', 'Production execution is disabled in Phase A');
  const policy = effectivePolicy(kind, declared);
  const cls = ENGINE_POLICY[request.engine];
  if (!cls) return deny('unknown-engine', 'Unknown engine');
  const synthetic = isLoopbackKind(kind);
  if (request.engine === 'investigate' && (!synthetic || request.mutatingHttp || request.clearState))
    return deny('investigation-scope', 'Investigations require a local environment and read-only probes');
  if (request.engine === 'ws-scenario' && ((!synthetic && kind !== 'staging') || !policy.allowMutatingHttp))
    return deny('websocket-scenario-scope', 'WebSocket scenarios require an approved mutating local environment');
  if (request.engine === 'android-profile' && (!synthetic || request.clearState))
    return deny('android-profile-scope', 'Android profiling requires a local granted device');
  const cell = kind === 'production' ? undefined : LANE_MATRIX[kind]?.[cls];
  if (kind !== 'production' && cell === undefined) return deny('lane-unknown', `Environment kind ${kind} has no lane policy`);
  if (cell === 'deny') return deny('lane-engine-blocked', `Engine class ${cls} (${request.engine}) is not permitted in a ${kind} environment`);
  if (Array.isArray(cell) && !cell.includes(request.engine))
    return deny('lane-engine-blocked', `Only ${cell.join(', ')} of the ${cls} engines may run in a ${kind} environment`);
  if (cls === 'model' && maxDataClass(request.dataClass, dataClassOf(kind)) === 1 && !CLASS1_MODEL_ENGINES.includes(request.engine))
    return deny('class1-model-engine', `A Class 1 (live data) job may run only ${CLASS1_MODEL_ENGINES.join(', ')} among the model engines`);
  // staging-live (D-36): device and mutating engines sign in with canary/test accounts only, and device engines keep
  // the app state (the staging ceiling also forces allowClearState=false).
  if (kind === 'staging' && (cls === 'device' || cls === 'mutating')) {
    if (!request.testAccountsOnly)
      return deny('staging-test-accounts-required', `Engine ${request.engine} runs on staging only with canary/test accounts`);
    if (cls === 'device' && request.clearState)
      return deny('staging-device-scope', 'A staging device job must set clearState=false and use canary accounts');
  }
  if (cls === 'destructive') {
    const flag = {'api-fuzz': policy.allowFuzz, 'api-race': policy.allowRace, 'api-scenario': policy.allowMutatingHttp, 'api-security': policy.allowMutatingHttp && policy.allowFuzz, load: policy.allowLoad, 'fault-injection': policy.allowFaultInjection, operations: policy.allowFaultInjection}[request.engine as string];
    if (!flag) return deny('destructive-engine-blocked', `Engine ${request.engine} is not permitted in a ${kind} environment`);
  }
  if (cls === 'mutating' && kind === 'production')
    return deny('mutating-engine-blocked', `Engine ${request.engine} may mutate data and is not permitted in production`);
  // Mutating HTTP on staging only from a mutating-class engine with test accounts (observe and device engines stay read-only on the wire).
  if (kind === 'staging' && request.mutatingHttp && !(cls === 'mutating' && request.testAccountsOnly))
    return deny('mutating-http-blocked', 'Mutating HTTP on staging is limited to mutating engines using test accounts');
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
