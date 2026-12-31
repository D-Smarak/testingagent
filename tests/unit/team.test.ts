import test from 'node:test';
import assert from 'node:assert/strict';
import {TokenBudget, plannerRequest, teamLimitsSchema, teamPlan, verdictsOf, verifierRequest, type TeamFacts} from '../../packages/contracts/src/team.ts';
const facts: TeamFacts = {project: 'shop', types: [{key: 'smoke', seconds: 60}, {key: 'accessibility', seconds: 100}, {key: 'load', seconds: 500}], targets: [{id: 'web', pages: ['/', '/cart']}]};
const limits = teamLimitsSchema.parse({steps: 20, minutes: 5, specialists: 2, types: 2});
const explorer = (steps: number, more = {}) => ({target: 'web', focus: 'cart', goal: 'compare totals', pages: ['/cart'], steps, ...more});

test('no answer of the planner can go over a limit', () => {
  const plan = teamPlan({types: ['load', 'smoke', 'smoke', 'exploratory', 'invented', 'accessibility'], specialists: [explorer(15), explorer(500), explorer(5), explorer(5, {target: 'elsewhere'})]}, facts, limits);
  assert.deepEqual(plan.types, ['smoke', 'accessibility'], '500 seconds do not fit in 5 minutes');
  assert.deepEqual(plan.specialists.map(s => s.steps), [15, 5]);
  assert.equal(plan.dropped.length, 2);
  assert.deepEqual(teamPlan({types: [], specialists: [explorer(9, {pages: ['/admin']})]}, facts, limits).specialists[0]!.pages, ['/', '/cart'], 'an unknown page is never opened');
  assert.equal(teamPlan({types: [], specialists: [explorer(-3)]}, facts, limits).specialists[0]!.steps, 4);
});

test('without a usable answer the plan is fixed and keeps the same limits', () => {
  const plan = teamPlan('no JSON', facts, limits);
  assert.equal(plan.by, 'fixed');
  assert.deepEqual(plan.types, ['smoke', 'accessibility']);
  assert.deepEqual(plan.specialists.map(s => s.steps), [20]);
});

test('the planner is offered only what exists', () => {
  const {schema, prompt} = plannerRequest(facts, limits);
  assert.deepEqual((schema.properties.types as any).items.enum, ['smoke', 'accessibility', 'load']);
  assert.ok(prompt.includes('/cart') && prompt.includes('300 seconds'));
});

test('a limit too small for one call, and a limit of 0, start nothing', () => {
  assert.equal(new TokenBudget(0).open, false);
  assert.equal(new TokenBudget(5000).open, false);
  assert.equal(new TokenBudget().open, true, 'only a missing limit means none');
});

test('two different verdicts on one claim decide nothing', () => {
  const claim = [{id: 'L1', text: '', where: '/'}];
  assert.equal(verdictsOf(claim, {verdicts: [{id: 'L1', verdict: 'real', reason: 'a'}, {id: 'L1', verdict: 'wrong', reason: 'b'}]})[0]!.verdict, 'unsure');
  const three = ['L1', 'L2', 'L3'].map(id => ({id, text: '', where: '/'})), same = (id: string, as: string) => ({id, verdict: 'same', as, reason: ''});
  assert.deepEqual(verdictsOf(three, {verdicts: [{id: 'L1', verdict: 'real', as: '', reason: 'a'}, same('L2', 'L1'), same('L3', 'L2')]}).map(v => [v.verdict, v.sameAs]), [['real', undefined], ['real', 'L1'], ['real', 'L1']], 'a repeat of a real one is real');
  assert.deepEqual(verdictsOf(three, {verdicts: [same('L1', 'L2'), same('L2', 'L1'), same('L3', 'L3')]}).map(v => v.verdict), ['unsure', 'unsure', 'unsure'], 'repeats of each other decide nothing');
  assert.ok(verifierRequest(claim, {quote: t => t}).prompt.includes('DISPROVE'));
});
