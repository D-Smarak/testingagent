import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {digest} from '../../apps/coordinator/src/config.ts';
import {laneOf} from '../../packages/contracts/src/index.ts';
import {setup} from './harness.ts';

/** C1 against real Postgres: migration 0013, hashed storage, expiry/revocation SQL, observe-only admission and lease re-check. */
let h: Awaited<ReturnType<typeof setup>>;
let projectId: string;
const permissiveLocal = {name: 'local', kind: 'local', origin: 'https://localhost:8443', tls: {allowSelfSigned: true}, safety: {allowMutatingHttp: true}};
before(async () => {
  h = await setup();
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-developer', environments: [permissiveLocal]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
});
after(() => h.teardown());

test('developer token lifecycle: created once and hashed, observe-only jobs, expiry and revocation', async () => {
  const created = await h.admin('POST', '/api/v1/developer-tokens', {name: 'it-dev'});
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const token = created.body.token;
  const row = (await h.db.query('SELECT token_hash FROM developer_tokens WHERE id=$1', [created.body.id])).rows[0];
  assert.equal(row.token_hash, digest(token));
  const dev = (m: string, u: string, b?: unknown) => h.call(token, m, u, b);

  assert.equal((await dev('GET', '/api/v1/projects/it-developer/open-bugs')).status, 200);
  assert.equal((await dev('GET', '/api/v1/projects')).status, 403);
  const observe = await dev('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local', input: {routes: ['/']}});
  assert.equal(observe.status, 200, JSON.stringify(observe.body));
  const snap = (await h.db.query('SELECT policy_snapshot FROM jobs WHERE id=$1', [observe.body.id])).rows[0].policy_snapshot;
  assert.equal(snap.actor, 'developer:it-dev');
  assert.equal(snap.observeOnly, true);
  const before = Number((await h.db.query('SELECT count(*) FROM jobs')).rows[0].count);
  const mutating = await dev('POST', '/api/v1/jobs', {projectId, engine: 'api-authz', environment: 'local', input: {}});
  assert.equal(mutating.status, 403);
  assert.equal(mutating.body.code, 'developer-observe-only');
  assert.equal(Number((await h.db.query('SELECT count(*) FROM jobs')).rows[0].count), before);

  await h.db.query("UPDATE developer_tokens SET expires_at=now()-interval '1 minute' WHERE id=$1", [created.body.id]);
  assert.equal((await dev('GET', '/api/v1/projects/it-developer/open-bugs')).status, 401);
  await h.db.query('UPDATE developer_tokens SET expires_at=NULL WHERE id=$1', [created.body.id]);
  assert.equal((await h.admin('POST', `/api/v1/developer-tokens/${created.body.id}/revoke`, {})).status, 200);
  assert.equal((await dev('GET', '/api/v1/projects/it-developer/open-bugs')).status, 401);
  const list = await h.admin('GET', '/api/v1/developer-tokens');
  assert.equal(list.body.find((t: any) => t.id === created.body.id).status, 'revoked');
  assert.ok(!JSON.stringify(list.body).includes(token));
});

test('lease-time re-check: a developer job tampered to a mutating engine is blocked at lease', async () => {
  const w = await h.worker(['api-authz']);
  const created = await h.admin('POST', '/api/v1/developer-tokens', {name: 'it-dev-lease'});
  const observe = await h.call(created.body.token, 'POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local', input: {routes: ['/']}});
  assert.equal(observe.status, 200);
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE status='queued' AND id<>$1", [observe.body.id]);
  await h.db.query("UPDATE jobs SET engine='api-authz', lane=$2 WHERE id=$1", [observe.body.id, laneOf('api-authz')]);
  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(lease.body.job, null);
  assert.equal((await h.db.query('SELECT status FROM jobs WHERE id=$1', [observe.body.id])).rows[0].status, 'blocked');
});
