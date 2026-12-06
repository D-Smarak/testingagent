import {z} from 'zod';
import {sessionStepSchema} from './session.ts';
import {monotonicStatusRuleSchema} from './temporal-invariants.ts';
import {routePrefixScore} from './target-knowledge.ts';
import {TEST_ACCOUNT_USERNAME, testAccountUsername} from './peer-guard.ts';

/**
 * W10 X5.1 — multi-device scenario contract (`ta-scenario/v1`).
 *
 * A scenario drives two or more devices (or browsers) as different users: each role runs an ordered list of steps,
 * roles meet at named barriers, wait for what they should see, and the run is judged by cross-device expectations
 * ("role B sees X within T after role A's step"), backend expectations (API state through named, reviewed probes) and
 * the pure cross-device checks in `scenario-checks.ts`. UI steps reuse the flow v2 / session step shapes
 * (`sessionStepSchema`), so a step proven in a developer session can be spliced into a scenario unchanged.
 *
 * Rules that do not move (fail closed in `validateScenario`):
 *  - Messaging between accounts runs on synthetic lanes (`local`, `qa-clone`) and, since W11 (decision D-36, CONTRACTS §4
 *    amendment), on `staging-live` with the TestingAgent test accounts only. `staging` (any other name) and `production`
 *    are refused, whatever the file says.
 *  - No model-driven step (`aiAction`): scenarios are deterministic; only checks decide.
 *  - Typed text is synthetic: it starts with `TA ` or `TA-` unless it is a `{{secret:…}}` reference.
 *  - The whole scenario fits one slot (30 minutes), counted along its longest happens-before path.
 */

export const SCENARIO_SCHEMA = 'ta-scenario/v1' as const;
/** One slot is one job of at most 30 minutes (plan §4). */
export const SCENARIO_SLOT_LIMIT_MS = 30 * 60_000;
export const SCENARIO_MIN_ROLES = 2;
export const SCENARIO_MAX_ROLES = 4;
export const SCENARIO_MAX_STEPS_PER_ROLE = 120;
export const SCENARIO_PLATFORMS = ['android', 'ios', 'web'] as const;
export type ScenarioPlatform = typeof SCENARIO_PLATFORMS[number];
/** The only lanes on which accounts may message each other (synthetic data, CONTRACTS §3). */
export const SCENARIO_SYNTHETIC_LANES = ['local', 'qa-clone'] as const;
export type ScenarioLane = typeof SCENARIO_SYNTHETIC_LANES[number];
/** W11 (D-36): the one non-synthetic lane scenarios may name. Only an environment `staging-live` of kind `staging` is it. */
export const SCENARIO_STAGING_LANE = 'staging-live' as const;
export const SCENARIO_LANES = [...SCENARIO_SYNTHETIC_LANES, SCENARIO_STAGING_LANE] as const;
export type ScenarioAnyLane = typeof SCENARIO_LANES[number];
/** Time budget a step gets when it declares no timeout (used for the slot check along the critical path). */
export const SCENARIO_DEFAULT_STEP_BUDGET_MS = {ui: 30_000, lifecycle: 15_000, captureUi: 10_000, captureBackend: 10_000} as const;

const ID = /^[a-z][a-z0-9-]{0,47}$/;
const ROLE_ID = /^[a-z][a-zA-Z0-9]{0,23}$/;
const ACCOUNT = /^[a-z][a-zA-Z0-9]{0,23}$/;
const PROBE = /^[a-z][a-z0-9-]{0,47}$/;
const ROUTE_PATTERN = /^\/[A-Za-z0-9_./:{}-]{0,160}\*?$/;
/** Synthetic typed text: `TA ` / `TA-` prefix (the seeded `TA M1` products, `TA-X5-m1` messages). */
export const SCENARIO_TYPED_TEXT = /^TA[ -]/;

const timeoutMs = z.number().int().min(1);

/** What a role should (or should not) see: a case-insensitive substring of a visible label, optionally on a route. */
export const scenarioSeesSchema = z.strictObject({
  text: z.string().min(1).max(200),
  route: z.string().regex(ROUTE_PATTERN).optional(),
  /** Expect the text to be absent (e.g. a deleted comment, a blocked user's profile). */
  absent: z.boolean().default(false),
});
export type ScenarioSees = z.infer<typeof scenarioSeesSchema>;

export const scenarioStepRefSchema = z.strictObject({role: z.string().regex(ROLE_ID), step: z.string().regex(ID)});
export type ScenarioStepRef = z.infer<typeof scenarioStepRefSchema>;

const stepBase = {id: z.string().regex(ID).optional(), note: z.string().max(240).optional()};
/**
 * W11 (Y3.1): an `optional` ui or waitFor step that fails or times out is recorded as skipped and the role goes on. It is for the
 * loser of a race (the control the winner taps never appears for it); a run abort and an unsupported step still fail the run.
 */
const optionalStep = {optional: z.boolean().default(false)};

