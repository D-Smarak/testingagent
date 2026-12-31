import test from 'node:test';
import assert from 'node:assert/strict';
import {fillBody, fillPath, objectAccess, objectVerdict, pickItem} from '../../packages/worker/src/engines/api/object-access.ts';

const roles = {owner: 'owner', stranger: 'stranger', unchecked: 'unchecked'};
/** A made-up shop: `leak` leaves out the ownership check of one operation. */
function run(idor: any[], opts: {leak?: string; kind?: string; mutating?: boolean; target?: any} = {}) {
  const sent: {method: string; path: string; role: string; body?: any; headers?: any}[] = [];
  let gone = false;
  const answer = (method: string, path: string, role: string): [number, any] => {
    const key = `${method} ${path}`;
    if (role === 'unchecked') return [403, {code: 'PHONE_NOT_CHECKED'}];
    if (key === 'GET /orders') return [200, {data: role === 'owner' ? [{id: 'o1', status: 'OPEN'}, {id: 'o2', status: 'PAID'}] : []}];
    if (key === 'GET /orders/o2/papers' && role === 'owner') return [200, {items: [{id: 'p9'}]}];
    if (key === 'GET /orders/o2' && role === 'owner') return gone ? [404, {}] : [200, {data: {id: 'o2', payment_id: 'pay7', items: [{id: 'line1'}]}}];
    if (['GET /orders/o2/papers/p9.pdf', 'GET /payments/pay7'].includes(key) && role === 'owner') return [200, {}];
    if (role === 'stranger' && opts.leak === key) { if (method !== 'GET') gone = true; return [200, {}]; }
    if (key === 'POST /orders/o2/pause') return [409, {code: 'WRONG_STATE'}];
    return [404, {}];
  };
  const client = {mutatingAllowed: opts.mutating ?? true, request: async (method: string, path: string, o: any) => {
    sent.push({method, path, role: o.identity, body: o.body, headers: o.headers});
    const [status, json] = answer(method, path, o.identity);
    return {status, json, text: JSON.stringify(json), headers: {}};
  }};
  const assertions: any[] = [];
  const add = (status: string) => (probe: any, ...rest: any[]) => assertions.push({probe, status, title: rest.at(-1)});
  const ops = ['cancel', 'pause'].map(x => ({method: 'POST', path: `/orders/{order_id}/${x}`}));
  return objectAccess({env: {kind: opts.kind ?? 'local'}, target: {idor, ...opts.target}, client, assertions, pass: add('passed'), fail: add('failed'), block: add('blocked')}, ops, roles)
    .then(() => ({sent, result: (cls: string, location: string, role = 'stranger') => assertions.filter(a => a.probe.defectClass === cls && a.probe.location === location && a.probe.deviceProfile === role).map(a => a.status), assertions}));
}
const base = {owner: 'owner', others: ['stranger'], list: '/orders', where: {status: ['PAID', 'DONE']}, detail: '/orders/{order_id}'};
const cancel = {method: 'POST', path: '/orders/{order_id}/cancel', body: {order: '{id}', lines: ['{id}']}, idempotencyHeader: 'Idempotency-Key'};

test('helpers: an item is chosen by its fields, and real ids fill paths and bodies', () => {
  assert.equal(pickItem([{id: 1, s: 'A'}, {id: 2, s: 'B'}], 'id', {s: 'B'}).id, 2);
  assert.equal(pickItem([{s: 'B'}], 'id', {s: 'B'}), undefined);
  assert.equal(pickItem({data: {payment_id: 'x'}}, 'payment_id').payment_id, 'x');
  assert.equal(pickItem({data: {papers: [{id: 5}]}}, 'id', {}, 'papers').id, 5);
  assert.deepEqual(fillBody({revision: '{item.rev}'}, 'x', undefined, {rev: 3}), {revision: 3});
  assert.equal(fillPath('/a/{p}/b/{x}', 'i/1', {param: 'p', id: '7'}), '/a/7/b/i%2F1');
  assert.deepEqual(fillBody({a: '{id}', b: [{c: '{parent}'}], n: 1}, 'x', 'y'), {a: 'x', b: [{c: 'y'}], n: 1});
});

test('only a refusal of the object counts; a blocked account, validation or a wrong state proves nothing', () => {
  for (const s of [401, 403, 404]) assert.equal(objectVerdict(s, ''), 'passed');
  for (const s of [0, 400, 409, 422, 429, 500]) assert.equal(objectVerdict(s, ''), 'blocked');
  assert.equal(objectVerdict(200, ''), 'failed');
  assert.equal(objectVerdict(403, '{"code":"PHONE_NOT_CHECKED"}', ['PHONE_NOT_CHECKED']), 'blocked');
});

