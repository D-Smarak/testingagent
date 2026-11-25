import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {PutObjectCommand} from '@aws-sdk/client-s3';
import {root} from '../../apps/coordinator/src/config.ts';
import {setup} from './harness.ts';

/**
 * M3/M4/M5 coordinator platform integration:
 *  - Migration 0007 tables + completeJob persistence (decision cards, quarantined tests, catalog coverage, live OpenAPI seeds)
 *  - 4-column Kanban workflow board & incident stage transitions
 *  - Owner Decision Cards (`accept-rule` -> permanent BRD rule, `file-bug` -> incident, `defer` -> deferred)
 *  - Quarantine 3/3 verification gate, strict path/filename/symlink confinement, and rejection
 *  - BRD traceability matrix (manifest auto-seed + oracle outcomes + manual rule creation)
 *  - Unified full-catalog Coverage Ledger (Flutter + API + Web) & sweep enqueuing
 *  - Analytics, S3-backed Replay Inspector, and Markdown + JSON Handoff Gap Report
 */
let h: Awaited<ReturnType<typeof setup>>;
let w: Awaited<ReturnType<typeof h.worker>>;
let projectId: string;
let envId: string;
let tempTargetBase: string;
let tempFlowsRel: string;
let exploreJobId: string;

const PROJECT_NAME = 'it-m3-m4-m5';
const DEV_PKG = 'internal.testingagent.pilot';
const BUILD_JOB_ID = '11111111-2222-3333-4444-555555555555';
const BUILD_SHA = 'a'.repeat(64);

before(async () => {
  h = await setup();
  w = await h.worker(['api-contract', 'api-coverage', 'web', 'mobile-explore', 'android-profile']);

  tempTargetBase = fs.mkdtempSync(path.join(root, '.state', 'it-m345-flows-'));
  tempFlowsRel = path.relative(root, path.join(tempTargetBase, 'flows')).split(path.sep).join('/');

  const p = await h.admin('POST', '/api/v1/projects', {
    schemaVersion: 2,
    name: PROJECT_NAME,
    repos: [{id: 'app-repo', workspace: 'Test', path: 'app'}],
    environments: [{
      name: 'local',
      kind: 'local',
      origin: 'http://127.0.0.1:19999',
      accounts: {userA: 'bao:testingagent/targets/it-m345/local/accounts/user-a'},
      safety: {allowMutatingHttp: true, allowClearState: true, allowedRepairPolicies: ['report']},
    }],
    targets: [
      {kind: 'web', id: 'admin-web', environment: 'local', routeSeeds: ['/dashboard', '/orders', '/settings']},
      {kind: 'api', id: 'backend-api', environment: 'local', schemaPath: '/api/schema/'},
      {
        kind: 'flutter',
        id: 'app-android',
        environment: 'local',
        repo: 'app-repo',
        flavors: {dev: {packageName: DEV_PKG, entrypoint: 'lib/main_dev.dart'}},
        maestroFlowsDir: tempFlowsRel,
        explorer: {
          enabled: true,
          maxSteps: 12,
          maxMinutes: 2,
          routeCatalogCount: 10,
          oracles: [
            {
              kind: 'api-state-check',
              id: 'rule-vip-status',
              role: 'userA',
              method: 'GET',
              path: '/api/v1/vip/status/',
              expectStatus: [200],
              severity: 'P2',
              brdCitation: 'BRD UM-09 — VIP status check',
            },
            {
              kind: 'ui-route-check',
              id: 'rule-checkout-steps',
              routePattern: '/checkout',
              requireLabels: ['Shipping', 'Payment', 'Confirm'],
              forbidLabels: [],
              ambiguous: false,
              defectClass: 'brd-checkout-steps',
              severity: 'P1',
              title: 'Checkout must display 3 steps',
              brdCitation: 'BRD EC-07 — 3-step checkout',
            },
          ],
        },
      },
    ],
    invariants: [
      {
        id: 'no-cross-user-leak',
        statement: 'Authenticated users must never read or mutate another user private objects.',
        surfaces: ['api'],
        severity: 'P0',
      },
    ],
  });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  projectId = p.body.id;
  envId = p.body.environments[0].id;

  // Register a TestingAgent-owned emulator and grant the pilot package.
  await w.call('POST', '/api/v1/worker/heartbeat', {
    capabilities: {engines: ['api-contract', 'api-coverage', 'web', 'mobile-explore', 'android-profile']},
    devices: [{id: 'emulator-5554', platform: 'android', kind: 'emulator', avdName: 'ta-small-phone', info: {status: 'connected'}}],
  });
  const grant = await h.admin('POST', '/api/v1/devices/emulator-5554/grants', {packageName: DEV_PKG});
  assert.equal(grant.status, 200);
});

