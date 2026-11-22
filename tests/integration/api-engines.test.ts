import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {state} from '../../packages/worker/src/config.ts';
import {credentialResolver} from '../../packages/worker/src/shared/credentials.ts';
import {apiAuthz} from '../../packages/worker/src/engines/api/authz.ts';
import {apiRace} from '../../packages/worker/src/engines/api/race.ts';
import {apiFuzz} from '../../packages/worker/src/engines/api/fuzz.ts';
import {infraSecurity} from '../../packages/worker/src/engines/api/infra.ts';
import {wsAuth} from '../../packages/worker/src/engines/api/ws.ts';
import {wsScenario} from '../../packages/worker/src/engines/api/ws-scenario.ts';
// @ts-ignore plain JS fixture
import {start} from '../../fixtures/api-phase-a/server.mjs';

let fx: any;
const ids: string[] = [];
const accounts: Record<string, any> = {
  'bao:testingagent/targets/fx/user-a': {email: 'a@ta.test', password: 'pa'},
  'bao:testingagent/targets/fx/user-b': {email: 'b@ta.test', password: 'pb'},
  'bao:testingagent/targets/fx/admin': {email: 'admin@ta.test', password: 'padmin'},
  'bao:testingagent/targets/fx/brute': {email: 'brute@ta.test', password: 'pbrute'},
};
before(async () => {
  fx = await start();
  credentialResolver.resolve = async (_job, ref) => accounts[ref];
});
after(() => {
  fx.close();
  for (const id of ids) fs.rmSync(path.join(state, 'spool', id), {recursive: true, force: true});
});

const job = (kind: 'local' | 'production', safety: any = {}) => {
  const id = crypto.randomUUID();
  ids.push(id);
  return {
    id, input: {},
    project: {targets: [{kind: 'api', id: 'fx-api', environment: 'local', schemaPath: '/api/schema/', adminBasePath: '/superadmin/',
      auth: {kind: 'bearer-json', loginPath: '/api/v1/usermanagement/auth/signin/', body: {method: 'email', identifier: '{{email}}', email: '{{email}}', password: '{{password}}'}, tokenPaths: ['tokens.access', 'access'], successStatuses: [200]},
      adminPathPrefixes: ['/api/v1/administrator/'],
      idor: [{list: '/api/v1/me/notes/', detail: '/api/v1/me/notes/{id}/', writeMethod: 'PATCH'}, {list: '/api/v1/me/drafts/', detail: '/api/v1/me/drafts/{id}/', writeMethod: 'PATCH'}],
      raceProbes: [{method: 'POST', path: '/api/v1/coins/claim/', role: 'userA', parallel: 8, maxSuccesses: 1}],
      wsAuthEndpoints: [{name: 'private', path: '/ws/private/'}, {name: 'secure', path: '/ws/secure/'}]}]},
    environment: {name: 'local', kind, safety: {maxRequestsPerMinute: 6000, ...safety}, config: {origin: `http://127.0.0.1:${fx.port}`, tls: {}, accounts: {userA: 'bao:testingagent/targets/fx/user-a', userB: 'bao:testingagent/targets/fx/user-b', admin: 'bao:testingagent/targets/fx/admin', bruteforce: 'bao:testingagent/targets/fx/brute'}}},
  };
};
const failedClasses = (r: any) => r.assertions.filter((a: any) => a.status === 'failed').map((a: any) => `${a.probe.defectClass} ${a.probe.location}`).sort();

test('two synthetic peers exercise heartbeat, delivery, stale echoes and reconnection with an approved local scenario', async () => {
  const j: any = job('local', {allowMutatingHttp: true});
  j.input.scenario = 'delivery';
  const target = j.project.targets[0];
  target.auth.loginPath = '/fixture/signin/';
  target.websocketScenarios = [{
    id: 'delivery', path: '/ws/scenario/', identityClaim: 'user_id', timeoutMs: 2000,
    send: {type: 'send', recipient: 'recipient', text: 'text', trace: 'trace'},
    receive: {acknowledgement: 'ack', message: 'message', delivered: 'receipt', messageId: 'mid', status: 'status'},
    heartbeat: {request: 'ping', response: 'pong', nonce: 'nonce'},
  }];
  const before = fx.scenarioMessages();
  const result = await wsScenario(j);
  assert.equal(result.status, 'passed', result.summary);
  assert.equal(fx.scenarioMessages(), before + 1);
  assert.ok(result.details.stats.reconnectHeartbeatMs >= 0);
  assert.deepEqual(result.details.trace.filter(e => e.peer === 'sender').map(e => e.status), ['sent', 'delivered', 'sent']);
  const evidence = fs.readFileSync(result.evidence[0].path!, 'utf8');
  assert.doesNotMatch(evidence, /fixture\.[a-zA-Z0-9_-]+|Synthetic delivery check|password/);
  j.environment.kind = 'production';
  assert.equal((await wsScenario(j)).status, 'blocked');
  assert.equal(fx.scenarioMessages(), before + 1);
});

