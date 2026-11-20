import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {setup, localEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;
const probe = {surface: 'web', location: '/flaky', deviceProfile: 'web-mobile', defectClass: 'http-5xx'};
before(async () => {
  h = await setup();
  w = await h.worker(['web']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-digest', environments: [localEnv],
    targets: [{kind: 'web', id: 'w', environment: 'local', routeSeeds: ['/flaky', '/never']}]});
  projectId = p.body.id;
  for (const status of ['failed', 'passed', 'failed', 'passed', 'failed']) {
    const job = await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local'});
    const lease = await w.call('POST', '/api/v1/worker/lease', {});
    await w.call('POST', '/api/v1/jobs/' + job.body.id + '/events', {kind: 'started', data: {}}, {'x-job-fence': lease.body.job.fence});
    await w.call('POST', '/api/v1/worker/result', {jobId: job.body.id, fence: lease.body.job.fence, result: {status, summary: 'it', evidence: [], assertions: [{probe, status, signature: 'GET /x 500'}],
      coverage: [{surface: 'web', location: '/flaky', deviceProfile: 'web-mobile'}]}});
  }
  const incident = (await h.db.query('SELECT id FROM incidents WHERE project_id=$1', [projectId])).rows[0].id;
  await h.admin('POST', `/api/v1/incidents/${incident}/dismiss`, {reason: 'Known flaky upstream used only in tests'});
  await h.db.query("INSERT INTO model_usage(id,job_id,model,status,reserved_usd,actual_usd,tier,attempt,outcome) VALUES($1,NULL,'acme/free:free','failed',0,0,'light',0,'quota:account'),($2,NULL,'acme/free:free','settled',0,0,'light',1,'ok')", [crypto.randomUUID(), crypto.randomUUID()]);
});
after(() => h.teardown());

test('the digest surfaces dismissed findings, flaky probes, engine timings, model health and never-visited seeds', async () => {
  const r = await h.admin('GET', '/api/v1/digest?days=7&project=it-digest');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = r.body.signals;
  assert.deepEqual(s.dismissed.map((d: any) => [d.defectClass, d.count]), [['http-5xx', 1]]);
  assert.equal(s.flaky[0].location, '/flaky');
  assert.equal(s.flaky[0].flips, 4);
  assert.equal(s.engines[0].engine, 'web');
  assert.equal(s.engines[0].runs, 5);
  const m = s.models.find((x: any) => x.model === 'acme/free:free');
  assert.deepEqual([m.attempts, m.ok, m.accountQuota], [2, 1, 1]);
  assert.deepEqual(s.coverage.neverVisitedRouteSeeds, [{project: 'it-digest', target: 'w', neverVisited: ['/never']}]);
  const md = await h.app.inject({method: 'GET', url: '/api/v1/digest?format=markdown&project=it-digest', headers: {authorization: 'Bearer ' + (await import('../../apps/coordinator/src/config.ts')).runtime.adminToken}});
  assert.match(md.body, /## 2\. Flaky probes/);
  assert.match(md.body, /\/flaky/);
});
