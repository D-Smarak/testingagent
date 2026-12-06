import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLASS1_MODEL_ENGINES,
  ENGINE_POLICY,
  LANE_MATRIX,
  class1SubscriptionList,
  class1SubscriptionSchema,
  dataClassOf,
  decide,
  effectivePolicy,
  environmentSchema,
  maxDataClass,
  STAGING_FLEET_MAX_REQUESTS_PER_MINUTE,
  isTestAccountRef,
  safetyPolicySchema,
  subscriptionAllowedForClass,
  testAccountsOnly,
  type Engine,
} from '../../packages/contracts/src/index.ts';
import {decisionRequest, gateway, gatewayDataClass, modelRequest} from '../../apps/coordinator/src/models.ts';
import {evidenceDataClass, inputEvidenceRefs, jobDataClass, type ResolvedEnvironment} from '../../apps/coordinator/src/services/policy.ts';
import {jobModelAccess, subscriptionStructured, subscriptionUsable} from '../../packages/worker/src/repair/codex-review.ts';
import {assertJobPolicy} from '../../packages/worker/src/android/policy.ts';

// Every flag on, so a refusal below comes from the lane matrix, not from a safety flag.
const permissive = safetyPolicySchema.parse({allowMutatingHttp: true, allowFuzz: true, allowRace: true, allowLoad: true, allowFaultInjection: true, allowClearState: true, allowedRepairPolicies: ['report', 'branch', 'integrate']});
const off = {productionEnabled: false};
const engines = Object.keys(ENGINE_POLICY) as Engine[];
const of = (cls: string) => engines.filter(e => ENGINE_POLICY[e] === cls);
const code = (d: any) => (d.allowed ? 'allowed' : d.code);

// ---------------------------------------------------------------- environments: kind qa and data classes

test('C3 environment: kind qa requires a loopback origin and a pinned certificate when self-signed', () => {
  const qa = {name: 'qa-clone', kind: 'qa', origin: 'https://localhost:9443', tls: {allowSelfSigned: true, pinnedSha256: 'a'.repeat(64)}};
  assert.doesNotThrow(() => environmentSchema.parse(qa));
  assert.doesNotThrow(() => environmentSchema.parse({...qa, origin: 'https://127.0.0.1:9443'}));
  assert.throws(() => environmentSchema.parse({...qa, origin: 'https://dev.example.test'}), /qa environment origin must be a loopback host/);
  assert.throws(() => environmentSchema.parse({...qa, origin: 'https://10.0.0.5:9443'}), /loopback/);
  assert.throws(() => environmentSchema.parse({...qa, tls: {allowSelfSigned: true}}), /pinned certificate/);
});

test('C3 environment: every kind has a data class; staging and production are 1 and cannot declare 0', () => {
  assert.equal(dataClassOf('local'), 0);
  assert.equal(dataClassOf('qa'), 0);
  assert.equal(dataClassOf('staging'), 1);
  assert.equal(dataClassOf('production'), 1);
  assert.equal(dataClassOf('something-new'), 1, 'an unknown kind fails closed');
  assert.equal(dataClassOf('local', 1), 1, 'a stricter declaration raises the class');
  assert.equal(dataClassOf('staging', 0), 1, 'a looser declaration never lowers it');
  const staging = {name: 'staging-live', kind: 'staging', origin: 'https://staging.example.test'};
  assert.throws(() => environmentSchema.parse({...staging, dataClass: 0}), /cannot declare a lower class/);
  assert.doesNotThrow(() => environmentSchema.parse({...staging, dataClass: 1}));
  assert.doesNotThrow(() => environmentSchema.parse({name: 'local', kind: 'local', origin: 'https://localhost:8443', dataClass: 1}));
  assert.equal(maxDataClass(0, undefined, null), 0);
  assert.equal(maxDataClass(0, 1), 1);
  assert.equal(maxDataClass('1'), 1, 'anything that is not exactly 0 fails closed');
});

// ---------------------------------------------------------------- CONTRACTS.md §4: the engine × lane matrix

