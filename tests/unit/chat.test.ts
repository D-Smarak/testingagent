import test from 'node:test';
import assert from 'node:assert/strict';
import {CHAT_ANSWER_SCHEMA, chatDecisionSchema, chatPrompt, emptyDecision, keywordDecision, requestOf, type ChatFacts} from '../../packages/contracts/src/chat.ts';
import {planTests, testRunRequestSchema} from '../../packages/contracts/src/test-plan.ts';
import {ChatModel} from '../../apps/coordinator/src/services/chat.ts';
import {answerChat} from '../../packages/worker/src/chat.ts';
import {checkAnswer} from '../../packages/worker/src/repair/codex-review.ts';
import {problems} from '../../scripts/ta-bench/chat-score.ts';

const none = {proposal: null, running: false};
const facts: ChatFacts = {project: 'shop', environments: [{name: 'local', kind: 'local'}], targets: [{id: 'web', kind: 'web', environment: 'local'}],
  types: {smoke: {seconds: 20}, responsive: {seconds: 600, targets: 10}, soak: {cannot: 'no API target'}}, proposal: null, running: false, history: []};

test('the form for the model and the one the coordinator checks are the same', () => {
  assert.deepEqual(Object.keys(CHAT_ANSWER_SCHEMA.properties).sort(), Object.keys(chatDecisionSchema.shape).sort());
  const d = emptyDecision('ask', 'What?');
  assert.deepEqual(chatDecisionSchema.parse(checkAnswer(CHAT_ANSWER_SCHEMA, d)), d);
  assert.throws(() => chatDecisionSchema.parse({...d, input: {policy: 'off'}}), 'no way to hand over other input');
});

test('the prompt has the times, what cannot run, and the plan on screen', () => {
  const p = chatPrompt({...facts, proposal: {project: 'shop', select: {mode: 'types', types: ['smoke']}, input: {}}}, 'drop it');
  assert.match(p, /- smoke: Smoke testing \[20 s\]/);
  assert.match(p, /- responsive: .*\[10 min on all 10 targets, 60 s on one\]/);
  assert.match(p, /- soak: .*cannot run here: no API target/);
  assert.match(p, /not started: \{"select":\{"mode":"types","types":\["smoke"\]\}/);
});

test('a decision becomes a run request, or a question', () => {
  const d = {...emptyDecision('propose', 'ok'), mode: 'types' as const, types: ['smoke', 'exploratory', 'load', 'nonsense'], except: ['load'], goal: 'Ask for a refund', target: 'web'};
  assert.deepEqual(requestOf(d, 'shop'), {project: 'shop', select: {mode: 'types', types: ['smoke', 'exploratory']}, input: {exploratory: {goal: 'Ask for a refund'}}, target: 'web'});
  assert.deepEqual(requestOf({...emptyDecision('propose'), mode: 'all', except: ['load']}, 'shop'), {project: 'shop', select: {mode: 'all'}, input: {}, except: ['load']});
  assert.ok('question' in requestOf({...emptyDecision('propose'), mode: 'changed'}, 'shop'));
  assert.ok('question' in requestOf({...emptyDecision('propose'), mode: 'types', types: ['nonsense']}, 'shop'));
});

test('a run request can leave types out', () => {
  const project = {environments: facts.environments, targets: facts.targets, repos: 0, notApplicable: {}};
  const keys = (body: unknown) => planTests(project, testRunRequestSchema.parse(body)).map(i => i.testType);
  const all = keys({project: 'shop', select: {mode: 'all'}}), fewer = keys({project: 'shop', select: {mode: 'all'}, except: ['59', 'smoke']});
  assert.deepEqual(fewer, all.filter(k => k !== 'accessibility' && k !== 'smoke'));
  assert.deepEqual(keys({project: 'shop', select: {mode: 'types', types: ['smoke', 'responsive']}, except: ['smoke']}), ['responsive']);
  assert.throws(() => keys({project: 'shop', select: {mode: 'all'}, except: ['nonsense']}), /Unknown test type/);
});

test('without a model: names work, the rest gets a question', () => {
  const k = (text: string, f: Parameters<typeof keywordDecision>[1] = none) => keywordDecision(text, f);
  assert.deepEqual(k('please run Accessibility and smoke').types, ['accessibility', 'smoke']);
  assert.equal(k('test everything').mode, 'all');
  assert.equal(k('is it ok?').action, 'ask');
  assert.equal(k('everything but not smoke').action, 'ask', 'never runs what the user does not want');
  assert.equal(k('run fuzz on production').action, 'ask', 'never quietly another place');
  assert.equal(k('sabai tara load bahek').action, 'ask');
  assert.equal(k('yes').action, 'ask', 'nothing to agree to');
  const shown = {proposal: {project: 'shop', select: {mode: 'all' as const}, input: {}}, running: false};
  assert.equal(k('ok', shown).action, 'start');
  assert.notEqual(k('ok but only smoke', shown).action, 'start');
});

const question = {model: 'claude:x', prompt: 'p', schema: CHAT_ANSWER_SCHEMA, access: {dataClass: 0 as const, class1Subscription: []}};
test('a question reaches one worker, and only that worker answers it', async () => {
  const m = new ChatModel(1000);
  const waiting = m.next('w1', 1000), asked = m.ask(question), q = (await waiting)!;
  assert.equal(await m.next('w2', 0), null);
  assert.equal(m.answer('w2', q.id, {value: 1}), false);
  assert.equal(m.answer('w1', q.id, {value: 1}), true);
  assert.equal(await asked, 1);
  assert.equal(m.answer('w1', q.id, {value: 2}), false);
});
test('after a restart a question waits for the worker to come back, but not for ever', async () => {
  const m = new ChatModel(1000, 30), asked = m.ask(question), q = (await m.next('w1', 0))!;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(m.answer('w1', q.id, {value: 1}), true, 'a question that was taken keeps its time');
  assert.equal(await asked, 1);
  await assert.rejects(m.ask(question), /No worker took/);
});
test('no answer in time ends the wait, and the question is gone', async () => {
  const m = new ChatModel(5);
  await m.next('w1', 0);
  await assert.rejects(m.ask(question), /in time/);
  assert.equal(await m.next('w1', 0), null);
});

test('the worker checks the model for the data of the project before it calls it', async () => {
  let called = 0;
  const call = async () => { called++; return {value: {a: 1}}; };
  const q = {...question, id: 'q'};
  assert.match((await answerChat(q, undefined, call, () => false)).error!, /may not be used/);
  assert.equal(called, 0);
  assert.deepEqual(await answerChat(q, undefined, call, () => true), {id: 'q', value: {a: 1}});
  assert.match((await answerChat(q, undefined, async () => { throw Error('usage limit'); }, () => true)).error!, /usage limit/);
});

test('the score counts a wrong plan and a run that nobody asked for', () => {
  const d = {...emptyDecision('propose'), mode: 'types' as const, types: ['smoke']};
  const plan: any = {items: [{testType: 'smoke'}], totals: {run: 1, seconds: 20}};
  assert.deepEqual(problems({action: ['propose'], exactly: ['smoke'], maxSeconds: 30}, d, plan, {}), []);
  assert.equal(problems({action: ['propose'], all: ['load']}, d, plan, {}).length, 1);
  assert.equal(problems({action: ['propose']}, d, plan, {runId: 'x'}).length, 1);
  assert.equal(problems({action: ['propose'], nothingToStart: true}, d, plan, {proposal: {}}).length, 1);
});
