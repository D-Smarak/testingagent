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
  const job = await h.admin('POST', '/api/v1/jobs', {projectId: p.body.id, engine: 'web', environment: 'local',
    input: {routes: ['/orders'], viewports: ['web-mobile']}});
  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal((await w.call('POST', '/api/v1/worker/result', {jobId: job.body.id, fence: lease.body.job.fence, result: {status: 'failed', summary: 'it', evidence: [], assertions}})).status, 200);
});
after(() => h.teardown());

test('the dossier lists open incidents by severity with correlation ids; HTML is self-contained and escaped', async () => {
  const json = await h.admin('GET', '/api/v1/projects/it-dossier/dossier?format=json');
  assert.equal(json.status, 200);
  assert.deepEqual(json.body.incidents.map((i: any) => i.severity), ['P1', 'P3']);
  assert.ok(json.body.incidents.every((i: any) => /^[0-9a-f-]{36}$/.test(i.correlationId)));
  assert.ok(json.body.incidents.every((i: any) => i.reproduction.command === `testingagent reproduce ${i.correlationId} --wait`));
  assert.equal(json.body.scope.productionExecution, false);
  assert.ok(json.body.coverage.some((c: any) => c.surface === 'web' && c.passed === 1 && c.failed === 1));
  const html = await h.app.inject({method: 'GET', url: '/api/v1/projects/it-dossier/dossier?format=html', headers: {authorization: 'Bearer ' + (await import('../../apps/coordinator/src/config.ts')).runtime.adminToken}});
  assert.equal(html.statusCode, 200);
  assert.ok(!/<script/i.test(html.body), 'no scripts, hostile titles escaped');
  assert.ok(html.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!/(src|href)="https?:\/\/(?!127\.0\.0\.1|localhost)/.test(html.body), 'no external resources');
  assert.match(html.body, /Pages never show server errors/);
});

test('reproduction uses the saved input without modifying the original job', async () => {
  const dossier = (await h.admin('GET', '/api/v1/projects/it-dossier/dossier?format=json')).body;
  const parentId = dossier.incidents[0].correlationId;
  const parent = (await h.admin('GET', '/api/v1/jobs/' + parentId)).body;
  const replay = await h.admin('POST', `/api/v1/jobs/${parentId}/reproduce`, {});
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.notEqual(replay.body.id, parentId);
  assert.equal(replay.body.parentJobId, parentId);
  const child = (await h.admin('GET', '/api/v1/jobs/' + replay.body.id)).body;
  assert.deepEqual(child.input, parent.input);
  assert.equal(child.environment_id, parent.environment_id);
  assert.equal(child.parent_job_id, parentId);
  assert.equal(child.max_attempts, 1);
  assert.equal((await h.admin('GET', '/api/v1/jobs/' + parentId)).body.status, 'failed');
  assert.equal((await h.admin('POST', `/api/v1/jobs/${replay.body.id}/reproduce`, {})).status, 409);
  await h.admin('POST', `/api/v1/jobs/${replay.body.id}/cancel`, {});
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

test('blocked investigations are exported without opening incidents and history stays project-scoped', async () => {
  const question = 'Why is the fixture slow?';
  const p = await h.admin('POST', '/api/v1/projects', {
    schemaVersion: 2, name: 'it-investigations', environments: [localEnv],
    investigations: [{id: 'speed', question, match: [['fixture', 'slow']], probes: [{id: 'history', kind: 'history'}]}],
  });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const profileId = (await h.db.query(`INSERT INTO jobs(id,project_id,environment_id,engine,input,status,result)
    VALUES(gen_random_uuid(),$1,$2,'android-profile','{}','passed',$3) RETURNING id`, [
    p.body.id, p.body.environments[0].id, {details: {profile: 'ta-fixture', frames: 12, buildP95Ms: 9.25, pssKiB: 31000}},
  ])).rows[0].id;
  const trace = [{peer: 'sender', type: 'receipt', ms: 20}];
  const wsId = (await h.db.query(`INSERT INTO jobs(id,project_id,environment_id,engine,input,status,result)
    VALUES(gen_random_uuid(),$1,$2,'ws-scenario','{"scenario":"synthetic-delivery"}','passed',$3) RETURNING id`, [
    p.body.id, p.body.environments[0].id, {details: {scenario: 'synthetic-delivery', stats: {deliveredMs: 20}, trace}},
  ])).rows[0].id;
  const iw = await h.worker(['investigate']);
  const job = await h.admin('POST', '/api/v1/jobs', {projectId: p.body.id, engine: 'investigate', environment: 'local', input: {question}});
  assert.equal(job.status, 200);
  const lease = await iw.call('POST', '/api/v1/worker/lease', {});
  assert.equal(lease.status, 200, JSON.stringify(lease.body));
  assert.deepEqual(lease.body.job.investigationHistory.all, {open: 0, diagnosed: 0, visited: 0});
  assert.deepEqual(lease.body.job.investigationProfiles.map((r: any) => [r.id, r.profile, r.frames, r.buildP95Ms]),
    [[profileId, 'ta-fixture', 12, 9.25]]);
  assert.deepEqual(lease.body.job.investigationSocketHistory.map((r: any) => [r.id, r.stats.deliveredMs, r.trace]),
    [[wsId, 20, trace]]);
  const data = {
    question, recipe: 'speed', status: 'blocked', synthesisReason: 'Fixture quota unavailable',
    probes: [{id: 'history', kind: 'history', status: 'measured'}],
    observations: [{id: 'history.fixture', kind: 'metric', label: 'Fixture count', value: 3, unit: 'count'}],
    claims: [], rejectedClaims: 0, boundaries: [], references: [],
  };
  const completion = await iw.call('POST', '/api/v1/worker/result', {jobId: job.body.id, fence: lease.body.job.fence, result: {
    status: 'passed', summary: 'synthetic', evidence: [], details: {investigation: data},
    assertions: [{probe: {surface: 'api', location: '/test', deviceProfile: 'any', defectClass: 'synthetic'}, status: 'failed', severity: 'P1'}],
  }});
  assert.equal(completion.status, 200, JSON.stringify(completion.body));
  const stored = await h.admin('GET', '/api/v1/jobs/' + job.body.id);
  assert.equal(stored.body.status, 'blocked');
  assert.equal(stored.body.assertions.length, 0);
  const json = await h.admin('GET', '/api/v1/projects/it-investigations/dossier?format=json');
  assert.deepEqual(json.body.incidents, []);
  assert.equal(json.body.investigations[0].observations[0].value, 3);
  const response = await h.app.inject({method: 'GET', url: '/api/v1/projects/it-investigations/dossier?format=html',
    headers: {authorization: 'Bearer ' + (await import('../../apps/coordinator/src/config.ts')).runtime.adminToken}});
  assert.match(response.body, /Deterministic reproduction/);
  assert.match(response.body, /Fixture quota unavailable/);
  const sarif = await h.admin('GET', '/api/v1/projects/it-investigations/dossier?format=sarif');
  assert.equal(sarif.body.runs[0].results.length, 0);
  assert.equal(sarif.body.runs[0].properties.investigations[0].status, 'blocked');
});

test('contract jobs persist a deduplicated inventory in their own environment', async () => {
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-inventory', environments: [localEnv]});
  const contractWorker = await h.worker(['api-contract']);
  const sha = 'a'.repeat(64);
  for (let i = 0; i < 2; i++) {
    const j = await h.admin('POST', '/api/v1/jobs', {projectId: p.body.id, engine: 'api-contract', environment: 'local'});
    const lease = await contractWorker.call('POST', '/api/v1/worker/lease', {});
    assert.equal(lease.body.job.id, j.body.id);
    const r = await contractWorker.call('POST', '/api/v1/worker/result', {
      jobId: j.body.id, fence: lease.body.job.fence,
      result: {status: 'passed', summary: 'inventory fixture', evidence: [], details: {inventory: [
        {schemaPath: '/schema', schemaSha256: sha, operations: [{method: 'GET', path: '/items/{id}'}, {method: 'GET', path: '/items/{id}'}]},
        {schemaPath: '/sub/schema', schemaSha256: sha, operations: [{method: 'GET', path: '/sub/items/'}]},
      ]}},
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const rows = (await h.db.query('SELECT method,path_template,source_ref FROM api_operations WHERE project_id=$1 ORDER BY path_template', [p.body.id])).rows;
  assert.deepEqual(rows, [
    {method: 'GET', path_template: '/items/{id}', source_ref: '/schema'},
    {method: 'GET', path_template: '/sub/items/', source_ref: '/sub/schema'},
  ]);
});
