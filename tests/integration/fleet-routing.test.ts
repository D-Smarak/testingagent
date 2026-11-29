import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup, localEnv} from './harness.ts';

/**
 * C2 fleet lease routing against a real Postgres: the scan + claim SQL in `tryLease`, device ownership from the
 * `devices` table, the environment `hostSite`, and the `routing` explanation on GET /api/v1/jobs/:id.
 */
let h: Awaited<ReturnType<typeof setup>>;
let a: Awaited<ReturnType<typeof h.worker>>;
let b: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;
const pkg = 'com.nepolive.nepo_live.dev';
const qaEnv = {name: 'qa', kind: 'local', origin: 'https://localhost:9443', tls: {allowSelfSigned: true}, hostSite: 'contabo', logs: {kind: 'container', containers: ['api']}};

const capabilities = (id: string, caps: object) =>
  h.db.query('UPDATE workers SET capabilities=$2,last_seen=now() WHERE id=$1', [id, {engines: ['web', 'maestro'], ...caps}]);
const status = async (id: string) => (await h.db.query('SELECT status FROM jobs WHERE id=$1', [id])).rows[0].status;
const clearQueue = () => h.db.query("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");

before(async () => {
  h = await setup();
  a = await h.worker(['web', 'maestro']);
  b = await h.worker(['web', 'maestro']);
  await capabilities(a.id, {site: 'contabo', platform: 'linux'});
  await capabilities(b.id, {site: 'mac-lab', platform: 'darwin', devicePlatforms: ['android']});
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-fleet-routing', environments: [localEnv, qaEnv]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
  await h.db.query("INSERT INTO devices(id,worker_id,info,platform) VALUES('phone-b',$1,'{\"status\":\"connected\"}','android')", [b.id]);
  assert.equal((await h.admin('POST', '/api/v1/devices/phone-b/grants', {packageName: pkg})).status, 200);
});
after(() => h.teardown());

test('an Android job never leases to a worker without that device; the owner leases it', async () => {
  await clearQueue();
  const created = await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'maestro', environment: 'local', deviceId: 'phone-b', packageName: pkg});
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await h.db.query('UPDATE devices SET last_seen=now()');
  assert.equal((await a.call('POST', '/api/v1/worker/lease', {})).body.job, null);
  assert.equal(await status(created.body.id), 'queued');
  const shown = await h.admin('GET', `/api/v1/jobs/${created.body.id}`);
  assert.deepEqual(shown.body.routing.eligibleWorkers, [b.id]);
  const leased = (await b.call('POST', '/api/v1/worker/lease', {})).body.job;
  assert.equal(leased?.id, created.body.id);
  assert.equal(Object.keys(leased).some((k: string) => k.startsWith('routing_')), false);
});

test('a container-log job waits for the environment host site without starving the job behind it', async () => {
  await clearQueue();
  await capabilities(a.id, {site: 'fedora-lab', platform: 'linux'});
  const pinned = await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'qa'});
  const free = await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local'});
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.equal((await b.call('POST', '/api/v1/worker/lease', {})).body.job?.id, free.body.id, 'mac-lab skips the pinned job');
  assert.equal((await a.call('POST', '/api/v1/worker/lease', {})).body.job, null, 'fedora-lab is not the host site');
  assert.equal(await status(pinned.body.id), 'queued');
  const shown = await h.admin('GET', `/api/v1/jobs/${pinned.body.id}`);
  assert.match(shown.body.routing.waitingFor, /site contabo/);
  await capabilities(a.id, {site: 'contabo', platform: 'linux'});
  assert.equal((await a.call('POST', '/api/v1/worker/lease', {})).body.job?.id, pinned.body.id);
});

test('a standalone worker (engines only, no site) leases every job in creation order as before', async () => {
  await clearQueue();
  const solo = await h.worker(['web']);
  const jobs = [await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local'}),
    await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local'})];
  for (const j of jobs) assert.equal((await solo.call('POST', '/api/v1/worker/lease', {})).body.job?.id, j.body.id);
});

test('lane guard: a light-lane worker holds at most its reported lightJobs, real SQL (advisory lock + running count)', async () => {
  await clearQueue();
  const w = await h.worker(['web']);
  await h.db.query('UPDATE workers SET capabilities=$2,last_seen=now() WHERE id=$1', [w.id, {engines: ['web'], lightJobs: 2}]);
  for (let i = 0; i < 3; i++) assert.equal((await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local'})).status, 200);
  // Concurrent requests: the per-worker lane lock serializes them, so exactly two leases succeed.
  const leased = (await Promise.all([0, 1, 2].map(() => w.call('POST', '/api/v1/worker/lease', {lane: 'light'})))).map(r => r.body.job?.id).filter(Boolean);
  assert.equal(leased.length, 2);
  assert.equal((await w.call('POST', '/api/v1/worker/lease', {lane: 'light'})).body.job, null);
  // An expired lease no longer counts.
  await h.db.query("UPDATE jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [leased[0]]);
  assert.ok((await w.call('POST', '/api/v1/worker/lease', {lane: 'light'})).body.job?.id);
});
