import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup, localEnv, stagingEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string, legacyId: string;
before(async () => {
  h = await setup();
  w = await h.worker(['web', 'playwright', 'command']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-v2', environments: [localEnv, stagingEnv]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
  legacyId = (await h.admin('POST', '/api/v1/projects', {name: 'it-legacy', baseUrl: 'http://127.0.0.1:9', sourcePath: '/tmp', testCommand: ['true'], repairPolicy: 'branch'})).body.id;
});
after(() => h.teardown());

const probe = (location: string, deviceProfile = 'web-mobile', defectClass = 'http-5xx') => ({surface: 'web', location, deviceProfile, defectClass});

/** Create → lease → report, exactly as a worker does. */
async function runJob(opts: {project?: string; engine?: string; environment?: string; status: 'passed' | 'failed' | 'blocked'; assertions?: any[]; details?: any; input?: any}) {
  const created = await h.admin('POST', '/api/v1/jobs', {projectId: opts.project ?? projectId, engine: opts.engine ?? 'web', environment: opts.environment, input: opts.input ?? {}});
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const lease = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(lease.body.job.id, created.body.id);
  const r = await w.call('POST', '/api/v1/worker/result', {jobId: created.body.id, fence: lease.body.job.fence, result: {status: opts.status, summary: 'it', evidence: [], details: opts.details, assertions: opts.assertions}});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return created.body.id as string;
}
const incident = async () => (await h.db.query("SELECT * FROM incidents WHERE project_id=$1 AND location='/users' AND device_profile='web-mobile'", [projectId])).rows;

test('a failing probe opens one deduplicated v2 incident', async () => {
  await runJob({environment: 'local', status: 'failed', assertions: [{probe: probe('/users'), status: 'failed', signature: 'GET /api/v1/users/12 500', severity: 'P1'}]});
  await runJob({environment: 'local', status: 'failed', assertions: [{probe: probe('/users'), status: 'failed', signature: 'GET /api/v1/users/77 500'}]});
  const rows = await incident();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'detected');
  assert.equal(rows[0].occurrence_count, 2);
  assert.equal(rows[0].severity, 'P1');
});

test('unrelated passing jobs do NOT close the incident', async () => {
  await runJob({environment: 'local', status: 'passed', assertions: [{probe: probe('/settings'), status: 'passed'}]});
  await runJob({environment: 'local', status: 'passed', assertions: [{probe: probe('/users', 'web-desktop'), status: 'passed'}]});
  await runJob({environment: 'local', status: 'passed', assertions: [{probe: probe('/users', 'web-mobile', 'console-error'), status: 'passed'}]});
  await runJob({environment: 'staging', status: 'passed', assertions: [{probe: probe('/users'), status: 'passed'}]});
  await runJob({environment: 'local', status: 'passed'}); // a pass with no assertions at all
  assert.equal((await incident())[0].status, 'detected');
});

test('a same-probe pass with pending evidence does not close it', async () => {
  const candidate = {status: 'passed', summary: 'it', evidence: [], assertions: [{probe: probe('/users'), status: 'passed'}]};
  await runJob({environment: 'local', status: 'blocked', details: {evidencePending: true, verificationCandidate: candidate}, assertions: candidate.assertions});
  assert.equal((await incident())[0].status, 'detected');
});

test('a complete same-probe pass resolves it, and a recurrence reopens it', async () => {
  const resolver = await runJob({environment: 'local', status: 'passed', assertions: [{probe: probe('/users'), status: 'passed'}]});
  let row = (await incident())[0];
  assert.equal(row.status, 'resolved');
  assert.equal(row.resolved_by_job_id, resolver);
  await runJob({environment: 'local', status: 'failed', assertions: [{probe: probe('/users'), status: 'failed', signature: 'GET /api/v1/users/5 500'}]});
  row = (await incident())[0];
  assert.equal(row.status, 'detected');
  assert.equal(row.reopen_count, 1);
  assert.equal(row.resolved_by_job_id, null);
});

test('legacy: a passing job of another engine no longer resolves a verified incident (old line 85); same engine+case still does', async () => {
  await runJob({project: legacyId, engine: 'command', status: 'failed'});
  const legacy = (await h.db.query('SELECT id FROM incidents WHERE project_id=$1', [legacyId])).rows[0];
  await h.db.query("UPDATE incidents SET status='verified' WHERE id=$1", [legacy.id]); // as after a verified branch repair
  await runJob({project: legacyId, engine: 'playwright', status: 'passed'});
  assert.equal((await h.db.query('SELECT status FROM incidents WHERE id=$1', [legacy.id])).rows[0].status, 'verified');
  await runJob({project: legacyId, engine: 'command', status: 'passed', input: {case: 'other-case'}});
  assert.equal((await h.db.query('SELECT status FROM incidents WHERE id=$1', [legacy.id])).rows[0].status, 'verified');
  await runJob({project: legacyId, engine: 'command', status: 'passed'});
  assert.equal((await h.db.query('SELECT status FROM incidents WHERE id=$1', [legacy.id])).rows[0].status, 'resolved');
});

