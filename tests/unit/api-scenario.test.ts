import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {decide, safetyPolicySchema, aggregate, apiScenarioSchema, apiScenariosSchema, fillTemplate, judgeCheck, SCENARIO_SUITES, scoreBench, findTestType, valuesOf} from '../../packages/contracts/src/index.ts';
import {environmentSchema} from '../../packages/contracts/src/environment.ts';
import {rolesOf, runScenario, type ScenarioTools} from '../../packages/worker/src/engines/api/scenario.ts';
import {fixtureControl} from '../../packages/worker/src/shared/fixture-reset.ts';
import {claimsSuccess, Pages} from '../../packages/worker/src/engines/web/pages.ts';
import {Mailpit, matchingMail} from '../../packages/worker/src/shared/mailpit.ts';

const root = path.resolve(import.meta.dirname, '../..');
const bench = JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-shop/project.json'), 'utf8'));
const {start} = await import(path.join(root, 'fixtures/ta-bench-shop/server.mjs')) as any;
const SCENARIOS = apiScenariosSchema.parse(bench.targets.find((t: any) => t.kind === 'api').scenarios);

function context(request: (method: string, path: string, o: any) => Promise<any>) {
  const assertions: any[] = [];
  return {assertions, ctx: {client: {request}, assertions,
    pass: (probe: any) => assertions.push({probe, status: 'passed'}),
    fail: (probe: any, severity: any, signature: string, title: string) => assertions.push({probe, status: 'failed', severity, signature, title}),
    block: (probe: any, title: string) => assertions.push({probe, status: 'blocked', title})} as any};
}
async function onBench(defects: 'all' | 'none', suite: string) {
  const {server, port} = await start(0, '127.0.0.1', {defects});
  try {
    const {assertions, ctx} = context(async (method, url, o) => {
      const r = await fetch(`http://127.0.0.1:${port}${url}`, {method, headers: {'content-type': 'application/json', ...(o.token ? {authorization: `Bearer ${o.token}`} : {}), ...o.headers}, body: o.body === undefined ? undefined : JSON.stringify(o.body)});
      const text = await r.text();
      let json: any;
      try { json = JSON.parse(text); } catch {}
      return {status: r.status, headers: {}, text, json};
    });
    const origin = `http://127.0.0.1:${port}`, box = new Mailpit(origin);
    const job = {id: 'j', environment: {kind: 'local', safety: {}, config: {origin, fixtures: {control: {path: '/__control'}}}}};
    const login = path.join(root, 'targets/ta-bench-shop/login.mjs');
    const pages = new Pages({jobId: 'j', origin, basePath: '/', firstPartyOrigins: [], ignoreHTTPSErrors: false, signIn: {userA: login, userB: login}, actionTimeoutMs: 3000},
      {userA: {email: 'alice@shop.test', password: 'x'}, userB: {email: 'bob@shop.test', password: 'x'}});
    const tools: ScenarioTools = {race: true, pollMs: 100, page: step => pages.step(step), form: attempt => pages.form(attempt), mail: want => matchingMail(box, want), control: (action, args) => fixtureControl(job, action, args)};
    for (const s of SCENARIOS.filter(s => s.suite === suite)) {
      await runScenario(s, ctx, {userA: 'alice-token', userB: 'bob-token', admin: 'admin-token'}, tools);
      await pages.clear();
    }
    await pages.close();
    return assertions;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

for (const suite of SCENARIO_SUITES)
  test(`${suite}: finds the planted defect on the bench and is silent on the clean version`, async () => {
    const job = (id: string, assertions: any[]) => ({id, status: assertions.some(a => a.status === 'failed') ? 'failed' : 'passed', summary: null, assertions});
    const row = scoreBench(findTestType(suite)!, bench.bench.defects, {planted: job('p', await onBench('all', suite)), clean: job('c', await onBench('none', suite))});
    assert.deepEqual({result: row.result, missed: row.missed, falseAlarms: row.falseAlarms, notes: row.notes}, {result: 'pass', missed: [], falseAlarms: [], notes: []});
  });

const rule = (extra: any = {}) => apiScenarioSchema.parse({id: 'R-1', suite: 'business-rule', requirement: 'A made-up rule', source: 'rules.md:1',
  given: [{path: '/start', keep: {id: 'id'}}], when: [{method: 'POST', path: '/act/{{id}}', as: 'answer'}], checks: [{name: 'sum', means: 'The sum is right', rule: 'answer.sum == 3'}], ...extra});
const play = async (s: any, answers: Record<string, [number, any] | [number, any][]>, tools?: ScenarioTools) => {
  const sent: string[] = [];
  const {assertions, ctx} = context(async (method, url) => {
    sent.push(`${method} ${url}`);
    const given: any = answers[`${method} ${url}`] ?? [404, {}];
    const [status, json] = Array.isArray(given[0]) ? given.length > 1 ? given.shift() : given[0] : given;
    if (!status) throw Error('ECONNREFUSED');
    return {status, json, text: JSON.stringify(json), headers: {}};
  });
  const r = await runScenario(s, ctx, {}, tools);
  return {sent, r, statuses: assertions.map(a => a.status), assertions};
};

test('a preparation that fails gives no verdict; the same answer to the action is a finding', async () => {
  const ok: [number, any] = [200, {id: 'a/1', sum: 3}];
  const good = await play(rule(), {'GET /start': ok, 'POST /act/a%2F1': ok});
  assert.deepEqual([good.statuses, good.r.result, good.sent[1]], [['passed'], 'met', 'POST /act/a%2F1']);
  const unprepared = await play(rule(), {'GET /start': [500, {}]});
  assert.deepEqual([unprepared.statuses, unprepared.sent.length], [['blocked'], 1]);
  assert.deepEqual((await play(rule(), {'GET /start': ok, 'POST /act/a%2F1': [500, {}]})).statuses, ['failed']);
  for (const status of [0, 429]) assert.deepEqual((await play(rule(), {'GET /start': ok, 'POST /act/a%2F1': [status, {}]})).statuses, ['blocked'], String(status));
  assert.deepEqual((await play(rule(), {'GET /start': ok, 'POST /act/a%2F1': [200, {sum: 4}]})).assertions[0].signature, 'sum');
});

test('personal data in an answer stays out of findings, reasons and steps', async () => {
  const mail = 'ann@example.com', start: [number, any] = [200, {id: 1, mail}];
  const s = (extra: any) => rule({given: [{path: '/start', keep: {id: 'id', mail: 'mail'}}], ...extra});
  const act = {method: 'POST', path: '/act/{{id}}', as: 'answer', expect: {has: ['{{mail}}']}};
  const runs = [await play(s({when: [act]}), {'GET /start': start, 'POST /act/1': [200, {sum: 3}]}),
    await play(s({given: [{path: '/start', keep: {id: 'id', mail: 'mail'}}, {path: '/more', expect: {has: ['{{mail}}']}}]}), {'GET /start': start, 'GET /more': [200, {}]})];
  assert.deepEqual(runs.map(r => r.statuses), [['failed'], ['blocked']]);
  for (const {r, assertions} of runs) assert.ok(!JSON.stringify([r, assertions]).includes(mail), JSON.stringify([r, assertions]));
});

test('a refused action or a missing report is no proof of a wrong record or figure', async () => {
  const audit = rule({suite: 'audit-trail', about: 'POST /act'}), report = rule({suite: 'reporting-accuracy', about: 'GET /report', then: [{path: '/list', as: 'l', compute: [{name: 'n', op: 'count', from: 'l.items'}]}]});
  const ok: [number, any] = [200, {id: 1, sum: 4}];
  for (const s of [audit, report]) assert.deepEqual((await play(s, {'GET /start': ok, 'POST /act/1': [422, {}]})).statuses, ['blocked']);
  assert.deepEqual((await play(audit, {'GET /start': ok, 'POST /act/1': ok})).statuses, ['failed']);
});

test('a figure may use the figures before it, also after the database reordered all keys', async () => {
  const shuffled = (v: any): any => Array.isArray(v) ? v.map(shuffled) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1)).map(([k, x]) => [k, shuffled(x)])) : v;
  const s = rule({given: [], when: [{path: '/list', as: 'l', compute: [{name: 'chosen', op: 'first', from: 'l.items', where: 'it.free == true', field: 'id'}, {name: 'pay', op: 'first', from: 'l.items', where: 'it.id == chosen', field: 'pay'}]}],
    checks: [{name: 'right-one', means: 'The payment of the chosen record', rule: "pay == 'p2'"}]});
  assert.deepEqual((await play(shuffled(s), {'GET /list': [200, {items: [{id: 1, pay: 'p1', free: false}, {id: 2, pay: 'p2', free: true}]}]})).statuses, ['passed']);
});