after(async () => {
  fs.rmSync(tempTargetBase, {recursive: true, force: true});
  await h.teardown();
});

test('migration 0007 tables exist and completeJob persists live OpenAPI seeds, catalog coverage, decision cards, and quarantined tests', async () => {
  // 1. api-contract seeds live OpenAPI operations into catalog_coverage as uncovered.
  const contractJob = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'api-contract', environment: 'local', targetId: 'backend-api',
  });
  assert.equal(contractJob.status, 200);
  const leasedContract = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.equal(leasedContract.body.job.id, contractJob.body.id);
  const doneContract = await w.call('POST', '/api/v1/worker/result', {
    jobId: contractJob.body.id,
    fence: leasedContract.body.job.fence,
    result: {
      status: 'passed',
      summary: 'Live OpenAPI schema scanned',
      evidence: [],
      details: {
        inventory: [{
          schemaPath: '/api/schema/',
          schemaSha256: 'b'.repeat(64),
          operations: [
            {method: 'GET', path: '/api/v1/items/'},
            {method: 'POST', path: '/api/v1/orders/'},
            {method: 'GET', path: '/api/v1/broken/'},
          ],
        }],
      },
    },
  });
  assert.equal(doneContract.status, 200);

  const seededOps = (await h.db.query("SELECT item_key, status FROM catalog_coverage WHERE project_id=$1 AND catalog_kind='api-op' ORDER BY item_key", [projectId])).rows;
  assert.deepEqual(seededOps, [
    {item_key: 'GET /api/v1/broken/', status: 'uncovered'},
    {item_key: 'GET /api/v1/items/', status: 'uncovered'},
    {item_key: 'POST /api/v1/orders/', status: 'uncovered'},
  ]);

  // 2. api-coverage updates catalog_coverage with 2xx/4xx/5xx outcomes and is permitted in CREDENTIAL_ENGINES.
  const covJob = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'api-coverage', environment: 'local', targetId: 'backend-api',
  });
  assert.equal(covJob.status, 200, JSON.stringify(covJob.body));
  const leasedCov = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.equal(leasedCov.body.job.id, covJob.body.id);

  // Undeclared credential ref should fail with "not declared" (not "Engine may not resolve credentials").
  const credCheck = await w.call('POST', `/api/v1/jobs/${covJob.body.id}/credentials`, {
    ref: 'bao:testingagent/targets/other/local/accounts/admin',
  }, {'x-job-fence': leasedCov.body.job.fence});
  assert.equal(credCheck.status, 403);
  assert.match(String(credCheck.body.error), /not declared/i);

  const doneCov = await w.call('POST', '/api/v1/worker/result', {
    jobId: covJob.body.id,
    fence: leasedCov.body.job.fence,
    result: {
      status: 'failed',
      summary: 'API coverage sweep completed: 1 5xx defect',
      evidence: [],
      assertions: [{
        probe: {surface: 'api', location: 'GET /api/v1/broken/', deviceProfile: 'any', defectClass: 'backend-5xx'},
        status: 'failed',
        severity: 'P1',
        signature: 'GET /api/v1/broken/:500',
        title: 'GET /api/v1/broken/ returned HTTP 500',
      }],
      details: {
        catalogCoverage: [
          {catalogKind: 'api-op', itemKey: 'GET /api/v1/items/', status: '2xx', source: 'api-coverage', statusCode: 200, durationMs: 42},
          {catalogKind: 'api-op', itemKey: 'POST /api/v1/orders/', status: '4xx', source: 'api-coverage', statusCode: 400, durationMs: 31},
          {catalogKind: 'api-op', itemKey: 'GET /api/v1/broken/', status: '5xx', source: 'api-coverage', statusCode: 500, durationMs: 88},
        ],
      },
    },
  });
  assert.equal(doneCov.status, 200);

  // 3. web job upserts covered web routes into catalog_coverage.
  const webJob = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'web', environment: 'local', targetId: 'admin-web',
  });
  assert.equal(webJob.status, 200);
  const leasedWeb = await w.call('POST', '/api/v1/worker/lease', {lane: 'light'});
  assert.equal(leasedWeb.body.job.id, webJob.body.id);
  const doneWeb = await w.call('POST', '/api/v1/worker/result', {
    jobId: webJob.body.id,
    fence: leasedWeb.body.job.fence,
    result: {
      status: 'passed',
      summary: 'Visited /dashboard',
      evidence: [],
      coverage: [{surface: 'web', location: '/dashboard', deviceProfile: 'web-desktop'}],
    },
  });
  assert.equal(doneWeb.status, 200);

  // 4. mobile-explore persists decision cards, quarantined tests, flutter catalog coverage, and oracle outcomes.
  const expJob = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'mobile-explore', environment: 'local', targetId: 'app-android',
    deviceId: 'emulator-5554', packageName: DEV_PKG,
    input: {buildJobId: BUILD_JOB_ID, buildSha256: BUILD_SHA, strategy: 'rule'},
  });
  assert.equal(expJob.status, 200);
  exploreJobId = expJob.body.id;

  const leasedExp = await w.call('POST', '/api/v1/worker/lease', {lane: 'heavy'});
  assert.equal(leasedExp.body.job.id, exploreJobId);

  const doneExp = await w.call('POST', '/api/v1/worker/result', {
    jobId: exploreJobId,
    fence: leasedExp.body.job.fence,
    result: {
      status: 'failed',
      summary: 'Explored 2 routes, 1 defect, 2 decision cards, 2 quarantined tests',
      evidence: [],
      coverage: [
        {surface: 'android', location: '/home', deviceProfile: 'small-phone-360'},
        {surface: 'android', location: '/checkout', deviceProfile: 'small-phone-360'},
      ],
      assertions: [{
        probe: {surface: 'android', location: '/checkout', deviceProfile: 'small-phone-360', defectClass: 'brd-checkout-steps'},
        status: 'failed',
        severity: 'P1',
        signature: 'rule-checkout-steps:missing-payment',
        title: 'Checkout missing payment step',
      }],
      details: {
        oracles: [
          {id: 'rule-vip-status', kind: 'api-state-check', status: 'passed', summary: 'VIP status endpoint returned 200'},
          {id: 'rule-checkout-steps', kind: 'ui-route-check', status: 'failed', summary: 'Missing Payment step label on /checkout'},
        ],
        catalogCoverage: [
          {catalogKind: 'flutter-route', itemKey: '/home', status: 'clean', source: 'mobile-explore', durationMs: 120},
          {catalogKind: 'flutter-route', itemKey: '/checkout', status: 'error', source: 'mobile-explore', durationMs: 240},
        ],
        decisionCards: [
          {
            id: 'card-vat-label',
            title: 'Should checkout show fixed tax label for exempt vendors?',
            screen: {route: '/checkout', stateId: '/checkout#abc123'},
            summary: 'Checkout rendered a static tax label on an exempt order; confirm whether this is expected or a bug.',
            minimalSteps: ['Open app', 'Navigate to /checkout'],
            screenshotRef: 'shot-checkout.png',
            apiObservation: {method: 'GET', path: '/api/v1/cart/summary/', status: 200, durationMs: 55},
            brdCitation: 'Tax rule section 12(3)',
            choices: [
              {id: 'file-bug', label: 'File as a bug', effect: 'file-bug'},
              {id: 'accept-rule', label: 'Accept as permanent rule', effect: 'accept-rule'},
              {id: 'defer', label: 'Defer decision', effect: 'defer'},
            ],
          },
          {
            id: 'card-empty-cart-404',
            title: 'Should empty cart return HTTP 404 instead of empty list?',
            screen: {route: '/cart', stateId: '/cart#def456'},
            summary: 'Opening an empty cart triggered HTTP 404 from the cart endpoint.',
            minimalSteps: ['Open app', 'Tap Cart tab'],
            apiObservation: {method: 'GET', path: '/api/v1/cart/', status: 404, durationMs: 22},
            brdCitation: 'Cart API spec silent on empty cart status',
            choices: [
              {id: 'file-bug', label: 'File as a bug', effect: 'file-bug'},
              {id: 'accept-rule', label: 'Accept 404 as expected', effect: 'accept-rule'},
            ],
          },
          {
            id: 'card-defer-me',
            title: 'Should promotional banner auto-advance every 3 seconds?',
            screen: {route: '/home', stateId: '/home#999'},
            summary: 'Banner carousel rotated automatically while exploring home screen.',
            minimalSteps: ['Open app', 'Wait 3s on /home'],
            brdCitation: 'No locked rule on carousel interval',
            choices: [
              {id: 'file-bug', label: 'File as a bug', effect: 'file-bug'},
              {id: 'defer', label: 'Defer to product review', effect: 'defer'},
            ],
          },
        ],
        quarantinedTests: [
          {
            testKey: 'repro-checkout-steps',
            name: 'Checkout 3-step repro journey',
            kind: 'defect-repro',
            format: 'maestro-yaml',
            deviceProfile: 'small-phone-360',
            requiresAuth: true,
            stepsCount: 4,
            originalSteps: 12,
            shrinkTrials: 6,
            content: 'appId: internal.testingagent.pilot\n---\n- launchApp\n- tapOn: "Checkout"\n',
          },
          {
            testKey: 'journey-home-dart',
            name: 'Home screen Flutter integration test',
            kind: 'integration-test',
            format: 'flutter-dart',
            deviceProfile: 'small-phone-360',
            requiresAuth: false,
            stepsCount: 3,
            content: 'import "package:flutter_test/flutter_test.dart";\nvoid main() {}\n',
          },
        ],
      },
    },
  });
  assert.equal(doneExp.status, 200);

  const cards = await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/decision-cards`);
  assert.equal(cards.status, 200);
  assert.equal(cards.body.length, 3);

  const quarantined = await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/quarantine`);
  assert.equal(quarantined.status, 200);
  assert.equal(quarantined.body.length, 2);
});

