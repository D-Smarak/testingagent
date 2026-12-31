import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {apiScenarioSchema} from '../../packages/contracts/src/index.ts';
import {wrongSignature} from '../../packages/worker/src/engines/api/derived.ts';
import {extractCatalogOperations, synthesizeRequestBody} from '../../packages/worker/src/engines/api/coverage.ts';
import {correctBody, reached, tryOddValues} from '../../packages/worker/src/engines/api/odd-values.ts';
import {answerChecker} from '../../packages/worker/src/engines/api/response-schema.ts';
import {runScenario, type ScenarioTools} from '../../packages/worker/src/engines/api/scenario.ts';
import {TargetClient} from '../../packages/worker/src/shared/http-client.ts';

const scenario = (suite: string, derive: any, extra: any = {}) => apiScenarioSchema.parse({id: 'D-1', suite, requirement: 'A made-up rule', source: 'rules.md:1', about: 'POST /pay', ...(derive ? {derive} : {}), ...extra});
type Ask = {method: string; path: string; body: any; headers: any; role?: string};
const play = async (s: any, answer: (r: Ask) => [number, any] | Promise<[number, any]>, tools: ScenarioTools = {}) => {
  const found: any[] = [];
  const request = async (method: string, path: string, o: any) => {
    const [status, json] = await answer({method, path, body: o.body, headers: o.headers ?? {}, role: o.identity});
    return {status, json, text: JSON.stringify(json), headers: {}};
  };
  const ctx = {client: {request}, assertions: found, pass: (p: any) => found.push(['passed', p.defectClass]),
    fail: (p: any, _: any, signature: string) => found.push(['failed', p.defectClass, signature]), block: (p: any) => found.push(['blocked', p.defectClass])} as any;
  const r = await runScenario(s, ctx, {ann: 'a', ben: 'b'}, tools);
  return {found, r};
};

/** A payment service whose mistakes can be switched on. */
function payments(wrong: {unsigned?: boolean; altered?: boolean; missing?: boolean; twice?: boolean; dead?: boolean; crash?: boolean} = {}) {
  const paid = new Map<string, number>(); let n = 0;
  return (r: Ask): [number, any] => {
    if (r.path === '/pay') { paid.set(String(++n), 0); return [201, {id: String(n), message: {id: String(n), amount: 5}, sig: `sha256=${n}abcdefabcdef`}]; }
    if (r.path.startsWith('/pay/')) return [200, {times: paid.get(r.path.slice(5))}];
    const sig = r.headers['X-Sig'], id = r.body.id;
    if (!sig && wrong.crash) return [500, {}];
    const good = sig === `sha256=${id}abcdefabcdef` && (r.body.amount === 5 || wrong.altered) || !sig && wrong.missing || !!sig && wrong.unsigned;
    if (!good) return [401, {error: 'bad signature'}];
    if (!wrong.dead && (!paid.get(id) || wrong.twice)) paid.set(id, paid.get(id)! + 1);
    return [200, {}];
  };
}
const hook = (more: any = {}) => scenario('webhook', {
  create: [{method: 'POST', path: '/pay', keep: {id: 'id', message: 'message', sig: 'sig'}}], deliver: {method: 'POST', path: '/hook', body: '{{message}}', headers: {'X-Sig': '{{sig}}'}},
  signature: 'x-sig', altered: {amount: 1}, look: {path: '/pay/{{id}}'}, waiting: 'it.times == 0', done: 'it.times > 0', once: [{look: {path: '/pay/{{id}}'}, value: 'times'}], ...more});

test('a webhook must believe the genuine message only, and once', async () => {
  const run = async (wrong: Parameters<typeof payments>[0]) => (await play(hook(), payments(wrong))).found;
  assert.deepEqual(await run({}), [['passed', 'webhook-signature-ignored']]);
  assert.deepEqual(await run({missing: true}), [['failed', 'webhook-signature-ignored', 'message without a signature']]);
  assert.deepEqual(await run({altered: true}), [['failed', 'webhook-signature-ignored', 'message changed after signing']]);
  assert.deepEqual(await run({unsigned: true}), [['failed', 'webhook-signature-ignored', 'message with a wrong signature'], ['failed', 'webhook-signature-ignored', 'message changed after signing']]);
  assert.deepEqual(await run({twice: true}), [['failed', 'webhook-processed-twice', 'second delivery']]);
  assert.deepEqual(await run({crash: true}), [['failed', 'webhook-crashes', 'message without a signature']]);
  // Refusals prove nothing when the genuine message has no effect either.
  assert.deepEqual(await run({dead: true}), [['failed', 'webhook-not-processed', 'genuine message'], ['blocked', 'webhook-signature-ignored']]);
  assert.deepEqual((await play(hook({more: [{name: 'late', then: 'waiting'}]}), payments())).found, [['failed', 'webhook-wrong-effect', 'late']]);
  assert.throws(() => hook({signature: 'x-other'}), /no header with the name/);
});

