import crypto from 'node:crypto';
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {GetObjectCommand} from '@aws-sdk/client-s3';
import {setup} from './harness.ts';
import {coverageRoutes, tick} from '../../apps/coordinator/src/services/scheduler.ts';
import {retentionPlan, retentionRun} from '../../apps/coordinator/src/services/retention.ts';
import {cooldowns, gateway, loadBreakers, modelRequest, quotas, setCooldown} from '../../apps/coordinator/src/models.ts';

/**
 * A5 coordinator behaviour: manifest schedules, idempotent slots, breakers (target, models, device), lanes, retention,
 * paid caps with zero-data-retention enforcement, and breaker persistence across restarts.
 */
let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string, envId: string;
const env = {name: 'local', kind: 'local', origin: 'http://127.0.0.1:9', healthPath: '/health'};
const manifest = (schedules: any[]) => ({schemaVersion: 2, name: 'it-a5', environments: [env],
  targets: [{kind: 'web', id: 'site', environment: 'local', routeSeeds: ['/a', '/b', '/c', '/d']}, {kind: 'api', id: 'api', environment: 'local'}], schedules});
const smoke = {name: 'smoke', cadence: 'smoke', environment: 'local', intervalMinutes: 20, jitterSeconds: 0,
  jobs: [{engine: 'web', target: 'site', coverageRoutes: 2}, {engine: 'ux-review'}, {engine: 'mobile-flow', packageName: 'com.nepolive.nepo_live.dev', device: 'emulator'}]};
const security = {name: 'security', cadence: 'security', environment: 'local', intervalMinutes: 360, jobs: [{engine: 'repo-secrets'}]};
const smokeIntervalMs = smoke.intervalMinutes * 60_000;
const firstTickMs = (Math.floor(Date.now() / smokeIntervalMs) + 1) * smokeIntervalMs + 5000;
const enable = (on: boolean) => h.admin('PUT', '/api/v1/settings/scheduler', {enabled: on});
const runs = async (name: string) => (await h.db.query('SELECT r.* FROM schedule_runs r JOIN schedules s ON s.id=r.schedule_id WHERE s.name=$1 ORDER BY r.slot_at', [name])).rows;

before(async () => {
  h = await setup();
  w = await h.worker(['web', 'ux-review', 'repo-secrets', 'mobile-flow', 'flutter-test', 'diagnose']);
  const p = await h.admin('POST', '/api/v1/projects', manifest([smoke, security]));
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
  envId = p.body.environments[0].id;
});
after(() => h.teardown());

test('manifest schedules sync on registration; undeclared schedules are disabled, not deleted', async () => {
  const list = (await h.admin('GET', '/api/v1/schedules')).body;
  assert.equal(list.scheduler.enabled, false);
  assert.deepEqual(list.schedules.filter((s: any) => s.project === 'it-a5').map((s: any) => [s.name, s.enabled]), [['security', true], ['smoke', true]]);
  const bad = await h.admin('POST', '/api/v1/projects', manifest([{...smoke, intervalMinutes: 600}]));
  assert.equal(bad.status, 400, 'a smoke cadence cannot run every 10 hours');
  assert.equal((await h.admin('POST', '/api/v1/projects', manifest([smoke]))).status, 200);
  const sec = (await h.db.query("SELECT enabled, declared FROM schedules WHERE name='security'")).rows[0];
  assert.deepEqual(sec, {enabled: false, declared: false});
  assert.equal((await h.admin('POST', '/api/v1/projects', manifest([smoke, security]))).status, 200);
});

