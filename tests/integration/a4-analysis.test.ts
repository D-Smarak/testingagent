import crypto from 'node:crypto';
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup, localEnv} from './harness.ts';
import {runtime} from '../../apps/coordinator/src/config.ts';
import {matrixShotName} from '../../packages/worker/src/engines/flutter/matrix.ts';
import {shotName} from '../../apps/coordinator/src/services/analysis.ts';

/**
 * A4 coordinator paths: diagnose and ux-review inputs are resolved at lease time from the job's own project, the
 * worker may download only leased screenshots, results are stored only for leased inputs, model engines never open
 * Phase 1 incidents, and the dossier shows grounded diagnoses.
 */
let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string, otherProjectId: string;
const png = (seed: number) => {
  const head = Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008020000', 'hex');
  return Buffer.concat([head, Buffer.from([seed, seed, seed, seed])]);
};
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

before(async () => {
  h = await setup();
  w = await h.worker(['web', 'flutter-test', 'diagnose', 'ux-review']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-a4', environments: [localEnv]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
  otherProjectId = (await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-a4-other', environments: [localEnv]})).body.id;
});
after(() => h.teardown());

async function lease(engine: string, project = projectId, input: any = {}) {
  const created = await h.admin('POST', '/api/v1/jobs', {projectId: project, engine, environment: 'local', input});
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const l = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(l.body.job.id, created.body.id);
  return l.body.job;
}
const report = (job: any, result: any) => w.call('POST', '/api/v1/worker/result', {jobId: job.id, fence: job.fence, result: {summary: 'it', evidence: [], ...result}});
async function upload(job: any, name: string, bytes: Buffer) {
  const r = await h.app.inject({method: 'POST', url: `/api/v1/jobs/${job.id}/artifacts`, payload: bytes, headers: {authorization: 'Bearer ' + w.token, 'x-job-fence': job.fence, 'content-type': 'application/octet-stream',
    'x-artifact-size': String(bytes.length), 'x-artifact-name': name, 'x-artifact-mime': 'image/png', 'x-artifact-sha256': sha(bytes)}});
  assert.equal(r.statusCode, 200, r.body);
  return JSON.parse(r.body).id as string;
}

test('Flutter matrix screenshot names match the coordinator probe mapping (one naming rule for web and Flutter)', () => {
  assert.equal(matrixShotName('signin-phone', 'small-phone-360', '1.3', 'open'), shotName('small-phone-360@1.3x-open', 'signin-phone'));
  assert.equal(shotName('web-desktop', '/admin/admin-users'), 'shot-web-desktop-admin-admin-users.png');
});

let incidentA: string, incidentOther: string;
test('diagnose: inputs are the project’s own open incidents; only leased diagnoses are stored; incidents keep their status', async () => {
  const web = await lease('web');
  const logBytes = Buffer.from('[api] 2026-11-21 05:20:01 ERROR run=x ValueError: bad item\n');
  const r0 = await h.app.inject({method: 'POST', url: `/api/v1/jobs/${web.id}/artifacts`, payload: logBytes, headers: {authorization: 'Bearer ' + w.token, 'x-job-fence': web.fence, 'content-type': 'application/octet-stream',
    'x-artifact-size': String(logBytes.length), 'x-artifact-name': 'correlated-logs.txt', 'x-artifact-mime': 'text/plain', 'x-artifact-sha256': sha(logBytes)}});
  assert.equal(r0.statusCode, 200, r0.body);
  const logsId = JSON.parse(r0.body).id;
  await report(web, {status: 'failed', assertions: [
    {probe: {surface: 'api', location: 'GET /api/v1/items/{id}/', deviceProfile: 'any', defectClass: 'http-5xx'}, status: 'failed', severity: 'P1', signature: 'GET /api/v1/items/{id}/ 500'},
    {probe: {surface: 'web', location: '/admin', deviceProfile: 'web-desktop', defectClass: 'auth-redirect'}, status: 'failed', severity: 'P3', signature: 'redirected'},
  ]});
  const other = await lease('web', otherProjectId);
  await report(other, {status: 'failed', assertions: [{probe: {surface: 'api', location: 'GET /x/', deviceProfile: 'any', defectClass: 'http-5xx'}, status: 'failed', severity: 'P0', signature: 'x'}]});
  incidentA = (await h.db.query("SELECT id FROM incidents WHERE project_id=$1 AND severity='P1'", [projectId])).rows[0].id;
  incidentOther = (await h.db.query('SELECT id FROM incidents WHERE project_id=$1', [otherProjectId])).rows[0].id;
  // Asking for another project's incident yields nothing from it.
  const job = await lease('diagnose', projectId, {incidentIds: [incidentA, incidentOther]});
  assert.deepEqual(job.diagnose.incidents.map((i: any) => i.id), [incidentA]);
  assert.equal(job.diagnose.incidents[0].lastJobId, web.id);
  assert.equal(job.diagnose.incidents[0].correlatedLogsArtifactId, logsId, 'stored correlated-log evidence of the detecting job is offered');
  const logs = await h.app.inject({method: 'GET', url: `/api/v1/worker/jobs/${job.id}/inputs/${logsId}`, headers: {authorization: 'Bearer ' + w.token, 'x-job-fence': job.fence}});
  assert.equal(logs.statusCode, 200);
  assert.match(logs.body, /ValueError: bad item/);
  assert.ok(Array.isArray(job.diagnose.incidents[0].history));
  const citation = {repo: 'server', file: 'app/views.py', line: 12, quote: 'raise ValueError(item)', role: 'cause', verified: true};
  const good = {incidentId: incidentA, status: 'grounded', verdict: 'root-cause', confidence: 'high', summary: 'Unhandled ValueError', rootCause: 'views.py raises', suggestedFix: 'Return 404', citations: [citation], rejectedCitations: [{repo: 'server', file: 'x.py', line: 1, reason: 'quote not found near cited line'}], logQuotes: ['Traceback ValueError'], toolCalls: 4, turns: 3};
  const foreign = {...good, incidentId: incidentOther};
  const r = await report(job, {status: 'passed', details: {diagnoses: [good, foreign, {incidentId: incidentA, verdict: 'bogus'}]}});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const stored = (await h.db.query('SELECT incident_id, status, citations FROM incident_diagnoses')).rows;
  assert.deepEqual(stored.map(s => s.incident_id), [incidentA]);
  const event = (await h.db.query("SELECT data FROM job_events WHERE job_id=$1 AND kind='diagnoses_recorded'", [job.id])).rows[0].data;
  assert.deepEqual(event, {stored: 1, refused: 2});
  assert.equal((await h.db.query('SELECT status FROM incidents WHERE id=$1', [incidentA])).rows[0].status, 'detected', 'a diagnosis never changes incident status');
  // A grounded incident is not picked again by the default selection.
  const next = await lease('diagnose', projectId, {});
  assert.ok(!next.diagnose.incidents.some((i: any) => i.id === incidentA));
  await report(next, {status: 'blocked', details: {diagnoses: []}});
});

test('model-class engines never open Phase 1 incidents or queue repairs, even when they crash', async () => {
  const before = (await h.db.query('SELECT count(*)::int AS n FROM incidents')).rows[0].n;
  const job = await lease('diagnose', projectId, {incidentIds: [incidentA]});
  await report(job, {status: 'failed', details: {exception: true}});
  const row = (await h.db.query('SELECT status, result FROM jobs WHERE id=$1', [job.id])).rows[0];
  assert.equal(row.status, 'blocked');
  assert.equal(row.result.details.engineError, true);
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM incidents')).rows[0].n, before);
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM jobs WHERE engine='repair'")).rows[0].n, 0);
});

test('ux-review: screenshots map to probes; only leased artifacts can be downloaded by the lease holder; verdicts are cached', async () => {
  const web = await lease('web');
  const shotA = png(1), shotB = png(2), stray = png(3);
  const idA = await upload(web, 'shot-web-desktop-admin-users.png', shotA);
  const idB = await upload(web, 'shot-web-mobile-admin-users.png', shotB);
  const idStray = await upload(web, 'shot-web-desktop-not-probed.png', stray);
  await report(web, {status: 'passed', assertions: [
    {probe: {surface: 'web', location: '/admin/users', deviceProfile: 'web-desktop', defectClass: 'http-5xx'}, status: 'passed'},
    {probe: {surface: 'web', location: '/admin/users', deviceProfile: 'web-mobile', defectClass: 'http-5xx'}, status: 'passed'},
  ]});
  const job = await lease('ux-review', projectId, {maxImages: 5});
  const names = job.uxInputs.images.map((i: any) => i.name).sort();
  assert.deepEqual(names, ['shot-web-desktop-admin-users.png', 'shot-web-mobile-admin-users.png'], 'unmapped screenshots are not offered');
  const a = job.uxInputs.images.find((i: any) => i.artifactId === idA);
  assert.deepEqual([a.surface, a.location, a.deviceProfile], ['web', '/admin/users', 'web-desktop']);
  const get = (id: string, token = w.token, fence = job.fence) => h.app.inject({method: 'GET', url: `/api/v1/worker/jobs/${job.id}/inputs/${id}`, headers: {authorization: 'Bearer ' + token, 'x-job-fence': fence}});
  const ok = await get(idA);
  assert.equal(ok.statusCode, 200);
  assert.equal(sha(ok.rawPayload), sha(shotA));
  assert.equal((await get(idStray)).statusCode, 403, 'not an input of this job');
  assert.equal((await get(idA, w.token, crypto.randomUUID())).statusCode, 403, 'stale fence');
  const intruder = await h.worker(['ux-review']);
  assert.equal((await get(idA, intruder.token)).statusCode, 403, 'another worker');
  assert.equal((await h.app.inject({method: 'GET', url: `/api/v1/worker/jobs/${job.id}/inputs/${idA}`, headers: {authorization: 'Bearer ' + runtime.adminToken}})).statusCode, 403, 'worker route only');
  const finding = {defectClass: 'overlap', severity: 'P2', box: {x: 100, y: 100, w: 200, h: 80}, observed: 'Header text overlaps the menu', whyBroken: 'unreadable', confidence: 'high', confirmReason: 'visible'};
  const r = await report(job, {status: 'failed', assertions: [
    {probe: {surface: 'web', location: '/admin/users', deviceProfile: 'web-desktop', defectClass: 'ux-overlap'}, status: 'failed', severity: 'P2', signature: 'ux:overlap:r0c0', title: 'Overlapping content'},
    {probe: {surface: 'web', location: '/admin/users', deviceProfile: 'web-mobile', defectClass: 'ux-review'}, status: 'blocked', title: 'Visual review inconclusive: 429'},
  ], details: {reviews: [{sha256: sha(shotA), conclusive: true, confirmed: [finding], rejected: 1}, {sha256: sha(shotB), conclusive: false}, {sha256: sha(stray), conclusive: true, confirmed: []}]}});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const cached = (await h.db.query('SELECT sha256 FROM ux_reviews')).rows.map(x => x.sha256);
  assert.deepEqual(cached, [sha(shotA)], 'only conclusive verdicts for leased screenshots are cached');
  const incident = (await h.db.query("SELECT * FROM incidents WHERE defect_class='ux-overlap'")).rows[0];
  assert.equal(incident.signature, 'ux:overlap:r0c0');
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM incidents WHERE defect_class='ux-review'")).rows[0].n, 0, 'inconclusive images do not open incidents');
  const again = await lease('ux-review', projectId, {maxImages: 5});
  const reused = again.uxInputs.images.find((i: any) => i.sha256 === sha(shotA));
  assert.equal(reused.cached.verdict.confirmed[0].defectClass, 'overlap');
  assert.equal(again.uxInputs.images.find((i: any) => i.sha256 === sha(shotB)).cached, null);
  await report(again, {status: 'blocked', details: {reviews: []}});
});

test('ux-review: a named source target keeps the pictures of other targets out, however many those have', async () => {
  const project = (await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-a4-targets', environments: [localEnv]})).body.id;
  const run = async (target: string, pages: string[], seed: number) => {
    const web = await lease('web', project);
    await h.db.query('UPDATE jobs SET target_id=$2 WHERE id=$1', [web.id, target]);
    for (const [i, page] of pages.entries()) await upload(web, shotName('web-desktop', page), png(seed + i));
    await report(web, {status: 'passed', assertions: pages.map(location => ({probe: {surface: 'web', location, deviceProfile: 'web-desktop', defectClass: 'http-5xx'}, status: 'passed'}))});
    return web.id;
  };
  const shop = await run('web-shop', ['/shop'], 40);
  // More runs of another target than the five newest jobs the choice looks at.
  for (let n = 0; n < 6; n++) await run('web-admin', ['/admin/a', '/admin/b'], 50 + n * 2);
  const job = await lease('ux-review', project, {sourceTarget: 'web-shop'});
  assert.deepEqual(job.uxInputs.images.map((i: any) => i.location), ['/shop']);
  assert.deepEqual(job.uxInputs.sources, [{id: shop, engine: 'web'}]);
  await report(job, {status: 'blocked', details: {reviews: []}});
  const none = await lease('ux-review', project, {sourceTarget: 'web-none'});
  assert.deepEqual(none.uxInputs.images, [], 'no pictures of that target is no reason to take others');
  await report(none, {status: 'blocked', details: {reviews: []}});
});

test('the dossier shows the grounded diagnosis with verified citations, and SARIF carries them as related locations', async () => {
  const json = (await h.admin('GET', '/api/v1/projects/it-a4/dossier?format=json')).body;
  const inc = json.incidents.find((i: any) => i.id === incidentA);
  assert.equal(inc.diagnosis.status, 'grounded');
  assert.deepEqual(inc.diagnosis.citations.map((c: any) => `${c.repo}/${c.file}:${c.line}`), ['server/app/views.py:12']);
  assert.equal(inc.diagnosis.rejectedCitations, 1);
  const auth = {authorization: 'Bearer ' + runtime.adminToken};
  const html = (await h.app.inject({method: 'GET', url: '/api/v1/projects/it-a4/dossier?format=html', headers: auth})).body;
  assert.match(html, /Suggested fix \(not applied\)/);
  assert.match(html, /server\/app\/views\.py:12/);
  assert.ok(!/<script/i.test(html));
  const sarif = JSON.parse((await h.app.inject({method: 'GET', url: '/api/v1/projects/it-a4/dossier?format=sarif', headers: auth})).body);
  const result = sarif.runs[0].results.find((r: any) => r.partialFingerprints['testingagentIncident/v1'] === incidentA);
  assert.equal(result.relatedLocations[0].physicalLocation.artifactLocation.uri, 'server/app/views.py');
  assert.equal(result.properties.diagnosis.verdict, 'root-cause');
});
