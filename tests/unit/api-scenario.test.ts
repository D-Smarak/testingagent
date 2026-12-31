import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {decide, safetyPolicySchema, aggregate, apiScenarioSchema, fillTemplate, valuesOf} from '../../packages/contracts/src/index.ts';

const rule = (extra: any = {}) => apiScenarioSchema.parse({id: 'R-1', suite: 'business-rule', requirement: 'A made-up rule', source: 'rules.md:1',
  given: [{path: '/start', keep: {id: 'id'}}], when: [{method: 'POST', path: '/act/{{id}}', as: 'answer'}], checks: [{name: 'sum', means: 'The sum is right', rule: 'answer.sum == 3'}], ...extra});

test('scenarios change data: refused on staging and production, and locally without mutating HTTP', () => {
  const decideFor = (kind: any, allowMutatingHttp: boolean) => decide(kind, safetyPolicySchema.parse({allowMutatingHttp}), {engine: 'api-scenario', testAccountsOnly: true} as any, {productionEnabled: false} as any).allowed;
  assert.deepEqual([decideFor('local', true), decideFor('local', false), decideFor('staging', true), decideFor('production', true)], [true, false, false, false]);
});

test('templates keep types and figures are recomputed', () => {
  assert.deepEqual(fillTemplate({a: '{{n}}', b: 'x{{n}}', c: ['{{l}}']}, {n: 5, l: [1]}), {a: 5, b: 'x5', c: [[1]]});
  assert.throws(() => fillTemplate('{{toString}}', {}), /No value/);
  const v = {o: {items: [{t: 5, s: 'A'}, {t: '7', s: 'B'}, {t: 9, s: 'A'}]}};
  assert.equal(aggregate({op: 'sum', from: 'o.items', field: 't', where: "it.s == 'A'"}, v), 14);
  assert.equal(aggregate({op: 'max', from: 'o.items', field: 't'}, v), 9);
  assert.equal(aggregate({op: 'first', from: 'o.items', field: 't', where: "it.s == 'B'"}, v), '7');
  assert.equal(aggregate({op: 'last', from: 'o.items', field: 't', where: "it.s == 'A'"}, v), 9);
  assert.throws(() => aggregate({op: 'sum', from: 'o.items', field: 'missing'}, v), /not a number/);
  assert.throws(() => aggregate({op: 'count', from: 'o'}, v), /not a list/);
  assert.deepEqual(valuesOf("a.b == round(c) && d == 'a.b'", {a: {b: 1}, c: 2, d: 'x'}), {'a.b': 1, c: 2, d: 'x'});
});

test('each suite must contain what makes it that kind of test', () => {
  const base = {id: 'X-1', requirement: 'Some requirement', source: 'doc:1'}, step = {path: '/x'}, check = {name: 'c', means: 'is one', rule: '1 == 1'};
  const ok = (s: any) => apiScenarioSchema.safeParse({...base, ...s}).success;
  assert.equal(ok({suite: 'product', given: [step]}), false);
  assert.equal(ok({suite: 'user-acceptance', given: [step], then: [step]}), false);
  assert.equal(ok({suite: 'business-rule', then: [step]}), false);
  assert.equal(ok({suite: 'reporting-accuracy', about: 'GET /r', then: [step], checks: [check]}), false);
  assert.equal(ok({suite: 'audit-trail', about: 'POST /x', then: [step], checks: [check]}), false);
  assert.equal(ok({suite: 'audit-trail', about: 'POST /x', when: [step], checks: [check]}), true);
  assert.equal(ok({suite: 'payment-reconciliation', then: [step], checks: [check]}), false);
  assert.equal(ok({suite: 'time-expiry', about: 'GET /x', then: [step], checks: [check]}), false);
  assert.equal(ok({suite: 'notification', about: 'MAIL x', when: [step], checks: [check]}), false);
  assert.equal(ok({suite: 'product', then: [step], untested: 'both at once'}), false);
});