export const scenarioStepSchema = z.discriminatedUnion('kind', [
  /** One flow v2 / session step (goto, tap, type, press, scroll, wait, assertVisible). */
  z.strictObject({...stepBase, ...optionalStep, kind: z.literal('ui'), step: sessionStepSchema, timeoutMs: timeoutMs.optional()}),
  /** Every participating role (default: all) reaches this named point before any continues. */
  z.strictObject({...stepBase, kind: z.literal('barrier'), name: z.string().regex(ID), roles: z.array(z.string().regex(ROLE_ID)).min(2).max(SCENARIO_MAX_ROLES).optional(), timeoutMs}),
  /** Poll this role's own screen until it shows (or stops showing) something. */
  z.strictObject({...stepBase, ...optionalStep, kind: z.literal('waitFor'), sees: scenarioSeesSchema, timeoutMs}),
  /** Wait until another role has finished one of its steps (an explicit happens-before edge). */
  z.strictObject({...stepBase, kind: z.literal('waitStep'), after: scenarioStepRefSchema, timeoutMs}),
  /** In-app lifecycle signal through the driver (realism class A/B); never a device-wide setting. */
  z.strictObject({...stepBase, kind: z.literal('lifecycle'), event: z.enum(['pause', 'resume', 'inactive', 'detach', 'relaunch']), timeoutMs: timeoutMs.optional()}),
  /** Record a number shown on this role's screen (first regex group of the first matching label). */
  z.strictObject({...stepBase, kind: z.literal('captureUi'), name: z.string().regex(ID), pattern: z.string().min(3).max(200), route: z.string().regex(ROUTE_PATTERN).optional(), timeoutMs: timeoutMs.optional()}),
  /** Record a value from a named, reviewed backend probe, as this role's account. */
  z.strictObject({...stepBase, kind: z.literal('captureBackend'), name: z.string().regex(ID), probe: z.string().regex(PROBE), params: z.record(z.string().regex(/^[a-z][a-zA-Z0-9]{0,30}$/), z.string().max(120)).default({}), path: z.string().min(1).max(120), timeoutMs: timeoutMs.optional()}),
]);
export type ScenarioStep = z.infer<typeof scenarioStepSchema>;

export const scenarioRoleSchema = z.strictObject({
  id: z.string().regex(ROLE_ID),
  platform: z.enum(SCENARIO_PLATFORMS),
  /** Account role in the environment's `accounts` map (synthetic `userA`, `userB`, `admin`, …). Two roles may share one. */
  account: z.string().regex(ACCOUNT),
  device: z.enum(['physical', 'emulator', 'simulator', 'browser', 'any']).default('any'),
  note: z.string().max(240).optional(),
});
export type ScenarioRole = z.infer<typeof scenarioRoleSchema>;

export const crossDeviceExpectationSchema = z.strictObject({
  id: z.string().regex(ID),
  after: scenarioStepRefSchema,
  observer: z.string().regex(ROLE_ID),
  sees: scenarioSeesSchema,
  withinMs: timeoutMs,
});
export type CrossDeviceExpectation = z.infer<typeof crossDeviceExpectationSchema>;

export const backendExpectationSchema = z.strictObject({
  id: z.string().regex(ID),
  after: scenarioStepRefSchema,
  probe: z.string().regex(PROBE),
  /** Whose identity the probe uses (default: the role in `after`). */
  as: z.string().regex(ROLE_ID).optional(),
  params: z.record(z.string().regex(/^[a-z][a-zA-Z0-9]{0,30}$/), z.string().max(120)).default({}),
  path: z.string().min(1).max(120),
  expect: z.strictObject({
    equals: z.union([z.string().max(200), z.number(), z.boolean()]).optional(),
    atLeast: z.number().optional(),
    atMost: z.number().optional(),
    /** Compare against a captured value: actual − capture == delta. */
    deltaFrom: z.string().regex(ID).optional(),
    delta: z.number().optional(),
  }).refine(e => e.equals !== undefined || e.atLeast !== undefined || e.atMost !== undefined || (e.deltaFrom !== undefined && e.delta !== undefined),
    'expect needs equals, atLeast, atMost, or deltaFrom with delta'),
  withinMs: timeoutMs,
});
export type BackendExpectation = z.infer<typeof backendExpectationSchema>;

