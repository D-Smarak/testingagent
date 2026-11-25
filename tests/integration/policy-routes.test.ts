import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {runtime} from '../../apps/coordinator/src/config.ts';
import {setup, localEnv, productionEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let v2: string;
before(async () => {
  h = await setup();
  w = await h.worker(['web', 'maestro', 'api-fuzz', 'install']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-policy', environments: [localEnv, productionEnv]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  v2 = p.body.id;
  await h.db.query("INSERT INTO devices(id,worker_id,info) VALUES('phone-1',$1,'{\"status\":\"connected\"}')", [w.id]);
});
after(() => h.teardown());

const job = (body: any) => h.admin('POST', '/api/v1/jobs', {projectId: v2, ...body});
const audits = async (action: string) => Number((await h.db.query('SELECT count(*) FROM audit_events WHERE action=$1', [action])).rows[0].count);

test('unauthorized Android packages are rejected at registration (Phase 1 error prefix kept)', async () => {
  for (const pkg of ['com.android.settings', 'com.nepolive.nepo_live', 'com.nepolive.nepo_live.dev.evil']) {
    const r = await h.admin('POST', '/api/v1/projects', {name: 'deny-' + pkg, packageName: pkg});
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Only the authorized pilot/);
  }
  assert.equal((await h.admin('POST', '/api/v1/projects', {name: 'ok-dev', packageName: 'com.nepolive.nepo_live.dev'})).status, 200);
});

test('per-device grants are fail-closed and limited to the allowlist (API and DB CHECK)', async () => {
  assert.equal((await h.admin('POST', '/api/v1/devices/phone-1/grants', {packageName: 'com.nepolive.nepo_live'})).status, 400);
  assert.equal((await h.admin('POST', '/api/v1/devices/unknown/grants', {packageName: 'com.nepolive.nepo_live.dev'})).status, 404);
  const noGrant = await job({engine: 'maestro', environment: 'local', deviceId: 'phone-1', packageName: 'com.nepolive.nepo_live.dev'});
  assert.equal(noGrant.status, 403);
  assert.equal(noGrant.body.code, 'device-grant-missing');
  assert.equal((await job({engine: 'maestro', environment: 'local', packageName: 'com.nepolive.nepo_live.dev'})).status, 400, 'device engines need an explicit device');
  assert.equal((await h.admin('POST', '/api/v1/devices/phone-1/grants', {packageName: 'com.nepolive.nepo_live.dev'})).status, 200);
  assert.equal((await job({engine: 'maestro', environment: 'local', deviceId: 'phone-1', packageName: 'com.nepolive.nepo_live.dev'})).status, 200);
  assert.equal((await job({engine: 'maestro', environment: 'local', deviceId: 'phone-1', packageName: 'com.nepolive.nepo_live.stg'})).status, 403);
  const reported = await w.call('POST', '/api/v1/worker/heartbeat', {capabilities: {engines: ['maestro']}, devices: [
    {id: 'phone-1', platform: 'android', kind: 'physical', info: {status: 'connected'}},
    {id: 'ios:simulator:fixture', platform: 'ios', kind: 'simulator', info: {status: 'connected'}},
  ]});
  assert.equal(reported.status, 200);
  assert.equal((await h.admin('POST', '/api/v1/devices/ios:simulator:fixture/grants', {packageName: 'com.nepolive.nepo_live.dev'})).status, 403);
  assert.equal((await job({engine: 'maestro', environment: 'local', deviceId: 'ios:simulator:fixture',
    packageName: 'com.nepolive.nepo_live.dev'})).status, 403);
  await assert.rejects(() => h.db.query("INSERT INTO device_package_grants(device_id,package_name,granted_by) VALUES('phone-1','com.android.settings','sql')"), /check constraint/);
  assert.ok((await audits('policy.denied')) >= 2);
});

test('lease-time re-check blocks a job whose grant was revoked after creation', async () => {
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE status='queued'");
  const created = await job({engine: 'maestro', environment: 'local', deviceId: 'phone-1', packageName: 'com.nepolive.nepo_live.dev'});
  assert.equal(created.status, 200);
  await h.admin('DELETE', '/api/v1/devices/phone-1/grants/com.nepolive.nepo_live.dev');
  await h.db.query('UPDATE devices SET last_seen=now()');
  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(lease.body.job, null);
  const row = (await h.db.query('SELECT status,result FROM jobs WHERE id=$1', [created.body.id])).rows[0];
  assert.equal(row.status, 'blocked');
  assert.equal(row.result.details.policyBlocked, true);
});

test('production: execution disabled in Phase A; with the switch on, the ceiling still blocks destructive/mutating work', async () => {
  const disabled = await job({engine: 'web', environment: 'production'});
  assert.equal(disabled.status, 403);
  assert.equal(disabled.body.code, 'production-execution-disabled');
  await h.db.query("UPDATE settings SET value='{\"productionEnabled\":true}' WHERE key='execution'"); // test database only
  try {
    assert.equal((await job({engine: 'api-fuzz', environment: 'production'})).body.code, 'destructive-engine-blocked');
    assert.equal((await job({engine: 'web', environment: 'production', input: {mutatingHttp: true}})).body.code, 'mutating-http-blocked');
    assert.equal((await job({engine: 'maestro', environment: 'production', deviceId: 'phone-1', input: {clearState: true}})).body.code, 'clear-state-blocked');
    assert.equal((await job({engine: 'web', environment: 'production'})).status, 200);
  } finally {
    await h.db.query("UPDATE settings SET value='{\"productionEnabled\":false}' WHERE key='execution'");
  }
  assert.equal((await job({engine: 'api-fuzz', environment: 'local'})).body.code, 'destructive-engine-blocked', 'local default policy also forbids fuzzing');
});

test('registration rejects unsafe environments and repair policies', async () => {
  const bad = (env: any, extra: any = {}) => h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-bad-' + Math.random(), environments: [env], ...extra});
  assert.equal((await bad({...localEnv, origin: 'https://dev.nepolive.com'})).status, 400);
  assert.equal((await bad({...productionEnv, safety: {...productionEnv.safety, allowFuzz: true}})).status, 400);
  assert.equal((await bad(productionEnv, {repairPolicy: 'integrate'})).status, 400);
});

test('idempotency keys deduplicate job creation', async () => {
  const a = await job({engine: 'web', environment: 'local', idempotencyKey: 'slot-1'});
  const b = await job({engine: 'web', environment: 'local', idempotencyKey: 'slot-1'});
  assert.equal(a.body.id, b.body.id);
  assert.equal(b.body.deduplicated, true);
});

test('cookie sessions enforce the allowed origin list', async () => {
  const post = (origin: string) =>
    h.app.inject({method: 'POST', url: '/api/v1/pairing', headers: {cookie: 'ta_session=' + runtime.adminToken, origin}, payload: {}});
  assert.equal((await post('https://evil.example')).statusCode, 403);
  assert.equal((await post('http://127.0.0.1:18401')).statusCode, 200);
});