test('a wrong signature keeps its form', () => {
  assert.equal(wrongSignature('sha256=12345678aa00'), 'sha256=123400000011');
  assert.equal(wrongSignature('abc='), '000=');
  for (const s of ['0', 'x', 't=1,v1=00ff']) assert.notEqual(wrongSignature(s), s);
});

test('a repeated request gets the first answer and has one effect; its key belongs to one request and one person', async () => {
  const s = scenario('idempotency', {request: {method: 'POST', path: '/pay', role: 'ann', body: {n: 1}, headers: {key: '{{key}}'}}, same: ['id'], once: [{look: {path: '/count'}, value: 'n'}],
    other: {method: 'POST', path: '/pay', role: 'ann', body: {n: 2}, headers: {key: '{{key}}'}}, stranger: 'ben'});
  const shop = (wrong: string) => {
    const made: {key: string; body: string; role?: string}[] = [];
    return (r: Ask): [number, any] => {
      if (r.path === '/count') return [200, {n: made.length}];
      const i = made.findIndex(m => m.key === r.headers.key && (m.role === r.role || wrong === 'shared'));
      if (i >= 0 && wrong !== 'double') {
        if (wrong === 'refuses' && r.body.n === 1) return [409, {error: 'seen before'}];
        return made[i].body !== JSON.stringify(r.body) && wrong !== 'other' ? [422, {error: 'key used'}] : [200, {id: i}];
      }
      made.push({key: r.headers.key, body: JSON.stringify(r.body), role: r.role});
      return [201, {id: made.length - 1}];
    };
  };
  const run = async (wrong: string) => (await play(s, shop(wrong))).found;
  assert.deepEqual(await run(''), [['passed', 'duplicate-on-retry']]);
  assert.deepEqual(await run('double'), [['failed', 'duplicate-on-retry', 'same request'], ['failed', 'key-reused-for-other-request', 'other request']]);
  assert.deepEqual(await run('refuses'), [['failed', 'retry-refused', 'same request']]);
  assert.deepEqual(await run('other'), [['failed', 'key-reused-for-other-request', 'other request']]);
  assert.deepEqual(await run('shared'), [['failed', 'key-shared-between-people', 'another person']]);
  assert.deepEqual((await play(s, () => [403, {}])).found, [['blocked', 'duplicate-on-retry']]);
  assert.throws(() => scenario('idempotency', {request: {method: 'POST', path: '/pay'}, same: ['id'], once: [{look: {path: '/count'}, value: 'n'}]}), /does not use/);
});

test('requests at the same moment: too many successes, a wrong result, a crash, and no verdict without permission or answers', async () => {
  const s = (more: any = {}) => scenario('concurrency', {together: [{method: 'POST', path: '/take', body: {n: '{{nth}}'}}], times: 5, atMost: 1, after: [{path: '/left', as: 'l'}],
    checks: [{name: 'left', means: 'One is taken', rule: 'l.left == 9'}], ...more});
  const shop = (kind: string) => {
    let left = 10; const seen = new Set<number>();
    return async (r: Ask): Promise<[number, any]> => {
      if (r.path === '/left') return [200, {left}];
      seen.add(r.body.n);
      if (kind === 'busy') return [429, {}];
      if (kind === 'nobody') return [409, {}];
      const taken = left < 10;
      if (kind === 'race') await delay(20);
      if (taken) return [kind === 'crash' ? 500 : 409, {seen: seen.size}];
      left -= kind === 'silent' ? 2 : 1;
      return [200, {}];
    };
  };
  const run = async (kind: string, more?: any, race = true) => (await play(s(more), shop(kind), {race})).found;
  assert.deepEqual(await run(''), [['passed', 'race-double-submit']]);
  assert.deepEqual(await run('race'), [['failed', 'race-double-submit', 'more than 1 succeeded'], ['failed', 'race-wrong-result', 'left']]);
  assert.deepEqual(await run('silent'), [['failed', 'race-wrong-result', 'left']]);
  assert.deepEqual(await run('crash'), [['failed', 'race-crashes', 'server error']]);
  assert.deepEqual(await run('nobody', {checks: []}), [['failed', 'race-refuses-all', 'nobody succeeded']]);
  assert.deepEqual(await run('busy'), [['blocked', 'race-double-submit']]);
  assert.deepEqual(await run('', {}, false), [['blocked', 'race-double-submit']]);
  assert.throws(() => s({atMost: 5, checks: []}), /a check has to judge/);
});