test('authz matrix flags the exposed admin route, anonymous leak and IDOR; protected routes pass', async () => {
  const r: any = await apiAuthz(job('local', {allowMutatingHttp: true}));
  const f = failedClasses(r);
  assert.ok(f.includes('authz-admin-exposed GET /api/v1/administrator/stats/'), f.join('\n'));
  assert.ok(f.includes('authn-missing GET /api/v1/leaky/'));
  assert.ok(f.includes('idor-read GET /api/v1/me/notes/{id}/'));
  assert.ok(f.includes('idor-write-suspect PATCH /api/v1/me/notes/{id}/'));
  assert.ok(!f.some((x: string) => x.includes('/api/v1/administrator/users/') || x.includes('/api/v1/public/feed/')), 'correctly protected routes must pass');
  const evidenceText = r.evidence.map((e: any) => fs.readFileSync(e.path, 'utf8')).join('\n');
  for (const pw of ['"pa"', 'padmin', 'pbrute']) assert.ok(!evidenceText.includes(pw), 'passwords never in evidence');
});

test('5xx, 429 and a failed owner baseline are inconclusive (blocked), never an authorization pass', async () => {
  const r: any = await apiAuthz(job('local', {allowMutatingHttp: true}));
  const status = (cls: string, loc: string, profile?: string) => r.assertions.filter((a: any) => a.probe.defectClass === cls && a.probe.location === loc && (!profile || a.probe.deviceProfile === profile)).map((a: any) => a.status);
  assert.deepEqual(status('authn-missing', 'GET /api/v1/flaky/'), ['blocked']);
  assert.ok(r.assertions.some((a: any) => a.status === 'failed' && a.probe.defectClass === 'http-5xx' && a.probe.location === 'GET /api/v1/flaky/'), 'the 503 itself is still reported');
  assert.deepEqual(status('authn-missing', 'GET /api/v1/administrator/limited/'), ['blocked']);
  assert.deepEqual(status('authz-admin-exposed', 'GET /api/v1/administrator/limited/'), ['blocked']);
  assert.deepEqual(status('authz-admin-denied', 'GET /api/v1/administrator/limited/'), ['blocked']);
  assert.deepEqual(status('idor-read', 'GET /api/v1/me/drafts/{id}/'), ['blocked']);
  assert.deepEqual(status('idor-write-suspect', 'PATCH /api/v1/me/drafts/{id}/'), ['blocked']);
  // Conclusive probes keep their verdicts.
  assert.deepEqual(status('idor-read', 'GET /api/v1/me/notes/{id}/'), ['failed']);
  assert.deepEqual(status('authz-admin-exposed', 'GET /api/v1/administrator/users/'), ['passed']);
});

test('a transport failure makes probes blocked instead of aborting the engine or passing', async () => {
  const j: any = job('local');
  const {TargetClient} = await import('../../packages/worker/src/shared/http-client.ts');
  const original = TargetClient.prototype.request;
  TargetClient.prototype.request = async function (this: any, method: string, p: string, opts: any = {}) {
    if (p === '/api/v1/leaky/') throw Object.assign(new TypeError('fetch failed'), {cause: {code: 'ECONNRESET'}});
    return original.call(this, method, p, opts);
  };
  try {
    const r: any = await apiAuthz(j);
    assert.deepEqual(r.assertions.filter((a: any) => a.probe.location === 'GET /api/v1/leaky/' && a.probe.defectClass === 'authn-missing').map((a: any) => a.status), ['blocked']);
  } finally {
    TargetClient.prototype.request = original;
  }
});

test('without mutation permission no write probe is sent', async () => {
  const r: any = await apiAuthz(job('local'));
  assert.ok(!failedClasses(r).some((x: string) => x.startsWith('idor-write')));
  assert.ok(!r.evidence.some((e: any) => fs.readFileSync(e.path, 'utf8').includes('"method": "PATCH"')));
});