test('a real object is tried by every other account; an account that may do nothing at all is inconclusive', async () => {
  const r = await run([{...base, others: ['stranger', 'unchecked'], writes: [cancel]}], {target: {blanketRefusals: ['PHONE_NOT_CHECKED']}});
  assert.deepEqual(r.result('idor-read', 'GET /orders/{order_id}'), ['passed']);
  assert.deepEqual(r.result('idor-read', 'GET /orders/{order_id}', 'unchecked'), ['blocked']);
  assert.deepEqual(r.result('idor-write', 'POST /orders/{order_id}/cancel'), ['passed']);
  assert.deepEqual(r.result('idor-write', 'POST /orders/{order_id}/cancel', 'unchecked'), ['blocked']);
  assert.deepEqual(r.result('idor-write-effect', 'GET /orders/{order_id}', 'owner'), ['passed']);
  const write = r.sent.find(x => x.method === 'POST')!;
  assert.deepEqual([write.path, write.body], ['/orders/o2/cancel', {order: 'o2', lines: ['o2']}]);
  assert.match(write.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
});

test('missing ownership checks are found: reading, changing, and the damage at the owner', async () => {
  const read = await run([base], {leak: 'GET /orders/o2'});
  assert.deepEqual(read.result('idor-read', 'GET /orders/{order_id}'), ['failed']);
  const write = await run([{...base, writes: [cancel]}], {leak: 'POST /orders/o2/cancel'});
  assert.deepEqual(write.result('idor-write', 'POST /orders/{order_id}/cancel'), ['failed']);
  assert.deepEqual(write.result('idor-write-effect', 'GET /orders/{order_id}', 'owner'), ['failed']);
});

test('nested objects, and an id that only a record of the owner names', async () => {
  const parent = {param: 'order_id', list: '/orders', where: {status: 'PAID'}};
  const nested = {owner: 'owner', others: ['stranger'], parent, list: '/orders/{order_id}/papers', detail: '/orders/{order_id}/papers/{paper_id}.pdf'};
  assert.deepEqual((await run([nested])).result('idor-read', 'GET ' + nested.detail), ['passed']);
  assert.deepEqual((await run([nested], {leak: 'GET /orders/o2/papers/p9.pdf'})).result('idor-read', 'GET ' + nested.detail), ['failed']);
  const payment = {owner: 'owner', others: ['stranger'], parent, list: '/orders/{order_id}', idField: 'payment_id', detail: '/payments/{payment_id}'};
  assert.deepEqual((await run([payment], {leak: 'GET /payments/pay7'})).result('idor-read', 'GET /payments/{payment_id}'), ['failed']);
});

test('no false pass: wrong state, an address the schema does not have, and no object at all', async () => {
  const r = await run([{...base, writes: [{method: 'POST', path: '/orders/{order_id}/pause'}, {method: 'POST', path: '/orders/{order_id}/typo'}]}]);
  assert.deepEqual(r.result('idor-write', 'POST /orders/{order_id}/pause'), ['blocked']);
  assert.deepEqual(r.result('idor-write', 'POST /orders/{order_id}/typo'), ['blocked']);
  assert.ok(!r.sent.some(x => x.path.endsWith('/typo')));
  assert.deepEqual((await run([{...base, where: {status: 'LOST'}}])).assertions.map(a => a.status), ['skipped']);
});

test('complete writes stay on local copies with mutation allowed', async () => {
  for (const o of [{kind: 'staging'}, {kind: 'production'}, {mutating: false}]) assert.ok(!(await run([{...base, writes: [cancel]}], o)).sent.some(x => x.method !== 'GET'), JSON.stringify(o));
});

test('an account that an entry names but that has no session is reported, not passed over', async () => {
  const typo = await run([{...base, others: ['stranger', 'strangr']}]);
  assert.deepEqual(typo.result('idor-no-session', 'GET /orders/{order_id}', 'strangr for owner'), ['blocked']);
  assert.deepEqual(typo.result('idor-read', 'GET /orders/{order_id}'), ['passed']);
  const none = await run([{...base, owner: 'ownr'}]);
  assert.deepEqual(none.assertions.map((a: any) => a.status), ['blocked']);
});