test('what cannot be worked out is never a pass or a finding', async () => {
  const ok: [number, any] = [200, {id: 1}];
  assert.deepEqual((await play(rule(), {'GET /start': ok, 'POST /act/1': ok})).statuses, ['blocked'], 'the answer has no sum');
  assert.deepEqual((await play(rule({given: []}), {})).statuses, ['blocked'], 'no value for the path');
  const each = {name: 'n', means: 'every one', each: 'l.items', rule: 'it.a == 1', where: 'it.b == 2'};
  assert.equal(judgeCheck(each, {l: {items: []}}).status, 'blocked');
  assert.equal(judgeCheck(each, {l: {items: [{a: 5, b: 1}]}}).status, 'blocked');
  assert.deepEqual([judgeCheck(each, {l: {items: [{a: 1, b: 2}, {a: 3, b: 2}]}})].map(v => [v.status, v.broken, v.judged, v.example]), [['failed', 1, 2, {a: 3, b: 2}]]);
  assert.equal(judgeCheck({name: 'n', means: 'a number', rule: 'x + 1'}, {x: 1}).status, 'blocked');
});

const expiry = (extra: any = {}) => apiScenarioSchema.parse({id: 'E-1', suite: 'time-expiry', about: 'GET /code', requirement: 'A code ends after an hour', source: 'rules.md:3',
  when: [{advance: {hours: 1, minutes: 1}}], then: [{path: '/code', role: 'userA', as: 'code'}], checks: [{name: 'ended', means: 'The code has ended', rule: 'code.valid == false'}], ...extra});

