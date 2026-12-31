import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {allPairs, apiScenarioSchema, boundaryCases, judgeIntegrity, leaveOut, pathTo} from '../../packages/contracts/src/index.ts';
import {reasonOf, technicalText} from '../../packages/worker/src/engines/api/derived.ts';
import {runScenario, type ScenarioTools} from '../../packages/worker/src/engines/api/scenario.ts';
import {Pages, type FormAnswer} from '../../packages/worker/src/engines/web/pages.ts';

const scenario = (suite: string, derive: any, extra: any = {}) => apiScenarioSchema.parse({id: 'D-1', suite, requirement: 'A made-up rule', source: 'rules.md:1', about: 'POST /thing', derive, ...extra});
/** Plays a scenario against `answer(method, path, body)`, which returns [status, json]. */
const play = async (s: any, answer: (method: string, path: string, body: any) => [number, any], tools: ScenarioTools = {}) => {
  const found: any[] = [], sent: string[] = [];
  const request = async (method: string, path: string, o: any) => {
    sent.push(`${method} ${path}`);
    const [status, json] = answer(method, path, o.body);
    return {status, json: typeof json === 'string' ? undefined : json, text: typeof json === 'string' ? json : JSON.stringify(json), headers: {}};
  };
  const ctx = {client: {request}, assertions: found, pass: (p: any) => found.push(['passed', p.defectClass]),
    fail: (p: any, _: any, signature: string) => found.push(['failed', p.defectClass, signature]), block: (p: any) => found.push(['blocked', p.defectClass])} as any;
  const r = await runScenario(s, ctx, {}, tools);
  return {found, sent, r};
};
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

test('a wrong combination is narrowed down to the options that cause it, and reported once', async () => {
  const s = scenario('pairwise', {factors: [{name: 'a', values: [1, 2, 3]}, {name: 'b', values: [1, 2, 3]}, {name: 'c', values: [1, 2, 3]}],
    request: {path: '/p?a={{a}}&b={{b}}&c={{c}}'}, checks: [{name: 'sum', means: 'The sum', rule: 'answer.sum == a + b + c'}]});
  const sum = (bad: (a: number, b: number, c: number) => boolean) => (_: string, path: string): [number, any] => {
    const [a, b, c] = ['a', 'b', 'c'].map(n => Number(new URL(path, 'http://x').searchParams.get(n)));
    return [200, {sum: a + b + c + (bad(a, b, c) ? 1 : 0)}];
  };
  assert.deepEqual((await play(s, sum((a, _, c) => a === 2 && c === 3))).found, [['failed', 'combination-wrong', 'a=2 c=3']]);
  assert.deepEqual((await play(s, sum((_, b) => b === 1))).found, [['failed', 'combination-wrong', 'b=1']]);
  assert.deepEqual((await play(s, sum(() => false))).found, [['passed', 'combination-wrong']]);
  assert.deepEqual((await play(s, () => [429, {}])).found, [['blocked', 'combination-wrong']]);
});

test('a refusal needs a 4xx, a reason, no technical text and no effect', async () => {
  let stock = 5;
  const s = scenario('negative', {wrong: [{name: 'too many', request: post('/buy', {n: 99})}], unchanged: [{look: {path: '/stock'}, value: 'left'}]});
  const against = (status: number, body: any, takes = 0) => { stock = 5; return play(s, (_, path) => path === '/stock' ? [200, {left: stock}] : ((stock -= takes), [status, body])).then(x => x.found); };
  const main = 'raw-error-shown';
  assert.deepEqual(await against(422, {detail: [{msg: 'Not that many'}]}), [['passed', main]]);
  assert.deepEqual(await against(200, {ok: true}), [['failed', 'wrong-input-accepted', 'too many']]);
  assert.deepEqual(await against(500, {error: 'Internal error'}), [['failed', 'wrong-input-crashes', 'too many']]);
  assert.deepEqual(await against(422, {}), [['failed', 'no-reason-given', 'too many']]);
  assert.deepEqual(await against(409, {message: 'Sold out'}, 1), [['failed', 'refused-but-changed', 'too many']]);
  assert.deepEqual((await against(400, {message: 'IntegrityError: duplicate key value'}))[0].slice(0, 2), ['failed', main]);
  for (const status of [0, 429]) assert.deepEqual(await against(status, {}), [['blocked', main]]);
  const either = scenario('negative', {wrong: [{name: 'odd', request: {path: '/list', expect: {status: [200, 422]}}}]});
  assert.deepEqual((await play(either, () => [200, {items: []}])).found, [['passed', main]], 'an allowed success needs no reason');
  assert.equal(technicalText('<h1>Not found</h1><script>throw new TypeError("x is not a function")</script>'), undefined);
  assert.equal(technicalText('An error occurred. Please try again.'), undefined);
  assert.match(technicalText('{"detail":"psycopg.errors.UniqueViolation"}')!, /psycopg/);
  assert.equal(reasonOf({status: 404, text: '', json: undefined}), undefined);
});