test('a chain needs a value that is passed on, and a job scenario needs a way for the job to run', () => {
  const get = {path: '/a'}, checks = [{name: 'c', means: 'yes yes', rule: 'a.x == 1'}];
  assert.throws(() => scenario('api-integration', undefined, {when: [get, get]}), /using a value/);
  assert.throws(() => scenario('api-integration', undefined, {when: [{path: '/a/{{id}}'}, {...get, keep: {id: 'id'}}]}), /using a value/);
  assert.ok(scenario('api-integration', undefined, {when: [{...get, keep: {id: 'id'}}, {path: '/a/{{id}}'}]}));
  assert.throws(() => scenario('background-job', undefined, {when: [get], checks}), /lets it run/);
  assert.ok(scenario('background-job', undefined, {when: [{advance: {hours: 1}}], checks}));
});

test('an answer is compared with the schema declared for its status', () => {
  const spec = {components: {schemas: {Item: {type: 'object', required: ['id'], properties: {id: {type: 'integer'}, note: {type: 'string', nullable: true}, price: {type: 'number', minimum: 0, exclusiveMinimum: true}}}}}};
  const op = {responses: {200: {content: {'application/json': {schema: {type: 'object', properties: {items: {type: 'array', items: {$ref: '#/components/schemas/Item'}}}}}}}, 201: {description: 'no body'}, default: {content: {'application/json': {schema: {type: 'string'}}}}}};
  const check = answerChecker(spec), of = (json: unknown, status = 200) => check(op, {status, json, text: json === undefined ? '<html>' : 'x'});
  assert.deepEqual(of({items: [{id: 1, note: null, price: 2}]}), {status: 'passed'});
  assert.deepEqual([of({items: [{id: 1}, {}]}), of({items: [{id: 'x'}]}), of({items: [{id: 1, price: 0}]})].map((v: any) => [v.status, v.at]), [['failed', 'items.id'], ['failed', 'items.id'], ['failed', 'items.price']]);
  assert.equal((of(undefined) as any).text, 'the answer is not JSON');
  assert.equal(of({}, 201).status, 'unknown'); // `default` describes errors.
  assert.equal(answerChecker({})({responses: {200: {content: {'application/json': {schema: {$ref: '#/components/schemas/None'}}}}}}, {status: 200, json: {}, text: '{}'}).status, 'unknown');
});

test('an endless event stream is answered by its first event', async () => {
  let closed = false;
  const server = http.createServer((q, s) => {
    s.writeHead(200, {'content-type': 'text/event-stream'});
    if (q.url === '/live') s.write('event: ready\n\n'); else s.flushHeaders();
    s.on('close', () => { closed = true; });
  }).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  const client = new TargetClient(origin, {id: 'j', environment: {kind: 'local', safety: {}, config: {origin}}} as any);
  try {
    const r = await client.request('GET', '/live', {timeoutMs: 5000});
    assert.deepEqual([r.status, r.stream, r.text], [200, true, 'event: ready\n\n']);
    assert.equal((await client.request('GET', '/silent', {timeoutMs: 5000})).text, '');
    await delay(50);
    assert.ok(closed);
  } finally { await client.close(); server.closeAllConnections(); server.close(); }
});