test('slots are idempotent; coverage picks unvisited routes; a missing device skips the device job; the next slot waits for the previous run', async () => {
  assert.equal((await tick(h.db, {now: Date.now()})).ran, false, 'scheduler is off by default');
  await enable(true);
  await h.db.query("INSERT INTO screen_coverage(project_id,environment_id,surface,location,device_profile,last_visited_at,visit_count,discovered_by) VALUES($1,$2,'web','/a','web-desktop',now(),1,'scenario'),($1,$2,'web','/c','web-desktop',now()-interval '1 day',1,'scenario')", [projectId, envId]);
  const now = firstTickMs;
  const first = await tick(h.db, {now, random: () => 0});
  const slot = first.slots.find(s => s.schedule === 'smoke')!;
  assert.ok(slot, JSON.stringify(first));
  assert.equal(slot.status, 'enqueued');
  assert.equal(slot.jobs, 2);
  assert.match(slot.reason!, /mobile-flow: no connected emulator device/);
  const web = (await h.db.query("SELECT input, lane FROM jobs WHERE engine='web' AND schedule_run_id IS NOT NULL")).rows[0];
  assert.deepEqual(web.input.routes, ['/b', '/d'], 'never-visited seeds first');
  assert.equal(web.lane, 'light');
  // Same slot again (restart, second coordinator): nothing new is enqueued.
  await h.db.query("UPDATE schedules SET next_run_at=now() - interval '1 minute'");
  const again = await tick(h.db, {now: now + 60_000, random: () => 0});
  assert.ok(again.slots.every(s => s.status === 'duplicate'));
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM jobs WHERE schedule_run_id IS NOT NULL')).rows[0].n, 2 + 1);
  // Next slot while the previous run is still active.
  await h.db.query("UPDATE schedules SET next_run_at=now() - interval '1 minute' WHERE name='smoke'");
  const next = await tick(h.db, {now: now + smokeIntervalMs, random: () => 0});
  assert.equal(next.slots.find(s => s.schedule === 'smoke')!.reason, 'previous run still active');
});

test('lanes: a heavy-lane lease only receives heavy engines', async () => {
  const heavy = await w.call('POST', '/api/v1/worker/lease', {lane: 'heavy'});
  assert.equal(heavy.body.job.engine, 'repo-secrets');
  const light = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.ok(['web', 'ux-review'].includes(light.body.job.engine));
  // Multi-job heartbeat renews both leases.
  const hb = await w.call('POST', '/api/v1/worker/heartbeat', {capabilities: {engines: ['web', 'ux-review', 'repo-secrets', 'mobile-flow', 'flutter-test', 'diagnose']}, devices: [], jobs: [{jobId: heavy.body.job.id, fence: heavy.body.job.fence}, {jobId: light.body.job.id, fence: 'stale'}]});
  assert.equal(hb.body.jobs[heavy.body.job.id].active, true);
  assert.equal(hb.body.jobs[light.body.job.id].active, false);
  for (const j of [heavy.body.job, light.body.job]) await w.call('POST', '/api/v1/worker/result', {jobId: j.id, fence: j.fence, result: {status: 'passed', summary: 'it', evidence: [], details: {targetChecked: true}}});
});

test('a down target opens the environment breaker without a product incident; slots skip until it recovers', async () => {
  const before = (await h.db.query('SELECT count(*)::int AS n FROM incidents')).rows[0].n;
  const leased = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.ok(leased.body.job);
  await w.call('POST', '/api/v1/worker/result', {jobId: leased.body.job.id, fence: leased.body.job.fence, result: {status: 'blocked', summary: 'Target unavailable', evidence: [], details: {targetDown: true, targetChecked: true}}});
  assert.equal((await h.db.query('SELECT count(*)::int AS n FROM incidents')).rows[0].n, before, 'target down is infrastructure, not a product defect');
  const breaker = (await h.db.query("SELECT state, failures FROM circuit_breakers WHERE key=$1", ['target:' + envId])).rows[0];
  assert.deepEqual(breaker, {state: 'open', failures: 1});
  await h.db.query("UPDATE jobs SET status='cancelled' WHERE status IN ('queued','running')");
  await tick(h.db);
  await h.db.query("UPDATE schedules SET next_run_at=now() - interval '1 minute'");
  const skipped = await tick(h.db, {now: firstTickMs + 2 * smokeIntervalMs});
  assert.ok(skipped.slots.filter(s => s.status !== 'duplicate').every(s => s.status === 'skipped' && /target down/.test(s.reason ?? '')), JSON.stringify(skipped.slots));
  assert.ok(skipped.slots.some(s => s.status === 'skipped'));
  await h.db.query("UPDATE circuit_breakers SET next_probe_at=now() - interval '1 second'");
});

