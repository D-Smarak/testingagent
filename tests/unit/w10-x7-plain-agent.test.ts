// W10 X7.4 — the plain-agent arm (bar I4): prompt, parsing, budget, lane refusal, determinism, gateway seam, gym pipeline.
// No live model call: every model here is scripted or a fake gateway/CLI function.
import test from 'node:test';
import assert from 'node:assert/strict';
import {CheckRegistry, type DriverObservation} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {FakeExploreDriver, type FakeApp} from '../../packages/worker/src/engines/flutter/explore-driver-fake.ts';
import {
  buildPlainAgentPrompt, buildPlainAgentView, parsePlainAgentAnswer, plainAgentLaneRefusal, plainAgentPromptSha256, runPlainAgent,
  PLAIN_AGENT_ACTIONS, PLAIN_AGENT_PROMPT_VERSION, PLAIN_AGENT_SCHEMA, PLAIN_AGENT_SYSTEM_PROMPT, PlainAgentRefused,
} from '../../packages/worker/src/engines/flutter/plain-agent.ts';
import {
  gatewayPlainAgentModel, plainAgentHeuristicPolicy, plainAgentMissingSteps, plainAgentModelId, scriptedPlainAgentModel, D29_EXPLORER_MODEL,
} from '../../packages/worker/src/engines/flutter/plain-agent-model.ts';
import {UNTRUSTED_RULE} from '../../packages/worker/src/shared/untrusted.ts';
import {errorScreenCheck} from '../../packages/worker/src/gym/gym-checks.ts';
import {getArm} from '../../packages/worker/src/gym/arms.ts';
import {PLAIN_AGENT_ARM, plainAgentArm, registerPlainAgentArm} from '../../packages/worker/src/gym/plain-agent-arm.ts';
import {runGymSlot} from '../../packages/worker/src/gym/run.ts';
import {cachedShape} from '../../scripts/ta-bench/gym/shapes.ts';
import {defectsPerDeviceHour, i4Markdown, precisionOf, runI4Gym} from '../../scripts/ta-bench/w10-i4.ts';

const APP: FakeApp = {start: '/home', screens: {
  '/home': {controls: [{label: 'Shop', to: '/shop'}, {label: 'Search', kind: 'textField'}, {label: 'Broken', to: '/broken'}, {label: 'Boom', crash: true}], text: ['Welcome back']},
  '/shop': {controls: [{label: 'Product', to: '/shop/item'}], text: ['Shop']},
  '/shop/item': {controls: [{label: 'Add to cart'}]},
  '/broken': {controls: [], text: ['Unhandled exception: null check'], errorScreen: true},
}};

const ans = (a: Record<string, string>) => JSON.stringify({action: '', target: '', text: '', direction: '', report_family: 'none', report_note: '', ...a});
const allowed = PLAIN_AGENT_ACTIONS;
async function observe(app = APP) { const d = new FakeExploreDriver(app); return {d, obs: await d.observe()}; }
const idOf = (obs: DriverObservation, label: string) => obs.actions.find((a) => a.label === label || a.hint === label)!.id;

test('X7.4: the prompt is fixed and versioned; the agent sees text and controls, never the route', async () => {
  const {obs} = await observe();
  assert.equal(PLAIN_AGENT_PROMPT_VERSION, 'plain-agent/v1');
  assert.match(plainAgentPromptSha256(), /^[0-9a-f]{64}$/);
  assert.equal(plainAgentPromptSha256(), plainAgentPromptSha256());
  assert.ok(PLAIN_AGENT_SYSTEM_PROMPT.includes(UNTRUSTED_RULE), 'the untrusted-evidence rule is part of the fixed prompt');
  const view = buildPlainAgentView(obs, {step: 0, maxSteps: 10, history: [], allowed, reportFamilies: ['error-screen']});
  const {system, user} = buildPlainAgentPrompt(view);
  assert.equal(system, PLAIN_AGENT_SYSTEM_PROMPT);
  assert.ok(user.includes('Welcome back') && user.includes('"Shop"'));
  assert.ok(!user.includes('/home'), 'no route name in the prompt');
  assert.deepEqual(PLAIN_AGENT_SCHEMA.required, ['action', 'target', 'text', 'direction', 'report_family', 'report_note']);
});

