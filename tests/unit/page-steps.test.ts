import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {apiScenarioSchema, coveringScenarios, planTests, projectV2Schema} from '../../packages/contracts/src/index.ts';
import {runScenario, type ScenarioTools} from '../../packages/worker/src/engines/api/scenario.ts';
import {claimsSuccess, Pages, type PageResult} from '../../packages/worker/src/engines/web/pages.ts';
import {healthChecks} from '../../packages/worker/src/engines/web/index.ts';
import fs from 'node:fs';

const root = path.resolve(import.meta.dirname, '../..');
const scenario = (extra: any = {}) => apiScenarioSchema.parse({id: 'P-1', suite: 'ui-functional', requirement: 'A made-up page rule', source: 'rules.md:1', about: '/form',
  when: [{page: {do: [{open: '/form'}, {click: {role: 'button', name: 'Save'}}, {see: 'Saved'}]}}], ...extra});
const answer = (extra: Partial<PageResult> = {}): PageResult => ({viewport: 'web-desktop', notes: [], answer: {path: '/form', title: 'Form', text: 'Saved', values: {}, caught: undefined, calls: []}, ...extra});
const play = async (s: any, page: ScenarioTools['page']) => {
  const assertions: any[] = [];
  const ctx = {client: {}, assertions, pass: (probe: any) => assertions.push({probe, status: 'passed'}),
    fail: (probe: any, severity: any, signature: string, title: string) => assertions.push({probe, status: 'failed', severity, signature, title}),
    block: (probe: any, title: string) => assertions.push({probe, status: 'blocked', title})} as any;
  return {result: await runScenario(s, ctx, {}, {page}), assertions};
};

test('what the page does not show is a finding; what could not be tried has no verdict', async () => {
  const problem = {check: 'see "Saved"', text: '/form does not show "Saved"'};
  const acted = await play(scenario(), async () => answer({problem}));
  assert.deepEqual(acted.assertions.map(a => [a.status, a.probe.defectClass, a.signature]), [['failed', 'control-broken', 'see "Saved"']]);
  const prepared = await play(scenario({given: [{page: {do: [{open: '/form'}]}}]}), async () => answer({problem}));
  assert.deepEqual(prepared.assertions.map(a => a.status), ['blocked']);
  for (const reason of ['userA could not sign in', 'not enough free memory for a browser'])
    assert.deepEqual((await play(scenario(), async () => { throw Error(reason); })).assertions.map(a => a.status), ['blocked']);
  assert.deepEqual((await play(scenario(), undefined)).assertions.map(a => a.status), ['blocked']);
});

test('what a page notices counts only for the suite that owns it, once, and is always in the report', async () => {
  const notes: PageResult['notes'] = [{defectClass: 'page-error', at: '/form', severity: 'P1', signature: 'x is null', title: 'Uncaught exception on /form'}];
  const twice = scenario({then: [{page: {do: [{see: 'Saved'}]}}]});
  const ui = await play(twice, async () => answer({notes}));
  assert.deepEqual(ui.assertions.map(a => [a.status, a.probe.location, a.probe.defectClass]), [['failed', '/form', 'page-error'], ['passed', '/form', 'control-broken']]);
  assert.equal(ui.result.result, 'met', 'the requirement keeps its own answer');
  const sanity = await play(scenario({suite: 'sanity', covers: ['*form*']}), async () => answer({notes}));
  assert.deepEqual(sanity.assertions.map(a => a.status), ['passed']);
  assert.match(sanity.result.steps[0].noticed![0], /page-error at \/form/);
});

test('a message claims success only when it does not also refuse', () => {
  for (const yes of ['Added to cart', 'Your gift was sent', 'Saved']) assert.equal(claimsSuccess(yes), true, yes);
  for (const no of ['Could not add this. Try again.', 'Not saved', "Your card wasn't added", 'Loading', 'Payment failed']) assert.equal(claimsSuccess(no), false, no);
});

test('a sanity run takes only the checks that cover the change, and the plan hands the changed files over', () => {
  const list = [{id: 'cart', covers: ['src/cart/*']}, {id: 'mail', covers: ['*mail*']}, {id: 'none'}];
  assert.deepEqual(coveringScenarios(list, ['src/cart/total.ts']).map(s => s.id), ['cart']);
  assert.deepEqual(coveringScenarios(list, ['src/orders/list.ts']), []);
  const bench = JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-shop/project.json'), 'utf8'));
  const plan = planTests({environments: bench.environments, targets: bench.targets, repos: 1, notApplicable: {}} as any, {select: {mode: 'changed', files: ['src/cart/total.ts']}, input: {}} as any);
  const items: any[] = Array.isArray(plan) ? plan : (plan as any).items ?? (plan as any).plan;
  assert.deepEqual(items.find(i => i.testType === 'sanity').input.changed, ['src/cart/total.ts']);
  assert.equal(items.find(i => i.testType === 'smoke').input.changed, undefined);
});

