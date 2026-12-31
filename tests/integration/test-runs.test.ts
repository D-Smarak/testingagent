import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {completeJob} from '../../apps/coordinator/src/services/results.ts';
import {advanceTestRun, startTestRuns, testRunTick} from '../../apps/coordinator/src/services/test-runs.ts';
import {setup, localEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
before(async () => {
  h = await setup();
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'app', environments: [localEnv], targets: [{kind: 'web', id: 'web', environment: 'local'}, {kind: 'api', id: 'api', environment: 'local'}]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
});
after(() => h.teardown());

const CLASS: Record<string, string> = {smoke: 'http-5xx', accessibility: 'a11y-violation', responsive: 'horizontal-overflow'};
const post = async (url: string, body: unknown = {}, status = 200) => {
  const r = await h.admin('POST', '/api/v1/test-runs' + url, body);
  assert.equal(r.status, status, JSON.stringify(r.body));
  return r.body;
};
const view = async (id: string) => (await h.admin('GET', '/api/v1/test-runs/' + id)).body;
const states = (r: any) => r.items.map((i: any) => `${i.testType}:${i.status}`);
const start = (...types: string[]) => post('', {project: 'app', select: {mode: 'types', types}});

/** Ends the current job of a run the way a worker does. */
async function finish(id: string, status: 'passed' | 'failed' | 'blocked') {
  const item = (await view(id)).items.find((i: any) => i.status === 'running');
  const fence = crypto.randomUUID();
  const job = (await h.db.query("UPDATE jobs SET status='running',fence=$2 WHERE id=$1 AND status='queued' RETURNING *", [item.jobId, fence])).rows[0];
  const c = await h.db.connect();
  try {
    await completeJob(c, job, {status, summary: 'test', evidence: [], assertions: status === 'blocked' ? [] : [
      {probe: {surface: 'web', location: '/', deviceProfile: 'web-desktop', defectClass: CLASS[item.testType]}, status, signature: 'x'}]}, fence);
  } finally { c.release(); }
}

test('a dry run shows order, time and policy refusals, and changes nothing', async () => {
  const plan = await post('/plan', {project: 'app', select: {mode: 'all'}});
  assert.equal(plan.items[0].testType, 'smoke');
  assert.match(plan.items.find((i: any) => i.testType === 'api-fuzz').reason, /Not permitted/);
  assert.equal(plan.totals.run + plan.totals.skip, plan.items.length);
  assert.ok(plan.totals.seconds > 0);
  assert.equal((await h.db.query('SELECT (SELECT count(*) FROM jobs)::int+(SELECT count(*) FROM test_runs)::int AS n')).rows[0].n, 0);
});

test('a test that no connected worker can run is left out with its reason; without a worker it stays in the plan', async () => {
  const types = {project: 'app', select: {mode: 'types', types: ['smoke', 'authorization']}};
  const actions = async () => Object.fromEntries((await post('/plan', types)).items.map((i: any) => [i.testType, i.action]));
  assert.deepEqual(await actions(), {smoke: 'run', authorization: 'run'});
  const w = await h.worker(['web']);
  const left = (await post('/plan', types)).items.find((i: any) => i.testType === 'authorization');
  assert.deepEqual([left.action, left.reason], ['skip', 'No connected worker can run api-authz']);
  await h.db.query("UPDATE workers SET last_seen=now()-interval '2 minutes' WHERE id=$1", [w.id]);
  assert.deepEqual(await actions(), {smoke: 'run', authorization: 'run'}, 'a worker that is gone says nothing');
});

test('one job at a time in the chosen order; findings decide the result; only failed ones run again', async () => {
  let r = await start('responsive', 'smoke');
  assert.deepEqual(states(r), ['responsive:running', 'smoke:pending']);
  await post('', {project: 'app', select: {mode: 'types', types: ['smoke']}}, 409);
  await testRunTick(h.db);
  assert.deepEqual(states(await view(r.id)), ['responsive:running', 'smoke:pending'], 'a tick starts nothing early');
  await finish(r.id, 'failed');
  await Promise.all([advanceTestRun(h.db, r.id), advanceTestRun(h.db, r.id)]);
  assert.deepEqual(states(await view(r.id)), ['responsive:failed', 'smoke:running']);
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n, 2, 'two ticks at once start one job');
  await finish(r.id, 'passed');
  await advanceTestRun(h.db, r.id);
  r = await view(r.id);
  assert.deepEqual([r.status, r.result, r.items[0].findings], ['finished', 'failed', 1]);
  await post(`/${r.id}/resume`, {}, 409);

  for (const select of [{mode: 'failed'}, {mode: 'failed', runId: r.id}]) {
    const plan = await post('/plan', {project: 'app', select});
    assert.deepEqual(plan.items.map((i: any) => i.testType), ['responsive']);
    assert.equal(plan.items[0].reason, 'Last time: failed');
  }
  const again = await post('', {project: 'app', select: {mode: 'failed'}});
  await finish(again.id, 'passed');
  await advanceTestRun(h.db, again.id);
  assert.equal((await view(again.id)).result, 'passed');
  await post('', {project: 'app', select: {mode: 'failed'}}, 400);
});

