import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SCENARIO_SLOT_LIMIT_MS, crossWorkerChildSpecs, criticalPathMs, parseScenario, planScenarioJob, scenarioChildCommandAllowed, scenarioGraph,
  scenarioLaneDecision, scenarioLaneOf, scenarioLeaseDeviceIds, validateScenario,
} from '../../packages/contracts/src/index.ts';
import {root} from '../../packages/worker/src/config.ts';

/** W10 X5.1 scenario contract: schema, validator errors, lanes; X5.2 job plan; X5.5 NepoLive scenario files. */

const base = () => ({
  schema: 'ta-scenario/v1', id: 'example', title: 'Example two-role scenario', feature: 'private-messaging', lanes: ['local', 'qa-clone'],
  roles: [{id: 'userA', platform: 'android', account: 'userA'}, {id: 'userB', platform: 'ios', account: 'userB'}],
  steps: {
    userA: [{kind: 'ui', id: 'open', step: {action: 'goto', route: '/chats-list'}}, {kind: 'barrier', name: 'ready', timeoutMs: 60_000},
      {kind: 'ui', step: {action: 'type', target: {text: 'Message'}, text: 'TA-X5-m1 hi'}}, {kind: 'ui', id: 'send', step: {action: 'tap', target: {text: 'Send'}}}],
    userB: [{kind: 'ui', step: {action: 'goto', route: '/chats-list'}}, {kind: 'barrier', name: 'ready', timeoutMs: 60_000},
      {kind: 'waitFor', id: 'got', sees: {text: 'TA-X5-m1', route: '/chat*'}, timeoutMs: 60_000}],
  },
  expectations: {crossDevice: [{id: 'b-sees', after: {role: 'userA', step: 'send'}, observer: 'userB', sees: {text: 'TA-X5-m1'}, withinMs: 15_000}], backend: []},
  checks: [{kind: 'delivery', id: 'd', sender: 'userA', receiver: 'userB', tokenPattern: 'TA-X5-m\\d', withinMs: 15_000}],
}) as any;
const codes = (raw: unknown) => {
  const v = validateScenario(raw);
  return v.ok ? [] : v.errors.map(e => e.code);
};

test('X5.1 a valid example parses with defaults and passes validation', () => {
  const v = validateScenario(base());
  assert.equal(v.ok, true, JSON.stringify(!v.ok && v.errors));
  const s = parseScenario(base());
  assert.equal(s.slotLimitMs, SCENARIO_SLOT_LIMIT_MS);
  assert.deepEqual(s.requires, []);
  assert.equal(s.roles[1].device, 'any');
  // Critical path: goto 30 s + barrier 60 s + max(type 30 s + tap 30 s, waitFor 60 s) = 150 s.
  assert.equal(criticalPathMs(scenarioGraph(s)).ms, 150_000);
});

test('X5.1 the validator names unknown roles, unknown steps and self-references', () => {
  const a = base(); a.expectations.crossDevice[0].observer = 'userC';
  assert.ok(codes(a).includes('unknown-role'));
  const b = base(); b.expectations.crossDevice[0].after.step = 'nope';
  assert.ok(codes(b).includes('unknown-step'));
  const c = base(); c.expectations.crossDevice[0].observer = 'userA';
  assert.ok(codes(c).includes('self-reference'));
  const d = base(); d.steps.userC = [{kind: 'ui', step: {action: 'wait', ms: 100}}];
  assert.ok(codes(d).includes('steps-without-role'));
  const e = base(); e.roles.push({id: 'userA', platform: 'web', account: 'admin'});
  assert.ok(codes(e).includes('duplicate-role'));
  const f = base(); f.roles = [f.roles[0]]; delete f.steps.userB; f.expectations.crossDevice = []; f.checks = [];
  assert.ok(codes(f).includes('role-count'));
  const v = validateScenario(a);
  assert.ok(!v.ok && v.errors.some(x => x.path === 'expectations.crossDevice.0.observer' && /Unknown role userC/.test(x.message)));
});

