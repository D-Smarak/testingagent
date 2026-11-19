import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {setup, localEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;
const REF = 'bao:testingagent/targets/it/roundtrip';
before(async () => {
  h = await setup();
  w = await h.worker(['web']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-creds', environments: [{...localEnv, accounts: {userA: REF}}]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
});
after(() => h.teardown());

async function runningJob() {
  const created = await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local'});
  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(lease.body.job.id, created.body.id);
  return {id: created.body.id as string, fence: lease.body.job.fence as string};
}

test('secret writes are confined to testingagent/targets/ and never echo values', async () => {
  assert.equal((await h.admin('PUT', '/api/v1/secrets/providers/openrouter', {apiKey: 'x'})).status, 400);
  assert.equal((await h.admin('PUT', '/api/v1/secrets/testingagent/bootstrap', {value: 'x'})).status, 400);
  assert.equal((await h.admin('PUT', '/api/v1/secrets/testingagent/targets/it/../../x', {v: 'x'})).status, 400);
  const value = 'it-' + crypto.randomUUID();
  const put = await h.admin('PUT', '/api/v1/secrets/testingagent/targets/it/roundtrip', {email: 'it@testingagent.invalid', password: value});
  assert.equal(put.status, 200);
  assert.ok(!JSON.stringify(put.body).includes(value));
  const check = await h.admin('GET', '/api/v1/secrets/testingagent/targets/it/roundtrip');
  assert.equal(check.body.exists, true);
  assert.ok(!JSON.stringify(check.body).includes(value));
});

test('credential broker: only the fenced worker, only declared refs, audited', async () => {
  const job = await runningJob();
  const call = (ref: string, fence = job.fence) => w.call('POST', `/api/v1/jobs/${job.id}/credentials`, {ref}, {'x-job-fence': fence});
  const ok = await call(REF);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.value.email, 'it@testingagent.invalid');
  assert.equal((await call('bao:testingagent/targets/it/other')).status, 403, 'undeclared ref');
  assert.equal((await call('bao:providers/openrouter')).status, 400, 'outside targets');
  assert.equal((await call(REF, crypto.randomUUID())).status, 403, 'stale fence');
  assert.equal((await h.admin('POST', `/api/v1/jobs/${job.id}/credentials`, {ref: REF})).status, 403, 'admins do not use the job broker');
  const events = (await h.db.query("SELECT action, data FROM audit_events WHERE action LIKE 'credential.%' ORDER BY id")).rows;
  assert.ok(events.some(e => e.action === 'credential.resolved' && e.data.ref === REF));
  assert.ok(events.some(e => e.action === 'credential.denied'));
  assert.ok(!JSON.stringify(events).includes('password'), 'audit never contains values');
});

test('dismissal needs a reason and suppresses recurrences while counting them', async () => {
  const probe = {surface: 'web', location: '/fp', deviceProfile: 'web-desktop', defectClass: 'console-error'};
  const report = async (status: 'failed' | 'passed') => {
    const job = await runningJob();
    await w.call('POST', '/api/v1/worker/result', {jobId: job.id, fence: job.fence, result: {status, summary: 'it', evidence: [], assertions: [{probe, status, signature: 'noise'}]}});
  };
  await report('failed');
  const incident = (await h.db.query("SELECT id FROM incidents WHERE location='/fp'")).rows[0];
  assert.equal((await h.admin('POST', `/api/v1/incidents/${incident.id}/dismiss`, {reason: 'short'})).status, 400);
  assert.equal((await h.admin('POST', `/api/v1/incidents/${incident.id}/dismiss`, {reason: 'Known third-party console noise, accepted'})).status, 200);
  await report('failed');
  const row = (await h.db.query('SELECT status, occurrence_count FROM incidents WHERE id=$1', [incident.id])).rows[0];
  assert.equal(row.status, 'dismissed');
  assert.equal(row.occurrence_count, 2);
});