test('a stopped run goes on where it was; answers are kept', async () => {
  let r = await start('smoke', 'accessibility', 'responsive');
  await finish(r.id, 'passed');
  await advanceTestRun(h.db, r.id);
  r = await post(`/${r.id}/stop`);
  assert.deepEqual([r.status, ...states(r)], ['stopped', 'smoke:passed', 'accessibility:cancelled', 'responsive:pending']);
  assert.equal((await h.db.query('SELECT status FROM jobs WHERE id=$1', [r.items[1].jobId])).rows[0].status, 'cancelled');
  const [first, second] = [r.items[0].jobId, r.items[1].jobId];
  r = await post(`/${r.id}/resume`);
  assert.deepEqual(states(r), ['smoke:passed', 'accessibility:running', 'responsive:pending']);
  assert.equal(r.items[0].jobId, first);
  assert.notEqual(r.items[1].jobId, second);
  await post(`/${r.id}/stop`);
});

test('a lost job does not end the run, and a resume repeats only that test', async () => {
  let r = await start('smoke', 'accessibility');
  await h.db.query("UPDATE jobs SET status='interrupted' WHERE id=$1", [r.items[0].jobId]);
  await advanceTestRun(h.db, r.id);
  await finish(r.id, 'passed');
  await advanceTestRun(h.db, r.id);
  r = await view(r.id);
  assert.deepEqual([r.result, ...states(r)], ['incomplete', 'smoke:interrupted', 'accessibility:passed']);
  r = await post(`/${r.id}/resume`);
  assert.deepEqual(states(r), ['smoke:running', 'accessibility:passed']);
  // A coordinator that starts again finds the run by itself, without any event.
  await finish(r.id, 'passed');
  const stop = startTestRuns(h.db, undefined, () => {}, 60_000);
  for (let i = 0; i < 100 && (await view(r.id)).status === 'running'; i++) await new Promise(done => setTimeout(done, 50));
  stop();
  assert.equal((await view(r.id)).result, 'passed');
});

