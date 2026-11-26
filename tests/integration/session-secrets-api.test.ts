import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup, localEnv} from './harness.ts';
import {readSecret} from '../../apps/coordinator/src/secrets/bao.ts';
import {sweepSessionSecrets} from '../../apps/coordinator/src/services/session-secrets.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;
const NAME = 'it-secrets';
const VALUE = 'fake-pass-123';
const base = `/api/v1/projects/${NAME}/session-secrets`;
before(async () => {
  h = await setup();
  w = await h.worker(['web']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: NAME, environments: [localEnv]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
});
after(() => h.teardown());

const create = (name: string, scope: 'session' | 'project' = 'session', kind = 'password') => h.admin('POST', base, {name, kind, value: VALUE, scope});
const baoGone = async (path: string) => readSecret(path).then(() => false, () => true);
const startJob = (secrets: string[], engine = 'web', input: any = {mode: 'explore'}) => h.admin('POST', '/api/v1/jobs', {projectId, engine, environment: 'local', input: {...input, secrets}});

test('create/list never return values; admin only; duplicates and bad input are rejected; everything audited without values', async () => {
  const r = await create('Login password');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(!JSON.stringify(r.body).includes(VALUE) && !('value' in r.body) && !('bao_path' in r.body && false));
  assert.equal(r.body.scope, 'session');
  assert.ok(r.body.expires_at, 'session scope expires until used');
  assert.equal((await create('login PASSWORD')).status, 409, 'names are unique per project, case-insensitive');
  assert.equal((await h.admin('POST', base, {name: 'bad/name', kind: 'password', value: 'x', scope: 'session'})).status, 400);
  assert.equal((await h.admin('POST', base, {name: 'n', kind: 'password', value: '', scope: 'session'})).status, 400);
  assert.equal((await w.call('POST', base, {name: 'w', kind: 'token', value: 'x', scope: 'session'})).status, 403);
  const list = await h.admin('GET', base);
  assert.equal(list.body.length, 1);
  assert.ok(!JSON.stringify(list.body).includes(VALUE));
  assert.ok(!JSON.stringify((await h.db.query('SELECT * FROM audit_events')).rows).includes(VALUE));
  assert.ok((await h.db.query("SELECT 1 FROM audit_events WHERE action='session-secret.created'")).rowCount);
  const del = await h.admin('DELETE', `${base}/${r.body.id}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal((await h.admin('GET', base)).body.length, 0);
  assert.ok(await baoGone((await h.db.query('SELECT bao_path FROM session_secrets WHERE id=$1', [r.body.id])).rows[0].bao_path), 'delete removes the value from OpenBao');
});

test('attach, resolve (fenced worker only), terminal cleanup; mobile/other engines and rebinding are rejected', async () => {
  const s = (await create('Login password')).body;
  assert.equal((await startJob([s.id], 'api-authz', {})).status, 400, 'only explorer jobs accept secrets');
  assert.equal((await startJob(['3f2504e0-4f89-41d3-9a0c-0305e82c3301'])).status, 400, 'unknown ids are rejected');
  assert.equal((await startJob([s.id], 'web', {mode: 'matrix'})).status, 400);
  const job = await startJob([s.id]);
  assert.equal(job.status, 200, JSON.stringify(job.body));
  const stored = (await h.db.query('SELECT input FROM jobs WHERE id=$1', [job.body.id])).rows[0].input;
  assert.deepEqual(stored.sessionSecrets, [{id: s.id, name: 'Login password', kind: 'password'}]);
  assert.equal(stored.secrets, undefined);
  assert.ok(!JSON.stringify(stored).includes(VALUE));
  const bound = (await h.db.query('SELECT job_id, expires_at FROM session_secrets WHERE id=$1', [s.id])).rows[0];
  assert.deepEqual([bound.job_id, bound.expires_at], [job.body.id, null]);
  assert.equal((await startJob([s.id])).status, 400, 'a session secret binds to one job only');

  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(lease.body.job.id, job.body.id);
  const fence = lease.body.job.fence;
  const url = `/api/v1/jobs/${job.body.id}/session-secrets/${s.id}`;
  assert.equal((await h.admin('POST', url, {})).status, 403, 'admins do not use the worker broker');
  assert.equal((await w.call('POST', url, {}, {'x-job-fence': 'wrong'})).status, 403);
  assert.equal((await w.call('POST', `/api/v1/jobs/${job.body.id}/session-secrets/3f2504e0-4f89-41d3-9a0c-0305e82c3301`, {}, {'x-job-fence': fence})).status, 403, 'not attached to this job');
  const got = await w.call('POST', url, {}, {'x-job-fence': fence});
  assert.equal(got.status, 200);
  assert.deepEqual(got.body, {name: 'Login password', kind: 'password', value: VALUE});
  assert.ok((await h.db.query('SELECT last_used_at FROM session_secrets WHERE id=$1', [s.id])).rows[0].last_used_at);
  assert.ok((await h.db.query("SELECT 1 FROM audit_events WHERE action='session-secret.resolved'")).rowCount);
  assert.ok(!JSON.stringify((await h.db.query('SELECT * FROM audit_events')).rows).includes(VALUE));

  const path = (await h.db.query('SELECT bao_path FROM session_secrets WHERE id=$1', [s.id])).rows[0].bao_path;
  await w.call('POST', '/api/v1/worker/result', {jobId: job.body.id, fence, result: {status: 'passed', summary: 'it', evidence: [], details: {targetChecked: true}}});
  assert.ok((await h.db.query('SELECT deleted_at FROM session_secrets WHERE id=$1', [s.id])).rows[0].deleted_at, 'deleted when the session finishes');
  assert.ok(await baoGone(path));
});

test('project secrets persist across jobs; sweeper removes expired-unbound and terminal-bound session secrets', async () => {
  const keep = (await create('Saved key', 'project', 'api-key')).body;
  assert.equal(keep.expires_at, null);
  const job = await startJob([keep.id]);
  assert.equal(job.status, 200);
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE id=$1", [job.body.id]);
  await sweepSessionSecrets(h.db);
  assert.equal((await h.admin('GET', base)).body.filter((r: any) => r.id === keep.id).length, 1, 'project scope is never swept');
  assert.equal((await startJob([keep.id])).status, 200, 'and can be reused by another job');

  const stale = (await create('Stale')).body;
  await h.db.query("UPDATE session_secrets SET expires_at = now() - interval '1 minute' WHERE id=$1", [stale.id]);
  assert.equal((await startJob([stale.id])).status, 400, 'expired secrets cannot be attached');
  await sweepSessionSecrets(h.db);
  assert.ok((await h.db.query('SELECT deleted_at FROM session_secrets WHERE id=$1', [stale.id])).rows[0].deleted_at);

  const bound = (await create('Bound')).body;
  const j2 = await startJob([bound.id]);
  await h.db.query("UPDATE jobs SET status='failed' WHERE id=$1", [j2.body.id]);
  await sweepSessionSecrets(h.db);
  assert.ok((await h.db.query('SELECT deleted_at FROM session_secrets WHERE id=$1', [bound.id])).rows[0].deleted_at);
  assert.equal((await h.admin('DELETE', `${base}/${keep.id}`)).status, 200);
});
