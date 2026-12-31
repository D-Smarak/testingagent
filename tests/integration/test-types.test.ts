import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {completeJob} from '../../apps/coordinator/src/services/results.ts';
import {setup, localEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
const ids: Record<string, string> = {};
before(async () => {
  h = await setup();
  const add = async (name: string, extra: object) => {
    const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name, environments: [localEnv], ...extra});
    assert.equal(p.status, 200, JSON.stringify(p.body));
    ids[name] = p.body.id;
  };
  await add('bench', {bench: {variant: 'planted', defects: [{id: 'P-59', testType: 'accessibility', defectClass: 'a11y-violation', location: '/'}]}});
  await add('bench-clean', {bench: {variant: 'clean', twinOf: 'bench'}});
  await add('app', {notApplicableTestTypes: {'file-upload': 'The app has no uploads'}});
});
after(() => h.teardown());

const get = async (query = '') => (await h.admin('GET', '/api/v1/test-types' + query)).body as any[];
const accessibility = async (query = '') => (await get(query)).find(t => t.key === 'accessibility');

/** Starts a job by its test type and records a result the way a worker does. */
async function run(project: string, failed: boolean, input = {}) {
  const created = await h.admin('POST', '/api/v1/jobs', {projectId: ids[project], testType: 'accessibility', environment: 'local', input});
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const fence = crypto.randomUUID();
  const job = (await h.db.query("UPDATE jobs SET status='running',fence=$2 WHERE id=$1 RETURNING *", [created.body.id, fence])).rows[0];
  const c = await h.db.connect();
  try {
    await completeJob(c, job, {status: failed ? 'failed' : 'passed', summary: 'test', evidence: [], assertions: [
      {probe: {surface: 'web', location: '/', deviceProfile: 'web-desktop', defectClass: 'a11y-violation'}, status: failed ? 'failed' : 'passed', signature: 'image-alt'}]}, fence);
  } finally { c.release(); }
  return job.id as string;
}

test('the state follows the jobs: partial, waiting for triage, working, and partial again', async () => {
  const start = await get();
  assert.equal(start.length, 64);
  assert.equal(start.filter(t => t.state === 'working').length, 0);

  const planted = await run('bench', true), clean = await run('bench-clean', false), target = await run('app', true);
  let t = await accessibility();
  assert.deepEqual([t.state, t.evidence, t.proofs.target.reason], ['partial', [planted, clean], '1 finding(s) not triaged']);

  const incident = (await h.db.query('SELECT id FROM incidents WHERE project_id=$1', [ids.app])).rows[0].id;
  assert.equal((await h.admin('POST', `/api/v1/incidents/${incident}/dismiss`, {reason: 'Decorative image, checked by hand'})).status, 200);
  t = await accessibility();
  assert.deepEqual([t.state, t.evidence, t.lastRun.jobId], ['working', [planted, clean, target], target]);

  const failed = async () => {
    const r = await h.admin('POST', '/api/v1/test-runs/plan', {project: 'app', select: {mode: 'failed'}});
    return r.status === 200 ? r.body.items.map((i: any) => i.input?.only ?? 'all') : r.status;
  };
  const part = await run('app', false, {only: ['A']});
  t = await accessibility();
  assert.deepEqual([t.state, t.evidence[2], t.lastRun.jobId], ['working', target, part], 'chosen requirements do not replace the proof of the whole type');
  assert.deepEqual(await failed(), ['all'], 'nor the finding of the whole type');
  await run('app', false);
  const settled = await failed();
  await run('app', true, {only: ['A']});
  assert.deepEqual(await failed(), [['A']]);
  await run('app', false, {only: ['A']});
  assert.deepEqual(await failed(), settled, 'the same requirement passed again');

  await run('bench', false);
  assert.equal((await accessibility()).state, 'partial', 'the newest planted run missed the defect');
});

test('a project view uses only that project, and its own list of types that do not apply', async () => {
  assert.equal((await accessibility('?project=bench-clean')).proofs.target.jobId, null);
  assert.equal((await get('?project=app')).find(t => t.key === 'file-upload').state, 'not-applicable');
  assert.notEqual((await get()).find(t => t.key === 'file-upload').state, 'not-applicable', 'the list of one project does not count for all');
  assert.equal((await h.admin('GET', '/api/v1/test-types?project=nobody')).status, 404);
});

test('every type can run; an unknown one and a bad caller are refused', async () => {
  assert.deepEqual((await get()).filter(t => t.state === 'missing'), []);
  assert.equal((await h.admin('POST', '/api/v1/jobs', {projectId: ids.app, testType: 'nonsense', environment: 'local'})).status, 400);
  const w = await h.worker(['web']);
  assert.equal((await w.call('GET', '/api/v1/test-types')).status, 403);
});