const tokenPattern = z.string().min(3).max(120);
export const scenarioCheckSchema = z.discriminatedUnion('kind', [
  /** Every token the sender typed reaches the receiver's screen within T. */
  z.strictObject({kind: z.literal('delivery'), id: z.string().regex(ID), sender: z.string().regex(ROLE_ID), receiver: z.string().regex(ROLE_ID), tokenPattern, route: z.string().regex(ROUTE_PATTERN).optional(), withinMs: timeoutMs}),
  /** The receiver first sees tokens in send order, and a thread shows them in send order (or newest first). */
  z.strictObject({kind: z.literal('order'), id: z.string().regex(ID), sender: z.string().regex(ROLE_ID), receiver: z.string().regex(ROLE_ID), tokenPattern, route: z.string().regex(ROUTE_PATTERN).optional(), newestFirst: z.boolean().default(false)}),
  /** No single screen of the receiver's thread shows one token twice. */
  z.strictObject({kind: z.literal('exactlyOnce'), id: z.string().regex(ID), receiver: z.string().regex(ROLE_ID), tokenPattern, route: z.string().regex(ROUTE_PATTERN).optional()}),
  /** A status never goes backwards on the observer's screen (reuses `monotonicRules`). */
  z.strictObject({kind: z.literal('monotonic'), id: z.string().regex(ID), observer: z.string().regex(ROLE_ID), rule: monotonicStatusRuleSchema}),
  /** Σ coefficient × (after − before) over captured values equals the expected sum (± tolerance). */
  z.strictObject({kind: z.literal('conservation'), id: z.string().regex(ID), terms: z.array(z.strictObject({before: z.string().regex(ID), after: z.string().regex(ID), coefficient: z.number().default(1)})).min(1).max(8), expectedSum: z.number(), tolerance: z.number().min(0).default(0)}),
  /** A number matched on any screen of the listed roles never goes below zero (stock, balance). */
  z.strictObject({kind: z.literal('nonNegative'), id: z.string().regex(ID), roles: z.array(z.string().regex(ROLE_ID)).min(1).max(SCENARIO_MAX_ROLES).optional(), pattern: z.string().min(3).max(200), route: z.string().regex(ROUTE_PATTERN).optional(), captures: z.array(z.string().regex(ID)).max(8).default([])}),
  /** Tokens sent while the receiver was away all arrive after it returns, once each, in order, within T. */
  z.strictObject({kind: z.literal('offlineCatchUp'), id: z.string().regex(ID), sender: z.string().regex(ROLE_ID), receiver: z.string().regex(ROLE_ID), tokenPattern, offlineAt: scenarioStepRefSchema, onlineAt: scenarioStepRefSchema, route: z.string().regex(ROUTE_PATTERN).optional(), withinMs: timeoutMs}),
  /** Several buyers race for one item: exactly one sees success, the others the specified refusal. */
  z.strictObject({kind: z.literal('singleWinner'), id: z.string().regex(ID), buyers: z.array(scenarioStepRefSchema).min(2).max(SCENARIO_MAX_ROLES), successText: z.string().min(1).max(200), failureText: z.string().min(1).max(200).optional(), withinMs: timeoutMs}),
]);
export type ScenarioCheck = z.infer<typeof scenarioCheckSchema>;

export const scenarioSchema = z.strictObject({
  schema: z.literal(SCENARIO_SCHEMA),
  id: z.string().regex(ID),
  title: z.string().min(4).max(200),
  /** Feature Map area id in the target's project manifest. */
  feature: z.string().regex(/^[a-z][a-z0-9-]{0,60}$/),
  /** Where the scenario comes from (e.g. `appendix-e#1`, `fixture`). */
  source: z.string().max(80).optional(),
  /** Set when this scenario stands in for a plan scenario the app cannot run. */
  replaces: z.strictObject({source: z.string().max(80), reason: z.string().min(10).max(400)}).optional(),
  /** Lanes the scenario may run on: `local`, `qa-clone`, or (W11, D-36) `staging-live`. The validator refuses any other. */
  lanes: z.array(z.string().min(1).max(40)).min(1).max(4),
  /** Preconditions the lane must provide (seeded data, a streaming path …); documented, checked by the runner. */
  requires: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,60}$/)).max(8).default([]),
  slotLimitMs: z.number().int().min(60_000).default(SCENARIO_SLOT_LIMIT_MS),
  roles: z.array(scenarioRoleSchema).min(1).max(8),
  steps: z.record(z.string(), z.array(scenarioStepSchema).max(SCENARIO_MAX_STEPS_PER_ROLE)),
  expectations: z.strictObject({
    crossDevice: z.array(crossDeviceExpectationSchema).max(32).default([]),
    backend: z.array(backendExpectationSchema).max(32).default([]),
  }).default({crossDevice: [], backend: []}),
  checks: z.array(scenarioCheckSchema).max(32).default([]),
});
export type Scenario = z.infer<typeof scenarioSchema>;

export type ScenarioErrorCode =
  | 'schema' | 'role-count' | 'duplicate-role' | 'unknown-role' | 'steps-without-role' | 'role-without-steps' | 'duplicate-step-id'
  | 'unknown-step' | 'self-reference' | 'barrier-not-reached' | 'barrier-roles-mismatch' | 'barrier-duplicate' | 'cycle'
  | 'timeout-exceeds-slot' | 'slot-limit' | 'lane-not-synthetic' | 'ai-step-not-allowed' | 'typed-text-not-synthetic'
  | 'unknown-capture' | 'duplicate-capture' | 'bad-pattern' | 'platform-step' | 'empty-scenario';
export type ScenarioError = {code: ScenarioErrorCode; path: string; message: string};
export type ScenarioValidation = {ok: true; scenario: Scenario; errors: []} | {ok: false; errors: ScenarioError[]};

/** Node of the happens-before graph: one step, or one merged barrier. */
export type ScenarioNode = {key: string; role?: string; index?: number; barrier?: string; weightMs: number};

export function stepBudgetMs(step: ScenarioStep): number {
  if ('timeoutMs' in step && typeof step.timeoutMs === 'number') return step.timeoutMs;
  if (step.kind === 'ui') return step.step.action === 'wait' ? step.step.ms : SCENARIO_DEFAULT_STEP_BUDGET_MS.ui;
  return (SCENARIO_DEFAULT_STEP_BUDGET_MS as Record<string, number>)[step.kind] ?? SCENARIO_DEFAULT_STEP_BUDGET_MS.ui;
}

