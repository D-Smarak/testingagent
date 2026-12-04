import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {parseScenario, type Scenario, type SessionCommand} from '../../packages/contracts/src/index.ts';
import {VirtualClock} from '../../packages/worker/src/engines/scenario/clock.ts';
import {FakeSocialBackend, FakeSocialDriver, type FakeSocialFaults} from '../../packages/worker/src/engines/scenario/fake-social.ts';
import {runScenario} from '../../packages/worker/src/engines/scenario/orchestrator.ts';
import {DriverRoleRunner, SessionRoleRunner, resolveTarget, type RoleRunner, type ScenarioRelay} from '../../packages/worker/src/engines/scenario/runner.ts';
import {mobileScenario} from '../../packages/worker/src/engines/scenario/index.ts';
import {ENGINES} from '../../packages/worker/src/engines/index.ts';
import {ENGINE_POLICY, laneOf} from '../../packages/contracts/src/index.ts';
import {root} from '../../packages/worker/src/config.ts';

/** W10 X5.2: the orchestrator across two fake devices exchanging messages through an in-memory fake backend. */

const FIXTURES = path.join(root, 'fixtures/fake-social-scenarios');
const fixture = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8')));

function setup(scenario: Scenario, faults: FakeSocialFaults = {}) {
  const clock = new VirtualClock();
  const backend = new FakeSocialBackend(['userA', 'userB', 'admin'], faults);
  const runners = new Map<string, RoleRunner>();
  scenario.roles.forEach((r, i) => runners.set(r.id, new DriverRoleRunner(r.id, new FakeSocialDriver(`fake-${i + 1}`, r.account, backend, clock), clock)));
  return {clock, backend, runners};
}

const TWO_PEERS = parseScenario({
  schema: 'ta-scenario/v1', id: 'two-peers', title: 'Two fake devices exchange one message', feature: 'private-messaging', lanes: ['local'],
  roles: [{id: 'alice', platform: 'android', account: 'userA'}, {id: 'bob', platform: 'android', account: 'userB'}],
  steps: {
    alice: [{kind: 'ui', step: {action: 'goto', route: '/chat/userB'}}, {kind: 'barrier', name: 'ready', timeoutMs: 30_000},
      {kind: 'ui', step: {action: 'type', target: {text: 'Message'}, text: 'TA-X5-m1 hi'}}, {kind: 'ui', id: 'send', step: {action: 'tap', target: {text: 'Send'}}},
      {kind: 'waitFor', sees: {text: 'TA-X5-r1', route: '/chat/*'}, timeoutMs: 30_000}],
    bob: [{kind: 'ui', step: {action: 'goto', route: '/chat/userA'}}, {kind: 'barrier', name: 'ready', timeoutMs: 30_000},
      {kind: 'waitFor', id: 'got', sees: {text: 'TA-X5-m1'}, timeoutMs: 30_000},
      {kind: 'ui', step: {action: 'type', target: {text: 'Message'}, text: 'TA-X5-r1 hello back'}}, {kind: 'ui', id: 'reply', step: {action: 'tap', target: {text: 'Send'}}}],
  },
  expectations: {crossDevice: [{id: 'bob-sees', after: {role: 'alice', step: 'send'}, observer: 'bob', sees: {text: 'TA-X5-m1', route: '/chat/*'}, withinMs: 5000}]},
  checks: [{kind: 'delivery', id: 'd', sender: 'alice', receiver: 'bob', tokenPattern: 'TA-X5-m\\d', route: '/chat/*', withinMs: 10_000},
    {kind: 'exactlyOnce', id: 'once', receiver: 'bob', tokenPattern: 'TA-X5-m\\d', route: '/chat/*'}],
});

test('X5.2 two fake devices exchange a message through the fake backend: barrier, waits, expectation, per-device timeline', async () => {
  const {runners, backend, clock} = setup(TWO_PEERS);
  const r = await runScenario(TWO_PEERS, runners, {clock, pollMs: 200});
  assert.equal(r.verdict, 'passed', r.summary);
  assert.deepEqual(r.roles.map(x => [x.role, x.status, x.completedSteps, x.totalSteps]), [['alice', 'completed', 5, 5], ['bob', 'completed', 5, 5]]);
  assert.equal(r.expectations[0].status, 'passed');
  assert.ok(r.checks.every(c => c.passed));
  assert.equal(backend.messages.length, 2);
  // Per-device timelines: each role has its own ordered entries; both pass the barrier.
  for (const role of ['alice', 'bob']) {
    const t = r.timelines[role];
    assert.ok(t.length >= 5);
    assert.ok(t.every((e, i) => i === 0 || t[i - 1].atMs <= e.atMs), `${role} timeline is time-ordered`);
    assert.ok(t.some(e => e.kind === 'barrier' && e.action === 'release:ready'));
  }
  assert.equal(r.timelines.alice.find(e => e.action === 'type')?.typed, 'TA-X5-m1 hi');
});