test('X7.4: answer parsing — valid actions, fences and prose around JSON', async () => {
  const {obs} = await observe();
  const o = {allowed, reportFamilies: ['error-screen']};
  const tap = parsePlainAgentAnswer(ans({action: 'tap', target: idOf(obs, 'Shop')}), obs, o);
  assert.ok(tap.ok && tap.action.kind === 'tap' && tap.action.label === 'Shop');
  const fenced = parsePlainAgentAnswer('Sure.\n```json\n' + ans({action: 'scroll', direction: 'down'}) + '\n```', obs, o);
  assert.ok(fenced.ok && fenced.action.kind === 'scroll' && fenced.action.direction === 'DOWN');
  const typed = parsePlainAgentAnswer({action: 'type', target: idOf(obs, 'Search'), text: 'hello\u0007 world', direction: '', report_family: 'none', report_note: ''}, obs, o);
  assert.ok(typed.ok && typed.action.kind === 'type' && typed.action.text === 'hello  world' && typed.action.isSecret === false);
  assert.ok(parsePlainAgentAnswer(ans({action: 'back'}), obs, o).ok);
  const swipe = parsePlainAgentAnswer(ans({action: 'swipe', direction: 'left'}), obs, o);
  assert.ok(swipe.ok && swipe.action.kind === 'swipe' && swipe.action.direction === 'LEFT');
  const rep = parsePlainAgentAnswer(ans({action: 'back', report_family: 'error-screen', report_note: 'error text'}), obs, o);
  assert.ok(rep.ok && rep.report?.family === 'error-screen');
  const other = parsePlainAgentAnswer(ans({action: 'back', report_family: 'made-up'}), obs, o);
  assert.ok(other.ok && !other.report && other.ignoredReport === 'made-up', 'a family outside the list is dropped');
});

test('X7.4: answer parsing — malformed output', async () => {
  const {obs} = await observe();
  const o = {allowed, reportFamilies: []};
  for (const raw of ['tap the shop button', '{"action": "tap", "target": ', '[1,2]', 42, null, undefined, JSON.stringify({target: '1'}), JSON.stringify({action: ''})]) {
    const r = parsePlainAgentAnswer(raw, obs, o);
    assert.ok(!r.ok && r.error === 'malformed', `${JSON.stringify(raw)} → ${JSON.stringify(r)}`);
  }
});

test('X7.4: answer parsing — invalid actions are refused against the screen and the driver', async () => {
  const {obs} = await observe();
  const o = {allowed, reportFamilies: []};
  const disabledObs: DriverObservation = {...obs, actions: obs.actions.map((a) => (a.label === 'Shop' ? {...a, enabled: false} : a))};
  const cases: [unknown, DriverObservation, string][] = [
    [ans({action: 'fly'}), obs, 'unknown action'],
    [ans({action: 'tap', target: 'no-such-id'}), obs, 'not on screen'],
    [ans({action: 'tap', target: idOf(obs, 'Shop')}), disabledObs, 'disabled'],
    [ans({action: 'type', target: idOf(obs, 'Shop'), text: 'x'}), obs, 'not a text field'],
    [ans({action: 'type', target: idOf(obs, 'Search'), text: '   '}), obs, 'empty text'],
    [ans({action: 'type', target: idOf(obs, 'Search'), text: '{{password}}'}), obs, 'placeholders'],
    [ans({action: 'scroll', direction: 'left'}), obs, 'up or down'],
    [ans({action: 'swipe', direction: ''}), obs, 'left or right'],
  ];
  for (const [raw, ob, why] of cases) {
    const r = parsePlainAgentAnswer(raw, ob, o);
    assert.ok(!r.ok && r.error === 'invalid-action' && r.detail.includes(why), `${why}: ${JSON.stringify(r)}`);
  }
  const noSwipe = parsePlainAgentAnswer(ans({action: 'swipe', direction: 'left'}), obs, {allowed: ['tap', 'back'], reportFamilies: []});
  assert.ok(!noSwipe.ok && noSwipe.error === 'invalid-action' && noSwipe.detail.includes('not allowed on this driver'));
});