/** The roles taking part in a barrier step (default: every role). */
export const barrierRoles = (scenario: Pick<Scenario, 'roles'>, step: {roles?: string[]}) => (step.roles ?? scenario.roles.map(r => r.id)).slice().sort();

const routeMatches = (pattern: string | undefined, route: string | null | undefined) => !pattern || (!!route && routePrefixScore([pattern], route) > 0);
export {routeMatches as scenarioRouteMatches};

function compiles(pattern: string, groups: 0 | 1): boolean {
  try {
    const re = new RegExp(pattern);
    // Count capturing groups via an empty alternation match.
    const g = new RegExp(`${re.source}|`).exec('')!.length - 1;
    return groups === 0 || g >= 1;
  } catch {
    return false;
  }
}

/** Is `lane` one on which accounts may message each other? */
export const isSyntheticScenarioLane = (lane: string): lane is ScenarioLane => (SCENARIO_SYNTHETIC_LANES as readonly string[]).includes(lane);

/**
 * The scenario lane of a resolved environment, or null when it is not one. `staging-live` of kind `staging` is the W11
 * lane (D-36); every other staging or production environment is null. `qa-clone` and `local` are kind
 * `local` environments (CONTRACTS §3); a `staging`/`production` kind, or an environment named `staging-live`, is never one.
 */
export function scenarioLaneOf(env: {name: string; kind: string}): ScenarioAnyLane | null {
  if (env.kind === 'staging') return env.name === SCENARIO_STAGING_LANE ? SCENARIO_STAGING_LANE : null;
  // Task C3: `qa-clone` now has its own synthetic Class 0 kind `qa` (CONTRACTS §3); a `qa` environment is the qa-clone lane.
  if (env.kind === 'qa') return /^staging/i.test(env.name) || /prod/i.test(env.name) ? null : 'qa-clone';
  if (env.kind !== 'local') return null;
  if (/^staging/i.test(env.name) || /prod/i.test(env.name)) return null;
  return env.name === 'qa-clone' ? 'qa-clone' : 'local';
}

/** Coordinator and worker admission: the environment must be synthetic and listed in the scenario's lanes. */
export function scenarioLaneDecision(scenario: Pick<Scenario, 'lanes'>, env: {name: string; kind: string}, ctx: {testAccountsOnly?: boolean; clearState?: boolean} = {}): {allowed: true; lane: ScenarioAnyLane} | {allowed: false; code: string; reason: string} {
  const lane = scenarioLaneOf(env);
  if (!lane) return {allowed: false, code: 'scenario-lane-not-synthetic', reason: `Multi-device scenarios run on synthetic lanes only (local, qa-clone) or the W11 staging-live lane; ${env.name} (${env.kind}) is not one`};
  if (!scenario.lanes.includes(lane)) return {allowed: false, code: 'scenario-lane-not-listed', reason: `Scenario does not list lane ${lane}`};
  // D-36: on staging-live a scenario signs in with canary/test accounts only and keeps the app state (fail closed when unknown).
  if (lane === SCENARIO_STAGING_LANE && (ctx.testAccountsOnly !== true || ctx.clearState === true))
    return {allowed: false, code: 'scenario-staging-scope', reason: 'A staging-live scenario requires canary/test accounts only and clearState=false (D-36)'};
  return {allowed: true, lane};
}