test('Kanban returns 4 unified columns and incident kanban stage moves cleanly', async () => {
  const board = await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/kanban`);
  assert.equal(board.status, 200);
  assert.deepEqual(Object.keys(board.body.columns).sort(), ['in_fix', 'needs_decision', 'resolved', 'triage']);
  assert.equal(board.body.columns.needs_decision.length, 3, '3 open decision cards');
  assert.equal(board.body.columns.triage.length, 4, '2 incidents + 2 quarantined tests');
  assert.equal(board.body.columns.in_fix.length, 0);
  assert.equal(board.body.columns.resolved.length, 0);

  const incItem = board.body.columns.triage.find((x: any) => x.itemType === 'incident');
  assert.ok(incItem);

  const moved = await h.admin('PATCH', `/api/v1/incidents/${incItem.id}/kanban`, {stage: 'in_fix'});
  assert.equal(moved.status, 200);
  assert.equal(moved.body.kanban_stage, 'in_fix');

  const boardAfter = await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/kanban`);
  assert.equal(boardAfter.body.columns.in_fix.length, 1);

  const badMove = await h.admin('PATCH', `/api/v1/incidents/${incItem.id}/kanban`, {stage: 'invalid_stage'});
  assert.equal(badMove.status, 400);
});

test('answering Decision Cards creates permanent BRD rules, files bugs, defers cleanly, and preserves answered status on upsert', async () => {
  const cards = (await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/decision-cards`)).body;
  const acceptCard = cards.find((c: any) => c.card_key === 'card-vat-label');
  const bugCard = cards.find((c: any) => c.card_key === 'card-empty-cart-404');
  const deferCard = cards.find((c: any) => c.card_key === 'card-defer-me');
  assert.ok(acceptCard && bugCard && deferCard);

  // 1. Accept as permanent BRD rule.
  const ansAccept = await h.admin('POST', `/api/v1/decision-cards/${acceptCard.id}/answer`, {
    choiceId: 'accept-rule',
    effect: 'accept-rule',
    note: 'Locked by product owner for standard checkout display.',
  });
  assert.equal(ansAccept.status, 200, JSON.stringify(ansAccept.body));
  assert.equal(ansAccept.body.card.status, 'accept-rule');
  assert.ok(ansAccept.body.card.created_rule_id);
  assert.equal(ansAccept.body.createdRule.source, 'owner-decision');

  // 2. File as bug -> creates incident in triage.
  const ansBug = await h.admin('POST', `/api/v1/decision-cards/${bugCard.id}/answer`, {
    choiceId: 'file-bug',
    effect: 'file-bug',
    note: 'Empty cart should return 200 with empty array.',
  });
  assert.equal(ansBug.status, 200, JSON.stringify(ansBug.body));
  assert.equal(ansBug.body.card.status, 'file-bug');
  assert.ok(ansBug.body.card.created_incident_id);
  assert.equal(ansBug.body.createdIncident.kanban_stage, 'triage');

  // 3. Defer (schema uses `defer`, DB status is `deferred`).
  const ansDefer = await h.admin('POST', `/api/v1/decision-cards/${deferCard.id}/answer`, {
    choiceId: 'defer',
    effect: 'defer',
  });
  assert.equal(ansDefer.status, 200, JSON.stringify(ansDefer.body));
  assert.equal(ansDefer.body.card.status, 'deferred');

  // Re-submitting same card_key from a later job must preserve answered status `accept-rule`.
  const retryJob = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'mobile-explore', environment: 'local', targetId: 'app-android',
    deviceId: 'emulator-5554', packageName: DEV_PKG,
    input: {buildJobId: BUILD_JOB_ID, buildSha256: BUILD_SHA, strategy: 'rule'},
  });
  const leased = await w.call('POST', '/api/v1/worker/lease', {lane: 'heavy'});
  await w.call('POST', '/api/v1/worker/result', {
    jobId: retryJob.body.id,
    fence: leased.body.job.fence,
    result: {
      status: 'passed',
      summary: 'Re-explored',
      evidence: [],
      details: {
        decisionCards: [{
          id: 'card-vat-label',
          title: 'Should checkout show fixed tax label for exempt vendors?',
          screen: {route: '/checkout', stateId: '/checkout#abc123'},
          summary: 'Updated summary on re-run after owner already answered.',
          minimalSteps: ['Open app', 'Navigate to /checkout'],
          brdCitation: 'Tax rule section 12(3)',
          choices: [
            {id: 'file-bug', label: 'File as a bug', effect: 'file-bug'},
            {id: 'accept-rule', label: 'Accept as permanent rule', effect: 'accept-rule'},
          ],
        }],
      },
    },
  });
  const reloaded = (await h.db.query('SELECT status, summary FROM decision_cards WHERE id=$1', [acceptCard.id])).rows[0];
  assert.equal(reloaded.status, 'accept-rule', 'answered status must be preserved on conflict');
  assert.match(reloaded.summary, /Updated summary/);
});

test('quarantine enforces strict 3/3 gate, blocks path/filename/symlink traversal, promotes valid files, and supports rejection', async () => {
  const list = (await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/quarantine`)).body;
  const yamlTest = list.find((t: any) => t.test_key === 'repro-checkout-steps');
  const dartTest = list.find((t: any) => t.test_key === 'journey-home-dart');
  assert.ok(yamlTest && dartTest);

  // Refused at 0/0.
  const pre0 = await h.admin('POST', `/api/v1/quarantine/${yamlTest.id}/promote`, {filename: 'checkout-repro.yaml'});
  assert.equal(pre0.status, 400);

  // Refused at 2/3 (not 100% consistent) and status remains quarantined.
  const ver2of3 = await h.admin('POST', `/api/v1/quarantine/${yamlTest.id}/verify`, {
    replayTrials: 3, replayPassed: 2, runs: [{ok: true}, {ok: true}, {ok: false}],
  });
  assert.equal(ver2of3.status, 200);
  assert.equal(ver2of3.body.status, 'quarantined');
  const pre2 = await h.admin('POST', `/api/v1/quarantine/${yamlTest.id}/promote`, {filename: 'checkout-repro.yaml'});
  assert.equal(pre2.status, 400);

  // Verified at 3/3 -> status becomes verified and moves to in_fix on Kanban.
  const ver3of3 = await h.admin('POST', `/api/v1/quarantine/${yamlTest.id}/verify`, {
    replayTrials: 3, replayPassed: 3, runs: [{ok: true}, {ok: true}, {ok: true}],
  });
  assert.equal(ver3of3.status, 200);
  assert.equal(ver3of3.body.status, 'verified');

  // Traversal & invalid filenames must be rejected with 400.
  for (const badName of ['../escape.yaml', '../../etc/passwd.yaml', 'sub/dir.yaml', 'bad.txt', 'UPPER.yaml', 'wrong.dart']) {
    const res = await h.admin('POST', `/api/v1/quarantine/${yamlTest.id}/promote`, {filename: badName});
    assert.equal(res.status, 400, `filename ${badName} must be rejected`);
  }

  // Symlink escaping repository root (dangling symlink) must be rejected with 400 without creating outside target.
  const flowsAbs = path.join(tempTargetBase, 'flows');
  fs.mkdirSync(flowsAbs, {recursive: true});
  const outsideTarget = path.join(os.tmpdir(), `ta-outside-${crypto.randomBytes(6).toString('hex')}.yaml`);
  const symlinkPath = path.join(flowsAbs, 'symlink-escape.yaml');
  fs.symlinkSync(outsideTarget, symlinkPath);
  const symRes = await h.admin('POST', `/api/v1/quarantine/${yamlTest.id}/promote`, {filename: 'symlink-escape.yaml'});
  assert.equal(symRes.status, 400, 'symlink target must be rejected');
  assert.equal(fs.existsSync(outsideTarget), false, 'outside symlink target must never be created');
  fs.unlinkSync(symlinkPath);

  // Worker role must be forbidden (403) from admin QA platform endpoints.
  const workerForbidden = await w.call('GET', `/api/v1/projects/${PROJECT_NAME}/kanban`);
  assert.equal(workerForbidden.status, 403);

  // Valid promotion writes file inside temp target dir and records repo-relative promoted_path.
  const promoted = await h.admin('POST', `/api/v1/quarantine/${yamlTest.id}/promote`, {
    filename: 'checkout-repro.yaml',
    note: 'Verified 3/3 on fresh restore',
  });
  assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
  assert.equal(promoted.body.status, 'promoted');
  assert.equal(promoted.body.promoted_path, `${tempFlowsRel}/checkout-repro.yaml`);
  const written = fs.readFileSync(path.join(flowsAbs, 'checkout-repro.yaml'), 'utf8');
  assert.match(written, /tapOn: "Checkout"/);

  // Re-submitting same test_key from a later job must preserve `promoted` status.
  const reRunJob = await h.admin('POST', '/api/v1/jobs', {
    projectId, engine: 'mobile-explore', environment: 'local', targetId: 'app-android',
    deviceId: 'emulator-5554', packageName: DEV_PKG,
    input: {buildJobId: BUILD_JOB_ID, buildSha256: BUILD_SHA, strategy: 'rule'},
  });
  const leasedReRun = await w.call('POST', '/api/v1/worker/lease', {lane: 'heavy'});
  await w.call('POST', '/api/v1/worker/result', {
    jobId: reRunJob.body.id,
    fence: leasedReRun.body.job.fence,
    result: {
      status: 'passed',
      summary: 'Re-explored with same testKey',
      evidence: [],
      details: {
        quarantinedTests: [{
          testKey: 'repro-checkout-steps',
          name: 'Checkout 3-step repro journey',
          kind: 'defect-repro',
          format: 'maestro-yaml',
          stepsCount: 5,
          content: 'appId: internal.testingagent.pilot\n---\n- launchApp\n- tapOn: "Checkout"\n',
        }],
      },
    },
  });
  const afterReRun = (await h.db.query('SELECT status, steps_count FROM quarantined_tests WHERE id=$1', [yamlTest.id])).rows[0];
  assert.equal(afterReRun.status, 'promoted', 'promoted status must be preserved on conflict');
  assert.equal(afterReRun.steps_count, 4, 'promoted test metadata and content must stay immutable on re-ingestion');

  // Rejecting the second quarantined test succeeds.
  const rejected = await h.admin('POST', `/api/v1/quarantine/${dartTest.id}/reject`, {note: 'Covered by existing widget test'});
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.status, 'rejected');
  assert.equal(rejected.body.reviewer_note, 'Covered by existing widget test');
});