test('C3 matrix: local and qa allow every class the contract allows; qa limits source engines to flutter-build', () => {
  for (const engine of engines) {
    const cls = ENGINE_POLICY[engine];
    const local = decide('local', permissive, {engine}, off);
    assert.equal(local.allowed, true, `local ${engine}: ${code(local)}`);
    const qa = decide('qa', permissive, {engine}, off);
    const expected = cls === 'source' ? engine === 'flutter-build' : true;
    assert.equal(qa.allowed, expected, `qa ${engine}: ${code(qa)}`);
    if (!expected) assert.equal(code(qa), 'lane-engine-blocked');
  }
  // qa keeps the local-only scope rules that the matrix allows there.
  assert.equal(decide('qa', permissive, {engine: 'investigate'}, off).allowed, true);
  assert.equal(code(decide('qa', permissive, {engine: 'investigate', mutatingHttp: true}, off)), 'investigation-scope');
  assert.equal(decide('qa', permissive, {engine: 'ws-scenario'}, off).allowed, true);
  assert.equal(decide('qa', permissive, {engine: 'android-profile'}, off).allowed, true);
  // Destructive cells stay "per safety flags" on both synthetic lanes.
  const strict = safetyPolicySchema.parse({});
  for (const engine of of('destructive')) {
    assert.equal(code(decide('qa', strict, {engine}, off)), 'destructive-engine-blocked', engine);
    assert.equal(code(decide('local', strict, {engine}, off)), 'destructive-engine-blocked', engine);
  }
});

test('C3 matrix refused cells, qa source: repair and command are refused even with every flag on', () => {
  for (const engine of ['repair', 'command'] as Engine[]) {
    assert.equal(code(decide('qa', permissive, {engine}, off)), 'lane-engine-blocked', engine);
    assert.equal(code(decide('qa', permissive, {engine, repairPolicy: 'report'}, off)), 'lane-engine-blocked', engine);
  }
});

const STAGING_MUTATING: Engine[] = ['api-authz', 'api-coverage', 'api-oracles', 'ws-scenario', 'session-web', 'repro-gate'];
// D-42: `ios-explore` (D-28 build on staging-live) joins the staging device engines; its own lane rules (bundle scope,
// simulator, test account) are tested in tests/unit/d42-ios-explore-job.test.ts.
const STAGING_DEVICE: Engine[] = ['mobile-explore', 'mobile-flow', 'mobile-scenario', 'session-mobile', 'repro-gate-mobile', 'install', 'ios-explore'];
const tester = {testAccountsOnly: true, clearState: false};

// D-36 (W11 amendment, CONTRACTS.md §4): this replaces the earlier "every mutating engine is refused on staging" assertion.
test('D-36 staging mutating: the five amended engines run with test accounts only; refused without', () => {
  assert.deepEqual(of('mutating').sort(), [...STAGING_MUTATING].sort(), 'the amendment covers every mutating engine');
  for (const engine of STAGING_MUTATING) {
    assert.equal(decide('staging', permissive, {engine, ...tester}, off).allowed, true, `${engine} with test accounts`);
    assert.equal(code(decide('staging', permissive, {engine}, off)), 'staging-test-accounts-required', `${engine} without`);
    assert.equal(code(decide('staging', permissive, {engine, testAccountsOnly: false}, off)), 'staging-test-accounts-required', engine);
  }
  // A declared mutatingHttp=false stays false on staging; ws-scenario also needs the environment's own flag.
  const strict = safetyPolicySchema.parse({});
  assert.equal(code(decide('staging', strict, {engine: 'api-authz', mutatingHttp: true, ...tester}, off)), 'mutating-http-blocked');
  assert.equal(code(decide('staging', strict, {engine: 'ws-scenario', ...tester}, off)), 'websocket-scenario-scope');
  assert.equal(decide('staging', permissive, {engine: 'ws-scenario', ...tester}, off).allowed, true);
});

test('D-36 staging destructive: never, even with every flag on and test accounts', () => {
  for (const engine of of('destructive')) {
    assert.equal(code(decide('staging', permissive, {engine}, off)), 'lane-engine-blocked', engine);
    assert.equal(code(decide('staging', permissive, {engine, ...tester}, off)), 'lane-engine-blocked', engine);
  }
});