test('an open model breaker defers model jobs while deterministic jobs still run', async () => {
  await h.db.query("UPDATE schedule_runs SET status='passed'");
  await h.db.query("INSERT INTO circuit_breakers(key,state,failures,opened_at,next_probe_at,last_error) VALUES('models','open',3,now(),now()+interval '10 minutes','quota') ON CONFLICT(key) DO UPDATE SET state='open',next_probe_at=excluded.next_probe_at");
  await h.db.query("UPDATE schedules SET next_run_at=now() - interval '1 minute'");
  const r = await tick(h.db, {now: firstTickMs + 4 * smokeIntervalMs});
  const slot = r.slots.find(s => s.schedule === 'smoke')!;
  assert.equal(slot.status, 'enqueued', JSON.stringify(slot));
  assert.match(slot.reason!, /ux-review: model breaker open/);
  const engines = (await h.db.query("SELECT engine FROM jobs WHERE schedule_run_id=(SELECT r.id FROM schedule_runs r JOIN schedules s ON s.id=r.schedule_id WHERE s.name='smoke' AND r.slot_at=$1::timestamptz)", [slot.slot])).rows.map(x => x.engine);
  assert.deepEqual(engines, ['web']);
  await h.db.query("DELETE FROM circuit_breakers WHERE key='models'");
  await enable(false);
});

test('emulator grants exist only for TestingAgent-owned ta-* AVDs', async () => {
  await w.call('POST', '/api/v1/worker/heartbeat', {capabilities: {engines: ['mobile-flow']}, devices: [{id: 'emulator-5554', platform: 'android', kind: 'emulator', avdName: 'Pixel_Owner', info: {status: 'connected'}}]});
  const refused = await h.admin('POST', '/api/v1/devices/emulator-5554/grants', {packageName: 'com.nepolive.nepo_live.dev'});
  assert.equal(refused.status, 403);
  await w.call('POST', '/api/v1/worker/heartbeat', {capabilities: {engines: ['mobile-flow']}, devices: [{id: 'emulator-5554', platform: 'android', kind: 'emulator', avdName: 'ta-small-phone', info: {status: 'connected'}}]});
  assert.equal((await h.admin('POST', '/api/v1/devices/emulator-5554/grants', {packageName: 'com.nepolive.nepo_live.dev'})).status, 200);
  // The same serial later running an unknown AVD: the stored grant no longer counts.
  await w.call('POST', '/api/v1/worker/heartbeat', {capabilities: {engines: ['mobile-flow']}, devices: [{id: 'emulator-5554', platform: 'android', kind: 'emulator', info: {status: 'connected'}}]});
  const job = await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'mobile-flow', environment: 'local', deviceId: 'emulator-5554', packageName: 'com.nepolive.nepo_live.dev'});
  assert.equal(job.status, 403);
});