test('X5.1 a barrier never reached by a participant is an error that names the role', () => {
  const s = base(); s.steps.userB.splice(1, 1);
  const v = validateScenario(s);
  assert.ok(!v.ok);
  assert.ok(v.errors.some(e => e.code === 'barrier-not-reached' && /never reached by role userB/.test(e.message)), JSON.stringify(v.errors));
  const twice = base(); twice.steps.userA.push({kind: 'barrier', name: 'ready', timeoutMs: 1000});
  assert.ok(codes(twice).includes('barrier-duplicate'));
  const subset = base(); subset.roles.push({id: 'admin', platform: 'web', account: 'admin'}); subset.steps.admin = [{kind: 'ui', step: {action: 'wait', ms: 50}}];
  assert.ok(codes(subset).includes('barrier-not-reached'), 'default participants are all roles');
  subset.steps.userA[1].roles = ['userA', 'userB']; subset.steps.userB[1].roles = ['userA', 'userB'];
  assert.deepEqual(codes(subset), [], 'an explicit participant subset is fine');
});

test('X5.1 cycles: crossed barriers and waitStep loops are deadlocks', () => {
  const crossed = base();
  crossed.steps.userA = [{kind: 'barrier', name: 'x', timeoutMs: 1000}, {kind: 'barrier', name: 'y', timeoutMs: 1000}];
  crossed.steps.userB = [{kind: 'barrier', name: 'y', timeoutMs: 1000}, {kind: 'barrier', name: 'x', timeoutMs: 1000}];
  crossed.expectations.crossDevice = []; crossed.checks = [];
  const v = validateScenario(crossed);
  assert.ok(!v.ok && v.errors.some(e => e.code === 'cycle' && /barrier:x/.test(e.message) && /barrier:y/.test(e.message)), JSON.stringify(!v.ok && v.errors));
  const loop = base();
  loop.steps.userA = [{kind: 'waitStep', id: 'wa', after: {role: 'userB', step: 'wb'}, timeoutMs: 1000}];
  loop.steps.userB = [{kind: 'waitStep', id: 'wb', after: {role: 'userA', step: 'wa'}, timeoutMs: 1000}];
  loop.expectations.crossDevice = []; loop.checks = [];
  assert.ok(codes(loop).includes('cycle'));
  const self = base(); self.steps.userA.push({kind: 'waitStep', after: {role: 'userA', step: 'open'}, timeoutMs: 1000});
  assert.ok(codes(self).includes('self-reference'));
});

test('X5.1 timeouts over the 30-minute slot are refused, per step and along the critical path', () => {
  const one = base(); one.steps.userB[2].timeoutMs = SCENARIO_SLOT_LIMIT_MS + 1;
  assert.ok(codes(one).includes('timeout-exceeds-slot'));
  const exp = base(); exp.expectations.crossDevice[0].withinMs = 31 * 60_000;
  assert.ok(codes(exp).includes('timeout-exceeds-slot'));
  const path_ = base(); path_.steps.userA.push(...Array.from({length: 3}, () => ({kind: 'waitFor', sees: {text: 'x'}, timeoutMs: 10 * 60_000})));
  const v = validateScenario(path_);
  assert.ok(!v.ok && v.errors.some(e => e.code === 'timeout-exceeds-slot' && /Worst-case duration/.test(e.message)));
  const slot = base(); slot.slotLimitMs = 40 * 60_000;
  assert.ok(codes(slot).includes('slot-limit'));
});