test('D-36 staging device: the amended engines (and D-42 ios-explore) run with test accounts and kept app state; the rest stay refused', () => {
  for (const engine of STAGING_DEVICE) {
    assert.equal(decide('staging', permissive, {engine, ...tester}, off).allowed, true, `${engine} with test accounts`);
    assert.equal(code(decide('staging', permissive, {engine, clearState: false}, off)), 'staging-test-accounts-required', `${engine} without`);
    assert.equal(code(decide('staging', permissive, {engine, testAccountsOnly: true, clearState: true}, off)), 'staging-device-scope', `${engine} clearState`);
  }
  for (const engine of of('device').filter(e => !STAGING_DEVICE.includes(e)))
    assert.equal(code(decide('staging', permissive, {engine, ...tester}, off)), engine === 'android-profile' ? 'android-profile-scope' : 'lane-engine-blocked', engine);
  assert.equal(code(decide('staging', permissive, {engine: 'android-profile', ...tester}, off)), 'android-profile-scope');
});

test('D-36 production stays refused for device, mutating and destructive engines (productionEnabled=false and true)', () => {
  for (const engine of [...STAGING_DEVICE, ...STAGING_MUTATING, ...of('destructive')]) {
    assert.equal(code(decide('production', permissive, {engine, ...tester}, off)), 'production-execution-disabled', engine);
    // Production is unchanged by D-36: with execution enabled the existing ceiling still refuses mutating and destructive engines.
    if (ENGINE_POLICY[engine] !== 'device') assert.equal(decide('production', permissive, {engine, ...tester}, {productionEnabled: true}).allowed, false, engine);
  }
});

test('D-36 test account refs: only canary/test refs count, and an empty or mixed set does not', () => {
  const ref = (p: string) => `bao:testingagent/targets/${p}`;
  assert.equal(isTestAccountRef(ref('nepolive/staging/canary-usera')), true);
  assert.equal(isTestAccountRef(ref('nepolive/test/admin')), true);
  assert.equal(isTestAccountRef(ref('nepolive/staging/test_userb')), true);
  for (const bad of [ref('nepolive/staging/userA'), ref('nepolive/staging/tester-prod'), ref('nepolive/staging/contest'), 'bao:testingagent/other/canary', 'canary', '', undefined, 7]) assert.equal(isTestAccountRef(bad), false, String(bad));
  assert.equal(testAccountsOnly({userA: ref('x/canary-a'), userB: ref('x/test-b')}), true);
  assert.equal(testAccountsOnly({userA: ref('x/canary-a'), admin: ref('x/admin')}), false);
  assert.equal(testAccountsOnly({}), false);
  assert.equal(testAccountsOnly(undefined), false);
});

test('C3 matrix refused cells, staging destructive (flags)', () => {
  for (const engine of of('destructive')) assert.equal(code(decide('staging', permissive, {engine}, off)), 'lane-engine-blocked', engine);
});

test('C3 matrix refused cells, staging source: only flutter-build', () => {
  assert.equal(decide('staging', permissive, {engine: 'flutter-build'}, off).allowed, true);
  for (const engine of of('source').filter(e => e !== 'flutter-build')) assert.equal(code(decide('staging', permissive, {engine}, off)), 'lane-engine-blocked', engine);
});

test('C3 matrix refused cells, staging model: diagnose only, as a Class 1 job', () => {
  assert.equal(decide('staging', permissive, {engine: 'diagnose'}, off).allowed, true);
  assert.equal(decide('staging', permissive, {engine: 'diagnose', dataClass: 1}, off).allowed, true);
  for (const engine of of('model').filter(e => e !== 'diagnose')) assert.notEqual(code(decide('staging', permissive, {engine}, off)), 'allowed', engine);
  assert.equal(code(decide('staging', permissive, {engine: 'ux-review'}, off)), 'lane-engine-blocked');
  assert.equal(code(decide('staging', permissive, {engine: 'prompt-tune'}, off)), 'lane-engine-blocked');
  assert.equal(code(decide('staging', permissive, {engine: 'investigate'}, off)), 'investigation-scope');
  assert.deepEqual(CLASS1_MODEL_ENGINES, ['diagnose']);
});