/** Validate a scenario document: schema first, then references, barriers, cycles, slot budget, lanes and data rules. */
export function validateScenario(raw: unknown, opts: {slotLimitMs?: number} = {}): ScenarioValidation {
  const parsed = scenarioSchema.safeParse(raw);
  if (!parsed.success) {
    return {ok: false, errors: parsed.error.issues.map(i => ({code: 'schema' as const, path: i.path.join('.'), message: i.message}))};
  }
  const s = parsed.data;
  const errors: ScenarioError[] = [];
  const err = (code: ScenarioErrorCode, path: string, message: string) => errors.push({code, path, message});
  const slot = Math.min(opts.slotLimitMs ?? SCENARIO_SLOT_LIMIT_MS, SCENARIO_SLOT_LIMIT_MS);
  if (s.slotLimitMs > slot) err('slot-limit', 'slotLimitMs', `slotLimitMs ${s.slotLimitMs} exceeds the ${slot} ms slot limit`);
  const limit = Math.min(s.slotLimitMs, slot);

  // Lanes: synthetic only.
  s.lanes.forEach((lane, i) => {
    if (!isSyntheticScenarioLane(lane) && lane !== SCENARIO_STAGING_LANE) err('lane-not-synthetic', `lanes.${i}`, `Lane ${lane} is not allowed: messaging between accounts runs only on local, qa-clone or (W11) staging-live`);
  });

  // Roles.
  const roleIds = s.roles.map(r => r.id);
  const roleSet = new Set(roleIds);
  if (roleSet.size !== roleIds.length) err('duplicate-role', 'roles', `Duplicate role ids: ${roleIds.filter((r, i) => roleIds.indexOf(r) !== i).join(', ')}`);
  if (roleSet.size < SCENARIO_MIN_ROLES || roleSet.size > SCENARIO_MAX_ROLES) err('role-count', 'roles', `A multi-device scenario has ${SCENARIO_MIN_ROLES}-${SCENARIO_MAX_ROLES} roles, not ${roleSet.size}`);
  const platformOf = new Map(s.roles.map(r => [r.id, r.platform]));
  for (const key of Object.keys(s.steps)) if (!roleSet.has(key)) err('steps-without-role', `steps.${key}`, `Steps are listed for unknown role ${key}`);
  for (const r of roleIds) if (!(s.steps[r]?.length)) err('role-without-steps', `steps.${r}`, `Role ${r} has no steps`);
  const knownRole = (role: string, path: string) => {
    if (roleSet.has(role)) return true;
    err('unknown-role', path, `Unknown role ${role} (roles: ${roleIds.join(', ')})`);
    return false;
  };

  // Step ids (unique across the scenario) and captures.
  const stepIndex = new Map<string, {role: string; index: number}>();
  const captures = new Map<string, string>();
  for (const role of roleIds) {
    (s.steps[role] ?? []).forEach((step, index) => {
      const path = `steps.${role}.${index}`;
      if (step.id) {
        if (stepIndex.has(step.id)) err('duplicate-step-id', path, `Step id ${step.id} is used twice`);
        else stepIndex.set(step.id, {role, index});
      }
      if (step.kind === 'captureUi' || step.kind === 'captureBackend') {
        if (captures.has(step.name)) err('duplicate-capture', path, `Capture ${step.name} is recorded twice`);
        captures.set(step.name, role);
        if (step.kind === 'captureUi' && !compiles(step.pattern, 1)) err('bad-pattern', `${path}.pattern`, 'Capture pattern must be a valid regular expression with one capturing group');
      }
      if (step.kind === 'ui') {
        if (step.step.action === 'aiAction') err('ai-step-not-allowed', path, 'Scenarios are deterministic: aiAction steps are not allowed (only checks decide)');
        if (step.step.action === 'type' && !step.step.secretRef && !SCENARIO_TYPED_TEXT.test(step.step.text) && !/^\d{1,9}$/.test(step.step.text) && !/^\{\{secret:[a-zA-Z][\w-]{0,40}\.(email|password|phone|username|identifier)\}\}$/.test(step.step.text))
          err('typed-text-not-synthetic', `${path}.step.text`, 'Typed text must be synthetic (start with "TA " or "TA-", or plain digits for a number field) or a {{secret:<role>.<field>}} reference');
      }
      if (step.kind === 'lifecycle' && platformOf.get(role) === 'web') err('platform-step', path, 'Lifecycle steps are for mobile roles only');
    });
  }
  const refOk = (ref: {role: string; step: string}, path: string) => {
    if (!knownRole(ref.role, `${path}.role`)) return false;
    const at = stepIndex.get(ref.step);
    if (!at || at.role !== ref.role) {
      err('unknown-step', `${path}.step`, `Role ${ref.role} has no step with id ${ref.step}`);
      return false;
    }
    return true;
  };
  const captureOk = (name: string | undefined, path: string) => {
    if (name !== undefined && !captures.has(name)) err('unknown-capture', path, `Unknown capture ${name}`);
  };

  // Barriers: every participant reaches the point exactly once; non-participants never do; same participant set.
  const barrierDecl = new Map<string, {roles: string[]; path: string}>();
  const barrierSeen = new Map<string, Map<string, number>>();
  for (const role of roleIds) {
    (s.steps[role] ?? []).forEach((step, index) => {
      if (step.kind === 'waitStep') {
        if (refOk(step.after, `steps.${role}.${index}.after`) && step.after.role === role) err('self-reference', `steps.${role}.${index}.after`, 'waitStep must wait for another role');
      }
      if (step.kind !== 'barrier') return;
      const path = `steps.${role}.${index}`;
      (step.roles ?? []).forEach((r, i) => knownRole(r, `${path}.roles.${i}`));
      const roles = barrierRoles(s, step);
      const prev = barrierDecl.get(step.name);
      if (prev && prev.roles.join(',') !== roles.join(',')) err('barrier-roles-mismatch', path, `Barrier ${step.name} declares roles ${roles.join(', ')} here but ${prev.roles.join(', ')} at ${prev.path}`);
      if (!prev) barrierDecl.set(step.name, {roles, path});
      if (!roles.includes(role)) err('barrier-not-reached', path, `Role ${role} is not a participant of barrier ${step.name}`);
      const seen = barrierSeen.get(step.name) ?? new Map<string, number>();
      seen.set(role, (seen.get(role) ?? 0) + 1);
      barrierSeen.set(step.name, seen);
    });
  }
  for (const [name, {roles, path}] of barrierDecl) {
    const seen = barrierSeen.get(name)!;
    for (const r of roles) {
      if (!roleSet.has(r)) continue;
      const n = seen.get(r) ?? 0;
      if (n === 0) err('barrier-not-reached', path, `Barrier ${name} is never reached by role ${r}`);
      if (n > 1) err('barrier-duplicate', path, `Role ${r} reaches barrier ${name} ${n} times (use distinct names)`);
    }
  }

  // Expectations and checks: references.
  s.expectations.crossDevice.forEach((e, i) => {
    const p = `expectations.crossDevice.${i}`;
    refOk(e.after, `${p}.after`);
    if (knownRole(e.observer, `${p}.observer`) && e.observer === e.after.role) err('self-reference', `${p}.observer`, 'A cross-device expectation needs an observer other than the acting role');
    if (e.withinMs > limit) err('timeout-exceeds-slot', `${p}.withinMs`, `withinMs ${e.withinMs} exceeds the ${limit} ms slot`);
  });
  s.expectations.backend.forEach((e, i) => {
    const p = `expectations.backend.${i}`;
    refOk(e.after, `${p}.after`);
    if (e.as) knownRole(e.as, `${p}.as`);
    captureOk(e.expect.deltaFrom, `${p}.expect.deltaFrom`);
    if (e.withinMs > limit) err('timeout-exceeds-slot', `${p}.withinMs`, `withinMs ${e.withinMs} exceeds the ${limit} ms slot`);
  });
  s.checks.forEach((c, i) => {
    const p = `checks.${i}`;
    if ('sender' in c) knownRole(c.sender, `${p}.sender`);
    if ('receiver' in c) knownRole(c.receiver, `${p}.receiver`);
    if ('sender' in c && 'receiver' in c && c.sender === c.receiver) err('self-reference', p, 'sender and receiver must be different roles');
    if (c.kind === 'monotonic') knownRole(c.observer, `${p}.observer`);
    if (c.kind === 'nonNegative') { (c.roles ?? []).forEach((r, j) => knownRole(r, `${p}.roles.${j}`)); c.captures.forEach((n, j) => captureOk(n, `${p}.captures.${j}`)); }
    if (c.kind === 'conservation') c.terms.forEach((t, j) => { captureOk(t.before, `${p}.terms.${j}.before`); captureOk(t.after, `${p}.terms.${j}.after`); });
    if (c.kind === 'offlineCatchUp') {
      if (refOk(c.offlineAt, `${p}.offlineAt`) && c.offlineAt.role !== c.receiver) err('self-reference', `${p}.offlineAt`, 'offlineAt must be a step of the receiver');
      if (refOk(c.onlineAt, `${p}.onlineAt`) && c.onlineAt.role !== c.receiver) err('self-reference', `${p}.onlineAt`, 'onlineAt must be a step of the receiver');
    }
    if (c.kind === 'singleWinner') {
      c.buyers.forEach((b, j) => refOk(b, `${p}.buyers.${j}`));
      if (new Set(c.buyers.map(b => b.role)).size !== c.buyers.length) err('self-reference', `${p}.buyers`, 'Each buyer must be a different role');
    }
    if ('tokenPattern' in c && !compiles(c.tokenPattern, 0)) err('bad-pattern', `${p}.tokenPattern`, 'tokenPattern must be a valid regular expression');
    if (c.kind === 'nonNegative' && !compiles(c.pattern, 1)) err('bad-pattern', `${p}.pattern`, 'pattern must be a valid regular expression with one capturing group');
    if ('withinMs' in c && c.withinMs > limit) err('timeout-exceeds-slot', `${p}.withinMs`, `withinMs ${c.withinMs} exceeds the ${limit} ms slot`);
  });

  // Per-step timeouts.
  for (const role of roleIds) (s.steps[role] ?? []).forEach((step, index) => {
    const b = stepBudgetMs(step);
    if (b > limit) err('timeout-exceeds-slot', `steps.${role}.${index}.timeoutMs`, `Step timeout ${b} ms exceeds the ${limit} ms slot`);
  });

  // Happens-before graph: cycles (barrier order deadlocks, waitStep loops) and the critical path against the slot.
  if (!errors.some(e => e.code === 'unknown-step' || e.code === 'unknown-role')) {
    const graph = scenarioGraph(s);
    const cycle = findCycle(graph);
    if (cycle) err('cycle', 'steps', `Happens-before cycle (the roles would wait on each other forever): ${cycle.join(' -> ')}`);
    else {
      const critical = criticalPathMs(graph);
      if (critical.ms > limit) err('timeout-exceeds-slot', 'steps', `Worst-case duration along ${critical.path.join(' -> ')} is ${critical.ms} ms, over the ${limit} ms slot`);
    }
  }
  return errors.length ? {ok: false, errors} : {ok: true, scenario: s, errors: []};
}