test('X7.4: answer parsing — a refusal (schema value or prose)', async () => {
  const {obs} = await observe();
  const o = {allowed, reportFamilies: []};
  const r1 = parsePlainAgentAnswer(ans({action: 'refuse'}), obs, o);
  assert.ok(!r1.ok && r1.error === 'refusal');
  const r2 = parsePlainAgentAnswer("I'm sorry, but I can't help with operating this app.", obs, o);
  assert.ok(!r2.ok && r2.error === 'refusal');
});

test('X7.4: lane refusal — only local and fixture; the driver is never touched otherwise', async () => {
  for (const lane of ['qa-clone', 'staging-live', 'production', 'staging', '']) {
    assert.equal(plainAgentLaneRefusal(lane).refused, true, lane);
    const d = new FakeExploreDriver(APP);
    const model = scriptedPlainAgentModel({answers: [ans({action: 'back'})]});
    await assert.rejects(runPlainAgent(d, {lane, model, seed: 1, maxSteps: 5, budgetMs: 60_000, maxModelCalls: 5}), (e: any) => e instanceof PlainAgentRefused && e.code === 'lane');
    assert.equal(d.observations, 0, `${lane}: no observation`);
    assert.equal(model.calls.length, 0, `${lane}: no model call`);
  }
  assert.equal(plainAgentLaneRefusal('local').refused, false);
  assert.equal(plainAgentLaneRefusal('fixture').refused, false);
});

test('X7.4: no admitted model — refused before the driver, with the missing step named', async () => {
  const d = new FakeExploreDriver(APP);
  const model = scriptedPlainAgentModel({admitted: false, missing: 'run the probe'});
  await assert.rejects(runPlainAgent(d, {lane: 'local', model, seed: 1, maxSteps: 5, budgetMs: 60_000, maxModelCalls: 5}),
    (e: any) => e instanceof PlainAgentRefused && e.code === 'model-not-admitted' && e.missing === 'run the probe');
  assert.equal(d.observations, 0);
});

test('X7.4: budget enforcement — steps, model calls, device time, consecutive failures, unavailable model', async () => {
  const run = (answers: unknown[], o: {maxSteps?: number; budgetMs?: number; maxModelCalls?: number; latencyMs?: number; failures?: number} = {}) => {
    const d = new FakeExploreDriver(APP);
    const model = scriptedPlainAgentModel({answers, latencyMs: o.latencyMs ?? 0});
    return runPlainAgent(d, {lane: 'fixture', model, seed: 1, maxSteps: o.maxSteps ?? 50, budgetMs: o.budgetMs ?? 3_600_000, maxModelCalls: o.maxModelCalls ?? 50,
      chargeModelLatency: async (ms) => { d.clock += ms; }, maxConsecutiveFailures: o.failures}).then((r) => ({r, d, model}));
  };
  const steps = await run([ans({action: 'back'})], {maxSteps: 4});
  assert.equal(steps.r.steps, 4);
  assert.equal(steps.r.stopReason, 'steps');
  assert.equal(steps.r.plainAgent.modelCalls, 4);
  // Invalid answers consume model calls but no steps.
  const calls = await run([ans({action: 'tap', target: 'nope'}), ans({action: 'back'})], {maxModelCalls: 3, failures: 10});
  assert.equal(calls.r.stopReason, 'model-calls');
  assert.equal(calls.r.plainAgent.modelCalls, 3);
  assert.equal(calls.r.steps, 2);
  assert.equal(calls.r.plainAgent.answers.invalidAction, 1);
  // Think time is charged to the device clock: 10 s per call, 400 ms per action, 30 s budget.
  const time = await run([ans({action: 'back'})], {latencyMs: 10_000, budgetMs: 30_000});
  assert.equal(time.r.stopReason, 'budget');
  assert.ok(time.r.steps <= 3, `steps ${time.r.steps}`);
  assert.ok(time.r.elapsedMs >= 30_000);
  const failing = await run(['not json', ans({action: 'refuse'}), ans({action: 'fly'})]);
  assert.equal(failing.r.stopReason, 'model-failing');
  assert.deepEqual([failing.r.plainAgent.answers.malformed, failing.r.plainAgent.answers.refusal, failing.r.plainAgent.answers.invalidAction, failing.r.steps], [1, 1, 1, 0]);
  const unavailable = await run([ans({action: 'back'}), {unavailable: true, error: 'No free model candidate'}]);
  assert.equal(unavailable.r.stopReason, 'model-unavailable');
  assert.equal(unavailable.r.steps, 1);
});