test('time that did not pass, or cannot, gives no verdict', async () => {
  const answers = {'GET /code': [200, {valid: true}] as [number, any]};
  const with_ = (control: any) => play(expiry(), answers, {control, session: async () => 't'});
  const asked: any[] = [];
  assert.deepEqual((await with_(async (action: string, args: any) => { asked.push(action, args); return {advanced: args.seconds}; })).statuses, ['failed']);
  assert.deepEqual(asked, ['advance', {seconds: 3660}]);
  for (const control of [undefined, async () => ({}), async () => { throw Error('down'); }]) assert.deepEqual((await with_(control)).statuses, ['blocked']);
  assert.deepEqual((await play(expiry(), answers, {control: async (_, a) => ({advanced: a.seconds}), session: async () => undefined})).statuses, ['blocked'], 'nobody can sign in again');
});

test('mail: waits for the message, counts all when asked, and a mailbox that does not answer is no finding', async () => {
  const s = (all: boolean) => apiScenarioSchema.parse({id: 'M-1', suite: 'notification', about: 'MAIL done', requirement: 'One message is sent', source: 'rules.md:4', when: [{method: 'POST', path: '/act', keep: {who: 'who'}}],
    then: [{mail: {to: '{{who}}', subject: 'Done', within: 1, all}, as: 'm'}], checks: [{name: 'once', means: 'One message', rule: 'm.count == 1'}]});
  const act = {'POST /act': [200, {who: 'a@b.test'}] as [number, any]};
  const arriving = (after: number, total: number) => { let n = 0; return {pollMs: 100, mail: async (w: any) => { assert.equal(w.to, 'a@b.test'); return ++n < after ? [] : Array(n > after + 2 ? total : 1).fill({subject: 'Done'}); }}; };
  assert.deepEqual((await play(s(false), act, arriving(3, 1))).statuses, ['passed']);
  assert.deepEqual((await play(s(true), act, arriving(1, 2))).statuses, ['failed'], 'the second message is seen too');
  assert.deepEqual((await play(s(false), act, {pollMs: 100, mail: async () => []})).statuses, ['failed']);
  assert.deepEqual((await play(s(false), act, {mail: async () => { throw Error('ECONNREFUSED'); }})).statuses, ['blocked']);
  assert.deepEqual((await play(s(false), act)).statuses, ['blocked']);
  assert.deepEqual((await play(s(false), {'POST /act': [500, {}]}, arriving(1, 1))).statuses, ['blocked'], 'an action that failed sends no message');
});