test('late evidence is waited for, and a failed job from outside a run keeps its input', async () => {
  const r = await start('smoke');
  assert.match(r.items[0].note, /Waiting for/, 'says that no worker is there');
  const id = r.items[0].jobId, evidence = JSON.stringify([{probe: {surface: 'web', location: '/', deviceProfile: 'web-desktop', defectClass: 'http-5xx'}, status: 'passed'}]);
  await h.db.query(`UPDATE jobs SET status='blocked',result=jsonb_build_object('details','{"evidencePending":true}'::jsonb,'assertions',$2::jsonb),updated_at=now() WHERE id=$1`, [id, evidence]);
  await advanceTestRun(h.db, r.id);
  assert.equal((await view(r.id)).items[0].status, 'running');
  await h.db.query("UPDATE jobs SET status='passed' WHERE id=$1", [id]);
  await advanceTestRun(h.db, r.id);
  assert.equal((await view(r.id)).result, 'passed');

  const project = (await h.db.query("SELECT id FROM projects WHERE name='app'")).rows[0].id;
  const job = (await h.admin('POST', '/api/v1/jobs', {projectId: project, testType: 'exploratory', environment: 'local', targetId: 'web', input: {useModel: false}})).body;
  await h.db.query("UPDATE jobs SET status='interrupted' WHERE id=$1", [job.id]);
  const plan = await post('/plan', {project: 'app', select: {mode: 'failed'}});
  assert.deepEqual(plan.items.map((i: any) => [i.testType, i.input]), [['exploratory', {useModel: false}]]);

  // A whole-project type counts once, by its newest job, although the older one named a target.
  // Such a job is refused now, but older databases have them, so the target is written directly.
  const refused = await h.admin('POST', '/api/v1/jobs', {projectId: project, testType: 'usability', environment: 'local', targetId: 'api'});
  assert.deepEqual([refused.status, refused.body.code], [403, 'target-kind-mismatch']);
  assert.match(refused.body.error, /start it without a target/);
  for (const [target, status] of [['api', 'blocked'], [null, 'interrupted']]) {
    const old = (await h.admin('POST', '/api/v1/jobs', {projectId: project, testType: 'usability', environment: 'local'})).body;
    await h.db.query('UPDATE jobs SET status=$2,target_id=$3 WHERE id=$1', [old.id, status, target]);
  }
  const usability = (await post('/plan', {project: 'app', select: {mode: 'failed'}})).items.filter((i: any) => i.testType === 'usability');
  assert.deepEqual(usability.map((i: any) => [i.targetId, i.reason]), [[null, 'Last time: interrupted']]);
});

test('group and change modes, times from earlier jobs, and bad requests', async () => {
  const group = await post('/plan', {project: 'app', select: {mode: 'group', groups: ['experience']}});
  assert.ok(group.items.some((i: any) => i.testType === 'accessibility' && i.action === 'run'));
  const changed = await post('/plan', {project: 'app', select: {mode: 'changed', files: ['src/pages/Home.tsx']}});
  assert.match(changed.items.find((i: any) => i.testType === 'smoke').reason, /src\/pages\/Home\.tsx/);
  await post('', {project: 'app', select: {mode: 'changed', files: ['README.md']}}, 400);
  await h.db.query("INSERT INTO job_events(job_id,kind,data) SELECT id,'leased','{}' FROM jobs WHERE test_type='smoke'");
  await h.db.query("UPDATE job_events SET created_at=(SELECT updated_at FROM jobs WHERE id=job_id)-interval '77 seconds' WHERE kind='leased'");
  const smoke = (await post('/plan', {project: 'app', select: {mode: 'types', types: ['smoke']}})).items[0];
  assert.deepEqual([smoke.seconds, smoke.secondsFrom, smoke.costUsd], [77, 'project', 0]);
  await post('/plan', {project: 'nobody', select: {mode: 'all'}}, 404);
  await post('/plan', {project: 'app', select: {mode: 'types', types: ['nonsense']}}, 400);
  await post('', {project: 'app', select: {mode: 'types', types: ['file-upload']}}, 400);
  const w = await h.worker(['web']);
  assert.equal((await w.call('POST', '/api/v1/test-runs/plan', {project: 'app', select: {mode: 'all'}})).status, 403);
});

test('jobs on an app with a saved state: a test type gets it alone, for every address of the app, and others wait', async () => {
  const fixtures = {restore: {script: 'targets/x/state.py', snapshot: 'fresh', beforeTestTypes: true}};
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'stateful', environments: [{...localEnv, fixtures}, {...localEnv, name: 'local-api', fixtures}],
    targets: [{kind: 'web', id: 'web', environment: 'local'}, {kind: 'api', id: 'api', environment: 'local-api'}]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const create = async (body: object) => {
    const r = await h.admin('POST', '/api/v1/jobs', {projectId: p.body.id, ...body});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return (await h.db.query('SELECT input FROM jobs WHERE id=$1', [r.body.id])).rows[0].input.resourceLeases;
  };
  const both = (mode: string) => ['local', 'local-api'].map(e => ({name: `fixture:stateful:${e}`, mode}));
  assert.deepEqual(await create({testType: 'smoke', environment: 'local', targetId: 'web'}), both('exclusive'));
  assert.deepEqual(await create({engine: 'web', environment: 'local', targetId: 'web', input: {mode: 'explore'}}), both('shared'));
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE project_id=$1", [p.body.id]);
});

