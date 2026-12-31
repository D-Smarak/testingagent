import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup, localEnv, stagingEnv} from './harness.ts';
import {gateway, modelRequest} from '../../apps/coordinator/src/models.ts';

// Fleet task C3 against a real Postgres: lanes (CONTRACTS.md §3/§4) and data classes (§6) at creation, lease and gateway.
let h: Awaited<ReturnType<typeof setup>>;
let projectId: string;
const original = {...gateway};
const qaEnv = {name: 'qa-clone', kind: 'qa', origin: 'https://localhost:9443', tls: {allowSelfSigned: true, pinnedSha256: 'a'.repeat(64)}};
const free = {prompt: '0', completion: '0', request: '0', image: '0'};
const roles = {triage: 'acme/primary:free', coding: 'acme/primary:free', vision: 'acme/primary:free', verification: 'acme/primary:free', escalation: 'acme/primary:free'};

before(async () => {
  h = await setup();
  gateway.catalog = async () => ({data: [{id: 'acme/primary:free', pricing: free, supported_parameters: ['tools', 'tool_choice'], architecture: {input_modalities: ['text']}}]});
  gateway.send = async () => { throw Error('no provider call is expected in this suite'); };
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-c3', environments: [localEnv, qaEnv, stagingEnv]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
  await h.db.query("UPDATE settings SET value=$1 WHERE key='models'", [roles]);
});
after(async () => {
  Object.assign(gateway, original);
  await h.teardown();
});

const create = (engine: string, environment: string, input: any = {}) => h.admin('POST', '/api/v1/jobs', {projectId, engine, environment, input});
const row = async (id: string) => (await h.db.query('SELECT data_class, policy_snapshot, status FROM jobs WHERE id=$1', [id])).rows[0];

test('migration 0016: kind qa is stored, and the environments CHECK still refuses unknown kinds', async () => {
  const kinds = (await h.db.query('SELECT name, kind FROM environments WHERE project_id=$1 ORDER BY name', [projectId])).rows;
  assert.deepEqual(kinds.map(k => k.kind).sort(), ['local', 'qa', 'staging']);
  await assert.rejects(() => h.db.query("UPDATE environments SET kind='lab' WHERE project_id=$1 AND name='qa-clone'", [projectId]), /environments_kind_check/);
  const created = await create('web', 'local');
  await assert.rejects(() => h.db.query('UPDATE jobs SET data_class=2 WHERE id=$1', [created.body.id]), /jobs_data_class_check/);
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE id=$1", [created.body.id]);
});

test('a qa environment must use a loopback origin', async () => {
  const r = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-c3-bad', environments: [{...qaEnv, origin: 'https://qa.example.test'}]});
  assert.equal(r.status, 400);
});