test('the mailbox reader checks receiver, subject and time itself', async () => {
  const at = (s: number) => new Date(1e12 + s * 1000).toISOString();
  const all = [['a@b.test', 'Order 1', 5], ['xa@b.test', 'Order 1', 5], ['a@b.test', 'Order 1', -5], ['a@b.test', 'Other', 5]].map(([to, Subject, s], i) => ({ID: `message-${i}`, Subject, To: [{Address: to}], Created: at(s as number)}));
  const box = new Mailpit('http://127.0.0.1:1', (async (url: any) => Response.json(String(url).includes('/search') ? {messages: all} : {...all[Number(String(url).at(-1))], Text: 'Your code is 123456, see http://127.0.0.1/open?from=mail#access=a-b_1.', HTML: ''})) as any);
  const found = await matchingMail(box, {to: 'A@b.test', subject: 'order', since: new Date(1e12)});
  assert.deepEqual(found.map(m => [m.subject, m.otp, m.params]), [['Order 1', '123456', {from: 'mail', access: 'a-b_1'}]]);
  assert.equal((await matchingMail(box, {to: 'a@b.test', has: 'nothing like it', since: new Date(1e12)})).length, 0);
});

test('background work: a GET is repeated until its rule holds, and the last answer is judged', async () => {
  const s = rule({given: [], when: [{path: '/state', as: 'answer', until: {rule: 'it.sum == 3', within: 1}}]});
  const late: [number, any][] = [[200, {sum: 1}], [200, {}], [200, {sum: 3}]];
  assert.deepEqual((await play(s, {'GET /state': late}, {pollMs: 20})).statuses, ['passed']);
  assert.deepEqual((await play(s, {'GET /state': [200, {sum: 1}]}, {pollMs: 100})).statuses, ['failed']);
  assert.equal(apiScenarioSchema.safeParse({...s, when: [{method: 'POST', path: '/x', until: {rule: 'it.a == 1', within: 1}}]}).success, false);
});

test('a control script runs only for a job that has the environment alone, and only on a local environment', async () => {
  const calls: any[] = [], exec = (async (...a: any[]) => { calls.push(a.slice(0, 2)); return {code: 0, stdout: '{"advanced":60}', stderr: ''}; }) as any;
  const job = (mode: string, kind = 'local') => ({environment: {kind, config: {fixtures: {control: {script: 'targets/x/control.py'}}}}, input: {resourceLeases: [{name: 'fixture:x:local', mode}]}});
  assert.deepEqual(await fixtureControl(job('exclusive'), 'advance', {seconds: 60}, undefined, exec), {advanced: 60});
  assert.deepEqual(calls[0][1].slice(2), ['advance', '{"seconds":60}']);
  await assert.rejects(fixtureControl(job('shared'), 'advance', {}, undefined, exec), /alone/);
  await assert.rejects(fixtureControl(job('exclusive', 'staging'), 'advance', {}, undefined, exec), /local/);
  assert.equal(calls.length, 1);
  const env = (kind: string, fixtures: any) => environmentSchema.safeParse({name: 'e', kind, origin: kind === 'staging' ? 'https://staging.test' : 'http://127.0.0.1:9', fixtures}).success;
  assert.equal(env('local', {control: {path: '/c'}, mailbox: {mailpit: 'http://127.0.0.1:8'}}), true);
  assert.equal(env('staging', {control: {path: '/c'}}), false);
  assert.equal(env('local', {mailbox: {mailpit: 'http://mail.example.com'}}), false);
  assert.equal(env('local', {control: {script: 'scripts/x.py'}}), false);
});

test('an untested requirement is listed as skipped and nothing is sent', async () => {
  const s = apiScenarioSchema.parse({id: 'R-2', suite: 'product', requirement: 'Something later', source: 'rules.md:2', untested: 'Not built yet'});
  const {sent, statuses, r} = await play(s, {});
  assert.deepEqual([sent, statuses, r.result], [[], ['skipped'], 'not-tested']);
});

