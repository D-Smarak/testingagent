import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {setup, localEnv, stagingEnv} from './harness.ts';
import {createCampaign, onJobFinished} from '../../apps/coordinator/src/services/campaigns.ts';

/**
 * W10 X2.1 / X2.4 against a real Postgres: fenced world-graph merge and snapshot routes (synthetic lanes only, stale on
 * a new build, survives a new coordinator app on the same database), and a campaign's slot → pipeline progression.
 */
let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;
const envId = async (name: string) => (await h.db.query('SELECT id FROM environments WHERE project_id=$1 AND name=$2', [projectId, name])).rows[0].id;

async function runningJob(envName: string, engine = 'mobile-explore', input: object = {}) {
  const id = crypto.randomUUID(), fence = crypto.randomUUID();
  const env = await envId(envName);
  const kind = envName === 'local' ? 'local' : 'staging';
  await h.db.query("INSERT INTO jobs(id,project_id,engine,input,status,worker_id,fence,environment_id,policy_snapshot,lease_until) VALUES($1,$2,$3,$4,'running',$5,$6,$7,$8,now()+interval '90 seconds')",
    [id, projectId, engine, input, w.id, fence, env, {environment: envName, kind}]);
  return {id, fence};
}

before(async () => {
  h = await setup();
  w = await h.worker(['mobile-explore']);
  const p = await h.admin('POST', '/api/v1/projects', {schemaVersion: 2, name: 'it-w10-world', environments: [localEnv, stagingEnv]});
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
});
after(() => h.teardown());

const batch = (buildId: string, cells: string[]) => ({platform: 'android', buildFamily: 'android:internal.testingagent.pilot', buildId,
  cells: cells.map(stateId => ({stateId, route: '/' + stateId, untriedActions: 2})), edges: [{fromState: cells[0], toState: cells.at(-1), actionKey: 'tap|button#0@mid', changed: true}],
  recipes: [{stateId: cells.at(-1), steps: [{kind: 'tap', actionId: 'x', label: 'Open', center: [1, 1]}]}]});

test('world graph: fenced merge, lane refusal, stale on a new build', async () => {
  const job = await runningJob('local');
  const r = await w.call('POST', '/api/v1/worker/world/merge', {jobId: job.id, fence: job.fence, batch: batch('b1', ['home', 'post'])});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.cells, r.body.newEver.length, r.body.edges, r.body.recipes], [2, 2, 1, 1]);
  assert.equal((await w.call('POST', '/api/v1/worker/world/merge', {jobId: job.id, fence: crypto.randomUUID(), batch: batch('b1', ['home'])})).status, 403, 'wrong fence');
  const staging = await runningJob('staging');
  const denied = await w.call('POST', '/api/v1/worker/world/merge', {jobId: staging.id, fence: staging.fence, batch: batch('b1', ['home'])});
  assert.equal(denied.status, 403);
  assert.match(denied.body.error, /synthetic lanes/);
  const again = await w.call('POST', '/api/v1/worker/world/merge', {jobId: job.id, fence: job.fence, batch: batch('b2', ['home'])});
  assert.equal(again.body.buildChanged, true);
  assert.equal(again.body.staled, 1, 'post is stale on b2; home was revisited');
  const snap = await w.call('POST', '/api/v1/worker/world/snapshot', {jobId: job.id, fence: job.fence, platform: 'android', buildFamily: 'android:internal.testingagent.pilot'});
  assert.equal(snap.status, 200);
  assert.equal(snap.body.buildId, 'b2');
  assert.deepEqual(snap.body.known.find((k: any) => k.stateId === 'post').stale, true);
  assert.ok(snap.body.recipes.some((rc: any) => rc.stateId === 'post'));
  const summary = await h.admin('GET', `/api/v1/projects/${projectId}/world`);
  assert.equal(summary.body.families[0].cells, 2);
});

test('campaign: staging refused; local campaign plans slots, and a slot end runs the pipeline', async () => {
  await assert.rejects(createCampaign(h.db, {projectId, trigger: 'manual', triggerKey: 'manual:s', spec: {environment: 'staging', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 60}}, 'it'), /synthetic lanes/);
  const blocked = await createCampaign(h.db, {projectId, trigger: 'manual', triggerKey: 'manual:no-build', spec: {environment: 'local', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 60, devices: ['d1']}}, 'it');
  assert.equal(blocked.campaign.status, 'blocked');
  // A slot job that finished with no candidates: the gate is skipped, cluster/rank/board run, diagnosis skipped.
  const build = {buildJobId: crypto.randomUUID(), buildSha256: 'a'.repeat(64)};
  const c = await h.db.query("INSERT INTO campaigns(id,project_id,environment_id,trigger,trigger_key,platform,build_family,build_sha256,budget_device_minutes,slot_minutes,spec,status,created_by) VALUES($1,$2,$3,'manual','manual:it','android','android:internal.testingagent.pilot',$4,30,30,$5,'running','it') RETURNING id",
    [crypto.randomUUID(), projectId, await envId('local'), build.buildSha256, {environment: 'local', packageName: 'internal.testingagent.pilot', budgetDeviceMinutes: 30}]);
  const slotJob = await runningJob('local');
  const slotId = crypto.randomUUID();
  await h.db.query("INSERT INTO campaign_slots(id,campaign_id,ordinal,device_id,minutes,arm,status,job_id) VALUES($1,$2,0,'d1',30,'w10','enqueued',$3)", [slotId, c.rows[0].id, slotJob.id]);
  await h.db.query("UPDATE jobs SET status='passed',result=$2 WHERE id=$1", [slotJob.id, {status: 'passed', summary: 'ok', evidence: [], details: {reproCandidates: []}}]);
  assert.equal(await onJobFinished(h.db, slotJob.id), true);
  const stages = (await h.db.query('SELECT stage,status FROM campaign_stages WHERE slot_id=$1', [slotId])).rows;
  assert.deepEqual(Object.fromEntries(stages.map(s => [s.stage, s.status])), {gate: 'skipped', cluster: 'done', rank: 'done', board: 'done', diagnosis: 'skipped'});
  assert.equal((await h.db.query('SELECT status FROM campaigns WHERE id=$1', [c.rows[0].id])).rows[0].status, 'finished');
});
