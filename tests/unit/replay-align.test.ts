import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alignReplaySteps,
  describeActionPlain,
  extractRouteSlugFromShotName,
  projectTapToImagePercent,
  routeToShotSlug,
} from '../../packages/contracts/src/replay-align.ts';

test('routeToShotSlug maps root to root and normalizes route paths', () => {
  assert.equal(routeToShotSlug('/'), 'root');
  assert.equal(routeToShotSlug(''), 'root');
  assert.equal(routeToShotSlug('/sign-in-with-user-id'), 'sign-in-with-user-id');
  assert.equal(routeToShotSlug('/view-product/:id'), 'view-product-id');
});

test('extractRouteSlugFromShotName extracts primary route slugs and ignores special shots', () => {
  assert.equal(extractRouteSlugFromShotName('shot-android-411x911dp-sign-in-with-user-id-3.png'), 'sign-in-with-user-id');
  assert.equal(extractRouteSlugFromShotName('shot-android-411x911dp-root-4.png'), 'root');
  assert.equal(extractRouteSlugFromShotName('shot-android-411x911dp-som-profile-8.png'), null);
  assert.equal(extractRouteSlugFromShotName('shot-android-411x911dp-adapt-1-3x-light-sign-up-16.png'), null);
  assert.equal(extractRouteSlugFromShotName('ux-android-411x911dp-sign-up.png'), null);
});

test('alignReplaySteps separates beforeShot and afterShot strictly without fabricating unrelated screenshots', () => {
  const screenshots = [
    {id: 's1', name: 'shot-android-411x911dp-welcome-1.png', url: '/api/v1/artifacts/s1'},
    {id: 's2', name: 'shot-android-411x911dp-sign-up-2.png', url: '/api/v1/artifacts/s2'},
    {id: 's3', name: 'shot-android-411x911dp-root-4.png', url: '/api/v1/artifacts/s3'},
    {id: 's4', name: 'shot-android-411x911dp-som-profile-8.png', url: '/api/v1/artifacts/s4'},
  ];
  const exploreReport = {
    screen: {width: 1080, height: 2392},
    graph: {
      nodes: [
        {stateId: '/welcome#a', route: '/welcome', screenshotRef: 'shot-android-411x911dp-welcome-1.png'},
        {stateId: '/sign-up#b', route: '/sign-up', screenshotRef: 'shot-android-411x911dp-sign-up-2.png'},
        {stateId: '/#c', route: '/', screenshotRef: 'shot-android-411x911dp-root-4.png'},
        {stateId: '/unshot#d', route: '/unshot', screenshotRef: null},
      ],
    },
    attributedExceptions: [
      {route: '/sign-up', defectClass: 'framework-exception', rootCause: 'Defunct element assertion'},
    ],
    oracles: [
      {id: 'vat-rule', kind: 'vat-discount-check', status: 'failed', summary: 'Discounted VAT mismatch'},
    ],
  };
  const trace = [
    {
      step: 1,
      source: 'bootstrap',
      fromRoute: '/welcome',
      fromState: '/welcome#a',
      action: {kind: 'tap', label: 'Skip intro', center: [889, 242]},
      toRoute: '/sign-up',
      toState: '/sign-up#b',
      changed: true,
    },
    {
      step: 2,
      source: 'rule',
      fromRoute: '/sign-up',
      fromState: '/sign-up#b',
      action: {kind: 'tap', label: 'Submit', center: [540, 1200]},
      toRoute: '/unshot',
      toState: '/unshot#d',
      changed: true,
    },
    {
      step: 3,
      source: 'rule',
      fromRoute: '/unshot',
      fromState: '/unshot#d',
      action: {kind: 'back'},
      toRoute: '/',
      toState: '/#other',
      changed: true,
    },
  ];
  const assertions = [
    {
      status: 'failed',
      fingerprint: 'fp1',
      details: {probe: {surface: 'android', location: '/', defectClass: 'ux-stuck-loader', deviceProfile: 'android-411x911dp'}, incidentId: 'inc-root'},
    },
    {
      status: 'failed',
      fingerprint: 'fp2',
      details: {probe: {surface: 'api', location: 'GET /api/v1/cart/summary/', defectClass: 'brd-vat-mismatch'}, incidentId: 'inc-api'},
    },
  ];

  const aligned = alignReplaySteps({trace, screenshots, exploreReport, assertions});
  assert.equal(aligned.steps.length, 3);

  // Step 1: Before is /welcome (exact-state), After is /sign-up (exact-state), tap marker is on /welcome
  assert.equal(aligned.steps[0].beforeShot?.artifact.id, 's1');
  assert.equal(aligned.steps[0].beforeShot?.quality, 'exact-state');
  assert.equal(aligned.steps[0].afterShot?.artifact.id, 's2');
  assert.equal(aligned.steps[0].afterShot?.quality, 'exact-state');
  assert.ok(aligned.steps[0].tapMarker);
  assert.ok(aligned.steps[0].defects.some(d => d.kind === 'exception' && d.route === '/sign-up'));

  // Step 2: /unshot has NO screenshot — must be null, never fabricated!
  assert.equal(aligned.steps[1].beforeShot?.artifact.id, 's2');
  assert.equal(aligned.steps[1].afterShot, null);

  // Step 3: '/' resolves via route-capture to shot-...-root-4.png and receives the '/' stuck-loader assertion
  assert.equal(aligned.steps[2].afterShot?.artifact.id, 's3');
  assert.equal(aligned.steps[2].afterShot?.quality, 'route-capture');
  assert.ok(aligned.steps[2].defects.some(d => d.incidentId === 'inc-root'));

  // API & oracle defects appear in runDefects so zero defects are hidden
  assert.ok(aligned.runDefects.some(d => d.incidentId === 'inc-api'));
  assert.ok(aligned.runDefects.some(d => d.kind === 'oracle'));
});

test('projectTapToImagePercent compensates for top-cropped physical device captures', () => {
  // Device screen 1080x2392, saved PNG cropped 191px from top -> 1080x2201
  const full = projectTapToImagePercent([540, 242], {width: 1080, height: 2392}, 1080, 2392);
  const cropped = projectTapToImagePercent([540, 242], {width: 1080, height: 2392}, 1080, 2201);
  assert.equal(full.xPct, 50);
  assert.equal(cropped.xPct, 50);
  // 242 / 2392 = 10.12%, whereas (242 - 191) / 2201 = 2.32%
  assert.ok(Math.abs(full.yPct - 10.12) < 0.1);
  assert.ok(Math.abs(cropped.yPct - 2.32) < 0.1);
});

test('describeActionPlain converts cryptic synthetic labels into readable English', () => {
  assert.equal(describeActionPlain({kind: 'tap', label: 'button@(860,200)'}), 'Tap "unlabeled button (@(860,200))"');
  assert.equal(describeActionPlain({kind: 'type', label: 'Email', isSecret: true, redactedText: '[REDACTED]'}), 'Enter secret into "Email"');
});