test('X5.1/X5.5 lanes: staging and production are rejected; local, qa-clone and (W11, D-36) staging-live run', () => {
  const ok = base(); ok.lanes = ['staging-live'];
  assert.equal(validateScenario(ok).ok, true, 'W11: staging-live is a scenario lane');
  for (const lane of ['production', 'staging', 'prod']) {
    const s = base(); s.lanes = ['local', lane];
    const v = validateScenario(s);
    assert.ok(!v.ok && v.errors.some(e => e.code === 'lane-not-synthetic' && e.message.includes(lane)), lane);
  }
  assert.equal(scenarioLaneOf({name: 'qa-clone', kind: 'local'}), 'qa-clone');
  assert.equal(scenarioLaneOf({name: 'local', kind: 'local'}), 'local');
  assert.equal(scenarioLaneOf({name: 'staging-live', kind: 'local'}), null, 'a staging name is never synthetic, whatever its kind');
  assert.equal(scenarioLaneOf({name: 'staging-live', kind: 'staging'}), 'staging-live', 'W11 (D-36): the staging-live environment is its own lane');
  assert.equal(scenarioLaneOf({name: 'staging-other', kind: 'staging'}), null, 'only the environment named staging-live');
  assert.equal(scenarioLaneOf({name: 'prod', kind: 'production'}), null);
  const s = parseScenario(base());
  assert.deepEqual(scenarioLaneDecision(s, {name: 'qa-clone', kind: 'local'}), {allowed: true, lane: 'qa-clone'});
  assert.equal(scenarioLaneDecision(s, {name: 'staging-live', kind: 'staging'}).allowed, false, 'staging-live not listed by this scenario');
  const stg = {name: 'staging-live', kind: 'staging'};
  // D-36: staging-live needs test accounts and clearState=false; fail closed when the context is missing.
  assert.deepEqual(scenarioLaneDecision({lanes: ['staging-live']}, stg, {testAccountsOnly: true, clearState: false}), {allowed: true, lane: 'staging-live'});
  assert.deepEqual(scenarioLaneDecision({lanes: ['staging-live']}, stg, {testAccountsOnly: true}), {allowed: true, lane: 'staging-live'});
  for (const ctx of [undefined, {}, {testAccountsOnly: false}, {testAccountsOnly: true, clearState: true}])
    assert.equal((scenarioLaneDecision({lanes: ['staging-live']}, stg, ctx as any) as any).code, 'scenario-staging-scope');
  assert.equal(scenarioLaneDecision({lanes: ['staging-live']}, {name: 'staging-live', kind: 'production'}, {testAccountsOnly: true}).allowed, false);
  assert.equal(scenarioLaneDecision({lanes: ['staging-live']}, {name: 'prod', kind: 'production'}).allowed, false);
  assert.equal(scenarioLaneDecision({lanes: ['local']}, {name: 'qa-clone', kind: 'local'}).allowed, false, 'a lane the scenario does not list');
});

test('X5.1 data rules: no aiAction, synthetic typed text only, valid patterns, known captures, no lifecycle on web', () => {
  const ai = base(); ai.steps.userA.push({kind: 'ui', step: {action: 'aiAction', goal: 'send a message'}});
  assert.ok(codes(ai).includes('ai-step-not-allowed'));
  const real = base(); real.steps.userA[2].step.text = 'hello from a real person';
  assert.ok(codes(real).includes('typed-text-not-synthetic'));
  const secret = base(); secret.steps.userA[2].step.text = '{{secret:userA.password}}';
  assert.deepEqual(codes(secret), []);
  const pat = base(); pat.checks[0].tokenPattern = 'TA-(';
  assert.ok(codes(pat).includes('bad-pattern'));
  const cap = base(); cap.checks.push({kind: 'conservation', id: 'c', terms: [{before: 'x', after: 'y'}], expectedSum: 1});
  assert.ok(codes(cap).includes('unknown-capture'));
  const noGroup = base(); noGroup.steps.userA.push({kind: 'captureUi', name: 'n', pattern: 'Followers \\d+'});
  assert.ok(codes(noGroup).includes('bad-pattern'));
  const web = base(); web.roles[1].platform = 'web'; web.steps.userB.push({kind: 'lifecycle', event: 'pause'});
  assert.ok(codes(web).includes('platform-step'));
  assert.deepEqual(codes({...base(), extra: 1}), ['schema'], 'unknown keys are refused');
});