test('C3 matrix, staging observe: allowed read-only, with the staging ceiling (D-36: ≤ 120 req/min per device, canary accounts)', () => {
  for (const engine of of('observe')) assert.equal(decide('staging', permissive, {engine}, off).allowed, true, engine);
  assert.equal(code(decide('staging', permissive, {engine: 'web', mutatingHttp: true}, off)), 'mutating-http-blocked');
  const eff = effectivePolicy('staging', permissive);
  assert.equal(eff.maxRequestsPerMinute, 120);
  assert.equal(STAGING_FLEET_MAX_REQUESTS_PER_MINUTE, 600);
  assert.equal(effectivePolicy('staging', safetyPolicySchema.parse({maxRequestsPerMinute: 600})).maxRequestsPerMinute, 120);
  assert.equal(eff.requireCanaryAccounts, true);
  assert.equal(eff.allowMutatingHttp, true, 'staging keeps the declared flag (D-36)');
  assert.equal(effectivePolicy('staging', safetyPolicySchema.parse({})).allowMutatingHttp, false);
  assert.equal(effectivePolicy('production', permissive).allowMutatingHttp, false);
  assert.equal(effectivePolicy('production', permissive).maxRequestsPerMinute, 60);
  for (const key of ['allowFuzz', 'allowRace', 'allowLoad', 'allowFaultInjection', 'allowClearState'] as const) assert.equal(eff[key], false, key);
  assert.deepEqual(eff.allowedRepairPolicies, ['report']);
  // A stricter declared rate stays; local and qa keep their declared policy untouched.
  assert.equal(effectivePolicy('staging', safetyPolicySchema.parse({maxRequestsPerMinute: 10})).maxRequestsPerMinute, 10);
  assert.deepEqual(effectivePolicy('qa', permissive), permissive);
  assert.deepEqual(effectivePolicy('local', permissive), permissive);
});

test('C3 matrix as data matches the contract table (the staging column is fixed)', () => {
  assert.deepEqual(LANE_MATRIX.staging, {observe: 'allow', mutating: STAGING_MUTATING, destructive: 'deny', device: STAGING_DEVICE, source: ['flutter-build'], model: ['diagnose']});
  assert.deepEqual(LANE_MATRIX.qa.source, ['flutter-build']);
});

test('C3 Class 1 model jobs: an inherited Class 1 job may only diagnose, on any lane; production stays disabled', () => {
  for (const kind of ['local', 'qa'] as const) {
    assert.equal(decide(kind, permissive, {engine: 'diagnose', dataClass: 1}, off).allowed, true, kind);
    for (const engine of ['ux-review', 'prompt-tune', 'investigate'] as Engine[]) assert.equal(code(decide(kind, permissive, {engine, dataClass: 1}, off)), 'class1-model-engine', `${kind} ${engine}`);
    assert.equal(decide(kind, permissive, {engine: 'ux-review', dataClass: 0}, off).allowed, true, 'Class 0 unchanged');
  }
  for (const engine of engines) assert.equal(code(decide('production', permissive, {engine}, off)), 'production-execution-disabled', engine);
});

test('C3 worker re-check: assertJobPolicy applies the lane matrix and the delivered data class', () => {
  const job = (engine: string, kind: string, extra: any = {}) => ({engine, input: {}, environment: {kind, safety: permissive}, execution: off, ...extra});
  assert.doesNotThrow(() => assertJobPolicy(job('web', 'staging')));
  assert.throws(() => assertJobPolicy(job('api-fuzz', 'staging')), /not permitted in a staging environment/);
  assert.throws(() => assertJobPolicy(job('repair', 'qa')), /flutter-build/);
  assert.throws(() => assertJobPolicy(job('ux-review', 'local', {modelAccess: {dataClass: 1}})), /Class 1/);
  assert.doesNotThrow(() => assertJobPolicy(job('ux-review', 'local', {modelAccess: {dataClass: 0}})));
});

// ---------------------------------------------------------------- CONTRACTS.md §6 + D-30: subscription CLIs

test('C3 subscription CLIs: Class 0 unchanged; Class 1 refuses codex and claude unless the exact id is owner-approved (D-30, D-41)', () => {
  assert.equal(subscriptionAllowedForClass('codex:gpt-6-luna', 0).allowed, true);
  assert.equal(subscriptionAllowedForClass('claude:claude-haiku-5-5', 0).allowed, true);
  assert.equal(subscriptionAllowedForClass('codex:gpt-6-luna', 1, ['codex:gpt-6-luna']).allowed, true, 'D-41: codex when the exact id is listed');
  assert.equal((subscriptionAllowedForClass('codex:gpt-6-luna', 1, []) as any).code, 'class1-subscription-not-approved', 'codex not listed: refused');
  assert.equal(subscriptionAllowedForClass('codex:gpt-6-luna', 1, ['codex:gpt-6-other']).allowed, false, 'codex: exact id, not the CLI');
  const notListed = subscriptionAllowedForClass('claude:claude-haiku-5-5', 1, []);
  assert.equal((notListed as any).code, 'class1-subscription-not-approved');
  assert.equal(subscriptionAllowedForClass('claude:claude-haiku-5-5', 1, ['claude:claude-sonnet-5-5']).allowed, false, 'exact id, not the CLI');
  assert.equal(subscriptionAllowedForClass('claude:claude-haiku-5-5', 1, ['claude:claude-haiku-5-5']).allowed, true);
  assert.equal(subscriptionAllowedForClass('acme/free:free', 0).allowed, false, 'not a subscription id');
});