test('an allowed limit that is refused, a wrong result and a lost case are told apart', async () => {
  const s = scenario('boundary-value', {field: 'n', min: 1, max: 3, request: post('/n', {n: '{{value}}'}), checks: [{name: 'double', means: 'The double', rule: 'answer.double == value * 2'}]});
  const shop = (top: number, factor: (n: number) => number) => (_: string, __: string, body: any): [number, any] => body.n < 1 || body.n > top ? [422, {message: 'Not allowed'}] : [200, {double: body.n * factor(body.n)}];
  assert.deepEqual((await play(s, shop(3, () => 2))).found, [['passed', 'boundary-accepted']]);
  assert.deepEqual((await play(s, shop(4, () => 2))).found, [['failed', 'boundary-accepted', 'n=4']]);
  assert.deepEqual((await play(s, shop(2, () => 2))).found, [['failed', 'boundary-refused', 'n=3']]);
  assert.deepEqual((await play(s, shop(3, n => n === 3 ? 3 : 2))).found, [['failed', 'boundary-result-wrong', 'n=3 double']]);
  const lost = await play(s, (_, __, body) => body.n === 2 ? [0, {}] : shop(3, () => 2)('', '', body));
  assert.deepEqual([lost.found, lost.r.cases!.filter(c => c.result === 'no-verdict').length], [[['blocked', 'boundary-accepted']], 1]);
});

const machine = {create: [{...post('/door'), keep: {id: 'id'}}], look: {path: '/door/{{id}}'}, states: ['open', 'closed', 'locked'].map(name => ({name, is: `it.state == '${name}'`})),
  events: [{name: 'close', request: post('/door/{{id}}/close'), from: ['open'], to: 'closed'}, {name: 'lock', request: post('/door/{{id}}/lock'), from: ['closed'], to: 'locked'}]};
