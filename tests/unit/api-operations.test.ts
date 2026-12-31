import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import {OPERATION_CLASSES, OPERATION_SUITES, TEST_TYPES, apiOperationsSchema, countsFor, decide, safetyPolicySchema} from '../../packages/contracts/src/index.ts';
import {operationsEngine} from '../../packages/worker/src/engines/operations/index.ts';
import {secretsIn} from '../../packages/worker/src/engines/operations/suites.ts';

/** A small app with an installer and a log; every name in `flaws` breaks one thing. */
async function app(flaws: string[]) {
  const has = (f: string) => flaws.includes(f);
  let step = 'normal', rows = 2, port = 9090, down = false;
  const log: {at: number; line: string}[] = [], mail: any[] = [], steps: string[] = [];
  const note = (line: string) => log.push({at: Date.now(), line});
  const deploy = (b: any) => {
    step = b.step; steps.push(step);
    if (has(`control-fails-at-${step}`)) return undefined;
    if (step === 'install') { rows = 0; port = 8080; return {started: !has('no-install'), says: 'Traceback\nno such table', checks: {'the administrator can sign in': has('no-admin') ? 'HTTP 401' : true}}; }
    if (step === 'again') { if (has('again-adds')) rows++; return {started: true}; }
    if (step === 'previous') { rows = 2; port = 9090; return {started: true}; }
    if (step === 'upgrade') { if (has('drops-rows')) rows = 1; if (has('drops-port')) port = 8080; return {started: !has('no-upgrade')}; }
    if (step === 'rollback') { if (has('rollback-drops')) rows = 0; return {started: !has('no-rollback'), says: "Can't locate revision"}; }
    if (step === 'setting') return {started: has('takes-any-setting'), says: has('unnamed') ? 'Error: boom' : `${b.name} is empty`};
    return {started: !has('stays-broken')};
  };
  const server = http.createServer(async (req, res) => {
    const id = crypto.randomUUID();
    const send = (status: number, value: unknown = {}) => res.writeHead(status, {'content-type': 'application/json', ...(has('no-number') ? {} : {'x-request-id': id})}).end(JSON.stringify(value));
    let text = ''; for await (const d of req) text += d;
    const url = req.url!.split('?')[0];
    if (url === '/control') {
      const b = JSON.parse(text);
      if (b.action === 'deploy') { const a = deploy(b); return a ? send(200, a) : send(500); }
      if (b.action === 'deploy-state') return send(200, {orders: rows, 'setting port': port});
      if (b.action === 'fault') { down = b.mode !== 'off'; steps.push('fault:' + b.mode); return send(200, {mode: b.mode}); }
      if (b.action === 'logs') return send(200, {lines: log.filter(l => l.at >= Date.parse(b.since)).map(l => l.line)});
    }
    if (url === '/api/v1/search') return send(200, {messages: mail.map((m, i) => ({ID: `message-${i}`, Subject: m.subject, To: [{Address: m.to}], Created: m.at}))});
    if (url.startsWith('/api/v1/message/')) return send(200, {ID: 'message-0', Subject: mail[0].subject, To: [{Address: mail[0].to}], Created: mail[0].at, Text: 'down', HTML: ''});
    if (url.startsWith('/claims/')) { note(`GET ${has('logs-address') ? url : '/claims/[hidden]'}`); return send(404); }
    if (url === '/ready') return send(has('sick') ? 503 : 200, has('thin-health') ? {ok: true} : {database: 'ready'});
    if (url === '/orders') return has(`broken-after-${step}`) ? send(500) : send(200, {rows});
    if (url === '/login') {
      const b = JSON.parse(text);
      if (!has('silent')) note(`sign-in refused ${b.email}${has('bare-line') ? '' : ' reason=mismatch'}${has('logs-password') ? ' ' + encodeURIComponent(b.password) : ''}${has('no-trace') ? '' : ' id=' + id}`);
      if (has('logs-header')) note('headers: Authorization: Bearer abcdefghijklmnopqrstuvwx');
      return send(has('lets-in') ? 200 : 401);
    }
    if (url === '/home') { if (down && !has('tells-nobody')) mail.push({to: 'ops@x.test', subject: 'Queue down', at: new Date().toISOString()}); return send(200); }
    return send(404);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return {server, steps, origin: `http://127.0.0.1:${(server.address() as any).port}`};
}
const DECLARED = {
  installation: {fresh: [{path: '/orders'}], upgrade: {usable: [{path: '/orders'}], rollback: true}, settings: [{name: 'DATABASE_URL', value: ''}]},
  monitoring: {waitSeconds: 1, health: [{path: '/ready', names: ['database']}], events: [
    {name: 'Queue down', during: {service: 'queue'}, request: {method: 'GET', path: '/home'}, status: [200], alert: {to: 'ops@x.test', withinSeconds: 1}},
    {name: 'Failed sign-in', request: {method: 'POST', path: '/login', body: {email: 'a@x.test', password: 'wrong {{run}}'}}, status: [401], logged: ['sign-in', 'a@x.test'], details: ['reason=mismatch'], trace: {header: 'X-Request-ID'}, secrets: ['password']},
    {name: 'Wrong claim link', request: {method: 'GET', path: '/claims/{{run}}'}, status: [404], secrets: ['run']}]},
};
async function run(suite: string, flaws: string[] = [], more: object = {}, env: object = {}) {
  const {server, steps, origin} = await app(flaws);
  try {
    const r = await operationsEngine({id: crypto.randomUUID(), input: {suite}, project: {targets: [{kind: 'api', id: 'fx', environment: 'local', operations: apiOperationsSchema.parse({...DECLARED, ...more})}]},
      environment: {name: 'local', kind: 'local', safety: {allowFaultInjection: true, allowMutatingHttp: true, maxRequestsPerMinute: 60_000}, config: {origin, tls: {}, accounts: {}, fixtures: {control: {path: '/control'}, mailbox: {mailpit: origin}}}, ...env}});
    return {...r, steps};
  } finally { server.close(); server.closeAllConnections(); }
}
const failed = (r: any) => [...new Set(r.assertions.filter((a: any) => a.status === 'failed').map((a: any) => a.probe.defectClass))].sort();

const CASES: [suite: string, flaw: string | undefined, classes: string[]][] = [
  ['installation-deployment', undefined, []],
  ['installation-deployment', 'no-install', ['install-failed']], ['installation-deployment', 'no-admin', ['broken-after-install']], ['installation-deployment', 'broken-after-install', ['broken-after-install']],
  ['installation-deployment', 'again-adds', ['install-not-repeatable']], ['installation-deployment', 'no-upgrade', ['upgrade-failed']], ['installation-deployment', 'drops-rows', ['rollback-loses-data', 'upgrade-loses-data']],
  ['installation-deployment', 'drops-port', ['rollback-loses-data', 'upgrade-loses-settings']], ['installation-deployment', 'broken-after-upgrade', ['broken-after-upgrade']],
  ['installation-deployment', 'no-rollback', ['rollback-failed']], ['installation-deployment', 'rollback-drops', ['rollback-loses-data']], ['installation-deployment', 'broken-after-rollback', ['broken-after-rollback']],
  ['installation-deployment', 'takes-any-setting', ['starts-with-bad-setting']], ['installation-deployment', 'unnamed', ['bad-setting-not-named']],
  ['monitoring-logging', undefined, []],
  ['monitoring-logging', 'sick', ['health-not-reported']], ['monitoring-logging', 'thin-health', ['health-not-reported']], ['monitoring-logging', 'silent', ['event-not-logged']],
  ['monitoring-logging', 'bare-line', ['event-without-details']],
  ['monitoring-logging', 'no-trace', ['event-not-traceable']], ['monitoring-logging', 'no-number', ['event-not-traceable']], ['monitoring-logging', 'logs-password', ['secret-in-log']],
  ['monitoring-logging', 'logs-address', ['secret-in-log']], ['monitoring-logging', 'logs-header', ['secret-in-log']], ['monitoring-logging', 'tells-nobody', ['no-alert']],
];
for (const suite of OPERATION_SUITES) test(`${suite}: a sound app passes, and each flaw gives its own finding`, async () => {
  const seen = new Set<string>();
  await Promise.all(CASES.filter(c => c[0] === suite).map(async ([, flaw, classes]) => {
    const r = await run(suite, flaw ? [flaw] : []);
    assert.deepEqual(failed(r), classes, flaw ?? 'sound');
    if (!flaw) assert.equal(r.status, 'passed', r.summary);
    for (const c of classes) seen.add(c);
    if (suite === 'installation-deployment') assert.equal(r.steps.at(-1), 'end', 'the normal app is put back');
    else assert.deepEqual(r.steps, ['fault:stopped', 'fault:off']);
    assert.ok(!JSON.stringify(r.assertions).includes('wrong '), 'no finding shows the secret');
  }));
  assert.deepEqual([...seen].sort(), [...OPERATION_CLASSES[suite]].sort(), 'every class has a flaw that shows it');
});

test('what could not be tried is no verdict, and never a pass', async () => {
  for (const [suite, flaw] of [['installation-deployment', 'control-fails-at-upgrade'], ['installation-deployment', 'control-fails-at-install'], ['installation-deployment', 'stays-broken'], ['monitoring-logging', 'lets-in']]) {
    const r = await run(suite, [flaw]);
    assert.deepEqual([r.status, failed(r)], ['blocked', []], `${flaw}: ${r.summary}`);
  }
  const meant = await run('installation-deployment', ['drops-port'], {installation: {again: false, upgrade: {changes: {'setting port': 'Version 2 has one port'}}}});
  assert.deepEqual([meant.status, failed(meant)], ['passed', []]);
});

test('a secret is found in the forms a log writes it, a hidden one is no finding', () => {
  const own = [{name: 'password', value: 'p&ss "word"'}];
  for (const line of ['x p&ss "word"', 'x p%26ss%20%22word%22', '{"a":"p&ss \\"word\\""}', 'x ' + Buffer.from(own[0].value).toString('base64')]) assert.deepEqual(secretsIn(line, own), ['password'], line);
  assert.deepEqual(secretsIn('postgresql://app:hunter22@db/x'), ['a password in an address']);
  for (const line of ['postgresql://app:***@db/x', 'redis://redis:6379/0', 'Bearer [REDACTED]', 'GET /api/v1/orders?[REDACTED] 200']) assert.deepEqual(secretsIn(line), [], line);
});

test('it runs only on a local copy that allows it, and both types use it', async () => {
  await assert.rejects(run('installation-deployment', [], {}, {safety: {allowFaultInjection: false}}), /allowFaultInjection/);
  const policy = (on: boolean) => decide('local', safetyPolicySchema.parse({allowFaultInjection: on}), {engine: 'operations', testAccountsOnly: true} as any, {productionEnabled: false} as any).allowed;
  assert.deepEqual([policy(true), policy(false)], [true, false]);
  for (const suite of OPERATION_SUITES) {
    const type = TEST_TYPES.find(t => t.key === suite)!;
    assert.deepEqual([type.runner?.engine, OPERATION_CLASSES[suite].every(c => countsFor(type.runner!, c))], ['operations', true]);
  }
});
