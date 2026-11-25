import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  catalogCoverageItemSchema,
  mobileExploreInputSchema,
  parseProject,
  quarantinedTestPayloadSchema,
} from '../../packages/contracts/src/index.ts';
import {checkAdbCommand, DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {checkAnswer} from '../../packages/worker/src/repair/codex-review.ts';
import {
  MOBILE_EXPLORE_AI_MULTISTEP_SCHEMA,
  MOBILE_EXPLORE_AI_SCHEMA,
  parseAiMultiStepChoice,
} from '../../packages/worker/src/engines/flutter/explore-ai.ts';
import {
  ScreenGraph,
  classifyCatalogRoute,
  compileReplayYaml,
  detectDoubledSemanticsLabel,
  extractBridgeActions,
  extractPlatformActions,
  isDynamicContentLabel,
  materializeRoutePattern,
  routePatternMatches,
  type ExploreStepRecord,
} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {
  analyzeCorrelatedRequests,
  attributeFlutterExceptions,
  extractBoundedFlutterErrorLog,
  parseCorrelatedAccessLines,
} from '../../packages/worker/src/engines/flutter/explore-oracles.ts';
import {compileFlutterIntegrationTest} from '../../packages/worker/src/engines/flutter/promotion.ts';
import {
  assertPatrolTestPackage,
  buildPatrolInstrumentArgs,
  buildPatrolPermissionMatrix,
  inspectTargetPatrolSetup,
} from '../../packages/worker/src/engines/flutter/patrol.ts';
import {
  gfxinfoJankHistogram,
  resolveProfileTarget,
} from '../../packages/worker/src/engines/flutter/profile.ts';
import {root} from '../../packages/worker/src/config.ts';

test('IME-occluded action filtering hides controls under keyboard and triggers hide-keyboard fallback', () => {
  const imeFrame = {left: 0, top: 760, right: 720, bottom: 1280};
  const snap = {
    route: '/search',
    devicePixelRatio: 2,
    nodes: [
      // Visible text field above IME
      {id: 1, label: 'Search', hint: 'Search products', identifier: '', value: 'TA M1', rect: [20, 120, 700, 220] as [number, number, number, number], textField: true, focused: true, button: false, enabled: true, obscured: false, tap: true},
      // Bottom navigation tab occluded by IME (y: 1140..1260 overlaps imeFrame 760..1280)
      {id: 2, label: 'Shop', hint: '', identifier: '', rect: [140, 1140, 280, 1260] as [number, number, number, number], textField: false, focused: false, button: true, enabled: true, obscured: false, tap: true},
      // Bottom CTA partially intersecting IME (y: 720..820)
      {id: 3, label: 'Apply Filter', hint: '', identifier: '', rect: [40, 720, 680, 820] as [number, number, number, number], textField: false, focused: false, button: true, enabled: true, obscured: false, tap: true},
    ],
  };

  const withoutIme = extractBridgeActions(snap, {width: 720, height: 1280}, /logout/i);
  assert.equal(withoutIme.actions.length, 3);
  assert.equal(withoutIme.occludedByImeCount, 0);

  const withIme = extractBridgeActions(snap, {width: 720, height: 1280}, /logout/i, imeFrame);
  assert.equal(withIme.actions.length, 1);
  assert.equal(withIme.actions[0].label, 'Search');
  assert.equal(withIme.occludedByImeCount, 2);

  // Platform UIAutomator fallback also filters IME-occluded nodes.
  const platActions = extractPlatformActions([
    {box: {left: 20, top: 120, right: 700, bottom: 220}, labels: ['Search'], className: 'android.widget.EditText', focused: true},
    {box: {left: 140, top: 1140, right: 280, bottom: 1260}, labels: ['Shop'], className: 'android.widget.Button', focused: false},
  ], {width: 720, height: 1280}, /logout/i, imeFrame);
  assert.equal(platActions.length, 1);
  assert.equal(platActions[0].label, 'Search');

  // When only the already-filled focused text field is visible above IME, rule planner dismisses keyboard.
  const graph = new ScreenGraph();
  graph.observe('/search', '/search#1', withIme.actions, true, 0);
  const pick = graph.pickRuleAction({
    stateId: '/search#1',
    route: '/search',
    actions: withIme.actions,
    screenHeight: 1280,
    imeShown: true,
    step: 1,
  });
  assert.equal(pick.action.kind, 'hide-keyboard');
});

test('accessibility audit detects doubled semantics labels, unlabeled buttons and <48dp touch targets', () => {
  assert.equal(detectDoubledSemanticsLabel('Home Home'), 'Home');
  assert.equal(detectDoubledSemanticsLabel('Shop Now Shop Now'), 'Shop Now');
  assert.equal(detectDoubledSemanticsLabel('Home Home Tab 1 of 5'), 'Home');
  assert.equal(detectDoubledSemanticsLabel('Email Login'), undefined);
  assert.equal(detectDoubledSemanticsLabel('Skip intro'), undefined);

  const snap = {
    route: '/home',
    devicePixelRatio: 2,
    nodes: [
      {id: 1, label: 'Home Home', hint: '', identifier: '', rect: [10, 1140, 150, 1260] as [number, number, number, number], textField: false, focused: false, button: true, enabled: true, obscured: false, tap: true},
      {id: 2, label: '', hint: '', identifier: '', rect: [600, 140, 680, 220] as [number, number, number, number], textField: false, focused: false, button: true, enabled: true, obscured: false, tap: true},
      {id: 3, label: 'Close', hint: '', identifier: '', rect: [620, 80, 680, 140] as [number, number, number, number], textField: false, focused: false, button: true, enabled: true, obscured: false, tap: true},
    ],
  };
  const extracted = extractBridgeActions(snap, {width: 720, height: 1280}, /logout/i);
  assert.equal(extracted.doubledLabels.length, 1);
  assert.equal(extracted.doubledLabels[0].label, 'Home Home');
  assert.equal(extracted.doubledLabels[0].repeatedToken, 'Home');
  assert.equal(extracted.unlabeledInteractive, 1);
  assert.equal(extracted.unlabeledButtons.length, 1);
  assert.deepEqual(extracted.unlabeledButtons[0].center, [640, 180]);
  assert.equal(extracted.smallTouchTargets.length, 1);
  assert.equal(extracted.smallTouchTargets[0].label, 'Close');
  assert.equal(extracted.smallTouchTargets[0].widthDp, 30);
});

test('stableOnly compileReplayYaml rejects volatile feed/product strings and keeps deterministic chrome steps', () => {
  assert.equal(isDynamicContentLabel('Open sound: Mountain Folk by artist_99'), true);
  assert.equal(isDynamicContentLabel('Rs 1800.00'), true);
  assert.equal(isDynamicContentLabel('19858 Just watched'), true);
  assert.equal(isDynamicContentLabel('@ta_user_b'), true);
  assert.equal(isDynamicContentLabel('Home'), false);
  assert.equal(isDynamicContentLabel('Shop'), false);
  assert.equal(isDynamicContentLabel('Skip intro'), false);
  assert.equal(isDynamicContentLabel('TA M1'), false);

  const trace: ExploreStepRecord[] = [
    {step: 1, at: '2026-11-23T00:00:00Z', source: 'rule', fromRoute: '/home', fromState: '/home#1', action: {kind: 'tap', actionId: 'a0', label: 'Shop', center: [200, 1200], selector: 'Shop'}, toRoute: '/ecom-home', toState: '/ecom-home#1', changed: true},
    {step: 2, at: '2026-11-23T00:00:01Z', source: 'rule', fromRoute: '/ecom-home', fromState: '/ecom-home#1', action: {kind: 'tap', actionId: 'a1', label: 'Profile', center: [600, 1200], selector: 'Profile'}, toRoute: '/profile', toState: '/profile#1', changed: true},
    {step: 3, at: '2026-11-23T00:00:02Z', source: 'rule', fromRoute: '/profile', fromState: '/profile#1', action: {kind: 'tap', actionId: 'a2', label: 'Rs 1800.00', center: [360, 500], selector: 'Rs 1800.00'}, toRoute: '/product/:id', toState: '/product/:id#1', changed: true},
    {step: 4, at: '2026-11-23T00:00:03Z', source: 'rule', fromRoute: '/product/:id', fromState: '/product/:id#1', action: {kind: 'tap', actionId: 'a3', label: 'Buy Now', center: [360, 900], selector: 'Buy Now'}, toRoute: '/checkout', toState: '/checkout#1', changed: true},
  ];
  const stable = compileReplayYaml({pkg: 'internal.testingagent.pilot', name: 'Chrome journey', trace, stableOnly: true});
  assert.ok(stable && stable.valid);
  assert.equal(stable.stepsCount, 2);
  assert.equal(stable.skippedSteps, 1);
  assert.ok(stable.yaml.includes('"Shop"'));
  assert.ok(stable.yaml.includes('"Profile"'));
  assert.ok(!stable.yaml.includes('Rs 1800.00'));
  assert.ok(!stable.yaml.includes('Buy Now')); // Stopped prefix after volatile screen transition.
});

test('multi-step AI mini-plan schema validates 1-3 steps while preserving single-step compatibility', () => {
  const actions = [
    {id: 'f0', controlKey: 'textField:email', kind: 'textField' as const, label: 'Email', hint: 'Email', identifier: '', obscured: false, focused: false, enabled: true, box: {left: 20, top: 200, right: 700, bottom: 280}, center: [360, 240] as [number, number]},
    {id: 'f1', controlKey: 'textField:password', kind: 'textField' as const, label: 'Password', hint: 'Password', identifier: '', obscured: true, focused: false, enabled: true, box: {left: 20, top: 320, right: 700, bottom: 400}, center: [360, 360] as [number, number]},
    {id: 'b0', controlKey: 'button:signin', kind: 'button' as const, label: 'Sign In', hint: '', identifier: '', obscured: false, focused: false, enabled: true, box: {left: 20, top: 440, right: 700, bottom: 520}, center: [360, 480] as [number, number]},
  ];
  const multiRaw = {
    steps: [
      {kind: 'type', actionId: 'f0', inputText: '{{email}}', linkUrl: '', reason: 'Enter email'},
      {kind: 'type', actionId: 'f1', inputText: '{{password}}', linkUrl: '', reason: 'Enter password'},
      {kind: 'hide-keyboard', actionId: '', inputText: '', linkUrl: '', reason: 'Reveal submit button'},
    ],
    ambiguityTitle: '',
    ambiguitySummary: '',
    ambiguityBrdNote: '',
  };
  assert.deepEqual(checkAnswer(MOBILE_EXPLORE_AI_MULTISTEP_SCHEMA, multiRaw), multiRaw);
  const parsed = parseAiMultiStepChoice(multiRaw, actions, [], {email: 'qa@test.invalid', password: 'Synth!Password1'});
  assert.equal(parsed.actions.length, 3);
  assert.equal(parsed.actions[0].action.kind, 'type');
  assert.equal(parsed.actions[1].action.kind, 'type');
  assert.equal(parsed.actions[1].action.kind === 'type' ? parsed.actions[1].action.isSecret : false, true);
  assert.equal(parsed.actions[2].action.kind, 'hide-keyboard');

  // Single-step schema remains unchanged.
  assert.ok(MOBILE_EXPLORE_AI_SCHEMA.required.includes('kind'));
});

test('correlated API analyzer detects 2xx polling storms, slow endpoints and duplicate mutation bursts', () => {
  const runId = '467624ee-dfa4-4de6-be6b-71b398ac28ca';
  const lines: string[] = [];
  // 12 identical 2xx GET calls -> polling storm
  for (let i = 0; i < 12; i++) {
    lines.push(`2026-11-23T10:00:${String(i).padStart(2, '0')}.000Z INFO testingagent request method=GET path=/api/v1/notifications/unread/ status=200 duration_ms=42 testingagent_run=${runId}`);
  }
  // Slow endpoint >= 1500 ms
  lines.push(`2026-11-23T10:01:00.000Z INFO testingagent request method=GET path=/api/v1/feed/home/ status=200 duration_ms=1840 testingagent_run=${runId}`);
  // Slow endpoint 1150 ms (>= 1000 ms telemetry, < 1500 ms)
  lines.push(`2026-11-23T10:01:05.000Z INFO testingagent request method=GET path=/api/v1/catalog/items/ status=200 duration_ms=1150 testingagent_run=${runId}`);
  // Duplicate mutation burst within 800 ms + distinct POST tracking calls within 1.2s
  lines.push(`2026-11-23T10:02:00.100Z INFO testingagent request method=POST path=/api/v1/reels/1/view/ status=201 duration_ms=30 testingagent_run=${runId}`);
  lines.push(`2026-11-23T10:02:00.900Z INFO testingagent request method=POST path=/api/v1/reels/1/view/ status=201 duration_ms=28 testingagent_run=${runId}`);
  lines.push(`2026-11-23T10:02:01.200Z INFO testingagent request method=POST path=/api/v1/analytics/track/ status=200 duration_ms=18 testingagent_run=${runId}`);

  const parsed = parseCorrelatedAccessLines(lines.join('\n'), runId, 'ta_api');
  assert.equal(parsed.requests.length, 17);
  const report = analyzeCorrelatedRequests(parsed.requests, [
    {method: 'GET', path: '/api/v1/notifications/unread/'},
    {method: 'GET', path: '/api/v1/feed/home/'},
    {method: 'POST', path: '/api/v1/reels/{id}/view/'},
  ]);

  assert.equal(report.pollingStorms.length, 1);
  assert.equal(report.pollingStorms[0].path, '/api/v1/notifications/unread/');
  assert.equal(report.pollingStorms[0].count, 12);
  assert.equal(report.pollingStorms[0].peakIn60s, 12);

  // Slow once-a-minute refreshes (12 calls over 12 minutes) must NOT trigger a polling storm!
  const slowRefreshLines = Array.from({length: 12}, (_, m) =>
    `2026-11-23T10:${String(m).padStart(2, '0')}:00.000Z INFO testingagent request method=GET path=/api/v1/profile/ status=200 duration_ms=25 testingagent_run=${runId}`,
  );
  const slowParsed = parseCorrelatedAccessLines(slowRefreshLines.join('\n'), runId, 'ta_api');
  const slowReport = analyzeCorrelatedRequests(slowParsed.requests, [{method: 'GET', path: '/api/v1/profile/'}]);
  assert.equal(slowReport.pollingStorms.length, 0, 'once-a-minute refreshes over 12 minutes must not trigger false polling storm');

  // Prose containing repeated words must NOT trigger doubled semantics labels, while real tab labels still do.
  assert.equal(detectDoubledSemanticsLabel('Tap to view to view more details'), undefined);

  assert.equal(report.slowEndpoints.length, 2);
  assert.equal(report.slowEndpoints[0].path, '/api/v1/feed/home/');
  assert.equal(report.slowEndpoints[0].maxDurationMs, 1840);
  assert.equal(report.slowEndpoints[1].maxDurationMs, 1150);

  assert.ok(report.duplicateBursts.some(b => b.kind === 'same-mutation' && b.path === '/api/v1/reels/1/view/' && b.burstCount === 2 && b.windowMs === 800));
  assert.ok(report.duplicateBursts.some(b => b.kind === 'tracking-burst' && b.burstCount >= 2 && b.windowMs <= 2000));
});

test('timestamp-correlated Flutter exception attribution assigns exact route and bounds flutter-errors.log', () => {
  const log = [
    '1700000100.100  1234  1234 I flutter : TA_ROUTE /home',
    '1700000105.200  1234  1234 I flutter : TA_ROUTE /ecom-home',
    '1700000105.450  1234  1234 I flutter : ══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══',
    '1700000105.455  1234  1234 I flutter : The following ProviderException was thrown building EcomHomeScreen(dirty):',
    '1700000105.460  1234  1234 I flutter : No Firebase App \'[DEFAULT]\' has been created - call Firebase.initializeApp()',
    '1700000106.100  1234  1234 I flutter : ══╡ EXCEPTION CAUGHT BY WIDGETS LIBRARY ╞══',
    '1700000106.105  1234  1234 I flutter : The following ProviderException was thrown building EcomHomeScreen(dirty):',
    '1700000106.110  1234  1234 I flutter : No Firebase App \'[DEFAULT]\' has been created - call Firebase.initializeApp()',
    '1700000112.000  1234  1234 I flutter : TA_ROUTE /profile',
    '1700000113.000  1234  1234 I flutter : A RenderFlex overflowed by 24.5 pixels on the right.',
  ].join('\n');

  const attributed = attributeFlutterExceptions(log, 1700000100);
  assert.equal(attributed.length, 2);
  const ecomErr = attributed.find(e => e.route === '/ecom-home');
  const profErr = attributed.find(e => e.route === '/profile');
  assert.ok(ecomErr);
  assert.equal(ecomErr.defectClass, 'framework-exception');
  assert.equal(ecomErr.count, 2); // Deduplicated on /ecom-home!
  assert.ok(ecomErr.rootCause.includes('No Firebase App'));
  assert.ok(profErr);
  assert.equal(profErr.defectClass, 'overflow');
  assert.equal(profErr.count, 1);

  const bounded = extractBoundedFlutterErrorLog(log, 1700000100, 320);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= 320);
  assert.ok(bounded.includes('TA_ROUTE /ecom-home'));
  assert.ok(bounded.includes('truncated'));

  // Bridge TA_FLUTTER_ERROR chained with prevOnError banner must NOT double-count one exception as two assertions.
  const pairedLog = [
    '1700000200.000  1234  1234 I flutter : TA_ROUTE /shop',
    '1700000201.100  1234  1234 I flutter : TA_FLUTTER_ERROR No Firebase App [DEFAULT]',
    '1700000201.120  1234  1234 I flutter : Another exception was thrown: Instance of ErrorSummary',
  ].join('\n');
  const pairedAttr = attributeFlutterExceptions(pairedLog, 1700000200);
  assert.equal(pairedAttr.length, 1, 'TA_FLUTTER_ERROR + chained prevOnError banner must count once');
  assert.equal(pairedAttr[0].count, 1);
  assert.ok(pairedAttr[0].rootCause.includes('No Firebase App'));
});