test('retention prunes only old passing evidence; incident, Phase 1 and newest evidence are kept; the row stays', async () => {
  const mk = async (status: string, ageDays: number, opts: {incident?: boolean; cls?: string} = {}) => {
    const id = crypto.randomUUID();
    await h.db.query("INSERT INTO jobs(id,project_id,engine,input,status,environment_id,created_at,updated_at) VALUES($1,$2,'web','{}',$3,$4,now()-make_interval(days => $5),now()-make_interval(days => $5))", [id, projectId, status, envId, ageDays]);
    const body = Buffer.from('evidence-' + id);
    const sha = crypto.createHash('sha256').update(body).digest('hex');
    const key = `jobs/${id}/${sha}/shot.png`;
    const {PutObjectCommand} = await import('@aws-sdk/client-s3');
    await h.s3.send(new PutObjectCommand({Bucket: h.bucket, Key: key, Body: body}));
    const artifact = crypto.randomUUID();
    await h.db.query("INSERT INTO artifacts(id,job_id,name,mime,sha256,size,object_key,status,retention_class,created_at) VALUES($1,$2,'shot.png','image/png',$3,$4,$5,'available',$6,now()-make_interval(days => $7))", [artifact, id, sha, body.length, key, opts.cls ?? 'standard', ageDays]);
    if (opts.incident) await h.db.query("INSERT INTO incidents(id,project_id,job_id,fingerprint,title,status) VALUES($1,$2,$3,$4,'open bug','detected')", [crypto.randomUUID(), projectId, id, 'fp-' + id]);
    return {job: id, artifact, key};
  };
  const oldPass = await mk('passed', 10);
  const oldFailWithIncident = await mk('failed', 10, {incident: true});
  const phase1 = await mk('passed', 30, {cls: 'phase1-preserved'});
  const recentPass = await mk('passed', 2);
  const newest = await mk('passed', 9);
  await h.db.query("UPDATE jobs SET updated_at=now() WHERE id=$1", [newest.job]);
  const plan = await retentionPlan(h.db, {projectName: 'it-a5'});
  assert.deepEqual(plan.items.map(i => i.id), [oldPass.artifact]);
  assert.equal(plan.keptReasons.incidentOpen, 1);
  const done = await retentionRun(h.db, h.s3, h.bucket, {projectName: 'it-a5'});
  assert.equal(done.pruned, 1);
  const row = (await h.db.query('SELECT status, pruned_at FROM artifacts WHERE id=$1', [oldPass.artifact])).rows[0];
  assert.equal(row.status, 'pruned');
  assert.ok(row.pruned_at);
  await assert.rejects(() => h.s3.send(new GetObjectCommand({Bucket: h.bucket, Key: oldPass.key})));
  for (const kept of [oldFailWithIncident, phase1, recentPass, newest]) await h.s3.send(new GetObjectCommand({Bucket: h.bucket, Key: kept.key}));
  assert.equal((await retentionPlan(h.db, {projectName: 'it-a5', standardDays: 0})).items.some(i => [phase1.artifact, oldFailWithIncident.artifact, newest.artifact].includes(i.id)), false);
  assert.equal((await retentionPlan(h.db, {projectName: 'it-a5', standardDays: 0, scheduledOnly: true})).items.length, 0, 'manual jobs are outside a scheduled-only prune');
});