test('X5.2 the fixture scenarios (bar M2 inputs) pass 3 of 3 on clean restores of the fake backend', async () => {
  const files = fs.readdirSync(FIXTURES).filter(f => f.endsWith('.json')).sort();
  assert.equal(files.length, 3);
  for (const f of files) {
    const s = fixture(f);
    for (let i = 0; i < 3; i++) {
      const {runners, backend, clock} = setup(s);
      const r = await runScenario(s, runners, {clock, backend, pollMs: 250});
      assert.equal(r.verdict, 'passed', `${f} run ${i + 1}: ${r.summary} ${JSON.stringify(r.expectations.filter(e => e.status !== 'passed'))} ${JSON.stringify(r.findings)}`);
    }
  }
});

test('X5.3 end to end: each planted fake-backend defect fails its fixture scenario with the right check, never a clean one', async () => {
  const cases: [string, FakeSocialFaults, string][] = [
    ['messaging-offline.json', {duplicateDelivery: true}, 'exactlyOnce'],
    ['messaging-offline.json', {reorder: true}, 'order'],
    ['messaging-offline.json', {dropWhileOffline: true}, 'offlineCatchUp'],
    ['messaging-offline.json', {statusRegression: true}, 'monotonic'],
    ['follow-gift.json', {doubleCredit: true}, 'conservation'],
    ['last-item.json', {oversell: true}, 'singleWinner'],
  ];
  for (const [file, faults, kind] of cases) {
    const s = fixture(file);
    const {runners, backend, clock} = setup(s, faults);
    const r = await runScenario(s, runners, {clock, backend, pollMs: 250});
    assert.notEqual(r.verdict, 'passed', `${file} ${JSON.stringify(faults)} must not pass`);
    const kinds = new Set([...r.findings.map(x => x.check), ...(r.failure ? ['step-failure'] : [])]);
    assert.ok(kinds.has(kind as any) || (r.failure && kind === 'offlineCatchUp'), `${file} ${JSON.stringify(faults)}: expected ${kind}, got ${[...kinds].join(',')} ${r.summary}`);
  }
});

test('X5.2 a failing step aborts every role, names the step and leaves later expectations not evaluated', async () => {
  const s = parseScenario({...JSON.parse(JSON.stringify(TWO_PEERS)), steps: {...TWO_PEERS.steps, alice: [{kind: 'ui', step: {action: 'goto', route: '/chat/userB'}}, {kind: 'barrier', name: 'ready', timeoutMs: 30_000},
    {kind: 'ui', step: {action: 'tap', target: {text: 'Nonexistent'}}}, {kind: 'ui', id: 'send', step: {action: 'tap', target: {text: 'Send'}}}]}});
  const {runners, clock} = setup(s);
  const r = await runScenario(s, runners, {clock, pollMs: 200});
  assert.equal(r.verdict, 'failed');
  assert.equal(r.failure?.role, 'alice');
  assert.equal(r.failure?.stepIndex, 2);
  assert.match(r.failure!.reason, /No control labelled "Nonexistent"/);
  assert.equal(r.roles.find(x => x.role === 'bob')?.status, 'aborted');
  assert.equal(r.expectations.find(e => e.id === 'bob-sees')?.status, 'not-evaluated');
});

test('X5.2 a barrier one role never reaches times out with the missing role named', async () => {
  const s = parseScenario({...JSON.parse(JSON.stringify(TWO_PEERS)), expectations: {crossDevice: []}, checks: [], steps: {
    alice: [{kind: 'barrier', name: 'ready', timeoutMs: 5_000}],
    bob: [{kind: 'waitFor', sees: {text: 'never shown'}, timeoutMs: 20_000}, {kind: 'barrier', name: 'ready', timeoutMs: 5_000}],
  }});
  const {runners, clock} = setup(s);
  const r = await runScenario(s, runners, {clock, pollMs: 500});
  assert.equal(r.verdict, 'failed');
  assert.match(r.failure!.reason, /Barrier ready timed out after 5000 ms; still waiting for bob/);
});

test('X5.2 a cross-device expectation that is never met fails with its deadline; an unsupported step blocks', async () => {
  const s = parseScenario({...JSON.parse(JSON.stringify(TWO_PEERS)), checks: [],
    expectations: {crossDevice: [{id: 'never', after: {role: 'alice', step: 'send'}, observer: 'bob', sees: {text: 'TA-X5-zz'}, withinMs: 3000}]}});
  const a = setup(s);
  const r = await runScenario(s, a.runners, {clock: a.clock, pollMs: 500});
  assert.equal(r.verdict, 'failed');
  assert.match(r.expectations[0].detail, /did not see "TA-X5-zz" within 3000 ms/);

  const b = parseScenario({...JSON.parse(JSON.stringify(TWO_PEERS)), expectations: {crossDevice: []}, checks: [], steps: {
    alice: [{kind: 'ui', step: {action: 'tap', target: {intent: 'open the first conversation'}}}], bob: [{kind: 'ui', step: {action: 'wait', ms: 100}}]}});
  const sb = setup(b);
  const r2 = await runScenario(b, sb.runners, {clock: sb.clock});
  assert.equal(r2.verdict, 'blocked');
  assert.equal(r2.failure?.unsupported, true);
});

