import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './harness.ts';

/**
 * M2 coordinator integration: mobile-explore policy/grant enforcement, heavy-lane leasing,
 * screen_coverage attribution (`discovered_by = 'explorer'`), and zero-false-pass incident safety.
 */
let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string, envId: string;

before(async () => {
  h = await setup();
  w = await h.worker(['mobile-explore', 'mobile-flow']);
  const p = await h.admin('POST', '/api/v1/projects', {
    schemaVersion: 2,
    name: 'it-m2-mobile',
    environments: [{
      name: 'local',
      kind: 'local',
      origin: 'https://localhost:8443',
      tls: {allowSelfSigned: true},
      accounts: {userA: 'bao:testingagent/targets/it-m2/local/accounts/user-a'},
      safety: {allowMutatingHttp: true, allowClearState: true, allowedRepairPolicies: ['report']},
    }],
    targets: [{
      kind: 'flutter',
      id: 'app-android',
      environment: 'local',
      repo: 'app-repo',
      flavors: {dev: {packageName: 'com.nepolive.nepo_live.dev', entrypoint: 'lib/main_dev.dart'}},
      explorer: {enabled: true, maxSteps: 10, maxMinutes: 2, routeCatalogCount: 20},
    }],
    repos: [{id: 'app-repo', workspace: 'Test', path: 'app'}],
  });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
  envId = p.body.environments[0].id;
});

after(() => h.teardown());

test('mobile-explore requires an allowlisted package and explicit device grant, and rejects production/ungranted devices', async () => {
  await w.call('POST', '/api/v1/worker/heartbeat', {
    capabilities: {engines: ['mobile-explore', 'mobile-flow']},
    devices: [{id: 'emulator-5554', platform: 'android', kind: 'emulator', avdName: 'ta-small-phone', info: {status: 'connected'}}],
  });

  // Refused before grant.
  const deniedNoGrant = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'mobile-explore', environment: 'local', targetId: 'app-android',
    deviceId: 'emulator-5554', packageName: 'com.nepolive.nepo_live.dev',
  });
  assert.equal(deniedNoGrant.status, 403);

  // Refused for production package.
  const deniedProd = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'mobile-explore', environment: 'local', targetId: 'app-android',
    deviceId: 'emulator-5554', packageName: 'com.nepolive.nepo_live',
  });
  assert.ok(deniedProd.status >= 400 && deniedProd.status < 500);

  // Grant dev package on ta-small-phone.
  const grant = await h.admin('POST', '/api/v1/devices/emulator-5554/grants', {packageName: 'com.nepolive.nepo_live.dev'});
  assert.equal(grant.status, 200);
});

test('mobile-explore leases on heavy lane, records explorer coverage, opens confirmed defects and never falsely resolves open incidents', async () => {
  // Seed an open incident on /checkout from an earlier mobile-flow run.
  const flowJob = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'mobile-flow', environment: 'local', targetId: 'app-android',
    deviceId: 'emulator-5554', packageName: 'com.nepolive.nepo_live.dev',
  });
  assert.equal(flowJob.status, 200);
  const leasedFlow = await w.call('POST', '/api/v1/worker/lease', {lane: 'heavy'});
  assert.equal(leasedFlow.body.job.id, flowJob.body.id);
  await w.call('POST', '/api/v1/worker/result', {
    jobId: flowJob.body.id, fence: leasedFlow.body.job.fence,
    result: {
      status: 'failed', summary: 'checkout failed', evidence: [],
      assertions: [{probe: {surface: 'android', location: '/checkout', deviceProfile: 'small-phone-360', defectClass: 'control-visibility'}, status: 'failed', severity: 'P2', signature: 'missing-payment-step'}],
    },
  });

  // Queue mobile-explore.
  const created = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'mobile-explore', environment: 'local', targetId: 'app-android',
    deviceId: 'emulator-5554', packageName: 'com.nepolive.nepo_live.dev',
    input: {
      buildJobId: '467624ee-dfa4-4de6-be6b-71b398ac28ca',
      buildSha256: '05cf8438b662b25ecd5e4d3925be03fe24c8b4a938fadbf3b183a8814194c542',
      strategy: 'ai',
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.lane, 'heavy');

  // Light lane must not lease mobile-explore.
  const light = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.equal(light.body.job, null);

  const leased = await w.call('POST', '/api/v1/worker/lease', {lane: 'heavy'});
  assert.equal(leased.body.job.id, created.body.id);

  // Undeclared credential ref must still be refused (403) while engine itself is in CREDENTIAL_ENGINES.
  const badCred = await w.call('POST', `/api/v1/jobs/${created.body.id}/credentials`, {
    ref: 'bao:testingagent/targets/other-project/local/accounts/admin',
  }, {'x-job-fence': leased.body.job.fence});
  assert.equal(badCred.status, 403);
  assert.match(String(badCred.body.error), /not declared/i);

  // Complete with discovered coverage, one confirmed backend VAT defect, zero pass assertions, and one decision card.
  const complete = await w.call('POST', '/api/v1/worker/result', {
    jobId: created.body.id, fence: leased.body.job.fence,
    result: {
      status: 'failed',
      summary: 'Mobile exploration (ai) found 1 confirmed defect across 2 routes',
      evidence: [],
      coverage: [
        {surface: 'android', location: '/home', deviceProfile: 'small-phone-360', contentHash: 'aaa111'},
        {surface: 'android', location: '/checkout', deviceProfile: 'small-phone-360', contentHash: 'bbb222'},
      ],
      assertions: [{
        probe: {surface: 'api', location: 'GET /api/v1/ecommerce/cart/summary/', deviceProfile: 'small-phone-360', defectClass: 'brd-vat-mismatch'},
        status: 'failed', severity: 'P1', signature: 'vat-13-vs-10.40', title: 'VAT computed on original price instead of discounted price',
      }],
      details: {
        strategy: 'ai',
        falsePasses: 0,
        decisionCardsCount: 1,
        decisionCards: [{id: 'dc-1', title: 'Static VAT label?', screen: {route: '/checkout', stateId: '/checkout#bbb222'}}],
      },
    },
  });
  assert.equal(complete.status, 200);

  // Verify coverage recorded with discovered_by = 'explorer'.
  const covRows = (await h.db.query(
    "SELECT location, discovered_by FROM screen_coverage WHERE project_id=$1 AND environment_id=$2 AND surface='android' ORDER BY location",
    [projectId, envId],
  )).rows;
  assert.deepEqual(covRows, [
    {location: '/checkout', discovered_by: 'explorer'},
    {location: '/home', discovered_by: 'explorer'},
  ]);

  // Verify open incident on /checkout stayed open (zero false passes) and new P1 VAT incident was opened.
  const openIncidents = (await h.db.query(
    "SELECT defect_class, severity, status FROM incidents WHERE project_id=$1 ORDER BY defect_class",
    [projectId],
  )).rows;
  assert.deepEqual(openIncidents, [
    {defect_class: 'brd-vat-mismatch', severity: 'P1', status: 'detected'},
    {defect_class: 'control-visibility', severity: 'P2', status: 'detected'},
  ]);
});