test('C3 class1Subscription setting: default empty, exact SUBSCRIPTION_MODEL ids, claude and codex only (D-41), no duplicates', () => {
  assert.deepEqual(class1SubscriptionList(undefined), []);
  assert.deepEqual(class1SubscriptionList({triage: 'x'}), []);
  assert.deepEqual(class1SubscriptionList({class1Subscription: ['claude:claude-haiku-5-5']}), ['claude:claude-haiku-5-5']);
  assert.deepEqual(class1SubscriptionList({class1Subscription: ['codex:gpt-6-luna']}), ['codex:gpt-6-luna'], 'D-41');
  assert.deepEqual(class1SubscriptionList({class1Subscription: ['gemini:pro']}), [], 'a malformed setting counts as none');
  assert.deepEqual(class1SubscriptionList({class1Subscription: 'claude:claude-haiku-5-5'}), []);
  assert.equal(class1SubscriptionSchema.safeParse(['codex:gpt-6-luna']).success, true, 'D-41');
  assert.equal(class1SubscriptionSchema.safeParse(['gemini:pro']).success, false);
  assert.equal(class1SubscriptionSchema.safeParse(['claude:../../bin/sh']).success, false);
  assert.equal(class1SubscriptionSchema.safeParse(['claude:Haiku']).success, false);
  assert.equal(class1SubscriptionSchema.safeParse(['claude:claude-haiku-5-5', 'claude:claude-haiku-5-5']).success, false);
  assert.equal(class1SubscriptionSchema.safeParse([]).success, true);
});

test('C3 worker: the data class comes from the lease (environment and coordinator class), never from the job input', () => {
  assert.equal(jobModelAccess({environment: {kind: 'local'}, modelAccess: {dataClass: 0}}).dataClass, 0);
  assert.equal(jobModelAccess({environment: {kind: 'staging'}}).dataClass, 1, 'an older coordinator without modelAccess: from the kind');
  assert.equal(jobModelAccess({environment: {kind: 'local'}, modelAccess: {dataClass: 0}, data_class: 1}).dataClass, 1, 'inherited class');
  assert.equal(jobModelAccess({environment: {kind: 'staging'}, input: {dataClass: 0}, modelAccess: {dataClass: 0}}).dataClass, 1, 'a claim cannot lower it');
  assert.equal(jobModelAccess({environment: {kind: 'local', config: {dataClass: 1}}}).dataClass, 1);
  assert.equal(jobModelAccess({}).dataClass, 0, 'Phase 1 lease without an environment is synthetic');
  assert.deepEqual(jobModelAccess({environment: {kind: 'staging'}, modelAccess: {dataClass: 1, class1Subscription: ['gemini:pro']}}).class1Subscription, []);
  const probes = {'claude:claude-haiku-5-5': {model: 'claude:claude-haiku-5-5', at: new Date().toISOString(), pass: true}};
  const class1 = (list: string[]) => ({dataClass: 1 as const, class1Subscription: list});
  assert.equal(subscriptionUsable('codex:gpt-6-luna', {dataClass: 0, class1Subscription: []}, Date.now(), probes), true);
  assert.equal(subscriptionUsable('codex:gpt-6-luna', class1([]), Date.now(), probes), false);
  assert.equal(subscriptionUsable('codex:gpt-6-luna', class1(['codex:gpt-6-luna']), Date.now(), probes), true, 'D-41');
  assert.equal(subscriptionUsable('claude:claude-haiku-5-5', class1([]), Date.now(), probes), false);
  assert.equal(subscriptionUsable('claude:claude-haiku-5-5', class1(['claude:claude-haiku-5-5']), Date.now(), probes), true);
  assert.equal(subscriptionUsable('claude:claude-haiku-5-5', class1(['claude:claude-haiku-5-5']), Date.now(), {}), false, 'still needs its live probe');
});