test('a comparison asks the version before only about what failed, leaves incidents alone and reports what is new', async () => {
  const A = 'a'.repeat(40), B = 'b'.repeat(40);
  const fixtures = {version: {script: 'targets/x/version.py'}, restore: {script: 'targets/x/state.py', snapshot: 'fresh', beforeTestTypes: true}};
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'versions', environments: [{...localEnv, fixtures}], targets: [{kind: 'web', id: 'w', environment: 'local'}]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const {id} = await post('', {project: 'versions', select: {mode: 'types', types: ['smoke', 'responsive']}, compare: {base: A, head: B}});
  const seen: string[] = [];
  /** `/old` fails on both versions, `/new` only after the change; responsive finds nothing. */
  for (let n = 0; n < 10; n++) {
    const item = (await view(id)).items.find((i: any) => i.status === 'running');
    if (!item) break;
    const fence = crypto.randomUUID();
    const job = (await h.db.query("UPDATE jobs SET status='running',fence=$2 WHERE id=$1 AND status='queued' RETURNING *", [item.jobId, fence])).rows[0];
    seen.push(`${item.testType} ${item.side}${item.round} ${job.input.appVersion === A ? 'A' : job.input.appVersion === B ? 'B' : '?'}`);
    const at = (location: string, status: string) => ({probe: {surface: 'web', location, deviceProfile: 'web-desktop', defectClass: CLASS[item.testType]}, status, signature: 'x'});
    const bad = item.testType === 'smoke';
    const c = await h.db.connect();
    try {
      await completeJob(c, job, {status: bad ? 'failed' : 'passed', summary: 'test', evidence: [], assertions: bad ? [at('/old', 'failed'), at('/new', item.side === 'head' ? 'failed' : 'passed')] : [at('/', 'passed')]}, fence);
    } finally { c.release(); }
    await advanceTestRun(h.db, id);
  }
  assert.deepEqual(seen, ['smoke head1 B', 'responsive head1 B', 'smoke base1 A', 'smoke base2 A', 'smoke head2 B']);
  const r = await view(id);
  assert.deepEqual([r.status, r.result, r.comparison.counts], ['finished', 'failed', {new: 1, unclear: 0, unsteady: 0, old: 1}]);
  assert.deepEqual(r.comparison.findings.map((f: any) => [f.location, f.verdict]), [['/new', 'new'], ['/old', 'old']]);
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM incidents WHERE project_id=$1', [p.body.id])).rows[0].n, 0, 'incidents describe the normal version only');
  const failed = await post('/plan', {project: 'versions', select: {mode: 'failed', runId: id}});
  assert.deepEqual(failed.items.map((i: any) => i.testType), ['smoke'], 'the jobs on the version before are not repeated');
  await post('', {project: 'versions', select: {mode: 'failed'}}, 400);
});

test('next: the order comes from the jobs of this project, and dismissed findings count against a test', async () => {
  const next = async () => (await post('/plan', {project: 'learn', select: {mode: 'next', files: ['README.md']}}));
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'learn', environments: [localEnv], targets: [{kind: 'web', id: 'web', environment: 'local'}]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const at = (plan: any, type: string) => plan.items.findIndex((i: any) => i.testType === type);
  const r = await post('', {project: 'learn', select: {mode: 'types', types: ['smoke', 'accessibility', 'responsive']}});
  for (const status of ['passed', 'passed', 'failed'] as const) { await finish(r.id, status); await advanceTestRun(h.db, r.id); }
  const before = await next();
  assert.equal(before.items[0].testType, 'smoke');
  assert.match(before.items[at(before, 'responsive')].reason, /^1 new finding\(s\) in 1 run\(s\)$/);
  assert.ok(at(before, 'responsive') < at(before, 'accessibility'));
  assert.equal(before.change.files, 1);
  await h.db.query("UPDATE incidents SET status='dismissed' WHERE project_id=$1", [p.body.id]);
  const after = await next();
  assert.match(after.items[at(after, 'responsive')].reason, /^0 new finding\(s\) in 1 run\(s\); 1 finding\(s\) were dismissed$/);
  assert.ok(at(after, 'responsive') > at(after, 'accessibility'));
  const started = await post('', {project: 'learn', select: {mode: 'next', minutes: 5}}), planned = started.items.filter((i: any) => i.status !== 'skipped');
  assert.deepEqual([started.mode, planned[0].testType, planned[0].status], ['next', 'smoke', 'running']);
  assert.ok(planned.reduce((n: number, i: any) => n + i.estimateSeconds, 0) <= 300);
  assert.ok(started.items.some((i: any) => /Does not fit in 5 minutes/.test(i.reason)));
});