/** Throwing form for callers that only accept valid scenarios. */
export function parseScenario(raw: unknown, opts: {slotLimitMs?: number} = {}): Scenario {
  const v = validateScenario(raw, opts);
  if (!v.ok) throw Object.assign(Error(`Invalid scenario: ${v.errors.map(e => `${e.path}: ${e.message}`).join('; ')}`), {statusCode: 400, scenarioErrors: v.errors});
  return v.scenario;
}

export type ScenarioGraph = {nodes: Map<string, ScenarioNode>; edges: Map<string, Set<string>>};

/** Steps are nodes; consecutive steps of a role, merged barriers and waitStep edges order them. */
export function scenarioGraph(s: Scenario): ScenarioGraph {
  const nodes = new Map<string, ScenarioNode>();
  const edges = new Map<string, Set<string>>();
  const keyOf = (role: string, index: number) => {
    const step = s.steps[role][index];
    return step.kind === 'barrier' ? `barrier:${step.name}` : `${role}#${index}${step.id ? `(${step.id})` : ''}`;
  };
  const edge = (a: string, b: string) => { if (a !== b) (edges.get(a) ?? edges.set(a, new Set()).get(a)!).add(b); };
  const idKey = new Map<string, string>();
  for (const role of s.roles.map(r => r.id)) {
    (s.steps[role] ?? []).forEach((step, index) => {
      const key = keyOf(role, index);
      const w = stepBudgetMs(step);
      const prev = nodes.get(key);
      nodes.set(key, prev ? {...prev, weightMs: Math.max(prev.weightMs, w)} : step.kind === 'barrier' ? {key, barrier: step.name, weightMs: w} : {key, role, index, weightMs: w});
      if (step.id) idKey.set(step.id, key);
      if (index > 0) edge(keyOf(role, index - 1), key);
    });
  }
  for (const role of s.roles.map(r => r.id)) {
    (s.steps[role] ?? []).forEach((step, index) => {
      if (step.kind === 'waitStep') {
        const from = idKey.get(step.after.step);
        if (from) edge(from, keyOf(role, index));
      }
    });
  }
  return {nodes, edges};
}