test('a deferred pass resolves only after evidence finalization', async () => {
  await runJob({environment: 'local', status: 'failed', assertions: [{probe: probe('/orders'), status: 'failed', signature: 'GET /api/v1/orders 500'}]});
  const candidate = {status: 'passed', summary: 'it', evidence: [], assertions: [{probe: probe('/orders'), status: 'passed'}]};
  const jobId = await runJob({environment: 'local', status: 'blocked', details: {evidencePending: true, verificationCandidate: candidate}, assertions: candidate.assertions});
  const status = async () => (await h.db.query("SELECT status FROM incidents WHERE location='/orders'")).rows[0].status;
  assert.equal(await status(), 'detected');
  const fence = (await h.db.query('SELECT fence FROM jobs WHERE id=$1', [jobId])).rows[0].fence;
  const r = await w.call('POST', '/api/v1/worker/finalize-evidence', {jobId, fence});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await status(), 'resolved');
});

test('a recurrence refreshes severity and title (engine calibration applies to open incidents)', async () => {
  await runJob({environment: 'local', status: 'failed', assertions: [{probe: probe('/calibrate'), status: 'failed', signature: 'x', severity: 'P1', title: 'old title'}]});
  await runJob({environment: 'local', status: 'failed', assertions: [{probe: probe('/calibrate'), status: 'failed', signature: 'x', severity: 'P3', title: 'new title'}]});
  const row = (await h.db.query("SELECT severity, title, occurrence_count FROM incidents WHERE location='/calibrate'")).rows[0];
  assert.deepEqual([row.severity, row.title, row.occurrence_count], ['P3', 'new title', 2]);
});

test('a fail and a pass for the same probe in one run never close the incident (either order)', async () => {
  const at = (location: string) => async () => (await h.db.query('SELECT status FROM incidents WHERE location=$1', [location])).rows.map(r => r.status);
  await runJob({environment: 'local', status: 'failed', assertions: [
    {probe: probe('/mixed-a'), status: 'failed', signature: 'GET /a 500'},
    {probe: probe('/mixed-a'), status: 'passed'},
  ]});
  assert.deepEqual(await at('/mixed-a')(), ['detected']);
  await runJob({environment: 'local', status: 'failed', assertions: [
    {probe: probe('/mixed-b'), status: 'passed'},
    {probe: probe('/mixed-b'), status: 'failed', signature: 'GET /b 500'},
  ]});
  assert.deepEqual(await at('/mixed-b')(), ['detected']);
  // An existing open incident is not resolved by a run whose same-probe evidence is pass + blocked.
  await runJob({environment: 'local', status: 'passed', assertions: [{probe: probe('/mixed-a'), status: 'passed'}, {probe: probe('/mixed-a'), status: 'blocked'}]});
  assert.deepEqual(await at('/mixed-a')(), ['detected']);
  // Other probes in the same run still resolve normally.
  await runJob({environment: 'local', status: 'passed', assertions: [{probe: probe('/mixed-a'), status: 'passed'}, {probe: probe('/mixed-a'), status: 'passed'}, {probe: probe('/mixed-b'), status: 'skipped'}]});
  assert.deepEqual(await at('/mixed-a')(), ['resolved']);
  assert.deepEqual(await at('/mixed-b')(), ['detected']);
});

test('a deferred pass does not resolve a probe that also failed or was blocked in the same run', async () => {
  await runJob({environment: 'local', status: 'failed', assertions: [{probe: probe('/deferred-mixed'), status: 'failed', signature: 'GET /d 500'}]});
  const candidate = {status: 'passed', summary: 'it', evidence: [], assertions: [{probe: probe('/deferred-mixed'), status: 'passed'}, {probe: probe('/deferred-mixed'), status: 'blocked'}]};
  const jobId = await runJob({environment: 'local', status: 'blocked', details: {evidencePending: true, verificationCandidate: candidate}, assertions: candidate.assertions});
  const fence = (await h.db.query('SELECT fence FROM jobs WHERE id=$1', [jobId])).rows[0].fence;
  assert.equal((await w.call('POST', '/api/v1/worker/finalize-evidence', {jobId, fence})).status, 200);
  assert.equal((await h.db.query("SELECT status FROM incidents WHERE location='/deferred-mixed'")).rows[0].status, 'detected');
});