test('BRD traceability auto-seeds manifest rules, includes owner-decision rules and oracle outcomes, and allows manual creation', async () => {
  const brd = await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/brd`);
  assert.equal(brd.status, 200, JSON.stringify(brd.body));

  const keys = brd.body.rules.map((r: any) => r.rule_key);
  assert.ok(keys.includes('no-cross-user-leak'), 'manifest invariant seeded');
  assert.ok(keys.includes('rule-vip-status'), 'manifest oracle with brdCitation seeded');
  assert.ok(keys.includes('rule-checkout-steps'), 'manifest ui-route-check oracle seeded');
  assert.ok(keys.some((k: string) => k.startsWith('owner-card-vat-label')), 'owner-decision rule present');

  const vipRule = brd.body.rules.find((r: any) => r.rule_key === 'rule-vip-status');
  assert.equal(vipRule.status, 'passing');
  assert.equal(vipRule.latestOracle.status, 'passed');

  const checkoutRule = brd.body.rules.find((r: any) => r.rule_key === 'rule-checkout-steps');
  assert.equal(checkoutRule.status, 'failing');
  assert.ok(checkoutRule.openIncidentsCount >= 1);

  const manual = await h.admin('POST', `/api/v1/projects/${PROJECT_NAME}/brd`, {
    ruleKey: 'UM-01-PASSWORD',
    title: 'Strong password policy',
    category: 'auth',
    requirement: 'Passwords must be at least 8 chars with upper, lower, digit, and special character.',
    citation: 'BRD UM-01',
    surface: 'android',
  });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.equal(manual.body.rule_key, 'UM-01-PASSWORD');
  assert.equal(manual.body.source, 'manual');
});

test('Unified Coverage Ledger aggregates Flutter + API + Web accurately and sweep endpoint queues jobs', async () => {
  const ledger = await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/coverage/ledger`);
  assert.equal(ledger.status, 200, JSON.stringify(ledger.body));

  const {flutterRoutes, apiOps, webRoutes} = ledger.body.summary;
  assert.deepEqual(flutterRoutes, {
    total: 10, covered: 1, attempted: 2, clean: 1, error: 1, redirected: 0, requiresExtra: 0, uncovered: 8, pct: 10,
  });
  assert.deepEqual(apiOps, {
    total: 3, covered: 3, ok2xx: 1, redirected: 0, validated4xx: 1, defect5xx: 1, error: 0, skipped: 0, uncovered: 0, pct: 100,
  });
  assert.deepEqual(webRoutes, {
    total: 3, covered: 1, error: 0, skipped: 0, uncovered: 2, pct: 33.33,
  });

  // Seed a passed debug flutter-build so sweep can auto-resolve buildJobId + buildSha256 + connected device.
  await h.db.query(
    `INSERT INTO jobs(id, project_id, engine, input, status, environment_id, result)
     VALUES($1, $2, 'flutter-build', '{}', 'passed', $3, $4)`,
    [BUILD_JOB_ID, projectId, envId, {status: 'passed', summary: 'APK built', evidence: [], details: {sha256: BUILD_SHA, mode: 'debug'}}],
  );

  const sweep = await h.admin('POST', `/api/v1/projects/${PROJECT_NAME}/coverage/sweep`, {surface: 'all'});
  assert.equal(sweep.status, 200, JSON.stringify(sweep.body));
  assert.equal(sweep.body.queued.length, 3, JSON.stringify(sweep.body));
  const engines = sweep.body.queued.map((q: any) => q.engine).sort();
  assert.deepEqual(engines, ['api-coverage', 'mobile-explore', 'web']);
  const mobileJob = sweep.body.queued.find((q: any) => q.engine === 'mobile-explore').job;
  assert.equal(mobileJob.input.sweepAllRoutes, true);
  assert.equal(mobileJob.input.buildJobId, BUILD_JOB_ID);
  assert.equal(mobileJob.device_id, 'emulator-5554');
});