test('C3 worker: subscriptionStructured refuses a Class 1 call before any sandbox is prepared', async () => {
  const schema = {type: 'object' as const, properties: {}, required: [], additionalProperties: false as const};
  await assert.rejects(() => subscriptionStructured('codex:gpt-6-luna', 'live data', schema, {access: {dataClass: 1, class1Subscription: []}}), (e: any) => e.code === 'class1-subscription-not-approved' && e.policyBlocked === true);
  await assert.rejects(() => subscriptionStructured('claude:claude-haiku-5-5', 'live data', schema, {access: {dataClass: 1, class1Subscription: []}}), (e: any) => e.code === 'class1-subscription-not-approved');
  // Missing access (an old call site) is treated as Class 1: fail closed.
  await assert.rejects(() => subscriptionStructured('codex:gpt-6-luna', 'x', schema, {} as any), (e: any) => e.code === 'class1-subscription-not-approved');
});

// ---------------------------------------------------------------- CONTRACTS.md §6: the model gateway

function fakeGatewayPool(jobRow: any | undefined) {
  const settings: Record<string, any> = {
    budget: {limitUsd: 10, maxParallel: 2, maxOutputTokens: 4096, requestTimeoutSeconds: 120, freeOnly: true},
    models: {triage: 'acme/free:free', coding: 'deepseek-api/deepseek-chat', vision: 'aistudio/gemini-3-flash', verification: 'explabs/clef', escalation: 'acme/free:free'},
    modelTiers: {tiers: {light: ['acme/free:free', 'aistudio/gemini-3-flash', 'explabs/clef'], standard: [], deep: ['deepseek-api/deepseek-chat'], vision: []}, cooldownSeconds: 600, probeMaxAgeDays: 14},
    modelProbes: {},
    modelProviders: {explabs: {enabled: true, billing: 'free-tier', allowedFreeModels: ['clef'], models: {}}},
  };
  return {
    query: async (sql: string, params?: any[]) => {
      if (/FROM settings/i.test(sql)) return {rows: settings[params?.[0]] ? [{value: settings[params![0]]}] : []};
      if (/FROM jobs j LEFT JOIN environments/i.test(sql)) return {rows: jobRow ? [jobRow] : []};
      return {rows: [], rowCount: 0};
    },
    connect: async () => ({query: async () => ({rows: [{n: 0}]}), release: () => {}}),
  } as any;
}
const body = (model: string) => ({model, max_tokens: 16, messages: [{role: 'user', content: 'x'}]});

test('C3 gateway: a Class 1 job is refused every free pool before any catalog lookup or provider call', async () => {
  const original = {...gateway};
  let reached = 0;
  gateway.catalog = async () => { reached++; throw Error('catalog reached'); };
  gateway.send = async () => { reached++; throw Error('provider reached'); };
  gateway.aistudioModels = async () => { reached++; return new Set(); };
  gateway.explabsModels = async () => { reached++; return new Set(); };
  try {
    const staging = fakeGatewayPool({data_class: 0, kind: 'staging', declared: null});
    for (const model of ['acme/free:free', 'aistudio/gemini-3-flash', 'explabs/clef'])
      await assert.rejects(() => modelRequest('11111111-1111-4111-8111-111111111111', body(model), {pool: staging}), (e: any) => e.statusCode === 403 && /Class 1/.test(e.message), model);
    await assert.rejects(() => modelRequest('11111111-1111-4111-8111-111111111111', body('tier:light'), {pool: staging}), /Class 1.*every candidate of tier light/);
    // Inherited (a local job built from Class 1 evidence) and unknown jobs are refused the same way.
    await assert.rejects(() => modelRequest('11111111-1111-4111-8111-111111111111', body('acme/free:free'), {pool: fakeGatewayPool({data_class: 1, kind: 'local'})}), /Class 1/);
    await assert.rejects(() => modelRequest('11111111-1111-4111-8111-111111111111', body('acme/free:free'), {pool: fakeGatewayPool(undefined)}), /Class 1/);
    // System One (Experiential Labs, a free pool) too.
    await assert.rejects(() => decisionRequest('11111111-1111-4111-8111-111111111111', {model: 'explabs/clef', state: 'x', questions: {q: {type: 'noul'}}}, {pool: staging}), /Class 1/);
    assert.equal(reached, 0, 'no catalog, model list or provider was contacted');
    // DeepSeek stays the only Class 1 candidate and stays disabled (free-only, provider disabled): it fails closed later.
    await assert.rejects(() => modelRequest('11111111-1111-4111-8111-111111111111', body('deepseek-api/deepseek-chat'), {pool: staging}), (e: any) => !/Class 1/.test(e.message) && /paid-provider-under-free-only|unavailable/.test(e.message));
  } finally {
    Object.assign(gateway, original);
  }
});