test('213-route catalog param substitution, classification and manifest overlay SHA-256 verification', () => {
  const seeds = {id: '41', productId: '41', username: 'ta_user_b', orderId: '7'};
  const p1 = materializeRoutePattern('/product/:productId/reviews/:reviewId', seeds);
  assert.equal(p1.concretePath, '/product/41/reviews/41');
  assert.deepEqual(p1.substitutedParams, {productId: '41', reviewId: '41'});

  const p2 = materializeRoutePattern('/u/:username/order/:orderId([0-9]+)', seeds);
  assert.equal(p2.concretePath, '/u/ta_user_b/order/7');

  assert.equal(routePatternMatches('/product/:productId', '/product/:id'), true);
  assert.equal(routePatternMatches('/settings', '/welcome'), false);

  assert.equal(classifyCatalogRoute({pattern: '/settings', navigated: true, landedRoute: '/settings', newFlutterErrors: 0, newErrorSamples: []}).status, 'clean');
  assert.equal(classifyCatalogRoute({pattern: '/admin-only', navigated: true, landedRoute: '/home', newFlutterErrors: 0, newErrorSamples: []}).status, 'redirected');
  assert.equal(classifyCatalogRoute({pattern: '/checkout/confirm', navigated: true, landedRoute: '/checkout/confirm', newFlutterErrors: 1, newErrorSamples: ["type 'Null' is not a subtype of type 'CheckoutArgs' in type cast"]}).status, 'requires-extra');
  assert.equal(classifyCatalogRoute({pattern: '/broken', navigated: true, landedRoute: '/broken', newFlutterErrors: 1, newErrorSamples: ['RangeError (index): Invalid value']}).status, 'error');

  // Verify mobileExploreInputSchema M3 fields and catalogCoverageItemSchema.
  const input = mobileExploreInputSchema.parse({
    buildJobId: '467624ee-dfa4-4de6-be6b-71b398ac28ca',
    buildSha256: '05cf8438b662b25ecd5e4d3925be03fe24c8b4a938fadbf3b183a8814194c542',
    unauthPrePassSteps: 8,
    sweepAllRoutes: true,
    aiMultiStep: true,
    exportDartTest: true,
  });
  assert.equal(input.sweepAllRoutes, true);
  assert.equal(input.unauthPrePassSteps, 8);
  assert.ok(catalogCoverageItemSchema.parse({catalogKind: 'flutter-route', itemKey: '/settings', status: 'clean', source: 'catalog-sweep'}));

  // Verify targets/nepolive/project.json validates via parseProject AND overlay SHA-256 hashes match disk files!
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
  const parsed = parseProject(manifest);
  assert.equal(parsed.version, 2);
  const flutterTarget = parsed.value.targets.find(t => t.kind === 'flutter');
  assert.ok(flutterTarget && flutterTarget.kind === 'flutter');
  assert.equal(flutterTarget.explorer?.routeParamSeeds?.productId, '41');
  assert.equal(flutterTarget.explorer?.routeParamSeeds?.username, 'ta_user_b');

  const sha = (rel: string) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
  assert.equal(flutterTarget.buildOverlay?.sha256, sha(flutterTarget.buildOverlay!.patch));
  for (const f of flutterTarget.buildOverlay?.files ?? []) {
    if (f.sha256) assert.equal(f.sha256, sha(f.from), `SHA-256 mismatch for ${f.from}`);
  }
});