function findCycle(g: ScenarioGraph): string[] | undefined {
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (n: string): string[] | undefined => {
    color.set(n, 1);
    stack.push(n);
    for (const m of g.edges.get(n) ?? []) {
      const c = color.get(m) ?? 0;
      if (c === 1) return [...stack.slice(stack.indexOf(m)), m];
      if (c === 0) {
        const found = visit(m);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(n, 2);
    return undefined;
  };
  for (const n of [...g.nodes.keys()].sort()) if (!color.get(n)) {
    const found = visit(n);
    if (found) return found;
  }
  return undefined;
}

/** Longest weighted path through the (acyclic) happens-before graph. */
export function criticalPathMs(g: ScenarioGraph): {ms: number; path: string[]} {
  const memo = new Map<string, {ms: number; path: string[]}>();
  const longest = (n: string): {ms: number; path: string[]} => {
    const hit = memo.get(n);
    if (hit) return hit;
    let best = {ms: 0, path: [] as string[]};
    for (const m of g.edges.get(n) ?? []) {
      const r = longest(m);
      if (r.ms > best.ms) best = r;
    }
    const out = {ms: g.nodes.get(n)!.weightMs + best.ms, path: [n, ...best.path]};
    memo.set(n, out);
    return out;
  };
  let best = {ms: 0, path: [] as string[]};
  for (const n of g.nodes.keys()) {
    const r = longest(n);
    if (r.ms > best.ms) best = r;
  }
  return best;
}

// ---------------------------------------------------------------------------------------------------------------
// X5.2 — the `mobile-scenario` job input, the multi-device lease plan, and cross-worker mode types.
// ---------------------------------------------------------------------------------------------------------------

const DEVICE_ID = /^[A-Za-z0-9_.:@/-]{1,120}$/;
export const scenarioDeviceBindingSchema = z.strictObject({role: z.string().regex(ROLE_ID), deviceId: z.string().regex(DEVICE_ID)});
export const scenarioRemoteRoleSchema = z.strictObject({
  role: z.string().regex(ROLE_ID),
  surface: z.enum(['mobile', 'web']),
  /** Mobile remote roles name the device the child `session-mobile` job leases (on its own worker). */
  deviceId: z.string().regex(DEVICE_ID).optional(),
  packageName: z.string().max(120).optional(),
});

/**
 * `mobile-scenario` job input.
 *  - `same-worker`: this job leases every device in `devices` (sorted, all or nothing) and drives them itself.
 *  - `cross-worker`: this job leases `devices` (at least its anchor) and drives each role in `remote` through a child
 *    `session-mobile` / `session-web` job (created by the coordinator with `parent_job_id`), over `session_commands`.
 */
export const mobileScenarioInputSchema = z.strictObject({
  scenario: z.unknown(),
  mode: z.enum(['same-worker', 'cross-worker']).default('same-worker'),
  devices: z.array(scenarioDeviceBindingSchema).min(1).max(SCENARIO_MAX_ROLES),
  remote: z.array(scenarioRemoteRoleSchema).max(SCENARIO_MAX_ROLES - 1).default([]),
  seed: z.number().int().min(0).max(2 ** 31 - 1).optional(),
  /** Derived at creation: exclusive account leases for every account the scenario signs in. */
  resourceLeases: z.array(z.strictObject({name: z.string(), mode: z.enum(['shared', 'exclusive'])})).max(8).optional(),
  clearState: z.boolean().optional(),
  teamKnowledge: z.unknown().optional(),
  /**
   * D-42: the staging test-account usernames by account (`{user1: 'ta_w11_user1'}`), passed by a prompt run. Only names
   * that pass the peer gate's test-account check (`ta_w11_<account>`, the account's own) are accepted.
   */
  usernames: z.record(z.string().regex(/^[a-z][a-z0-9]{0,19}$/), z.string().regex(TEST_ACCOUNT_USERNAME)).optional()
    .refine(u => !u || Object.entries(u).every(([account, name]) => testAccountUsername(account) === name), 'usernames must be the staging test-account username of each account (ta_w11_<account>)'),
});
export type MobileScenarioInput = z.infer<typeof mobileScenarioInputSchema>;

export type ScenarioJobPlan = {
  scenario: Scenario;
  input: MobileScenarioInput;
  /** Devices this job leases, sorted (the global lock order). */
  deviceIds: string[];
  /** `device:<id>` lease names in acquisition order. */
  deviceLeaseNames: string[];
  /** `account:<env>.<account>` exclusive leases, sorted. */
  accountLeases: {name: string; mode: 'exclusive'}[];
  remote: z.infer<typeof scenarioRemoteRoleSchema>[];
};

/**
 * Validate a `mobile-scenario` input against its scenario and anchor device: every role bound exactly once (locally or
 * remotely), no device twice, the anchor among the local devices, mode consistent with `remote`, web roles remote.
 */
export function planScenarioJob(rawInput: unknown, anchorDeviceId: string | null | undefined, environmentName = 'local'): ScenarioJobPlan {
  const input = mobileScenarioInputSchema.parse(rawInput);
  const scenario = parseScenario(input.scenario);
  const fail = (message: string) => { throw Object.assign(Error(message), {statusCode: 400}); };
  const bound = [...input.devices.map(d => d.role), ...input.remote.map(r => r.role)];
  const roles = scenario.roles.map(r => r.id);
  for (const r of roles) if (!bound.includes(r)) fail(`Scenario role ${r} is not bound to a device or a remote session`);
  for (const r of bound) if (!roles.includes(r)) fail(`Binding for unknown scenario role ${r}`);
  if (new Set(bound).size !== bound.length) fail('A scenario role is bound twice');
  const ids = [...input.devices.map(d => d.deviceId), ...input.remote.flatMap(r => (r.deviceId ? [r.deviceId] : []))];
  if (new Set(ids).size !== ids.length) fail('A device is bound to two roles');
  if (!anchorDeviceId || !input.devices.some(d => d.deviceId === anchorDeviceId)) fail('The job device must be one of the scenario devices');
  if (input.mode === 'same-worker' && input.remote.length) fail('same-worker mode drives every role itself; use cross-worker for remote roles');
  if (input.mode === 'cross-worker' && !input.remote.length) fail('cross-worker mode needs at least one remote role');
  const platform = new Map(scenario.roles.map(r => [r.id, r.platform]));
  for (const d of input.devices) if (platform.get(d.role) === 'web') fail(`Web role ${d.role} cannot be bound to a device; run it as a remote session-web role`);
  for (const r of input.remote) {
    if ((platform.get(r.role) === 'web') !== (r.surface === 'web')) fail(`Remote role ${r.role} surface does not match its platform`);
    if (r.surface === 'mobile' && !r.deviceId) fail(`Remote mobile role ${r.role} needs a deviceId`);
  }
  const deviceIds = [...new Set(input.devices.map(d => d.deviceId))].sort();
  const env = environmentName.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 40);
  const accounts = [...new Set(scenario.roles.map(r => r.account))].sort();
  return {
    scenario,
    input,
    deviceIds,
    deviceLeaseNames: deviceIds.map(id => `device:${id}`),
    accountLeases: accounts.map(a => ({name: `account:${env}.${a}`, mode: 'exclusive' as const})),
    remote: input.remote,
  };
}

/** Extra devices the lease route must own, check and lease for a `mobile-scenario` job (anchor included, sorted). */
export function scenarioLeaseDeviceIds(input: unknown, anchorDeviceId: string | null | undefined): string[] {
  const parsed = mobileScenarioInputSchema.safeParse(input);
  if (!parsed.success) throw Object.assign(Error('Invalid mobile-scenario input'), {statusCode: 400});
  const ids = new Set(parsed.data.devices.map(d => d.deviceId));
  if (anchorDeviceId) ids.add(anchorDeviceId);
  return [...ids].sort();
}

/** One child session the coordinator creates for a cross-worker scenario. */
export type ScenarioChildSpec = {role: string; engine: 'session-mobile' | 'session-web'; surface: 'mobile' | 'web'; deviceId?: string; packageName?: string};

export function crossWorkerChildSpecs(plan: Pick<ScenarioJobPlan, 'remote'>): ScenarioChildSpec[] {
  return plan.remote.map(r => ({role: r.role, engine: (r.surface === 'web' ? 'session-web' : 'session-mobile') as ScenarioChildSpec['engine'], surface: r.surface, ...(r.deviceId ? {deviceId: r.deviceId} : {}), ...(r.packageName ? {packageName: r.packageName} : {})}))
    .sort((a, b) => a.role.localeCompare(b.role));
}

/** A command relayed by an orchestrator may only target its own running child session. */
export function scenarioChildCommandAllowed(orchestratorJobId: string, child: {parent_job_id?: string | null; engine: string; status: string} | undefined):
  {allowed: true} | {allowed: false; status: number; reason: string} {
  if (!child || child.parent_job_id !== orchestratorJobId) return {allowed: false, status: 404, reason: 'Not a child session of this scenario'};
  if (child.engine !== 'session-mobile' && child.engine !== 'session-web') return {allowed: false, status: 403, reason: 'Child is not a session job'};
  if (child.status === 'queued') return {allowed: false, status: 409, reason: 'Child session is not running yet'};
  if (child.status !== 'running') return {allowed: false, status: 409, reason: `Child session is ${child.status}`};
  return {allowed: true};
}
