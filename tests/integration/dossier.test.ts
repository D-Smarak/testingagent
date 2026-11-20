import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup, localEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
before(async () => {
  h = await setup();
  w = await h.worker(['web']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-dossier', environments: [localEnv], stackTags: ['react-spa'],
    invariants: [{id: 'no-500s', statement: 'Pages never show server errors to users.', severity: 'P1'}]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const assertions = [
    {probe: {surface: 'web', location: '/orders', deviceProfile: 'web-mobile', defectClass: 'http-5xx'}, status: 'failed', severity: 'P1', signature: 'GET /api/orders 500', title: '<script>alert(1)</script> orders 500'},
    {probe: {surface: 'security', location: 'src/config.ts:12', deviceProfile: 'repo', defectClass: 'secret-in-source'}, status: 'failed', severity: 'P3', signature: 'generic-api-key'},
    {probe: {surface: 'web', location: '/ok', deviceProfile: 'web-mobile', defectClass: 'http-5xx'}, status: 'passed'},
  ];
  const job = await h.admin('POST', '/api/v1/jobs', {projectId: p.body.id, engine: 'web', environment: 'local'});
  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal((await w.call('POST', '/api/v1/worker/result', {jobId: job.body.id, fence: lease.body.job.fence, result: {status: 'failed', summary: 'it', evidence: [], assertions}})).status, 200);
});
after(() => h.teardown());

test('the dossier lists open incidents by severity with correlation ids; HTML is self-contained and escaped', async () => {
  const json = await h.admin('GET', '/api/v1/projects/it-dossier/dossier?format=json');
  assert.equal(json.status, 200);
  assert.deepEqual(json.body.incidents.map((i: any) => i.severity), ['P1', 'P3']);
  assert.ok(json.body.incidents.every((i: any) => /^[0-9a-f-]{36}$/.test(i.correlationId)));
  assert.equal(json.body.scope.productionExecution, false);
  assert.ok(json.body.coverage.some((c: any) => c.surface === 'web' && c.passed === 1 && c.failed === 1));
  const html = await h.app.inject({method: 'GET', url: '/api/v1/projects/it-dossier/dossier?format=html', headers: {authorization: 'Bearer ' + (await import('../../apps/coordinator/src/config.ts')).runtime.adminToken}});
  assert.equal(html.statusCode, 200);
  assert.ok(!/<script/i.test(html.body), 'no scripts, hostile titles escaped');
  assert.ok(html.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!/(src|href)="https?:\/\/(?!127\.0\.0\.1|localhost)/.test(html.body), 'no external resources');
  assert.match(html.body, /Pages never show server errors/);
});

test('SARIF 2.1.0 export: one rule per defect class, physical locations for file findings', async () => {
  const r = await h.app.inject({method: 'GET', url: '/api/v1/projects/it-dossier/dossier?format=sarif', headers: {authorization: 'Bearer ' + (await import('../../apps/coordinator/src/config.ts')).runtime.adminToken}});
  const sarif = JSON.parse(r.body);
  assert.equal(sarif.version, '2.1.0');
  const run = sarif.runs[0];
  assert.deepEqual(run.tool.driver.rules.map((x: any) => x.id), ['http-5xx', 'secret-in-source']);
  const secret = run.results.find((x: any) => x.ruleId === 'secret-in-source');
  assert.deepEqual(secret.locations[0].physicalLocation, {artifactLocation: {uri: 'src/config.ts'}, region: {startLine: 12}});
  assert.equal(secret.level, 'note');
  assert.equal(run.results.find((x: any) => x.ruleId === 'http-5xx').level, 'error');
  assert.equal((await h.admin('GET', '/api/v1/projects/missing/dossier')).status, 404);
});
