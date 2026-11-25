import crypto from 'node:crypto';
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup, localEnv} from './harness.ts';
import {UX_RUBRIC_VERSION} from '../../packages/contracts/src/index.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;

const png = (seed: number) => {
  const head = Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008020000', 'hex');
  return Buffer.concat([head, Buffer.from([seed, seed, seed, seed])]);
};
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

before(async () => {
  h = await setup();
  w = await h.worker(['mobile-explore', 'ux-review']);
  const p = await h.admin('POST', '/api/v1/projects', {
    schemaVersion: 2,
    name: 'it-m6-ux',
    environments: [{
      ...localEnv,
      safety: {allowMutatingHttp: true, allowClearState: true, allowedRepairPolicies: ['report']},
    }],
    targets: [{
      kind: 'flutter',
      id: 'app-android',
      environment: 'local',
      repo: 'app-repo',
      flavors: {dev: {packageName: 'com.nepolive.nepo_live.dev', entrypoint: 'lib/main_dev.dart'}},
      explorer: {enabled: true, maxSteps: 10, maxMinutes: 2},
    }],
    repos: [{id: 'app-repo', workspace: 'Test', path: 'app'}],
  });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;

  await w.call('POST', '/api/v1/worker/heartbeat', {
    capabilities: {engines: ['mobile-explore', 'ux-review']},
    devices: [{id: 'emulator-5554', platform: 'android', kind: 'emulator', avdName: 'ta-small-phone', info: {status: 'connected'}}],
  });
  const granted = await h.admin('POST', '/api/v1/devices/emulator-5554/grants', {packageName: 'com.nepolive.nepo_live.dev'});
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
});
after(() => h.teardown());

async function lease(engine: string, input: any = {}) {
  const payload: any = {projectId, engine, environment: 'local', input};
  if (engine === 'mobile-explore') {
    payload.targetId = 'app-android';
    payload.deviceId = 'emulator-5554';
    payload.packageName = 'com.nepolive.nepo_live.dev';
  }
  const created = await h.admin('POST', '/api/v1/jobs', payload);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const l = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(l.body.job.id, created.body.id);
  return l.body.job;
}

const report = (job: any, result: any) =>
  w.call('POST', '/api/v1/worker/result', {jobId: job.id, fence: job.fence, result: {summary: 'm6-it', evidence: [], ...result}});

async function upload(job: any, name: string, bytes: Buffer) {
  const r = await h.app.inject({
    method: 'POST',
    url: `/api/v1/jobs/${job.id}/artifacts`,
    payload: bytes,
    headers: {
      authorization: 'Bearer ' + w.token,
      'x-job-fence': job.fence,
      'content-type': 'application/octet-stream',
      'x-artifact-size': String(bytes.length),
      'x-artifact-name': name,
      'x-artifact-mime': 'image/png',
      'x-artifact-sha256': sha(bytes),
    },
  });
  assert.equal(r.statusCode, 200, r.body);
  return JSON.parse(r.body).id as string;
}