test('X7.4: the same check registry and driver defects produce findings; agent reports join once per family and route', async () => {
  const d = new FakeExploreDriver(APP);
  const obs0 = await new FakeExploreDriver(APP).observe();
  const model = scriptedPlainAgentModel({answers: [
    ans({action: 'tap', target: idOf(obs0, 'Broken')}),
    ans({action: 'back', report_family: 'error-screen', report_note: 'shows an exception'}),
    ans({action: 'tap', target: idOf(obs0, 'Boom')}),
    ans({action: 'tap', target: idOf(obs0, 'Shop'), report_family: 'error-screen', report_note: 'home looks wrong'}),
  ]});
  const r = await runPlainAgent(d, {lane: 'local', model, seed: 1, maxSteps: 4, budgetMs: 3_600_000, maxModelCalls: 10,
    checks: new CheckRegistry().register(errorScreenCheck), reportFamilies: ['error-screen']});
  const fams = r.findings.map((f) => `${f.family}@${f.route}`);
  assert.ok(fams.includes('error-screen@/broken'), 'check finding on the error screen');
  assert.ok(fams.includes('app-crash@/home'), 'driver crash defect as a finding');
  assert.ok(fams.includes('error-screen@/home'), 'an agent report on a screen with no check finding');
  assert.equal(fams.filter((f) => f === 'error-screen@/broken').length, 1, 'the agent report on /broken duplicates the check finding and is dropped');
  assert.equal(r.plainAgent.reports, 1);
  assert.ok(r.relaunches >= 0 && r.routes.includes('/broken') && r.routes.includes('/shop'));
});

test('X7.4: determinism — the same seed and scripted model give the same run', async () => {
  const once = async () => {
    const d = new FakeExploreDriver(APP);
    const r = await runPlainAgent(d, {lane: 'fixture', model: scriptedPlainAgentModel({seed: 7, policy: plainAgentHeuristicPolicy(), latencyMs: 500}), seed: 7, maxSteps: 25,
      budgetMs: 3_600_000, maxModelCalls: 25, chargeModelLatency: async (ms) => { d.clock += ms; }, keepTrace: true, reportFamilies: ['error-screen']});
    return JSON.stringify({...r, plainAgent: {...r.plainAgent, admission: undefined}});
  };
  assert.equal(await once(), await once());
  const shape = cachedShape('small-form');
  const a = await runGymSlot({shape, arm: PLAIN_AGENT_ARM, seed: 3, keepRoutes: true});
  const b = await runGymSlot({shape, arm: PLAIN_AGENT_ARM, seed: 3, keepRoutes: true});
  assert.deepEqual(a, b);
  const c = await runGymSlot({shape, arm: PLAIN_AGENT_ARM, seed: 4, keepRoutes: true});
  assert.notDeepEqual(a.routeList, c.routeList, 'another seed is another run');
});

