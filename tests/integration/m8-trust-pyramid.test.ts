import crypto from 'node:crypto';
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup, localEnv} from './harness.ts';

let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

before(async () => {
  h = await setup();
  w = await h.worker(['mobile-explore']);
  const p = await h.admin('POST', '/api/v1/projects', {
    schemaVersion: 2,
    name: 'it-m8-trust',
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
    knowledge: {memoryFile: 'targets/nepolive/MEMORY.md', skillsDir: 'targets/nepolive/skills'},
    featureMap: [
      {
        id: 'commerce-cart',
        name: 'Cart & Checkout',
        summary: 'Shopping cart and VAT checkout flow.',
        area: 'commerce',
        routes: ['/cart', '/checkout'],
        apiPrefixes: ['/api/v1/ecommerce/cart/'],
        keyControls: ['Cart', 'Checkout'],
        brdRuleIds: ['VAT-2052'],
        missionIds: [],
      },
    ],
  });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;

  await w.call('POST', '/api/v1/worker/heartbeat', {
    capabilities: {engines: ['mobile-explore']},
    devices: [{id: 'emulator-5554', platform: 'android', kind: 'emulator', avdName: 'ta-small-phone', info: {status: 'connected'}}],
  });
  const granted = await h.admin('POST', '/api/v1/devices/emulator-5554/grants', {packageName: 'com.nepolive.nepo_live.dev'});
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
});

after(() => h.teardown());

async function uploadJson(job: any, name: string, payload: unknown) {
  const bytes = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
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
      'x-artifact-mime': 'application/json',
      'x-artifact-sha256': sha(bytes),
    },
  });
  assert.equal(r.statusCode, 200, r.body);
}

test('M8: /knowledge exposes Feature Map and skillDrift audit for a project', async () => {
  const res = await h.admin('GET', '/api/v1/projects/it-m8-trust/knowledge');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(Array.isArray(res.body.featureMap), true);
  assert.equal(res.body.featureMap.length, 1);
  assert.equal(res.body.featureMap[0].id, 'commerce-cart');
  // Since this synthetic manifest declares only /cart & /checkout, other NepoLive skills must be surfaced honestly in skillDrift!
  assert.equal(Array.isArray(res.body.skillDrift), true);
  assert.ok(res.body.skillDrift.length > 0, 'expected drift findings against minimal synthetic catalog');
});

test('M8: /jobs/:id/replay returns precomputed Feature-annotated Statechart + temporalInvariants', async () => {
  const created = await h.admin('POST', '/api/v1/jobs', {
    projectId,
    engine: 'mobile-explore',
    environment: 'local',
    targetId: 'app-android',
    deviceId: 'emulator-5554',
    packageName: 'com.nepolive.nepo_live.dev',
    input: {buildJobId: crypto.randomUUID(), buildSha256: 'b'.repeat(64), strategy: 'rule'},
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const leased = await w.call('POST', '/api/v1/worker/lease', {});
  const job = leased.body.job;

  await uploadJson(job, 'explore-trace.json', [
    {step: 1, fromRoute: '/home', fromState: '/home#1', toRoute: '/cart', toState: '/cart#2', action: {kind: 'tap', label: 'Cart'}, changed: true, defects: []},
    {step: 2, fromRoute: '/cart', fromState: '/cart#2', toRoute: '/checkout', toState: '/checkout#3', action: {kind: 'tap', label: 'Checkout'}, changed: true, defects: ['vat-mismatch']},
  ]);
  await uploadJson(job, 'temporal-invariants.json', {
    checkedProperties: 5,
    passedProperties: 4,
    failedProperties: 1,
    properties: [],
    violations: [
      {
        propertyId: 'no-navigation-trap',
        kind: 'bounded-liveness',
        formula: 'G (back(nonRoot) -> F[<=3] (routeChange | stateChange))',
        severity: 'P2',
        route: '/checkout',
        violatingStepIndex: 1,
        windowStartStepIndex: 1,
        evidence: 'Back stuck on /checkout',
      },
    ],
  });

  const rep = await w.call('POST', '/api/v1/worker/result', {
    jobId: job.id,
    fence: job.fence,
    result: {status: 'failed', summary: 'm8-replay-it', evidence: [], assertions: []},
  });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));

  const replay = await h.admin('GET', `/api/v1/jobs/${job.id}/replay`);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.ok(replay.body.statechart, 'expected precomputed statechart');
  assert.equal(replay.body.statechart.nodes.length, 3);
  const checkoutNode = replay.body.statechart.nodes.find((n: any) => n.id === '/checkout');
  assert.equal(checkoutNode.featureName, 'Cart & Checkout');
  assert.equal(checkoutNode.status, 'defect');
  assert.ok(checkoutNode.badges.some((b: string) => b.includes('no-navigation-trap')));
  assert.match(replay.body.statechart.mermaid, /^stateDiagram-v2/);
  assert.equal(replay.body.temporalInvariants.violations.length, 1);
});