test('run findings expose counted evidence, prior incidents, and unanswered tests to admins', async () => {
  const before = await start('responsive');
  await finish(before.id, 'failed');
  await advanceTestRun(h.db, before.id);

  const run = await start('responsive', 'smoke', 'file-upload');
  await finish(run.id, 'failed');
  await advanceTestRun(h.db, run.id);
  const current = await view(run.id);
  const smoke = current.items.find((i: any) => i.testType === 'smoke');
  // A stored result can contain failures even if no incident was created.
  await h.db.query("UPDATE jobs SET status='failed',result=$2 WHERE id=$1", [smoke.jobId, {
    assertions: [
      {probe: {surface: 'web', location: '/status', defectClass: 'http-5xx'}, status: 'failed',
        title: 'Unexpected response', expected: 200, actual: {message: 'Bearer fixture-example', password: 'fixture-value'}},
      {probe: {surface: 'web', location: '/', defectClass: 'horizontal-overflow'}, status: 'failed'},
    ],
  }]);
  await advanceTestRun(h.db, run.id);
  const url = '/api/v1/test-runs/' + run.id + '/findings';
  const {status, body} = await h.admin('GET', url);
  assert.equal(status, 200);
  assert.deepEqual([body.result, body.occurrences, body.findings.length], ['failed', 2, 2]);
  assert.equal(body.findings[0].incident.seenBeforeRun, true);
  assert.deepEqual([body.findings[1].incident, body.findings[1].expected, body.findings[1].actual],
    [null, 200, {message: 'Bearer [REDACTED]', password: '[REDACTED]'}]);
  assert.ok(body.unanswered.some((t: any) => t.testType === 'file-upload' && t.status === 'skipped' && t.reason));
  const worker = await h.worker(['web']);
  assert.equal((await worker.call('GET', url)).status, 403);
});

test('a worker that connects after the start is asked again; an answer that arrives with the stop is kept', async () => {
  await h.db.query("UPDATE workers SET last_seen=now()-interval '2 minutes'");
  const r = await start('smoke', 'authorization'), w = await h.worker(['web']);
  await finish(r.id, 'passed');
  await advanceTestRun(h.db, r.id);
  const done = await view(r.id);
  assert.deepEqual([states(done), done.result, done.items[1].note], [['smoke:passed', 'authorization:blocked'], 'incomplete', 'No connected worker can run api-authz']);
  await h.db.query('DELETE FROM workers WHERE id=$1', [w.id]);

  const s = await start('smoke', 'responsive'), jobId = s.items[0].jobId, fence = crypto.randomUUID();
  const job = (await h.db.query("UPDATE jobs SET status='running',fence=$2 WHERE id=$1 RETURNING *", [jobId, fence])).rows[0], c = await h.db.connect();
  try {
    await c.query('BEGIN');
    await completeJob(c, job, {status: 'passed', summary: 'test', evidence: [], assertions: [{probe: {surface: 'web', location: '/', deviceProfile: 'web-desktop', defectClass: 'http-5xx'}, status: 'passed', signature: 'x'}]}, fence);
    const stopped = post(`/${s.id}/stop`);
    await new Promise(done => setTimeout(done, 300));
    await c.query('COMMIT');
    assert.deepEqual(states(await stopped), ['smoke:passed', 'responsive:pending']);
  } finally { c.release(); }
});