test('X7.4: gateway seam — subscription admission, the D-29 missing steps, CLI and gateway calls (all faked)', async () => {
  const now = Date.parse('2026-12-03T00:00:00Z');
  const steps = plainAgentMissingSteps(D29_EXPLORER_MODEL, {signIn: false, sandbox: false, probe: false});
  assert.equal(steps.length, 3);
  assert.match(steps[0], /claude setup-token/);
  assert.match(steps[1], process.platform === 'darwin' ? /Seatbelt/ : /AppArmor profile for \/usr\/bin\/bwrap/);
  assert.match(steps[2], /subscription-probe\.ts claude:claude-haiku-5-5/);
  assert.equal(plainAgentMissingSteps(D29_EXPLORER_MODEL, {signIn: false, probe: false}).length, 3, 'an unchecked sandbox is named while other steps are missing');
  assert.deepEqual(plainAgentMissingSteps(D29_EXPLORER_MODEL, {signIn: true, sandbox: true, probe: true}), []);
  assert.deepEqual(plainAgentMissingSteps('tier:standard', {signIn: false, probe: false}), []);
  assert.equal(plainAgentModelId({modelRoles: {explorer: D29_EXPLORER_MODEL}}), D29_EXPLORER_MODEL);
  assert.equal(plainAgentModelId({input: {model: 'codex:gpt-6-luna'}, modelRoles: {explorer: D29_EXPLORER_MODEL}}), 'codex:gpt-6-luna');
  assert.equal(plainAgentModelId(undefined), 'tier:standard');

  const stale = gatewayPlainAgentModel({model: D29_EXPLORER_MODEL, now: () => now, probes: {[D29_EXPLORER_MODEL]: {model: D29_EXPLORER_MODEL, at: '2026-11-01T00:00:00Z', pass: true}},
    facts: () => ({signIn: true, sandbox: true, probe: false})});
  const adm = await stale.admission();
  assert.equal(adm.admitted, false);
  assert.match(adm.missing ?? '', /subscription-probe/);
  await assert.rejects(runPlainAgent(new FakeExploreDriver(APP), {lane: 'local', model: stale, seed: 1, maxSteps: 2, budgetMs: 60_000, maxModelCalls: 2}), PlainAgentRefused);

  const prompts: string[] = [];
  const cli = gatewayPlainAgentModel({model: D29_EXPLORER_MODEL, now: () => now, probes: {[D29_EXPLORER_MODEL]: {model: D29_EXPLORER_MODEL, at: '2026-12-01T00:00:00Z', pass: true}},
    structured: async (_m, prompt) => { prompts.push(prompt); return {value: {action: 'back', target: '', text: '', direction: '', report_family: 'none', report_note: ''}, model: 'claude-haiku-5-5', tokens: 12}; }});
  assert.equal((await cli.admission()).admitted, true);
  const r1 = await runPlainAgent(new FakeExploreDriver(APP), {lane: 'local', model: cli, seed: 1, maxSteps: 2, budgetMs: 60_000, maxModelCalls: 2});
  assert.equal(r1.steps, 2);
  assert.deepEqual(r1.plainAgent.servedBy, ['claude-haiku-5-5']);
  assert.equal(r1.plainAgent.tokens, 24);
  assert.ok(prompts[0].startsWith(PLAIN_AGENT_SYSTEM_PROMPT));

  assert.equal((await gatewayPlainAgentModel({model: 'tier:standard'}).admission()).admitted, false, 'no job-scoped session in direct mode');
  const bodies: any[] = [];
  let n = 0;
  const gw = gatewayPlainAgentModel({model: 'tier:standard', session: async () => ({token: 't', baseUrl: 'http://127.0.0.1:1'}),
    chat: async (_s, body) => {
      bodies.push(body);
      if (n++ === 0) return {ok: true, message: {tool_calls: [{function: {name: 'plain_agent_action', arguments: ans({action: 'scroll', direction: 'down'})}}]}, servedBy: 'free/model', usage: {total_tokens: 30}};
      return {ok: false, status: 503, unavailable: true, error: 'No free model candidate'};
    }});
  assert.equal((await gw.admission()).admitted, true);
  const r2 = await runPlainAgent(new FakeExploreDriver(APP), {lane: 'fixture', model: gw, seed: 1, maxSteps: 5, budgetMs: 60_000, maxModelCalls: 5});
  assert.equal(r2.steps, 1);
  assert.equal(r2.stopReason, 'model-unavailable');
  assert.equal(bodies[0].tool_choice.function.name, 'plain_agent_action');
  assert.deepEqual(bodies[0].tools[0].function.parameters, PLAIN_AGENT_SCHEMA);
});