test('odd values: one at a time, only a repeated server error counts, and a broken operation is left to its own type', async () => {
  const param = (name: string, type: string, where = 'query') => ({name, in: where, required: where === 'path', schema: {type}});
  const text = {type: 'object', required: ['name'], properties: {name: {type: 'string'}, size: {anyOf: [{type: 'integer'}, {type: 'null'}]}}};
  const spec = {paths: {
    '/list': {get: {parameters: [param('page', 'integer'), param('q', 'string')]}},
    '/list/{id}': {get: {parameters: [param('id', 'integer', 'path')]}},
    '/make': {post: {requestBody: {content: {'application/json': {schema: text}}}}},
    '/broken': {get: {parameters: [param('q', 'string')]}},
    '/flaky': {get: {parameters: [param('n', 'integer')]}},
    '/logout': {post: {}},
  }};
  let flaked = false; const seen: string[] = [];
  const answer = (method: string, url: string, body: any): [number, any] => {
    const u = new URL(url, 'http://x');
    seen.push(`${method} ${u.pathname}`);
    if (u.pathname === '/list') return Number(u.searchParams.get('page')) < 0 ? [500, {}] : [200, {items: [{id: 42}]}];
    if (u.pathname === '/make') return body.size === null || typeof body.name !== 'string' ? [500, {}] : [201, {}];
    if (u.pathname === '/broken') return [500, {}];
    if (u.pathname === '/flaky' && u.searchParams.get('n') === '0' && !flaked) { flaked = true; return [500, {}]; }
    return [200, {}];
  };
  const client = {request: async (m: string, p: string, o: any) => { const [status, json] = answer(m, p, o.body); return {status, json, text: '', headers: {}}; }} as any;
  const r = await tryOddValues(client, extractCatalogOperations(spec), {identity: 'anon', maxRequests: 1000, until: Date.now() + 60_000});
  assert.deepEqual([...new Set(r.findings.map(f => `${f.operation} ${f.signature}`))].sort(), ['GET /list page=-1', 'POST /make name=-1', 'POST /make name=[]', 'POST /make name=null', 'POST /make name={}', 'POST /make size=null']);
  assert.deepEqual(r.clean.sort(), ['GET /flaky', 'GET /list/{id}']);
  assert.deepEqual(r.skipped.map(s => s.operation).sort(), ['GET /broken', 'POST /logout']);
  assert.ok(seen.includes('GET /list/42') && !seen.includes('POST /logout'), 'ids come from the lists; nobody is signed out');
  const short = await tryOddValues(client, extractCatalogOperations(spec), {identity: 'anon', maxRequests: 3, until: Date.now() + 60_000});
  assert.ok(short.notReached.length >= 3 && !short.clean.includes('GET /list/{id}'), 'what was not tried is not called clean');
});

test('odd values with restorable data: removals and session ends come last, with real ids, fresh keys and a new sign-in', async () => {
  const id = {name: 'id', in: 'path', required: true, schema: {type: 'integer'}}, key = {name: 'Idempotency-Key', in: 'header', required: true, schema: {type: 'string'}};
  const body = {type: 'object', required: ['card_id'], properties: {card_id: {type: 'integer'}}};
  const spec = {security: [{bearer: []}], paths: {
    '/logout': {post: {}},
    '/cards/{id}': {delete: {parameters: [id]}},
    '/cards': {get: {parameters: [{name: 'page', in: 'query', schema: {type: 'integer'}}]}},
    '/spend': {post: {parameters: [key], requestBody: {content: {'application/json': {schema: body}}}}},
    '/check-code': {post: {parameters: [{name: 'n', in: 'query', schema: {type: 'integer'}}]}},
    '/after/password': {post: {parameters: [{name: 'n', in: 'query', schema: {type: 'integer'}}]}},
  }};
  let valid = 'first', renewals = 0; const seen: string[] = [], keys: string[] = [], ids: unknown[] = [];
  const client = {request: async (m: string, p: string, o: any) => {
    const u = new URL(p, 'http://x'), reply = (status: number, json: any = {}) => ({status, json, text: '', headers: {}});
    if (o.token !== valid) return reply(401);
    seen.push(`${m} ${u.pathname}`);
    if (u.pathname === '/check-code') return reply(401);
    if (u.pathname === '/logout') valid = 'second';
    if (u.pathname === '/cards') return reply(200, {items: [{id: 42}]});
    if (u.pathname === '/spend') { keys.push(o.headers['idempotency-key']); ids.push(o.body.card_id); return reply(o.body.card_id === 42 ? 201 : 422); }
    return reply(u.searchParams.get('n') === '-1' ? 500 : 200);
  }} as any;
  const run = (more: object) => tryOddValues(client, extractCatalogOperations(spec), {token: 'first', identity: 'userA', maxRequests: 1000, until: Date.now() + 60_000, ...more});
  const r = await run({restorable: true, writesOnly: true, renew: async () => { renewals++; return valid; }});
  assert.equal(renewals, 2, 'an operation that answers 401 about the code gets one new sign-in, not one per request');
  assert.deepEqual(r.refused, ['POST /check-code']);
  assert.ok(!r.clean.includes('POST /check-code'));
  const order = [...new Set(seen)].map(s => s.replace(/\/cards\/.+/, '/cards/{id}'));
  assert.deepEqual([...new Set(order)], ['GET /cards', 'POST /spend', 'POST /check-code', 'DELETE /cards/{id}', 'POST /logout', 'POST /after/password']);
  assert.equal(seen.filter(s => s === 'GET /cards').length, 1, 'reads only give their ids');
  assert.equal(ids[0], 42);
  assert.equal(new Set(keys).size, keys.length, 'a repeated key would hide the second request');
  assert.deepEqual(r.findings.map(f => f.operation), ['POST /after/password']);
  assert.deepEqual(r.tried.find(t => t.operation === 'POST /spend')?.right, 201);
  assert.deepEqual(r.tried.filter(reached).map(t => t.operation).sort(), ['DELETE /cards/{id}', 'POST /after/password', 'POST /logout', 'POST /spend']);
  valid = 'first'; seen.length = 0;
  await run({});
  assert.ok(!seen.some(s => /logout|DELETE/.test(s)), 'without a saved state nothing is removed and nobody is signed out');
});

