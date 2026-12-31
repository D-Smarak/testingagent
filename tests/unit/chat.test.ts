import test from 'node:test';
import assert from 'node:assert/strict';
import {chatPrompt, emptyDecision, keywordDecision, requestOf, type ChatFacts} from '../../packages/contracts/src/chat.ts';
import {planTests, testRunRequestSchema} from '../../packages/contracts/src/test-plan.ts';

const none = {proposal: null, running: false};
const facts: ChatFacts = {project: 'shop', environments: [{name: 'local', kind: 'local'}], targets: [{id: 'web', kind: 'web', environment: 'local'}],
  types: {smoke: {seconds: 20}, responsive: {seconds: 600, targets: 10}, soak: {cannot: 'no API target'}}, proposal: null, running: false, history: []};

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