test('C3 gateway: a Class 0 job passes the class gate unchanged', async () => {
  const original = {...gateway};
  let reached = 0;
  gateway.catalog = async () => { reached++; throw Error('catalog reached'); };
  try {
    await assert.rejects(() => modelRequest('11111111-1111-4111-8111-111111111111', body('acme/free:free'), {pool: fakeGatewayPool({data_class: 0, kind: 'local'})}), (e: any) => !/Class 1/.test(e.message));
    assert.equal(reached > 0, true, 'the Class 0 request reached the catalog lookup');
    reached = 0;
    await assert.rejects(() => modelRequest('11111111-1111-4111-8111-111111111111', body('acme/free:free'), {pool: fakeGatewayPool({data_class: 0, kind: 'qa'})}), (e: any) => !/Class 1/.test(e.message));
    assert.equal(reached > 0, true, 'qa is Class 0');
  } finally {
    Object.assign(gateway, original);
  }
});

test('C3 gateway data class: stored class and environment kind, whichever is stricter', async () => {
  const at = (row: any) => gatewayDataClass(fakeGatewayPool(row), '11111111-1111-4111-8111-111111111111');
  assert.equal(await at({data_class: 0, kind: 'local'}), 0);
  assert.equal(await at({data_class: 0, kind: null}), 0, 'Phase 1 job without an environment');
  assert.equal(await at({data_class: 0, kind: 'staging'}), 1);
  assert.equal(await at({data_class: 0, kind: 'production'}), 1);
  assert.equal(await at({data_class: 1, kind: 'local'}), 1);
  assert.equal(await at({data_class: 0, kind: 'local', declared: 1}), 1);
  assert.equal(await at(undefined), 1);
});

// ---------------------------------------------------------------- inheritance: a job built from Class 1 evidence

test('C3 inheritance: the job class is raised by referenced Class 1 jobs and incidents, never by the job claim', async () => {
  const seen: any[] = [];
  const evidence = (rows: any[]) => ({query: async (sql: string, params: any[]) => { seen.push({sql, params}); return {rows}; }}) as any;
  const local: ResolvedEnvironment = {id: 'e', name: 'local', kind: 'local', safety: permissive, config: {}, dataClass: 0};
  const staging: ResolvedEnvironment = {...local, name: 'staging', kind: 'staging', dataClass: 1};
  const id = '22222222-2222-4222-8222-222222222222';
  // No evidence: the environment's class, no query at all.
  assert.equal(await jobDataClass(evidence([]), local, 'p', {dataClass: 1}), 0, 'a claimed class is ignored');
  assert.equal(seen.length, 0);
  assert.equal(await jobDataClass(evidence([]), staging, 'p', {dataClass: 0}), 1);
  // Source jobs from a staging environment, or incidents behind them, make the job Class 1.
  assert.equal(await jobDataClass(evidence([{data_class: 0, kind: 'staging'}]), local, 'p', {sourceJobIds: [id]}), 1);
  assert.equal(await jobDataClass(evidence([{data_class: 1, kind: 'local'}]), local, 'p', {incidentId: id}), 1);
  assert.equal(await jobDataClass(evidence([{data_class: 0, kind: 'local'}, {data_class: 0, kind: 'qa'}]), local, 'p', {incidentIds: [id]}), 0);
  assert.equal(await jobDataClass(evidence([{data_class: 0, kind: 'staging'}]), local, 'p', {}, id), 1, 'parent job (reproduction)');
  // Only well-formed ids are looked up, scoped to the project.
  seen.length = 0;
  assert.equal(await evidenceDataClass(evidence([]), 'p', {jobIds: ['not-a-uuid', 7], incidentIds: []}), 0);
  assert.equal(seen.length, 0);
  await evidenceDataClass(evidence([]), 'p', {jobIds: [id], incidentIds: [id]});
  assert.equal(seen[0].params[0], 'p');
  assert.deepEqual(inputEvidenceRefs({sourceJobId: 'a', sourceJobIds: ['b'], incidentId: 'c', incidentIds: ['d'], dataClass: 0}, 'e'), {jobIds: ['a', ['b'], 'e'], incidentIds: ['c', ['d']]});
});