test('M6: mobile-explore capturedScreens map into ux-review without job_assertions, and autoUxReview queues a linked job', async () => {
  const buildJobId = crypto.randomUUID();
  const explore = await lease('mobile-explore', {
    buildJobId,
    buildSha256: 'a'.repeat(64),
    strategy: 'rule',
    autoUxReview: true,
  });

  const shotHome = png(11);
  const shotCart = png(22);
  const idHome = await upload(explore, 'shot-small-phone-360-ecom-home-1.png', shotHome);
  const idCart = await upload(explore, 'shot-small-phone-360-cart-2.png', shotCart);

  // Clean mobile-explore job emits ZERO assertions (zero-false-passes), only `details.capturedScreens`.
  const rep = await report(explore, {
    status: 'passed',
    assertions: [],
    details: {
      capturedScreens: [
        {artifactName: 'shot-small-phone-360-ecom-home-1.png', route: '/ecom-home', stateId: '/ecom-home#abc', deviceProfile: 'small-phone-360', imeShown: false, displayMode: '1x-light'},
        {artifactName: 'shot-small-phone-360-cart-2.png', route: '/cart', stateId: '/cart#def', deviceProfile: 'small-phone-360', imeShown: false, displayMode: '1.3x-dark'},
      ],
    },
  });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));

  // Verify autoUxReview enqueued a linked ux-review job targeting the mobile-explore job.
  const ev = (await h.db.query("SELECT data FROM job_events WHERE job_id=$1 AND kind='auto_ux_review_queued'", [explore.id])).rows[0];
  assert.ok(ev?.data?.uxJobId, 'auto_ux_review_queued event should record linked uxJobId');

  // Lease the auto-queued ux-review job and verify both Android screenshots are mapped cleanly.
  const leased = await w.call('POST', '/api/v1/worker/lease', {});
  assert.equal(leased.body.job.id, ev.data.uxJobId);
  assert.equal(leased.body.job.engine, 'ux-review');
  const images = leased.body.job.uxInputs.images;
  assert.equal(images.length, 2, 'both clean Android screenshots should be offered via details.capturedScreens');
  const homeImg = images.find((i: any) => i.artifactId === idHome);
  const cartImg = images.find((i: any) => i.artifactId === idCart);
  assert.equal(homeImg.surface, 'android');
  assert.equal(homeImg.location, '/ecom-home');
  assert.equal(homeImg.displayMode, '1x-light');
  assert.equal(cartImg.surface, 'android');
  assert.equal(cartImg.location, '/cart');
  assert.equal(cartImg.displayMode, '1.3x-dark');

  // Complete ux-review with a v3 live Android finding (`broken-media-or-placeholder`) and verify incident + rubric v3 cache.
  const finding = {
    defectClass: 'broken-media-or-placeholder',
    severity: 'P2',
    box: {x: 80, y: 120, w: 280, h: 280},
    observed: 'Product image rendered as broken gray tile',
    whyBroken: 'Shopper cannot see product photo',
    confidence: 'high',
    confirmReason: 'Confirmed visible placeholder tile on crop',
  };
  const uxRes = await report(leased.body.job, {
    status: 'failed',
    assertions: [
      {
        probe: {surface: 'android', location: '/ecom-home', deviceProfile: 'small-phone-360', defectClass: 'ux-broken-media-or-placeholder'},
        status: 'failed',
        severity: 'P2',
        signature: 'ux:broken-media-or-placeholder:r0c0',
        title: 'Broken image or unrendered placeholder',
      },
    ],
    details: {
      reviews: [
        {sha256: sha(shotHome), conclusive: true, confirmed: [finding], rejected: 0},
        {sha256: sha(shotCart), conclusive: true, confirmed: [], rejected: 0},
      ],
    },
  });
  assert.equal(uxRes.status, 200, JSON.stringify(uxRes.body));

  const cacheRows = (await h.db.query('SELECT sha256, rubric_version FROM ux_reviews ORDER BY sha256')).rows;
  assert.equal(cacheRows.length, 2);
  assert.ok(cacheRows.every(r => r.rubric_version === UX_RUBRIC_VERSION));

  const inc = (await h.db.query("SELECT surface, location, defect_class, signature FROM incidents WHERE defect_class='ux-broken-media-or-placeholder'")).rows[0];
  assert.deepEqual(inc, {
    surface: 'android',
    location: '/ecom-home',
    defect_class: 'ux-broken-media-or-placeholder',
    signature: 'ux:broken-media-or-placeholder:r0c0',
  });
});

test('M6: autoUxReview skips cleanly when the models circuit breaker is open', async () => {
  await h.db.query(
    "INSERT INTO circuit_breakers(key,state,failures,opened_at,next_probe_at,last_error,updated_at) VALUES('models','open',3,now(),now()+interval '10 minutes','quota',now()) ON CONFLICT(key) DO UPDATE SET state='open',next_probe_at=now()+interval '10 minutes'",
  );
  const explore = await lease('mobile-explore', {
    buildJobId: crypto.randomUUID(),
    buildSha256: 'b'.repeat(64),
    strategy: 'rule',
    autoUxReview: true,
  });
  const shot = png(33);
  await upload(explore, 'shot-small-phone-360-home-1.png', shot);
  const rep = await report(explore, {
    status: 'passed',
    assertions: [],
    details: {
      capturedScreens: [
        {artifactName: 'shot-small-phone-360-home-1.png', route: '/home', deviceProfile: 'small-phone-360', imeShown: false},
      ],
    },
  });
  assert.equal(rep.status, 200);
  const skip = (await h.db.query("SELECT data FROM job_events WHERE job_id=$1 AND kind='auto_ux_review_skipped'", [explore.id])).rows[0];
  assert.equal(skip?.data?.reason, 'model-breaker-open');
  const queued = (await h.db.query("SELECT count(*)::int AS n FROM jobs WHERE engine='ux-review' AND status='queued'")).rows[0].n;
  assert.equal(queued, 0, 'no ux-review job should be queued while model breaker is open');
});