test('X5.2 target resolution is deterministic: exact label, then contains, quoted intent, selector, index, point', () => {
  const a = (label: string, kind: any = 'button', identifier = label.toLowerCase()) => ({id: label, controlKey: label, kind, label, hint: '', identifier, obscured: false, focused: false, enabled: true, box: {left: 0, top: 0, right: 10, bottom: 10}, center: [5, 5] as [number, number]});
  const actions = [a('Send message'), a('Send'), a('Message', 'textField', 'msg-field')];
  assert.equal(resolveTarget(actions, {text: 'send'}).action?.label, 'Send');
  assert.equal(resolveTarget(actions, {text: 'mess'}).action?.label, 'Send message');
  assert.equal(resolveTarget(actions, {intent: 'tap "Send"'}).action?.label, 'Send');
  assert.equal(resolveTarget(actions, {selector: '#msg-field'}).action?.label, 'Message');
  assert.equal(resolveTarget(actions, {index: 0}).action?.label, 'Send message');
  assert.equal(resolveTarget(actions, undefined, 'textField').action?.label, 'Message');
  assert.match(resolveTarget(actions, {intent: 'the send button'}).error!, /locator cache/);
});

test('X5.2 cross-worker mode: a remote role runs through session commands relayed by the coordinator', async () => {
  const clock = new VirtualClock();
  const backend = new FakeSocialBackend();
  const remoteDriver = new FakeSocialDriver('remote-1', 'userB', backend, clock);
  const remoteRunner = new DriverRoleRunner('bob', remoteDriver, clock);
  const sent: SessionCommand[] = [];
  // Fake relay = what the child session-mobile job does with each command (snapshot / step / stop).
  const relay: ScenarioRelay = {
    async command(childJobId, command) {
      assert.equal(childJobId, 'child-job-1');
      sent.push(command);
      if (command.op === 'snapshot') { const o = await remoteRunner.observe(); return {status: 'done', result: {route: o.route, candidates: o.labels.map((l, i) => ({index: i, text: l, label: l}))}}; }
      if (command.op === 'step') { const r = await remoteRunner.runStep(command.step); return {status: 'done', result: {ok: r.ok, error: r.error, routeAfter: r.observation?.route, compactedTree: (r.observation?.labels ?? []).map(l => ({text: l, label: l}))}}; }
      return {status: 'done', result: {stopping: true}};
    },
  };
  const runners = new Map<string, RoleRunner>([
    ['alice', new DriverRoleRunner('alice', new FakeSocialDriver('local-1', 'userA', backend, clock), clock)],
    ['bob', new SessionRoleRunner('bob', 'remote-1', 'child-job-1', relay)],
  ]);
  const r = await runScenario(TWO_PEERS, runners, {clock, pollMs: 200});
  assert.equal(r.verdict, 'passed', r.summary);
  assert.ok(sent.some(c => c.op === 'step') && sent.some(c => c.op === 'snapshot'));
  await runners.get('bob')!.close();
  assert.equal(sent.at(-1)?.op, 'stop');
});

test('X5.2 engine mobile-scenario: registered as device class on the heavy lane; blocks without a driver adapter or on a non-synthetic lane', async () => {
  assert.equal(ENGINE_POLICY['mobile-scenario'], 'device');
  assert.equal(laneOf('mobile-scenario'), 'heavy');
  assert.equal(ENGINES.get('mobile-scenario')?.manifest.requires.device, true);
  const input = {scenario: TWO_PEERS, devices: [{role: 'alice', deviceId: 'R1'}, {role: 'bob', deviceId: 'R2'}]};
  const noDriver = await mobileScenario({id: 'j', device_id: 'R1', input, environment: {name: 'local', kind: 'local'}});
  assert.equal(noDriver.status, 'blocked');
  assert.equal((noDriver.details as any).errorClass, 'driver-unavailable');
  for (const environment of [{name: 'staging-live', kind: 'local'}, {name: 'prod', kind: 'production'}]) {
    const r = await mobileScenario({id: 'j', device_id: 'R1', input, environment});
    assert.equal(r.status, 'blocked');
    assert.equal((r.details as any).policyBlocked, true, environment.name);
    assert.match(r.summary, /synthetic lanes only/);
  }
  // W11 (D-36): staging-live is a lane, but only for a scenario that lists it (TWO_PEERS lists local only).
  const notListed = await mobileScenario({id: 'j', device_id: 'R1', input, environment: {name: 'staging-live', kind: 'staging'}});
  assert.equal(notListed.status, 'blocked');
  assert.equal((notListed.details as any).policyBlocked, true);
  assert.match(notListed.summary, /does not list lane staging-live/);
  const bad = await mobileScenario({id: 'j', device_id: 'R9', input, environment: {name: 'local', kind: 'local'}});
  assert.match(bad.summary, /job device must be one of the scenario devices/);
});