test('job creation refuses every staging cell the matrix refuses, with an audited lane code', async () => {
  const refused = async (engine: string, code: string) => {
    const r = await create(engine, 'staging');
    assert.equal(r.status, 403, `${engine}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, code, engine);
  };
  for (const engine of ['api-fuzz', 'api-race', 'load', 'fault-injection', 'repair', 'command', 'ux-review', 'prompt-tune']) await refused(engine, 'lane-engine-blocked');
  // D-36: these may run on staging, but only with test accounts, which this environment does not have.
  for (const engine of ['api-authz', 'api-coverage', 'session-web', 'repro-gate']) await refused(engine, 'staging-test-accounts-required');
  for (const engine of ['repair', 'command']) assert.equal((await create(engine, 'qa-clone')).body.code, 'lane-engine-blocked', engine);
  const audited = (await h.db.query("SELECT data FROM audit_events WHERE action='policy.denied' AND data->>'code' IN ('lane-engine-blocked','staging-test-accounts-required')")).rows;
  assert.ok(audited.length >= 14);
  assert.ok(audited.every(a => a.data.dataClass === 0 || a.data.dataClass === 1));
});

test('the data class comes from the environment and is inherited from evidence, never from the input', async () => {
  const staged = await create('web', 'staging', {dataClass: 0});
  assert.equal(staged.status, 200, JSON.stringify(staged.body));
  assert.equal((await row(staged.body.id)).data_class, 1);
  assert.equal((await row(staged.body.id)).policy_snapshot.dataClass, 1);
  const local = await create('web', 'local', {dataClass: 1});
  assert.equal((await row(local.body.id)).data_class, 0);
  assert.equal((await row((await create('web', 'qa-clone')).body.id)).data_class, 0);
  // A ux-review built from a staging job is Class 1, and Class 1 allows only diagnose among the model engines.
  const ux = await create('ux-review', 'local', {sourceJobIds: [staged.body.id]});
  assert.equal(ux.status, 403);
  assert.equal(ux.body.code, 'class1-model-engine');
  assert.equal((await create('ux-review', 'local', {sourceJobIds: [local.body.id]})).status, 200, 'Class 0 evidence unchanged');
  const diagnose = await create('diagnose', 'local', {sourceJobIds: [staged.body.id]});
  assert.equal(diagnose.status, 200, JSON.stringify(diagnose.body));
  assert.equal((await row(diagnose.body.id)).data_class, 1);
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE project_id=$1 AND status='queued'", [projectId]);
});

test('lease delivers the data class, the effective staging ceiling and the owner-approved Class 1 list', async () => {
  const w = await h.worker(['web']);
  const staged = await create('web', 'staging');
  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(lease.body.job.id, staged.body.id);
  assert.equal(lease.body.job.data_class, 1);
  assert.deepEqual(lease.body.job.modelAccess, {dataClass: 1, class1Subscription: []});
  assert.ok(lease.body.job.environment.safety.maxRequestsPerMinute <= 120, 'D-36');
  assert.equal(lease.body.job.environment.safety.requireCanaryAccounts, true);
  assert.equal(lease.body.job.environment.safety.allowFuzz, false, 'the stored allowFuzz=true is capped');
  // The gateway refuses every free pool for this job.
  await assert.rejects(() => modelRequest(staged.body.id, {model: 'acme/primary:free', max_tokens: 8, messages: [{role: 'user', content: 'x'}]}, {pool: h.db}), /Class 1/);
  await assert.rejects(() => modelRequest(staged.body.id, {model: 'tier:light', max_tokens: 8, messages: [{role: 'user', content: 'x'}]}, {pool: h.db}), /Class 1/);
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE id=$1", [staged.body.id]);
});

test('models.class1Subscription: admin-only, exact claude or codex ids, audited, delivered on lease', async () => {
  for (const id of ['codex:../x', 'gemini:some-model', 'gpt-6-luna'])
    assert.equal((await h.admin('PUT', '/api/v1/settings/models', {...roles, class1Subscription: [id]})).status, 400, id);
  assert.equal((await h.admin('PUT', '/api/v1/settings/models', {...roles, class1Subscription: 'claude:claude-haiku-5-5'})).status, 400);
  assert.equal((await h.admin('PUT', '/api/v1/settings/models', {...roles, class1Subscription: ['claude:../x']})).status, 400);
  const w = await h.worker(['web']);
  const asWorker = await w.call('PUT', '/api/v1/settings/models', {...roles, class1Subscription: ['claude:claude-haiku-5-5']});
  assert.notEqual(asWorker.status, 200, 'a worker token cannot change it');
  const ok = await h.admin('PUT', '/api/v1/settings/models', {...roles, class1Subscription: ['claude:claude-haiku-5-5']});
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual((await h.admin('GET', '/api/v1/settings/models')).body.class1Subscription, ['claude:claude-haiku-5-5']);
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM audit_events WHERE action='models.class1-subscription'")).rows[0].n, 1);
  const staged = await create('web', 'staging');
  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(lease.body.job.id, staged.body.id);
  assert.deepEqual(lease.body.job.modelAccess, {dataClass: 1, class1Subscription: ['claude:claude-haiku-5-5']});
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE id=$1", [staged.body.id]);
  // D-41: Codex may serve Class 1 too, under the same exact-id approval.
  assert.equal((await h.admin('PUT', '/api/v1/settings/models', {...roles, class1Subscription: ['codex:gpt-6-luna']})).status, 200);
  assert.deepEqual((await h.admin('GET', '/api/v1/settings/models')).body.class1Subscription, ['codex:gpt-6-luna']);
  // A PUT without the key clears the list (default: refuse).
  await h.admin('PUT', '/api/v1/settings/models', roles);
  assert.equal((await h.admin('GET', '/api/v1/settings/models')).body.class1Subscription, undefined);
});