test('compileFlutterIntegrationTest exports secret-free Dart integration_test with meetsGuideline and watchPerformance', () => {
  const trace: ExploreStepRecord[] = [
    {step: 1, at: '2026-11-23T00:00:00Z', source: 'rule', fromRoute: '/home', fromState: '/home#1', action: {kind: 'tap', actionId: 'a0', label: 'Shop', center: [200, 1200], selector: 'Shop'}, toRoute: '/ecom-home', toState: '/ecom-home#1', changed: true},
    {step: 2, at: '2026-11-23T00:00:01Z', source: 'bootstrap', fromRoute: '/ecom-home', fromState: '/ecom-home#1', action: {kind: 'type', actionId: 'pw', label: 'Password', center: [360, 400], text: 'ULTRA_SECRET_PASS_999', isSecret: true, selector: {className: 'android.widget.EditText'}}, toRoute: '/ecom-home', toState: '/ecom-home#1', changed: false},
    {step: 3, at: '2026-11-23T00:00:02Z', source: 'rule', fromRoute: '/ecom-home', fromState: '/ecom-home#1', action: {kind: 'type', actionId: 'f0', label: 'Search', center: [360, 160], text: 'TA M1', selector: {className: 'android.widget.EditText'}}, toRoute: '/ecom-home', toState: '/ecom-home#2', changed: true},
    {step: 4, at: '2026-11-23T00:00:03Z', source: 'rule', fromRoute: '/ecom-home', fromState: '/ecom-home#2', action: {kind: 'scroll', direction: 'DOWN'}, toRoute: '/ecom-home', toState: '/ecom-home#3', changed: true},
  ];
  const exported = compileFlutterIntegrationTest({
    pkg: 'internal.testingagent.pilot',
    name: 'Quarantined Shop Journey',
    trace,
    clearState: false,
    deviceProfile: 'small-phone-360',
    requiresAuth: true,
  });
  assert.ok(exported && exported.valid);
  assert.equal(exported.stepsCount, 3);
  assert.equal(exported.skippedSteps, 1);
  assert.ok(exported.dart.includes('IntegrationTestWidgetsFlutterBinding.ensureInitialized()'));
  assert.ok(exported.dart.includes('binding.watchPerformance'));
  assert.ok(exported.dart.includes('meetsGuideline(androidTapTargetGuideline)'));
  assert.ok(exported.dart.includes('meetsGuideline(labeledTapTargetGuideline)'));
  assert.ok(exported.dart.includes('meetsGuideline(textContrastGuideline)'));
  assert.ok(!exported.dart.includes('ULTRA_SECRET_PASS_999'));
  assert.ok(exported.dart.includes("_findControl('Shop')"));
  assert.ok(exported.dart.includes('find.bySemanticsLabel'));
  assert.ok(exported.dart.includes('find.text'));
  assert.ok(exported.dart.includes("'TA M1'"));

  const payload = quarantinedTestPayloadSchema.parse({
    testKey: 'dart-journey-rule-small-phone-360',
    name: 'Quarantined Shop Journey',
    kind: 'integration-test',
    format: 'flutter-dart',
    deviceProfile: 'small-phone-360',
    requiresAuth: true,
    stepsCount: exported.stepsCount,
    content: exported.dart,
  });
  assert.equal(payload.format, 'flutter-dart');
});