test('odd values with restorable data: an address gets the id of its own list, or of the record this run just made', async () => {
  const at = (name: string) => ({name, in: 'path', required: true, schema: {type: 'string', format: 'uuid'}});
  const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const spec = {paths: {
    '/orders': {get: {}}, '/settlements': {get: {}}, '/profiles': {post: {}},
    '/settlements/{batch_id}/approve': {post: {parameters: [at('batch_id')]}},
    '/profiles/{profile_id}/approve': {post: {parameters: [at('profile_id')]}},
  }};
  const seen: string[] = [];
  const client = {request: async (m: string, p: string) => {
    if (m === 'POST') seen.push(p);
    const json = p === '/orders' ? [{id: uuid(1), batch_id: uuid(2)}] : p === '/settlements' ? [{id: uuid(3)}] : p === '/profiles' ? {data: {id: uuid(4)}} : {};
    return {status: 200, json, text: '', headers: {}};
  }} as any;
  const run = (restorable: boolean) => tryOddValues(client, extractCatalogOperations(spec), {identity: 'userA', maxRequests: 100, until: Date.now() + 60_000, restorable, baseOnly: true});
  await run(true);
  assert.deepEqual(seen, ['/profiles', `/settlements/${uuid(3)}/approve`, `/profiles/${uuid(4)}/approve`]);
  seen.length = 0;
  await run(false);
  assert.ok(!seen.includes(`/settlements/${uuid(3)}/approve`) && !seen.includes(`/profiles/${uuid(4)}/approve`), 'without a saved state no more real records are changed than before');
});

test('a refused body is corrected in the fields the refusal names, and gets the record\'s version', () => {
  const body = {name: 'x', contact: {phone: 'x'}, version: 1};
  const refusal = {error: {details: {errors: [{loc: ['body', 'contact', 'phone']}, {loc: ['body', 'contact', '__proto__', 'x']}, {loc: ['query', 'q']}]}}};
  assert.deepEqual(correctBody(body, refusal, 0, 7), {name: 'x', contact: {phone: '+9779801234567'}, version: 7});
  assert.deepEqual(correctBody(body, {detail: [{loc: ['body', 'name']}]}, 1), {name: 'ta-probe-entry', contact: {phone: 'x'}, version: 1});
  assert.deepEqual(body.contact, {phone: 'x'}, 'the first body is not changed');
  assert.deepEqual(correctBody(body, 'not json', 0), body);
});

test('a declared upload field is sent as a file, other fields of the form as text', () => {
  const schema = {type: 'object', required: ['file', 'purpose'], properties: {file: {type: 'string', contentMediaType: 'application/octet-stream'}, purpose: {type: 'string'}}};
  const made = synthesizeRequestBody({method: 'POST', requestBody: {content: {'multipart/form-data': {schema}}}, spec: {}}, false);
  assert.match(String(made?.body), /name="file"; filename="ta-probe\.txt"\r\nContent-Type: text\/plain/);
  assert.match(String(made?.body), /name="purpose"\r\n\r\n/);
});

test('odd values: a write that fails when it is repeated is one finding with that cause, not one per odd value', async () => {
  const schema = {type: 'object', required: ['code', 'note'], properties: {code: {type: 'string'}, note: {type: 'string'}}};
  const spec = {paths: {'/policies': {post: {requestBody: {content: {'application/json': {schema}}}}}}};
  const known = new Set<unknown>();
  const client = {request: async (_m: string, _p: string, o: any) => {
    const twice = known.has(o.body.code); known.add(o.body.code);
    return {status: twice ? 500 : 201, json: {}, text: '', headers: {}};
  }} as any;
  const r = await tryOddValues(client, extractCatalogOperations(spec), {identity: 'anon', maxRequests: 1000, until: Date.now() + 60_000});
  assert.deepEqual(r.findings.map(f => f.signature), ['the same right values a second time']);
});