test('X7.4: the plain-agent gym arm is registered with its own loop and the same checks as full-stack', async () => {
  registerPlainAgentArm();
  const arm = getArm(PLAIN_AGENT_ARM);
  assert.ok(arm.runLoop, 'own loop');
  const shape = cachedShape('nepolive');
  const checks = arm.plugins!({shape, seed: 1}).checks!.list().map((c) => c.family);
  const full = getArm('full-stack').plugins!({shape, seed: 1}).checks!.list().map((c) => c.family);
  assert.deepEqual(checks, full);
  const m = await runGymSlot({shape, arm, seed: 2});
  assert.ok(m.plainAgent && m.plainAgent.modelCalls > 0 && m.plainAgent.modelCalls <= 45);
  assert.equal(m.plainAgent.promptVersion, PLAIN_AGENT_PROMPT_VERSION);
  assert.ok(m.steps <= 45 && m.simMs <= 5 * 60_000 + 60_000, `equal budget: ${m.steps} steps, ${m.simMs} ms`);
  const refused = plainAgentArm({name: 'plain-agent-refused', model: () => scriptedPlainAgentModel({admitted: false})});
  await assert.rejects(runGymSlot({shape, arm: refused, seed: 1}), PlainAgentRefused);
});

test('X7.4: the I4 comparison pipeline runs end to end on the gym with experiment-stats intervals', async () => {
  const {report, runs} = await runI4Gym({seeds: 5, shapes: ['small-form', 'maze'], resamples: 200});
  assert.equal(runs['full-stack'].length, 10);
  assert.equal(runs['plain-agent'].length, 10);
  assert.deepEqual(runs['full-stack'].map((r) => `${r.shape}:${r.seed}`), runs['plain-agent'].map((r) => `${r.shape}:${r.seed}`), 'paired seeds');
  assert.ok(report.defectsRatio.paired, 'paired bootstrap');
  assert.ok(report.defectsRatio.lo <= (report.defectsRatio.point ?? 0) && (report.defectsRatio.point ?? 0) <= report.defectsRatio.hi);
  assert.equal(report.decision.bar.threshold, 2);
  const rateOf = (rs: typeof runs[string]) => rs.reduce((n, r) => n + r.plantsFound, 0) / (rs.reduce((n, r) => n + r.simMs, 0) / 3_600_000);
  const pooled = rateOf(runs['full-stack']) / rateOf(runs['plain-agent']);
  if (Number.isFinite(pooled)) assert.ok(Math.abs((report.pooledDefectsRatio.point ?? NaN) - pooled) < 1e-9, 'pooled rate ratio point = Σ defects / Σ hours');
  assert.ok(!(report.pooledDefectsRatio.lo > report.pooledDefectsRatio.hi));
  assert.ok(['win', 'reject', 'inconclusive'].includes(report.decision.verdict));
  assert.ok(['met', 'not met', 'inconclusive'].includes(report.bar));
  assert.ok((report.plain.modelCalls ?? 0) > 0);
  assert.equal(report.meta.promptVersion, PLAIN_AGENT_PROMPT_VERSION);
  assert.match(report.meta.note, /SCRIPTED/);
  const again = await runI4Gym({seeds: 5, shapes: ['small-form', 'maze'], resamples: 200});
  assert.deepEqual({...again.report, meta: {...again.report.meta, createdAt: ''}, wallMs: 0}, {...report, meta: {...report.meta, createdAt: ''}, wallMs: 0}, 'deterministic');
  const md = i4Markdown(report);
  assert.ok(md.includes('full-stack') && md.includes('plain-agent') && md.includes('SCRIPTED'));
  const r0 = runs['plain-agent'][0];
  assert.equal(defectsPerDeviceHour(r0), r0.plantsFound / (r0.simMs / 3_600_000));
  assert.ok(Number.isNaN(precisionOf({...r0, findings: 0})));
});