test('paid calls need owner caps and zero-data-retention; DeepSeek is refused; paid OpenRouter calls are pinned to ZDR endpoints', async () => {
  const original = {...gateway};
  const sent: any[] = [];
  try {
    await h.db.query("UPDATE settings SET value=value||'{\"freeOnly\":false,\"dailyUsd\":0,\"monthlyUsd\":0,\"perJobUsd\":0,\"requireZdrForPaid\":true}'::jsonb WHERE key='budget'");
    await h.db.query("UPDATE settings SET value=$1 WHERE key='models'", [{triage: 'acme/paid', coding: 'acme/paid', vision: 'acme/paid', verification: 'acme/paid', escalation: 'acme/paid', deep: 'deepseek-api/deepseek-chat'}]);
    await h.db.query("INSERT INTO settings(key,value) VALUES('paidProviders',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [{deepseek: {enabled: true, baseUrl: 'https://api.deepseek.test', zdr: false, models: {'deepseek-chat': {prompt: 0.0000003, completion: 0.0000012, tools: true, image: false}}}}]);
    gateway.key = async () => 'sk-test-not-a-real-key';
    gateway.catalog = async () => ({data: [{id: 'acme/paid', pricing: {prompt: '0.000001', completion: '0.000002'}, supported_parameters: ['tools', 'tool_choice'], architecture: {input_modalities: ['text']}}]});
    gateway.send = async (_url, init) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({id: 'p', choices: [{message: {content: 'ok'}}], usage: {prompt_tokens: 10, completion_tokens: 2, cost: 0.00001}}), {status: 200});
    };
    const job = (await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'diagnose', environment: 'local'})).body.id;
    const ask = (model: string) => modelRequest(job, {model, max_tokens: 50, messages: [{role: 'user', content: 'x'}]}, {pool: h.db});
    await assert.rejects(() => ask('acme/paid'), /Daily model budget cap reached/);
    await assert.rejects(() => ask('deepseek-api/deepseek-chat'), /not-zero-data-retention/);
    assert.equal(sent.length, 0, 'no paid call without caps; no non-ZDR provider ever');
    await h.db.query("UPDATE settings SET value=value||'{\"dailyUsd\":1,\"monthlyUsd\":5,\"perJobUsd\":0.01}'::jsonb WHERE key='budget'");
    const r: any = await ask('acme/paid');
    assert.equal(r.testingagent.servedBy, 'acme/paid');
    assert.deepEqual([sent[0].provider.zdr, sent[0].provider.data_collection], [true, 'deny']);
    await h.db.query("UPDATE model_usage SET actual_usd=0.02 WHERE job_id=$1", [job]);
    await assert.rejects(() => ask('acme/paid'), /Per-job model budget cap reached/);
  } finally {
    Object.assign(gateway, original);
    await h.db.query("UPDATE settings SET value=value||'{\"freeOnly\":true,\"dailyUsd\":0,\"monthlyUsd\":0,\"perJobUsd\":0}'::jsonb WHERE key='budget'");
  }
});

test('model cooldowns and provider quotas survive a coordinator restart', async () => {
  setCooldown('acme/flaky:free', {until: Date.now() + 600_000, reason: 'failover:429'}, h.db);
  await h.db.query("INSERT INTO circuit_breakers(key,state,next_probe_at,last_error) VALUES('quota:openrouter','open',now()+interval '1 hour','free-models-per-day') ON CONFLICT(key) DO UPDATE SET state='open',next_probe_at=excluded.next_probe_at");
  await new Promise(r => setTimeout(r, 200));
  cooldowns.clear();
  quotas.openrouter.until = 0;
  assert.equal(await loadBreakers(h.db), 2);
  assert.ok(cooldowns.get('acme/flaky:free')!.until > Date.now());
  assert.ok(quotas.openrouter.until > Date.now());
  cooldowns.clear();
  quotas.openrouter.until = 0;
});

test('a repeatedly redirected route yields to an untried seed without recording page coverage', async () => {
  const job = await h.admin('POST', '/api/v1/jobs', {projectId, engine: 'web', environment: 'local', targetId: 'site'});
  assert.equal(job.status, 200);
  const probe = {surface: 'web', location: '/redirected', deviceProfile: 'web-desktop', defectClass: 'auth-redirect'};
  await h.db.query("INSERT INTO job_assertions(job_id,probe_key,status,details) VALUES($1,$2,'failed',$3)",
    [job.body.id, 'a'.repeat(64), {probe}]);
  assert.deepEqual(await coverageRoutes(h.db, projectId, envId, ['/redirected', '/untried'], 1, 'site'), ['/untried']);
  assert.deepEqual(await coverageRoutes(h.db, projectId, envId, ['/redirected', '/untried'], 2, 'site'), ['/untried', '/redirected']);
  assert.equal((await h.db.query("SELECT 1 FROM screen_coverage WHERE project_id=$1 AND location='/redirected'", [projectId])).rowCount, 0);
});