test('every event is tried in every state; forbidden, refused and misled moves are findings', async () => {
  const doors = (rules: Record<string, [string[], string]>, answer = 409) => {
    const all: string[] = [];
    return (method: string, path: string): [number, any] => {
      const [, , id, event] = path.split('/');
      if (!id) return [201, {id: all.push('open') - 1}];
      if (method === 'GET') return [200, {state: all[+id]}];
      const [from, to] = rules[event];
      if (!from.includes(all[+id])) return [answer, {message: 'Not now'}];
      all[+id] = to;
      return [200, {}];
    };
  };
  const s = scenario('state-transition', machine);
  assert.deepEqual(pathTo(machine, 'locked'), ['close', 'lock']);
  const good = await play(s, doors({close: [['open'], 'closed'], lock: [['closed'], 'locked']}));
  assert.deepEqual([good.found, good.r.cases!.length], [[['passed', 'forbidden-transition']], 6]);
  assert.deepEqual((await play(s, doors({close: [['open', 'locked'], 'closed'], lock: [['closed'], 'locked']}))).found, [['failed', 'forbidden-transition', 'locked -> closed']]);
  assert.deepEqual((await play(s, doors({close: [['open'], 'closed'], lock: [['closed'], 'locked']}, 200))).found.map(f => f[2]), ['open -> locked', 'locked -> closed'], 'a success answer for something that did not happen');
  const stuck = await play(s, doors({close: [['open'], 'closed'], lock: [[], 'locked']}));
  assert.deepEqual(stuck.found, [['failed', 'allowed-transition-refused', 'closed -> locked'], ['blocked', 'forbidden-transition']], 'the state behind it is not judged');
  let closed = 0;
  const once = doors({close: [['open'], 'closed'], lock: [['closed'], 'locked']});
  const second = await play(s, (method, path) => path.endsWith('/close') && ++closed > 1 ? [500, {}] : once(method, path));
  assert.deepEqual(second.found, [['failed', 'transition-crashes', 'close'], ['blocked', 'forbidden-transition']], 'works once, crashes the second time');
  assert.throws(() => scenario('state-transition', {...machine, events: machine.events.slice(0, 1)}), /no event leads to the state locked/);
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

const FORM = {open: [{open: '/f'}], fields: [{name: 'Email', at: {label: 'Email'}, valid: 'a@b.test', required: true, wrong: ['nope']}, {name: 'Note', at: {label: 'Note'}, valid: 'hello'}], submit: {role: 'button', name: 'Send'}, accepted: {see: 'Thank you'}};
test('a form that takes nothing proves nothing', async () => {
  const s = scenario('form-validation', FORM);
  const with_ = (answer: Partial<FormAnswer>, wrong: Partial<FormAnswer> = answer) => play(s, () => [200, {}], {form: async t => ({disabled: false, impossible: false, lost: [], ...(t.wrong ? wrong : answer)})}).then(x => x.found);
  const yes = {accepted: 'the page says "Thank you"'}, main = 'invalid-input-accepted';
  assert.deepEqual(await with_({reason: 'Try later'}), [['failed', 'valid-input-refused', 'all values right'], ['blocked', main]]);
  assert.deepEqual(await with_(yes, {reason: 'Enter an email address'}), [['passed', main]]);
  assert.deepEqual((await with_(yes)).map(f => f.slice(0, 2)), [['failed', main], ['failed', main]]);
  assert.deepEqual((await with_(yes, {}))[0], ['failed', 'no-reason-shown', 'Email: empty']);
  assert.deepEqual(await with_(yes, {reason: 'No', lost: ['Note']}), [['failed', 'input-lost', 'Note']]);
  assert.deepEqual((await play(s, () => [200, {}])).found, [['blocked', main]]);
});

test('in the browser: own messages, native messages, silence, lost input, a disabled button, limits of a field', async () => {
  const pageOf = (kind: string) => `<form ${kind === 'native' ? '' : 'novalidate'}><label>Email <input id=e type=email required></label><label>Note <input id=n maxlength=5></label><label>Age <input id=a type=number></label>
    <button ${kind === 'disabled' ? 'disabled' : ''}>Send</button></form><p id=m></p><script>const e=document.getElementById('e'),n=document.getElementById('n'),m=document.getElementById('m');
    ${kind === 'saves' ? "document.querySelector('form').addEventListener('submit',()=>fetch('/save',{method:'POST'}));" : ''}
    ${kind === 'disabled' ? "e.oninput=()=>{document.querySelector('button').disabled=!e.value.includes('@')};" : ''}
    document.querySelector('form').onsubmit=x=>{x.preventDefault();if(e.value.includes('@')){m.textContent='Thank you';return}${kind === 'own' ? "m.textContent='Enter an email address';" : ''}${kind === 'loses' ? "m.textContent='Wrong address';n.value='';" : ''}}</script>`;
  const server = http.createServer((q, r) => r.writeHead(200, {'content-type': 'text/html'}).end(pageOf(q.url!.slice(1)))).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const pages = new Pages({jobId: 'j', origin: `http://127.0.0.1:${(server.address() as any).port}`, basePath: '/', firstPartyOrigins: [], ignoreHTTPSErrors: false, signIn: {}, actionTimeoutMs: 1000});
  const attempt = (kind: string, email: string, more: any = {}) => pages.form({viewport: 'web-desktop', open: [{open: '/' + kind}], submit: {role: 'button', name: 'Send'}, accepted: {see: 'Thank you'}, wrong: 'Email',
    fields: [{name: 'Email', at: {label: 'Email'}, as: 'text', value: email}, {name: 'Note', at: {label: 'Note'}, as: 'text', value: 'hi'}], ...more});
  try {
    assert.match((await attempt('own', 'a@b.test', {wrong: undefined})).accepted!, /Thank you/);
    await assert.rejects(attempt('saves', 'a@b.test', {wrong: undefined, accepted: {see: 'Another text'}}), /declared sign of success did not show/);
    assert.equal((await attempt('own', 'nope')).reason, 'Enter an email address');
    assert.match((await attempt('native', 'nope')).reason!, /@/);
    const silent = await attempt('silent', 'nope');
    assert.deepEqual([silent.accepted, silent.reason, silent.lost], [undefined, undefined, []]);
    assert.deepEqual((await attempt('loses', 'nope')).lost, ['Note']);
    assert.equal((await attempt('disabled', 'nope')).disabled, true);
    const long = (name: string, value: string) => attempt('own', '', {wrong: name, fields: [{name: 'Email', at: {label: 'Email'}, as: 'text', value: 'a@b.test'}, {name, at: {label: name}, as: 'text', value}]});
    assert.equal((await long('Note', 'too long')).impossible, true);
    assert.equal((await long('Age', 'old')).impossible, true);
    await assert.rejects(attempt('own', 'x', {submit: {role: 'button', name: 'Go'}}), /not on/);
  } finally {
    await pages.close();
    server.close();
    server.closeAllConnections();
  }
});