test('Analytics, S3 Replay Inspector, and Markdown + JSON Handoff Gap Report return accurate data', async () => {
  // Seed one android-profile job and one model_usage row for analytics verification.
  const profId = crypto.randomUUID();
  await h.db.query(
    `INSERT INTO jobs(id, project_id, engine, input, device_id, status, environment_id, result)
     VALUES($1, $2, 'android-profile', '{}', 'emulator-5554', 'passed', $3, $4)`,
    [profId, projectId, envId, {
      status: 'passed', summary: 'Profiled', evidence: [],
      details: {profile: 'ta-small-phone', frames: 120, buildP95Ms: 8.2, rasterP95Ms: 11.4, totalP95Ms: 19.6, pssKiB: 210000, cpuPercent: 18.5},
    }],
  );
  await h.db.query(
    `INSERT INTO model_usage(id, job_id, model, status, reserved_usd, actual_usd, input_tokens, output_tokens)
     VALUES($1, $2, 'test/free:free', 'settled', 0, 0, 1200, 300)`,
    [crypto.randomUUID(), exploreJobId],
  );

  const analytics = await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/analytics`);
  assert.equal(analytics.status, 200, JSON.stringify(analytics.body));
  assert.ok(analytics.body.defects.total >= 2);
  assert.equal(analytics.body.defects.precisionPct, 100);
  assert.equal(analytics.body.performanceTimeline.length, 1);
  assert.equal(analytics.body.performanceTimeline[0].totalP95Ms, 19.6);
  assert.equal(analytics.body.models.totalCalls, 1);
  assert.equal(analytics.body.models.succeededCalls, 1, 'settled model_usage rows must count as succeeded');
  assert.equal(analytics.body.models.inputTokens, 1200);
  assert.equal(analytics.body.coverage.ledger.apiOps.total, 3);

  // Upload replay artifacts to the test S3 bucket for exploreJobId.
  const uploadArtifact = async (name: string, mime: string, body: string | Buffer) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const key = `jobs/${exploreJobId}/${sha}/${name}`;
    await h.s3.send(new PutObjectCommand({Bucket: h.bucket, Key: key, Body: buf, ContentType: mime}));
    await h.db.query(
      `INSERT INTO artifacts(id, job_id, name, mime, sha256, size, object_key, status)
       VALUES($1, $2, $3, $4, $5, $6, $7, 'available')`,
      [crypto.randomUUID(), exploreJobId, name, mime, sha, buf.length, key],
    );
  };
  await uploadArtifact('explore-trace.json', 'application/json', JSON.stringify([{step: 1, fromRoute: '/home', toRoute: '/checkout'}]));
  await uploadArtifact('replay-journey.yaml', 'text/yaml', 'appId: internal.testingagent.pilot\n---\n- launchApp\n');
  await uploadArtifact('accessibility-audit.json', 'application/json', JSON.stringify({smallTouchTargets: 1}));
  await uploadArtifact('shot-checkout.png', 'image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const replay = await h.admin('GET', `/api/v1/jobs/${exploreJobId}/replay`);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.job.id, exploreJobId);
  assert.equal(replay.body.trace.length, 1);
  assert.equal(replay.body.trace[0].toRoute, '/checkout');
  assert.match(replay.body.replayYaml, /launchApp/);
  assert.equal(replay.body.accessibilityAudit.smallTouchTargets, 1);
  assert.ok(replay.body.screenshotUrls['shot-checkout.png']);

  // Handoff Gap Report (JSON + Markdown).
  const handoff = await h.admin('GET', `/api/v1/projects/${PROJECT_NAME}/handoff-report`);
  assert.equal(handoff.status, 200, JSON.stringify(handoff.body));
  assert.equal(handoff.body.report.schema, 'testingagent.handoff.v1');
  assert.ok(handoff.body.report.openIncidentsCount >= 2);
  assert.equal(handoff.body.report.openDecisionCardsCount, 1, 'deferred card remains open in handoff report');
  assert.equal(handoff.body.report.coverage.flutterRoutes.total, 10);
  assert.equal(handoff.body.report.coverage.apiOps.defect5xx, 1);
  assert.match(handoff.body.markdown, /^# QA Handoff & Gap Report — it-m3-m4-m5/m);
  assert.match(handoff.body.markdown, /\| Flutter Routes \| 10 \| 1 \| 10% \|/);
  assert.match(handoff.body.markdown, /\| API Operations \| 3 \| 3 \| 100% \|/);

  // Markdown format query parameter returns raw text/markdown.
  const mdRes = await h.app.inject({
    method: 'GET',
    url: `/api/v1/projects/${PROJECT_NAME}/handoff-report?format=markdown`,
    headers: {authorization: 'Bearer ' + (await import('../../apps/coordinator/src/config.ts')).runtime.adminToken},
  });
  assert.equal(mdRes.statusCode, 200);
  assert.match(String(mdRes.headers['content-type']), /text\/markdown/);
  assert.match(mdRes.body, /## Open Confirmed Incidents/);
});