test('pages are local only and their other origins are checked like those of a web target', () => {
  const bench = JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-shop/project.json'), 'utf8'));
  const withPages = (change: (project: any, api: any) => void) => {
    const p = structuredClone(bench);
    change(p, p.targets.find((t: any) => t.kind === 'api'));
    return projectV2Schema.safeParse(p);
  };
  assert.equal(withPages(() => {}).success, true);
  assert.equal(withPages((_, api) => { api.pages.environment = 'nowhere'; }).success, false);
  assert.equal(withPages((_, api) => { api.pages.firstPartyOrigins = ['https://example.com']; }).success, false);
  assert.equal(withPages((_, api) => { api.pages.signIn.userA = '/tmp/login.mjs'; }).success, false);
  assert.equal(withPages((_, api) => { delete api.pages; }).success, false);
  assert.equal(withPages(p => { p.environments[0].kind = 'staging'; }).success, false);
});

test('a smoke test asks the health addresses; no answer, a refusal and a redirect are not ready', async () => {
  const server = http.createServer((q, r) => r.writeHead(q.url === '/ok' ? 200 : q.url === '/moved' ? 302 : 503, {location: '/ok'}).end()).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const got = await healthChecks(origin, ['/ok', '/down', '/moved', 'http://127.0.0.1:9/ready']);
    assert.deepEqual(got.map(a => [a.probe.location, a.status, a.signature]), [['/ok', 'passed', undefined], ['/down', 'failed', 'HTTP 503'], ['/moved', 'failed', 'HTTP 302'], ['http://127.0.0.1:9/ready', 'failed', 'no answer']]);
  } finally { server.close(); }
  const bench = JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-shop/project.json'), 'utf8'));
  bench.targets.find((t: any) => t.kind === 'web').health = ['https://example.com/health'];
  assert.equal(projectV2Schema.safeParse(bench).success, false);
});

test('windows are separate, stay on the app, and see a success message for a refused request', async () => {
  const html = `<button onclick="fetch('/save',{method:'POST'}).then(()=>{document.getElementById('m').textContent='Saved'})">Save</button><p id=m role=status></p>
    <img src="http://127.0.0.1:9/x.png"><p id=who></p><script>localStorage.who??=Math.random();document.getElementById('who').textContent=localStorage.who</script>`;
  const server = http.createServer((q, r) => q.url === '/save' ? r.writeHead(500).end() : q.url === '/away' ? r.writeHead(302, {location: 'http://127.0.0.1:9/'}).end() : r.writeHead(200, {'content-type': 'text/html'}).end(html)).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const pages = new Pages({jobId: 'j', origin: `http://127.0.0.1:${(server.address() as any).port}`, basePath: '/', firstPartyOrigins: [], ignoreHTTPSErrors: false, signIn: {}, actionTimeoutMs: 1000});
  const step = (page: any) => pages.step({viewport: 'web-desktop', ...page});
  const who = {read: 'who', of: {css: '#who'}} as const;
  try {
    const a = await step({window: 'a', do: [{open: '/'}, who, {click: {role: 'button', name: 'Save'}}, {see: 'Saved', within: 2}]});
    assert.equal(a.problem, undefined);
    assert.deepEqual(a.notes.filter(n => n.defectClass === 'false-success-message').map(n => [n.at, n.signature]), [['/', 'Saved']]);
    assert.equal(a.notes.some(n => /ERR_BLOCKED/.test(n.signature)), false);
    const b = await step({window: 'b', do: [{open: '/'}, who]});
    assert.notEqual(b.answer.values.who, a.answer.values.who);
    assert.equal((await step({window: 'a', do: [who]})).answer.values.who, a.answer.values.who);
    assert.match((await step({window: 'a', do: [{click: {role: 'button', name: 'Delete'}}]})).problem!.text, /it is not there/);
    assert.match((await step({window: 'a', do: [{open: '/away'}]})).problem!.text, /did not open/);
    await assert.rejects(step({window: 'c', role: 'userA', do: [{open: '/'}]}), /No sign-in script/);
  } finally {
    await pages.close();
    server.close();
    server.closeAllConnections();
  }
});

test('a health address with a self-signed certificate counts as ready only when the environment allows that', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-health-')), key = path.join(dir, 'k'), cert = path.join(dir, 'c');
  t.after(() => fs.rmSync(dir, {recursive: true}));
  if (spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]).status !== 0) return t.skip('no openssl');
  const server = https.createServer({key: fs.readFileSync(key), cert: fs.readFileSync(cert)}, (_q, r) => r.end('ok')).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const origin = `https://127.0.0.1:${(server.address() as any).port}`;
  try {
    assert.equal((await healthChecks(origin, ['/ok'], undefined, true))[0].status, 'passed');
    assert.equal((await healthChecks(origin, ['/ok']))[0].signature, 'no answer');
  } finally { server.closeAllConnections(); server.close(); }
});