test('an owner-approved Spec Sheet suppression dismisses matching failures with an audit record; expired or non-matching ones do not', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const manifest = {schemaVersion: 2, name: 'it-suppress', environments: [localEnv], suppressions: [
    {id: 'public-collections', match: {surface: 'web', defectClass: 'http-5xx', location: '/public/*'}, reason: 'Known upstream outage page, accepted by the owner until fixed', approvedBy: 'owner', approvedAt: today},
    {id: 'expired', match: {defectClass: 'http-5xx', location: '/old'}, reason: 'Was accepted for an earlier release only, now expired', approvedBy: 'owner', approvedAt: '2026-01-01', expiresAt: '2026-02-01'},
  ]};
  const p = await h.admin('POST', '/api/v1/projects', manifest);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const fail = (location: string) => runJob({project: p.body.id, environment: 'local', status: 'failed', assertions: [{probe: probe(location), status: 'failed', signature: 'GET /x 500'}]});
  await fail('/public/feed');
  await fail('/old');
  await fail('/private');
  const rows = (await h.db.query('SELECT location,status,resolution FROM incidents WHERE project_id=$1 ORDER BY location', [p.body.id])).rows;
  assert.deepEqual(rows.map(r => [r.location, r.status]), [['/old', 'detected'], ['/private', 'detected'], ['/public/feed', 'dismissed']]);
  assert.equal(rows[2].resolution.suppression, 'public-collections');
  assert.equal(rows[2].resolution.approvedBy, 'owner');
  assert.equal((await h.db.query("SELECT count(*)::int AS n FROM audit_events WHERE action='incident.suppress'")).rows[0].n, 1);
  await fail('/public/feed'); // recurrence stays dismissed and is counted
  assert.equal((await h.db.query("SELECT occurrence_count FROM incidents WHERE project_id=$1 AND location='/public/feed'", [p.body.id])).rows[0].occurrence_count, 2);
  const bad = await h.admin('POST', '/api/v1/projects', {...manifest, name: 'it-suppress-bad', suppressions: [{id: 'x', match: {defectClass: 'http-5xx', location: '/a'}, reason: 'short'}]});
  assert.notEqual(bad.status, 200, 'a suppression without approval metadata is refused');
});

test('a busy project never pushes the open findings or runs of a quiet one out of the lists', async () => {
  const quiet = (await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-quiet', environments: [localEnv]})).body.id;
  const busy = (await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-busy', environments: [localEnv]})).body.id;
  const incidents = (project: string, n: number, status: string, age: string) => h.db.query(
    `INSERT INTO incidents(id,project_id,fingerprint,title,kanban_stage,status,details,updated_at)
     SELECT gen_random_uuid(),$1::uuid,$1::text||$3::text||n,'t','triage',$3::text,'{}',now()-$4::interval FROM generate_series(1,$2::int) n`, [project, n, status, age]);
  await incidents(quiet, 130, 'detected', '2 days');
  await incidents(quiet, 3, 'dismissed', '2 days');
  await incidents(busy, 600, 'resolved', '1 minute');
  await h.admin('POST', '/api/v1/jobs', {projectId: quiet, engine: 'web', environment: 'local'});
  await h.db.query("UPDATE jobs SET created_at=now()-interval '2 days',status='cancelled' WHERE project_id=$1", [quiet]);
  const model = (await h.admin('POST', '/api/v1/jobs', {projectId: busy, engine: 'web', environment: 'local'})).body.id;
  await h.db.query(`INSERT INTO jobs(id,project_id,engine,input,max_attempts,environment_id,status) SELECT gen_random_uuid(),project_id,engine,input,max_attempts,environment_id,'cancelled' FROM jobs, generate_series(1,120) WHERE id=$1`, [model]);
  const {incidents: listed, jobs} = (await h.admin('GET', '/api/v1/overview')).body;
  const of = (rows: any[], project: string, status?: string) => rows.filter(r => r.project_id === project && (!status || r.status === status)).length;
  assert.deepEqual([of(listed, quiet, 'detected'), of(listed, quiet, 'dismissed'), of(listed, busy)], [130, 3, 100]);
  assert.equal(of(jobs, quiet), 1);
  assert.ok(jobs.length < 200 && listed.every((r: any) => !('place' in r)), 'still bounded, and rows keep their shape');
  const board = (await h.admin('GET', '/api/v1/projects/it-quiet/kanban')).body;
  assert.equal(board.columns.triage.filter((c: any) => c.itemType === 'incident' && c.status === 'detected').length, 130);
  const open = (await h.admin('GET', '/api/v1/incidents?open=true')).body;
  assert.deepEqual([of(open, quiet, 'detected'), of(open, busy)], [130, 0]);
});