test('Patrol adapter and DeviceBroker enforce strict <grantedPkg>.test allowlist and safe profiling commands', () => {
  const pkg = 'internal.testingagent.pilot';
  assert.equal(assertPatrolTestPackage(pkg, 'internal.testingagent.pilot.test'), 'internal.testingagent.pilot.test');

  // Fail-closed for every other package!
  for (const bad of [
    'internal.testingagent.pilot',
    'internal.testingagent.pilot.test2',
    'com.android.settings.test',
    'com.nepolive.nepo_live.test',
    'com.nepolive.nepo_live.dev.test',
  ]) {
    assert.throws(() => assertPatrolTestPackage(pkg, bad), (e: any) => e.policyBlocked && e.deviceCommandRefused);
  }

  const instArgs = buildPatrolInstrumentArgs({
    grantedPkg: pkg,
    runner: 'pl.leancode.patrol.PatrolJUnitRunner',
    targetTest: 'internal.testingagent.pilot.MainActivityTest',
  });
  assert.doesNotThrow(() => checkAdbCommand(instArgs, pkg));

  // DeviceBroker allows strictly scoped perfetto/atrace/pm path/am instrument and refuses unsafe variants.
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'which', 'perfetto'], pkg));
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'atrace', '--list_categories'], pkg));
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'atrace', '-t', '3', '-b', '4096', '-a', pkg, 'gfx', 'view'], pkg));
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'pm', 'path', `${pkg}.test`], pkg));

  for (const badArgs of [
    ['shell', 'am', 'instrument', '-w', 'com.android.settings.test/androidx.test.runner.AndroidJUnitRunner'],
    ['shell', 'am', 'instrument', '-w', `${pkg}.test.evil/Runner`],
    ['shell', 'am', 'instrument', '-w', '-e', 'cmd', ';id', `${pkg}.test/Runner`],
    ['shell', 'pm', 'path', 'com.android.chrome.test'],
    ['shell', 'atrace', '-t', '60', '-b', '4096', '-a', pkg, 'gfx'],
    ['shell', 'atrace', '-t', '3', '-b', '4096', '-a', 'com.android.chrome', 'gfx'],
    ['shell', 'which', 'su'],
  ]) {
    assert.throws(() => checkAdbCommand(badArgs, pkg), /Device command refused/, badArgs.join(' '));
  }
  assert.throws(() => checkAdbCommand(instArgs, null), /Device command refused/);

  const matrix = buildPatrolPermissionMatrix({notifications: 'allow', location: 'deny'});
  assert.equal(matrix.length, 2);
  assert.ok(matrix[0].androidPermissions.includes('android.permission.POST_NOTIFICATIONS'));

  // Honest target repo inspection without faking Patrol availability.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-patrol-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'pubspec.yaml'), 'name: sample\ndev_dependencies:\n  integration_test:\n    sdk: flutter\n');
    const info = inspectTargetPatrolSetup(tmpDir);
    assert.equal(info.pubspecFound, true);
    assert.equal(info.declaresPatrol, false);
    assert.equal(info.declaresIntegrationTest, true);
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('android-profile supports physical-device parity and computes gfxinfo jank histogram', async () => {
  // 1) Physical device resolves cleanly via resolveDeviceProfile without calling `emu avd name`.
  const physBroker = new DeviceBroker('R5CT309FAKE', 'internal.testingagent.pilot');
  const seenPhysCmds: string[][] = [];
  (physBroker as any).adb = async (args: string[]) => {
    seenPhysCmds.push(args);
    if (args[0] === 'get-state') return {code: 0, stdout: 'device\n', stderr: ''};
    if (args[0] === 'shell' && args[1] === 'dumpsys' && args[2] === 'window') {
      return {code: 0, stdout: '  init=1080x2400 420dpi cur=1080x2400\n', stderr: ''};
    }
    throw Error('Unexpected adb call for physical device: ' + args.join(' '));
  };
  const physRes = await resolveProfileTarget(physBroker);
  assert.equal(physRes.ok, true);
  if (physRes.ok) {
    assert.equal(physRes.deviceKind, 'physical');
    assert.ok(physRes.profile.startsWith('android-') || physRes.profile.includes('phone'));
  }
  assert.ok(!seenPhysCmds.some(c => c[0] === 'emu'));

  // 2) Emulator outside `ta-*` grant stays blocked; `ta-*` AVD is allowed.
  const badEmu = new DeviceBroker('emulator-5554', 'internal.testingagent.pilot');
  (badEmu as any).adb = async () => ({code: 0, stdout: 'Pixel_8_Personal\nOK\n', stderr: ''});
  const badRes = await resolveProfileTarget(badEmu);
  assert.equal(badRes.ok, false);

  const okEmu = new DeviceBroker('emulator-5556', 'internal.testingagent.pilot');
  (okEmu as any).adb = async () => ({code: 0, stdout: 'ta-small-phone\nOK\n', stderr: ''});
  const okRes = await resolveProfileTarget(okEmu);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.deviceKind, 'avd');
    assert.equal(okRes.profile, 'ta-small-phone');
  }

  // 3) gfxinfo framestats jank histogram computation.
  const framestatsSample = [
    'Number Missed Vsync: 2',
    '---PROFILEDATA---',
    'Flags,IntendedVsync,Vsync,OldestInputEvent,NewestInputEvent,HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,SyncQueued,SyncStart,IssueDrawCommandsStart,SwapBuffers,FrameCompleted',
    // 6ms frame (no vsync miss)
    '0,1000000000,1000100000,0,0,0,0,0,0,0,0,0,0,1006000000',
    // 12ms frame
    '0,2000000000,2000200000,0,0,0,0,0,0,0,0,0,0,2012000000',
    // 25ms janky frame (+ vsync slip 3ms)
    '0,3000000000,3003000000,0,0,0,0,0,0,0,0,0,0,3025000000',
    // 70ms severe jank frame
    '0,4000000000,4005000000,0,0,0,0,0,0,0,0,0,0,4070000000',
    '---PROFILEDATA---',
  ].join('\n');

  const hist = gfxinfoJankHistogram(framestatsSample, 1);
  assert.equal(hist.source, 'framestats');
  assert.equal(hist.totalFrames, 4);
  assert.equal(hist.jankyFrames, 2);
  assert.equal(hist.jankyPct, 50);
  assert.equal(hist.p50Ms, 12);
  assert.equal(hist.p95Ms, 70);
  assert.equal(hist.p99Ms, 70);
  assert.equal(hist.vsyncMisses, 2);
  assert.deepEqual(hist.buckets, {under8ms: 1, ms8to16: 1, ms16to33: 1, ms33to66: 0, over66ms: 1});
});