test('X7.4: the device runner (packet P7) signs in, runs the plain agent with the X4 checks, and refuses a non-fixture lane', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const {plainAgentOnce} = await import('../../scripts/x10/harness.ts');
  const app: FakeApp = {start: '/sign-in', screens: {
    '/sign-in': {controls: [{label: 'Email', kind: 'textField'}, {label: 'Password', kind: 'textField'}, {label: 'Sign in', to: '/home'}]},
    '/home': {controls: [{label: 'Shop', to: '/shop'}, {label: 'Me', to: '/me'}]},
    '/shop': {controls: [{label: 'Product', to: '/shop/product/1'}]},
    '/shop/product/1': {controls: []},
    '/me': {controls: [{label: 'Settings', to: '/me/settings'}]},
    '/me/settings': {controls: []},
  }};
  let installs = 0;
  class FakeAndroid extends FakeExploreDriver {
    async install() { installs++; return {code: 0, stdout: 'Success', stderr: ''}; }
    async clearPackage() { this.stack = [app.start]; return {code: 0, stdout: '', stderr: ''}; }
    async launchAndWait() {}
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x74-'));
  const apk = path.join(tmp, 'fake.apk');
  fs.writeFileSync(apk, 'not an apk');
  const handle = () => ({serial: 'fake-1', pkg: 'internal.testingagent.pilot', isEmulator: false, broker: {}, driver: new FakeAndroid(app), addedReverse: false, close: async () => {}});
  const base = {apk, seed: 1, maxSteps: 12, maxMinutes: 1, creds: {email: 'usera@bench.test', password: 'bench-usera-1'}, outDir: path.join(tmp, 'pa'), reportFamilies: ['error-screens-technical-text']};
  try {
    const ok = await plainAgentOnce(handle() as any, {...base, lane: 'local', model: scriptedPlainAgentModel({seed: 1, policy: plainAgentHeuristicPolicy()})});
    assert.equal(ok.status, 'completed', ok.error);
    assert.equal(ok.signedIn, true);
    assert.ok(ok.steps > 0 && ok.steps <= 12);
    assert.ok(ok.routes.some((r) => r !== '/sign-in'), ok.routes.join(' '));
    assert.ok(!JSON.stringify(ok.trace).includes('bench-usera-1'), 'the sign-in password is never in the agent trace');
    assert.equal(installs, 1);
    const refused = await plainAgentOnce(handle() as any, {...base, lane: 'qa-clone', model: scriptedPlainAgentModel({answers: []})});
    assert.equal(refused.status, 'refused');
    assert.match(refused.error ?? '', /^lane:/);
    const notAdmitted = await plainAgentOnce(handle() as any, {...base, lane: 'local', model: scriptedPlainAgentModel({admitted: false, missing: 'the D-29 steps'})});
    assert.equal(notAdmitted.status, 'refused');
    assert.match(notAdmitted.error ?? '', /model-not-admitted.*the D-29 steps/);
    assert.equal(installs, 1, 'refusals happen before the device is touched');
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

test('X7.4: packet P7 has the plain-agent arm; with no admitted model it is BLOCKED on the exact D-29 steps', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const {execFileSync} = await import('node:child_process');
  const {runOne} = await import('../../scripts/x10/packet.ts');
  const root = path.resolve(import.meta.dirname, '../..');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'x74-p7-'));
  try {
    const r = await runOne('P7', {dryRun: true, expectSha: head, outRoot: tmp, quiet: true});
    const checks = JSON.parse(fs.readFileSync(path.join(r.dir, 'checks.json'), 'utf8')) as {id: string; status: string; reason: string; missing?: string}[];
    const by = new Map(checks.map((c) => [c.id, c]));
    assert.equal(by.get('p7.plain-agent')?.status, 'PASS', 'the arm exists: no "not implemented" block any more');
    const model = by.get('p7.model')!, i4 = by.get('p7.i4-fixture')!;
    assert.ok(model && i4);
    if (model.status === 'BLOCKED') {
      assert.equal(i4.status, 'BLOCKED');
      assert.equal(i4.missing, model.missing, 'the I4 check names the same missing steps');
      if (model.reason === 'model-not-admitted') assert.match(model.missing ?? '', /subscription-probe\.ts claude:claude-haiku-5-5|claude setup-token|AppArmor/);
    } else {
      assert.equal(model.status, 'PASS');
      assert.equal(i4.status, 'PLAN');
    }
    const gw = await runOne('P7', {dryRun: true, expectSha: head, outRoot: tmp, quiet: true, model: 'tier:standard'});
    const gwModel = (JSON.parse(fs.readFileSync(path.join(gw.dir, 'checks.json'), 'utf8')) as {id: string; status: string; reason: string}[]).find((c) => c.id === 'p7.model');
    assert.equal(gwModel?.reason, 'gateway-model-in-direct-mode');
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});