// ---------------------------------------------------------------- C3 × W10: kind qa is a synthetic lane, staging never
test('C3 × W10: kind qa (qa-clone) is a synthetic lane for the world graph, scenarios and campaigns; staging and production stay refused', async () => {
  const {worldGraphLaneAllowed} = await import('../../packages/contracts/src/world-graph.ts');
  const {scenarioLaneOf, scenarioLaneDecision} = await import('../../packages/contracts/src/scenario.ts');
  const {assertWorldLane} = await import('../../apps/coordinator/src/services/world-graph.ts');
  const {createCampaign} = await import('../../apps/coordinator/src/services/campaigns.ts');
  // World graph: local and qa write the map; staging, production and unknown kinds never do.
  assert.equal(worldGraphLaneAllowed('qa'), true);
  assert.equal(worldGraphLaneAllowed('local'), true);
  for (const kind of ['staging', 'production', 'qa-clone', '', undefined, null]) assert.equal(worldGraphLaneAllowed(kind as any), false, String(kind));
  assert.doesNotThrow(() => assertWorldLane('qa'));
  assert.throws(() => assertWorldLane('staging'), (e: any) => e.statusCode === 403);
  // Scenarios: a kind-qa environment is the qa-clone lane; a staging/prod name is never synthetic, whatever its kind.
  assert.equal(scenarioLaneOf({name: 'qa-clone', kind: 'qa'}), 'qa-clone');
  assert.equal(scenarioLaneOf({name: 'staging-live', kind: 'qa'}), null);
  assert.equal(scenarioLaneOf({name: 'prod-copy', kind: 'qa'}), null);
  assert.equal(scenarioLaneOf({name: 'staging-live', kind: 'staging'}), 'staging-live', 'W11 (D-36)');
  assert.equal(scenarioLaneOf({name: 'prod', kind: 'production'}), null);
  assert.deepEqual(scenarioLaneDecision({lanes: ['local', 'qa-clone']}, {name: 'qa-clone', kind: 'qa'}), {allowed: true, lane: 'qa-clone'});
  assert.equal(scenarioLaneDecision({lanes: ['local']}, {name: 'qa-clone', kind: 'qa'}).allowed, false, 'a lane the scenario does not list');
  assert.equal(scenarioLaneDecision({lanes: ['local', 'qa-clone']}, {name: 'staging-live', kind: 'staging'}).allowed, false, 'staging-live must be listed by the scenario');
  assert.equal(scenarioLaneDecision({lanes: ['staging-live']}, {name: 'staging-live', kind: 'staging'}, {testAccountsOnly: true, clearState: false}).allowed, true, 'D-36: listed lane with test accounts');
  assert.equal(scenarioLaneDecision({lanes: ['staging-live']}, {name: 'staging-live', kind: 'staging'}).allowed, false, 'no test-account context: fail closed');
  // The lane matrix already lets a qa environment run the device engine a scenario needs; staging refuses it.
  assert.equal(code(decide('qa', permissive, {engine: 'mobile-scenario' as Engine}, off)), 'allowed');
  // D-36: the matrix lets staging run it with test accounts; the scenario lane gate (scenarioLaneDecision) above admits it with test accounts and clearState=false.
  assert.equal(code(decide('staging', permissive, {engine: 'mobile-scenario' as Engine}, off)), 'staging-test-accounts-required');
  // Campaigns: the environment gate accepts kind qa (the next query is reached) and refuses staging/production with 403.
  const reached = Error('past the lane gate');
  const fakeDb = (kind: string) => {
    let calls = 0;
    return {query: async () => { if (calls++ === 0) return {rows: [{id: 'e', name: 'x', kind, config: {}, project_name: 'p'}], rowCount: 1}; throw reached; }};
  };
  const req = (environment: string) => ({projectId: '00000000-0000-4000-8000-000000000001', trigger: 'manual' as const, triggerKey: 'k',
    spec: {environment, packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 360}});
  await assert.rejects(() => createCampaign(fakeDb('qa') as any, req('qa-clone'), 'admin'), (e: any) => e === reached);
  for (const kind of ['staging', 'production'])
    await assert.rejects(() => createCampaign(fakeDb(kind) as any, req('staging-live'), 'admin'), (e: any) => e.statusCode === 403 && /synthetic lanes/.test(e.message));
});
