import test from 'node:test';
import assert from 'node:assert/strict';
import {allPairs, apiScenarioSchema, boundaryCases, judgeIntegrity, leaveOut} from '../../packages/contracts/src/index.ts';

const scenario = (suite: string, derive: any, extra: any = {}) => apiScenarioSchema.parse({id: 'D-1', suite, requirement: 'A made-up rule', source: 'rules.md:1', about: 'POST /thing', derive, ...extra});
const post = (path: string, body?: any) => ({method: 'POST', path, body});

test('boundary cases are the limits, their neighbours and the declared classes', () => {
  const of = (b: any) => boundaryCases((scenario('boundary-value', {field: 'n', request: post('/n', {n: '{{value}}'}), ...b}).derive as any));
  assert.deepEqual(of({min: 1, max: 9, refused: ['x']}).map(c => [c.value, c.accept]), [[0, false], [1, true], [2, true], [8, true], [9, true], [10, false], ['x', false]]);
  assert.deepEqual(of({min: 0.1, step: 0.1}).map(c => c.value), [0, 0.1, 0.2]);
  assert.deepEqual(of({min: 0, max: 3, of: 'length'}).map(c => [(c.value as string).length, c.accept]), [[0, true], [1, true], [2, true], [3, true], [4, false]]);
  assert.throws(() => of({}), /needs `min` or `max`/);
});

test('every pair of values occurs in some combination, in fewer rows than all combinations', () => {
  const factors = [{name: 'a', values: [1, 2, 3]}, {name: 'b', values: ['x', 'y', 'z']}, {name: 'c', values: [true, false, null]}, {name: 'd', values: [1, 2]}, {name: 'e', values: ['p', 'q', 'r', 's']}];
  const rows = allPairs(factors);
  for (const f of factors) for (const g of factors) if (f !== g) for (const v of f.values) for (const w of g.values)
    assert.ok(rows.some(r => r[f.name] === v && r[g.name] === w), `${f.name}=${v} ${g.name}=${w}`);
  assert.ok(rows.length <= 20, `${rows.length} rows of 216`);
  assert.deepEqual(rows, allPairs(factors));
  const step: any = {method: 'GET', path: '/s?a={{a}}&b={{b}}', body: {x: {c: '{{c}}', d: 1}}, expect: {}};
  assert.deepEqual([leaveOut(step, {a: null, b: 1, c: null}).path, leaveOut(step, {a: null, b: 1, c: null}).body], ['/s?b={{b}}', {x: {d: 1}}]);
  assert.equal(leaveOut(step, {a: null, b: null}).path, '/s');
});

test('table rules find rows that point nowhere, repeat, or do not add up; a mistyped column has no verdict', () => {
  const t = {orders: [{id: 1, total: '30.00'}, {id: 2, total: '5.00'}], lines: [{id: 1, order: 1, price: '10', sku: 'a'}, {id: 2, order: 1, price: '20', sku: 'b'}, {id: 3, order: 9, price: 1, sku: 'b'}, {id: 4, order: null, price: 1, sku: null}]};
  const judge = (r: any) => { const v = judgeIntegrity((scenario('data-integrity', {rules: [{at: 'a.b', ...r}]}).derive as any).rules[0], t); return [v.status, v.judged, v.broken]; };
  assert.deepEqual(judge({kind: 'reference', rows: 'lines', field: 'order', in: 'orders'}), ['failed', 3, 1]);
  assert.deepEqual(judge({kind: 'unique', rows: 'lines', fields: ['sku']}), ['failed', 3, 1]);
  assert.deepEqual(judge({kind: 'total', rows: 'orders', field: 'total', of: 'lines', link: 'order', sum: 'price'}), ['failed', 2, 1]);
  assert.deepEqual(judge({kind: 'row', rows: 'lines', means: 'has a price', rule: 'it.price > 0'}), ['passed', 4, 0]);
  assert.deepEqual(judge({kind: 'reference', rows: 'lines', field: 'ordr', in: 'orders'}), ['blocked', 0, 0]);
  assert.deepEqual(judge({kind: 'unique', rows: 'lines', where: 'it.id > 99', fields: ['sku']}), ['blocked', 0, 0]);
});
