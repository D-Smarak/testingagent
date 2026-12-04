import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {ENGINE_POLICY, LANE_MATRIX, decide, safetyPolicySchema} from '../../packages/contracts/src/index.ts';
import {ENGINES} from '../../packages/worker/src/engines/index.ts';
import {apiOracles} from '../../packages/worker/src/engines/api/oracles.ts';
import {guardRequest, DENY_LIST} from '../../packages/worker/src/engines/api/oracles/guard.ts';
import {Http, MAX_CONCURRENCY, accountsFromCredentials} from '../../packages/worker/src/engines/api/oracles/client.ts';
import {credentialResolver} from '../../packages/worker/src/shared/credentials.ts';

const refused = (m: string, p: string) => { const v = guardRequest(m, p); return v.ok ? null : v.code; };

test('guard: the deny-list words are refused for every method', () => {
  for (const w of ['delete-all', 'delete_all', 'purge', 'wipe', 'truncate', 'flush', 'reset', 'clear'])
    for (const m of ['GET', 'POST', 'DELETE']) assert.equal(refused(m, `/api/v1/x/${w}/`), 'deny-list', `${m} ${w}`);
  assert.ok(DENY_LIST.test('/Chat/Clear-History/'));
});

test('guard: endpoints that delete or bulk-modify objects of other owners are never called', () => {
  for (const p of ['/api/v1/ecommerce/vendors/inventory/bulk-update/', '/api/v1/notifications/mark-all-read/', '/api/v1/x/batch/', '/api/v1/x/delete-multiple/',
    '/api/v1/x/cleanup/', '/api/v1/x/prune/', '/api/v1/chat/all/', '/api/v1/x/expire-old/', '/api/v1/x/empty/'])
    for (const m of ['GET', 'POST', 'PATCH', 'DELETE']) assert.equal(refused(m, p), 'bulk-endpoint', `${m} ${p}`);
  assert.equal(refused('POST', '/api/v1/x/%62ulk-update/'), 'bulk-endpoint', 'percent-encoding does not hide it');
  assert.equal(refused('POST', 'https://dev.nepolive.com/api/v1/x/bulk/?a=1'), 'bulk-endpoint');
});

test('guard: PUT/PATCH/DELETE must address one object; admin mutations only with a sentinel id', () => {
  assert.equal(refused('DELETE', '/api/v1/ecommerce/orders/address/'), 'collection-modify');
  assert.equal(refused('PATCH', '/api/v1/gaming/games/'), 'collection-modify');
  assert.equal(refused('DELETE', '/api/v1/ecommerce/orders/address/42/'), null);
  assert.equal(refused('PUT', '/api/v1/x/00000000-0000-0000-0000-000000000000/'), null);
  assert.equal(refused('POST', '/api/v1/administrator/users/deactivate-inactive/'), 'admin-without-sentinel');
  assert.equal(refused('POST', '/api/v1/administrator/users/999999999/ban/'), null);
  assert.equal(refused('GET', '/api/v1/administrator/users/'), null, 'reads stay allowed');
  assert.equal(refused('POST', '/api/v1/usermanagement/auth/signin/'), null);
  assert.equal(refused('DELETE', '/chat/api/messages/17/delete/'), null);
});

async function server(handler: http.RequestListener) {
  const s = http.createServer(handler);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return {s, base: `http://127.0.0.1:${(s.address() as any).port}`};
}

test('Http: a guarded call is never sent; concurrency never exceeds 5', async () => {
  let inFlight = 0, peak = 0, hits = 0;
  const {s, base} = await server((req, res) => {
    hits++; inFlight++; peak = Math.max(peak, inFlight);
    setTimeout(() => { inFlight--; res.end('{}'); }, 25);
  });
  try {
    const c = new Http(base, [], 100000);
    const r = await c.call('POST', '/api/v1/x/bulk-delete/', {body: {}});
    assert.equal(r.status, 0);
    assert.equal(hits, 0);
    assert.match(c.refused[0], /bulk-endpoint|deny-list/);
    await Promise.all(Array.from({length: 20}, () => c.call('GET', '/ok')));
    assert.equal(hits, 20);
    assert.ok(peak <= MAX_CONCURRENCY && peak > 1, `peak ${peak}`);
  } finally { s.close(); }
});