test('X5.2 job plan: every role bound once, anchor among the devices, sorted lease names, account leases', () => {
  const scenario = base();
  scenario.roles[1].platform = 'android';
  const plan = planScenarioJob({scenario, devices: [{role: 'userB', deviceId: 'R9'}, {role: 'userA', deviceId: 'R1'}]}, 'R9', 'qa-clone');
  assert.deepEqual(plan.deviceIds, ['R1', 'R9']);
  assert.deepEqual(plan.deviceLeaseNames, ['device:R1', 'device:R9']);
  assert.deepEqual(plan.accountLeases, [{name: 'account:qa-clone.userA', mode: 'exclusive'}, {name: 'account:qa-clone.userB', mode: 'exclusive'}]);
  assert.deepEqual(scenarioLeaseDeviceIds({scenario, devices: [{role: 'userB', deviceId: 'R9'}, {role: 'userA', deviceId: 'R1'}]}, 'R9'), ['R1', 'R9']);
  assert.throws(() => planScenarioJob({scenario, devices: [{role: 'userA', deviceId: 'R1'}]}, 'R1'), /role userB is not bound/);
  assert.throws(() => planScenarioJob({scenario, devices: [{role: 'userA', deviceId: 'R1'}, {role: 'userB', deviceId: 'R1'}]}, 'R1'), /device is bound to two roles/);
  assert.throws(() => planScenarioJob({scenario, devices: [{role: 'userA', deviceId: 'R1'}, {role: 'userB', deviceId: 'R2'}]}, 'R3'), /job device must be one of/);
  assert.throws(() => planScenarioJob({scenario, devices: [{role: 'userA', deviceId: 'R1'}], remote: [{role: 'userB', surface: 'mobile', deviceId: 'R2'}]}, 'R1'), /use cross-worker/);
  assert.throws(() => planScenarioJob({scenario, mode: 'cross-worker', devices: [{role: 'userA', deviceId: 'R1'}], remote: [{role: 'userB', surface: 'mobile'}]}, 'R1'), /needs a deviceId/);
  const bad = base(); bad.lanes = ['production'];
  assert.throws(() => planScenarioJob({scenario: bad, devices: [{role: 'userA', deviceId: 'R1'}, {role: 'userB', deviceId: 'R2'}]}, 'R1'), /not allowed/);
});

test('X5.2 cross-worker: child specs per remote role; a command reaches only the orchestrator’s own running child session', () => {
  const scenario = base(); scenario.roles[1] = {id: 'userB', platform: 'web', account: 'admin'};
  const plan = planScenarioJob({scenario, mode: 'cross-worker', devices: [{role: 'userA', deviceId: 'R1'}], remote: [{role: 'userB', surface: 'web'}]}, 'R1');
  assert.deepEqual(crossWorkerChildSpecs(plan), [{role: 'userB', engine: 'session-web', surface: 'web'}]);
  assert.throws(() => planScenarioJob({scenario, devices: [{role: 'userA', deviceId: 'R1'}, {role: 'userB', deviceId: 'R2'}]}, 'R1'), /Web role userB cannot be bound to a device/);
  const id = 'orch';
  assert.deepEqual(scenarioChildCommandAllowed(id, {parent_job_id: id, engine: 'session-mobile', status: 'running'}), {allowed: true});
  assert.equal(scenarioChildCommandAllowed(id, {parent_job_id: 'other', engine: 'session-mobile', status: 'running'}).allowed, false);
  assert.equal(scenarioChildCommandAllowed(id, {parent_job_id: id, engine: 'mobile-explore', status: 'running'}).allowed, false);
  assert.equal(scenarioChildCommandAllowed(id, {parent_job_id: id, engine: 'session-web', status: 'queued'}).allowed, false);
  assert.equal(scenarioChildCommandAllowed(id, undefined).allowed, false);
});

test('X5.5 NepoLive scenarios: at least 8, all valid, synthetic lanes only, drawn from the Feature Map, the replacement noted', () => {
  const dir = path.join(root, 'targets/nepolive/scenarios');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  assert.ok(files.length >= 8, `${files.length} scenario files`);
  const project = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
  const features = new Set(project.featureMap.map((f: any) => f.id));
  const sources = new Set<string>();
  for (const f of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const v = validateScenario(raw);
    assert.ok(v.ok, `${f}: ${JSON.stringify(!v.ok && v.errors)}`);
    assert.ok(features.has(v.scenario.feature), `${f}: feature ${v.scenario.feature} is in the Feature Map`);
    assert.ok(v.scenario.lanes.every(l => l === 'local' || l === 'qa-clone'), f);
    sources.add(v.scenario.source!);
    if (v.scenario.replaces) assert.match(v.scenario.replaces.reason, /streaming path/);
  }
  for (let i = 1; i <= 8; i++) assert.ok(sources.has(`appendix-e#${i}`), `Appendix E #${i} is covered`);
  assert.ok(sources.has('appendix-e#4-replacement'));
});

test('X5.2 fixture scenarios for bar M2 are valid and target the fake social backend', () => {
  const dir = path.join(root, 'fixtures/fake-social-scenarios');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  assert.equal(files.length, 3);
  for (const f of files) assert.ok(validateScenario(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).ok, f);
});