test('race probe detects the non-atomic coin claim', async () => {
  const seeded: any = job('local', {allowMutatingHttp: true, allowRace: true});
  seeded.project.targets[0].raceProbes[0].balance = {
    path: '/fixture/coins/balance/', field: 'balance', decimalPlaces: 0, seedMinor: 0, minDeltaMinor: 1, maxDeltaMinor: 1,
  };
  const r: any = await apiRace(seeded);
  assert.ok(failedClasses(r).includes('race-double-submit POST /api/v1/coins/claim/'), JSON.stringify(r.assertions));
  assert.ok(failedClasses(r).includes('race-balance-delta POST /api/v1/coins/claim/'), JSON.stringify(r.assertions));
  assert.ok(fx.coins() > 1);
  const after = fx.coins();
  assert.equal((await apiRace(seeded)).status, 'blocked', 'a changed starting balance cannot be raced again');
  assert.equal(fx.coins(), after);
});

test('a race against an unavailable endpoint is blocked', async () => {
  const j: any = job('local', {allowMutatingHttp: true, allowRace: true});
  j.project.targets[0].raceProbes[0].path = '/api/v1/flaky/';
  const r = await apiRace(j);
  assert.equal(r.status, 'blocked');
  assert.equal(r.assertions.length, 1);
  assert.equal(r.assertions[0].status, 'blocked');
});

test('read-only schema shards exercise GET operations and treat empty shards as blocked', async () => {
  const j: any = job('local', {allowFuzz: true});
  j.input = {readOnly: true, includePathRegex: '^/api/v1/public/feed/$', maxExamples: 2};
  const result = await apiFuzz(j);
  assert.ok(result.assertions.some(a => a.status === 'passed' && a.probe.location.includes('GET /api/v1/public/feed/')), result.summary);
  assert.ok(result.assertions.every(a => a.probe.location.startsWith('GET /api/v1/public/feed/')));
  assert.ok('readOnly' in result.details && result.details.readOnly === true);
  const empty: any = job('local', {allowFuzz: true});
  empty.input = {readOnly: true, includePathRegex: '^/api/v1/coins/claim/$', maxExamples: 2};
  const before = fx.coins();
  assert.equal((await apiFuzz(empty)).status, 'blocked');
  assert.equal(fx.coins(), before);
});

test('read-only schema shards never send requests to excluded paths inside the selected prefix', async () => {
  const scoped: any = job('local', {allowFuzz: true});
  scoped.project.targets[0].fuzz = {maxExamples: 2, maxMinutes: 1, excludePathRegex: 'verify'};
  scoped.input = {readOnly: true, includePathRegex: '^/api/v1/public/'};
  const before = fx.excludedReads();
  const result = await apiFuzz(scoped);
  assert.equal(result.status, 'passed', result.summary);
  assert.ok('selectedOperations' in result.details);
  assert.equal(result.details.selectedOperations, 1);
  assert.deepEqual(result.assertions.map(a => a.probe.location), ['GET /api/v1/public/feed/']);
  assert.equal(fx.excludedReads(), before);
});

test('infra probes flag debug page, CORS, public listing, source maps and user enumeration', async () => {
  const r: any = await infraSecurity(job('local'));
  const f = failedClasses(r).join('\n');
  for (const cls of ['django-debug', 'cors-credentials', 'storage-public-listing', 'sourcemaps-exposed', 'user-enumeration', 'no-login-rate-limit', 'api-docs-exposed']) assert.match(f, new RegExp(cls), cls);
  assert.doesNotMatch(f, /silk-exposed|missing-frame-protection \/superadmin\//);
});

test('WebSocket probe flags the unauthenticated socket and passes the protected one', async () => {
  const r: any = await wsAuth(job('local'));
  const f = failedClasses(r);
  assert.ok(f.includes('ws-unauthenticated WS /ws/private/'));
  assert.ok(!f.some((x: string) => x.includes('/ws/secure/')));
});

test('without an auth recipe no account signs in and role probes are reported missing, not guessed', async () => {
  const j: any = job('local');
  delete j.project.targets[0].auth;
  const r: any = await apiAuthz(j);
  assert.ok(r.details.missingAccounts.every((m: string) => /no auth recipe/.test(m)), JSON.stringify(r.details.missingAccounts));
  assert.deepEqual(r.details.roles, []);
});