test('scenarios change data: refused on staging and production, and locally without mutating HTTP', () => {
  const decideFor = (kind: any, allowMutatingHttp: boolean) => decide(kind, safetyPolicySchema.parse({allowMutatingHttp}), {engine: 'api-scenario', testAccountsOnly: true} as any, {productionEnabled: false} as any).allowed;
  assert.deepEqual([decideFor('local', true), decideFor('local', false), decideFor('staging', true), decideFor('production', true)], [true, false, false, false]);
});

test('templates keep types and figures are recomputed', () => {
  assert.deepEqual(fillTemplate({a: '{{n}}', b: 'x{{n}}', c: ['{{l}}']}, {n: 5, l: [1]}), {a: 5, b: 'x5', c: [[1]]});
  assert.deepEqual(fillTemplate({id: '{{b.table}}', path: '/t/{{b.rows.0.id}}'}, {b: {table: 7, rows: [{id: 3}]}}), {id: 7, path: '/t/3'}, 'a field of a kept answer keeps its type');
  assert.throws(() => fillTemplate('{{toString}}', {}), /No value/);
  assert.throws(() => fillTemplate('{{b.gone}}', {b: {}}), /No value for \{\{b\.gone\}\}/, 'never sent as it stands');
  assert.throws(() => fillTemplate('{{b.toString}}', {b: {}}), /No value/);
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

test('requests at the same moment inside a chain: a check judges what came of them', async () => {
  const step = {together: [{method: 'POST', path: '/pay/{{id}}', headers: {'x-try': '{{nth}}'}}], times: 3, as: 'sent'};
  const make = (extra: any = {}) => rule({when: [step], then: [{path: '/balance', as: 'balance'}],
    checks: [{name: 'once', means: 'It is charged once', rule: 'balance.left == 100 - 7 && sent.succeeded >= 1'}], ...extra});
  const answers = (left: number, pay: [number, any][]) => ({'GET /start': [200, {id: 1}] as [number, any], 'POST /pay/1': pay, 'GET /balance': [200, {left}] as [number, any]});
  const pay = (...statuses: number[]) => statuses.map(s => [s, {}] as [number, any]), race = {race: true};
  const good = await play(make(), answers(93, pay(200, 409, 409)), race);
  assert.deepEqual([good.statuses, good.sent.filter(s => s.startsWith('POST')).length, good.r.steps.length], [['passed'], 3, 5]);
  assert.ok(good.r.steps.every(s => !s.problem), 'a refusal among them is no problem');
  assert.deepEqual((await play(make(), answers(86, pay(200, 200, 500)), race)).assertions.map(a => [a.status, a.signature]), [['failed', 'once']]);
  assert.deepEqual((await play(make(), answers(93, pay(200, 409, 409)))).statuses, ['blocked'], 'the environment must allow it');
  assert.deepEqual((await play(make(), answers(93, pay(200, 409, 429)), race)).statuses, ['blocked'], 'too many requests is no answer');
  assert.deepEqual((await play(make({given: [{path: '/start', keep: {id: 'id'}}, step], when: []}), answers(93, pay(500, 500, 500)), race)).statuses, ['blocked'], 'a preparation that nobody got through');

  const counted = await play(make({checks: [{name: 'counts', means: 'Each kind of answer is counted', rule: 'sent.succeeded == 1 && sent.refused == 1 && sent.crashed == 1'}]}), answers(93, pay(200, 409, 500)), race);
  assert.deepEqual(counted.statuses, ['passed']);

  assert.throws(() => make({checks: []}), /judged by `checks`/);
  assert.throws(() => make({when: [{...step, times: 1}]}), /at the same moment/);
  assert.throws(() => make({when: [{together: [{path: '/a', as: 'x'}], times: 2}]}), /those of the whole step/);
});

test('a person who acts only at the same moment as others is signed in too', async () => {
  const job: any = {suite: 'api-integration', about: 'CHAIN', when: [{path: '/start', keep: {id: 'id'}}, {together: [{path: '/a/{{id}}', role: 'userB'}], times: 2, as: 'x'}]};
  assert.equal(rule(job).suite, 'api-integration', 'the chain uses a kept value inside `together`');
  assert.ok(rolesOf(rule(job)).includes('userB'));
});