test('Http: a requested rate above 100/min is clamped', () => {
  const c: any = new Http('http://127.0.0.1:1', [], 5000);
  let waits = 0;
  for (let i = 0; i < 101; i++) waits += c.limiter.delayFor(1000) > 0 ? 1 : 0;
  assert.equal(waits, 1, 'the 101st call inside a minute must wait');
});

test('accountsFromCredentials maps the six roles and refuses a missing one', () => {
  const cred = (n: string) => ({email: `${n}@x.test`, password: 'p-' + n, id: '7'});
  const found = Object.fromEntries(['user1', 'user2', 'host1', 'host2', 'seller1', 'seller2'].map(n => [n, cred(n)]));
  const a = accountsFromCredentials(found);
  assert.deepEqual(a.map(x => x.role), ['user', 'user', 'host', 'host', 'seller', 'seller']);
  assert.equal(a[5].username, 'ta_w11_seller2');
  delete (found as any).host2;
  assert.throws(() => accountsFromCredentials(found), /host2/);
});

test('api-oracles is registered as a mutating engine, allowed on staging with test accounts only, never in production', () => {
  assert.equal((ENGINE_POLICY as any)['api-oracles'], 'mutating');
  assert.equal(ENGINES.get('api-oracles')?.manifest.policyClass, 'mutating');
  assert.ok((LANE_MATRIX.staging.mutating as readonly string[]).includes('api-oracles'));
  const permissive = safetyPolicySchema.parse({allowMutatingHttp: true});
  const off = {productionEnabled: false} as any;
  assert.equal(decide('staging', permissive, {engine: 'api-oracles', testAccountsOnly: true, mutatingHttp: true} as any, off).allowed, true);
  assert.equal(decide('staging', permissive, {engine: 'api-oracles'} as any, off).allowed, false);
  assert.equal(decide('production', permissive, {engine: 'api-oracles', testAccountsOnly: true} as any, {productionEnabled: true}).allowed, false);
});

test('wallet overspend probe: seller2 is restored through the hook, or the deficit is reported when no path exists', async () => {
  const {restoreRupins} = await import('../../packages/worker/src/engines/api/oracles/wallet.ts');
  let rupins = 1000;
  const fakeHttp: any = {call: async () => ({status: 200, json: {data: {diamonds: 5, rupins}}})};
  const seller: any = {access: 't', account: {username: 'ta_w11_seller2'}};
  const mk = (restore?: any): any => ({http: fakeHttp, notes: [] as string[], log: () => {}, opts: {overspend: true, restoreRupins: restore}});
  rupins = 400;
  const ok = mk(async (_u: string, d: number) => { rupins += d; });
  await restoreRupins(ok, seller, 1000);
  assert.equal(rupins, 1000);
  assert.deepEqual(ok.notes, []);
  rupins = 400;
  const none = mk();
  await restoreRupins(none, seller, 1000);
  assert.match(none.notes[0], /600 Rupins short/);
  rupins = 1000;
  const fine = mk();
  await restoreRupins(fine, seller, 1000);
  assert.deepEqual(fine.notes, []);
});

const env = (over: any = {}) => ({kind: 'staging', safety: {allowMutatingHttp: true}, ...over.top, config: {origin: 'http://127.0.0.1:1', accounts: Object.fromEntries(['user1', 'user2', 'host1', 'host2', 'seller1', 'seller2'].map(r => [r, `bao:testingagent/targets/nepolive/staging/canary-${r}`])), ...over.config}});

test('api-oracles engine: refuses production, missing mutating flag, non-test refs; blocks on missing or unresolvable accounts', async () => {
  const job = (e: any) => ({id: 'j1', environment: e, input: {}, project: {targets: []}});
  await assert.rejects(apiOracles(job(env({top: {kind: 'production'}}))), /never runs against production/);
  await assert.rejects(apiOracles(job(env({top: {safety: {}}}))), /allowMutatingHttp/);
  const bad = env(); bad.config.accounts.user1 = 'bao:testingagent/targets/nepolive/staging/userA';
  await assert.rejects(apiOracles(job(bad)), /test accounts only/);
  const none = env(); delete (none.config.accounts as any).seller2;
  assert.equal((await apiOracles(job(none))).status, 'blocked');
  const original = credentialResolver.resolve;
  credentialResolver.resolve = async () => { throw Error('no'); };
  try { assert.match((await apiOracles(job(env()))).summary, /Could not resolve accounts/); } finally { credentialResolver.resolve = original; }
});
