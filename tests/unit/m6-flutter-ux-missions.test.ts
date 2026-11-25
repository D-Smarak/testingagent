import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UX_DEFECT_CLASSES,
  UX_RUBRIC_VERSION,
  mobileExploreInputSchema,
  mobileMissionSchema,
} from '../../packages/contracts/src/index.ts';
import {clampTextScale, parseUiHealthResult} from '../../packages/worker/src/android/flutter-bridge.ts';
import {checkAdbCommand} from '../../packages/worker/src/android/broker.ts';
import {describe as describeImage, filterFindings, type Image} from '../../packages/worker/src/engines/ux-review/index.ts';
import {pullToRefreshCoords, routePatternMatches} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {detectSilentApiFailures, evaluateUiHealthSnapshots} from '../../packages/worker/src/engines/flutter/explore-oracles.ts';
import {countInvalidActionIds, shouldUseSetOfMark} from '../../packages/worker/src/engines/flutter/explore-ai.ts';
import {M7Explore} from '../../packages/worker/src/engines/flutter/explore-m7.ts';
import {compactCandidates} from '../../packages/worker/src/shared/compact.ts';
import {gradeDecision} from '../../packages/worker/src/engines/tune/index.ts';
import {getPersonaMatrix} from '../../apps/coordinator/src/services/target-knowledge.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertLoopbackToxiproxyUrl,
  runFaultUxPass,
  toxicSpecForProfile,
} from '../../packages/worker/src/engines/flutter/fault-ux.ts';
import {
  compareReconciledValues,
  evaluatePersistedLabels,
  extractJsonPath,
  extractUiValue,
  parseLooseNumber,
  recordEntryRecipe,
  type EntryRecipe,
} from '../../packages/worker/src/engines/flutter/explore-missions.ts';

test('M6 6A: UX rubric v3 extends defect classes and live android describe() differs from headless flutter', () => {
  assert.equal(UX_RUBRIC_VERSION, 3);
  assert.ok(UX_DEFECT_CLASSES.includes('stuck-loading-or-empty'));
  assert.ok(UX_DEFECT_CLASSES.includes('broken-media-or-placeholder'));

  const androidImg: Image = {
    artifactId: 'a1',
    name: 'shot-small-phone-360-ecom-home-1.png',
    sha256: '1'.repeat(64),
    surface: 'android',
    location: '/ecom-home',
    deviceProfile: 'small-phone-360',
    sourceJobId: 'j1',
    displayMode: '1.3x-dark',
  };
  const androidCtx = describeImage(androidImg);
  assert.equal(androidCtx.keyboard, undefined, 'live Android shots must not draw headless simulated keyboard bands');
  assert.match(androidCtx.text, /Live on-device Android screenshot/);
  assert.match(androidCtx.text, /broken-media-or-placeholder/);
  assert.match(androidCtx.text, /1\.3x-dark/);

  const {kept} = filterFindings([
    {
      defectClass: 'stuck-loading-or-empty',
      severity: 'P2',
      box: {x: 100, y: 200, w: 300, h: 300},
      observed: 'Infinite spinner over blank list',
      whyBroken: 'User cannot see orders',
      confidence: 'high',
    },
  ]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].defectClass, 'stuck-loading-or-empty');
});

test('M6 6A: clampTextScale and parseUiHealthResult sanitize bridge uiHealth payloads', () => {
  assert.equal(clampTextScale(0.2), 0.85);
  assert.equal(clampTextScale(3.5), 2.0);
  assert.equal(clampTextScale(1.3), 1.3);
  assert.equal(clampTextScale(Number.NaN), 1.0);

  const parsed = parseUiHealthResult({
    route: '/ecom-home',
    devicePixelRatio: 2.75,
    viewport: {width: 392, height: 851},
    nodesVisited: 420,
    activeSpinners: {count: 1, samples: [{type: 'CircularProgressIndicator', rect: [150, 350, 210, 410]}]},
    clippedTexts: {count: 1, samples: [{text: 'Very long button title', rect: [10, 40, 410, 70], overflow: 'clip', didExceedMaxLines: true, overflowsViewport: true}]},
    brokenImages: {count: 1, samples: [{type: 'RenderImage', rect: [20, 120, 140, 240], width: 120, height: 120, reason: 'null-image'}]},
    rawErrorTexts: {count: 1, samples: [{text: 'DioException: connection timeout', rect: [12, 300, 360, 340]}]},
    displayOverrides: {textScale: 1.3, brightness: 'dark'},
  });
  assert.equal(parsed.route, '/ecom-home');
  assert.equal(parsed.activeSpinners.count, 1);
  assert.equal(parsed.clippedTexts.samples[0].overflowsViewport, true);
  assert.equal(parsed.brokenImages.samples[0].width, 120);
  assert.equal(parsed.rawErrorTexts.samples[0].text, 'DioException: connection timeout');
  assert.deepEqual(parsed.displayOverrides, {textScale: 1.3, brightness: 'dark'});
});

test('M6 6A: evaluateUiHealthSnapshots detects stuck loaders (>=5s, 0 requests), raw errors, broken images, and filters ellipsis', () => {
  const baseHealth = parseUiHealthResult({
    route: '/my-orders',
    viewport: {width: 360, height: 780},
    nodesVisited: 200,
    activeSpinners: {count: 1, samples: [{type: 'CircularProgressIndicator', rect: [160, 350, 200, 390]}]},
    clippedTexts: {
      count: 2,
      samples: [
        {text: 'Truncated title...', rect: [16, 80, 200, 100], overflow: 'ellipsis', didExceedMaxLines: true, overflowsViewport: false},
        {text: 'Checkout Now', rect: [260, 700, 390, 740], overflow: 'clip', didExceedMaxLines: true, overflowsViewport: true},
      ],
    },
    brokenImages: {count: 1, samples: [{type: 'RenderImage', rect: [20, 120, 120, 220], width: 100, height: 100, reason: 'null-image'}]},
    rawErrorTexts: {count: 1, samples: [{text: 'Null check operator used on a null value', rect: [20, 240, 320, 270]}]},
    displayOverrides: {textScale: null, brightness: null},
  });

  const audit = evaluateUiHealthSnapshots([
    {route: '/my-orders', stateId: '/my-orders#1', atMs: 10_000, displayMode: '1x-light', health: baseHealth},
    {route: '/my-orders', stateId: '/my-orders#1', atMs: 16_000, displayMode: '1x-light', health: baseHealth},
  ], []);

  assert.equal(audit.totals.rawErrorTexts, 1);
  assert.equal(audit.totals.brokenImages, 1);
  assert.equal(audit.totals.stuckLoaders, 1);
  assert.equal(audit.stuckLoaderFindings[0].durationMs, 6000);
  assert.equal(audit.totals.clippedTexts, 1, 'hard clip / viewport overflow is reported');
  assert.equal(audit.totals.ellipsizedTexts, 1, 'intentional in-viewport ellipsis is tracked separately without false defect');

  // When an active API request happens between spinner checks, do not flag as stuck.
  const loadingAudit = evaluateUiHealthSnapshots(
    [
      {route: '/my-orders', stateId: '/my-orders#1', atMs: 10_000, displayMode: '1x-light', health: baseHealth},
      {route: '/my-orders', stateId: '/my-orders#1', atMs: 16_000, displayMode: '1x-light', health: baseHealth},
    ],
    [{container: 'api', method: 'GET', path: '/api/v1/orders/', status: 200, durationMs: 400, timestampMs: 12_000}],
  );
  assert.equal(loadingAudit.totals.stuckLoaders, 0);
});

test('M6 6A: detectSilentApiFailures flags silent 4xx/5xx taps and ignores taps that show user error feedback', () => {
  const silent = detectSilentApiFailures(
    [
      {
        stepIndex: 3,
        route: '/view-product/:id',
        stateId: '/view-product/:id#a',
        actionKind: 'tap',
        actionLabel: 'Add to Cart',
        startedAtMs: 50_000,
        endedAtMs: 50_900,
        changed: false,
        beforeLabels: ['Product Title', 'Add to Cart'],
        afterLabels: ['Product Title', 'Add to Cart'],
        screenshotRef: 'shot-1.png',
      },
      {
        stepIndex: 4,
        route: '/view-product/:id',
        stateId: '/view-product/:id#a',
        actionKind: 'tap',
        actionLabel: 'Buy Now',
        startedAtMs: 60_000,
        endedAtMs: 60_900,
        changed: false,
        beforeLabels: ['Product Title', 'Buy Now'],
        afterLabels: ['Product Title', 'Buy Now', 'Product is out of stock'],
      },
    ],
    [
      {container: 'api', method: 'POST', path: '/api/v1/ecommerce/cart/items/', status: 400, durationMs: 35, timestampMs: 50_400},
      {container: 'api', method: 'POST', path: '/api/v1/ecommerce/cart/items/', status: 400, durationMs: 32, timestampMs: 60_300},
      {container: 'api', method: 'GET', path: '/api/v1/auth/me/', status: 401, durationMs: 10, timestampMs: 50_200},
    ],
  );
  assert.equal(silent.length, 1);
  assert.equal(silent[0].actionLabel, 'Add to Cart');
  assert.equal(silent[0].status, 400);
});

test('M6 6A: shouldUseSetOfMark triggers on stall-recovery or >=2 unlabeled controls, and M6 contracts validate cleanly', () => {
  const mkAction = (id: string, label: string) => ({
    id,
    controlKey: id,
    kind: 'button' as const,
    label,
    hint: '',
    identifier: '',
    obscured: false,
    focused: false,
    enabled: true,
    box: {left: 0, top: 0, right: 50, bottom: 50},
    center: [25, 25] as [number, number],
  });
  assert.equal(shouldUseSetOfMark('stall-recovery', []), true);
  assert.equal(shouldUseSetOfMark('new-route', [mkAction('a0', 'Home')]), false);
  assert.equal(shouldUseSetOfMark('new-route', [mkAction('a0', '[unlabeled icon]'), mkAction('a1', '')]), true);

  const parsedInput = mobileExploreInputSchema.parse({
    buildJobId: '11111111-1111-4111-8111-111111111111',
    buildSha256: 'a'.repeat(64),
    autoUxReview: true,
    missionIds: ['buyer-cart-vat-reconcile'],
    adaptabilityPass: true,
    faultProfile: 'slow-3g',
  });
  assert.equal(parsedInput.autoUxReview, true);
  assert.equal(parsedInput.adaptabilityPass, true);
  assert.equal(parsedInput.faultProfile, 'slow-3g');

  const parsedMission = mobileMissionSchema.parse({
    id: 'buyer-cart-vat-reconcile',
    name: 'Buyer Cart VAT Reconcile',
    goal: 'Search product, add to cart, and verify cart summary matches backend API',
    reconcileChecks: [{
      id: 'cart-total',
      apiPath: '/api/v1/ecommerce/cart/summary/',
      apiJsonPath: 'data.total',
      uiExtractRegex: 'Total\\s+([0-9.,]+)',
      title: 'Displayed cart total matches backend cart summary',
    }],
  });
  assert.equal(parsedMission.reconcileChecks.length, 1);
});

test('M6 6B: 3-way reconciliation helpers handle nested JSON, currency/Devanagari numbers, mismatches, and persistence', () => {
  const payload = {data: {total: 1040.5, items: [{name: 'TA M1', qty: 2}]}};
  assert.equal(extractJsonPath(payload, 'data.total'), 1040.5);
  assert.equal(extractJsonPath(payload, 'data.items.0.qty'), 2);
  assert.equal(extractJsonPath(payload, 'data.missing.field'), undefined);

  assert.equal(parseLooseNumber('Rs. 1,040.50'), 1040.5);
  assert.equal(parseLooseNumber('रु २५०'), 250);
  assert.equal(parseLooseNumber('no digits'), undefined);

  const uiVal = extractUiValue(['Shopping Cart', 'Subtotal: NPR 920', 'Total: Rs. 1,040.50'], '\\bTotal[^0-9]*([0-9][0-9,]*(?:\\.[0-9]{1,2})?)');
  assert.equal(uiVal, '1,040.50');
  assert.equal(compareReconciledValues(uiVal, 1040.5, 'numeric-eq', 0.01).pass, true);
  assert.equal(compareReconciledValues('Rs. 999.00', 1040.5, 'numeric-eq', 0.01).pass, false);
  assert.equal(compareReconciledValues(null, 1040.5, 'numeric-eq', 0.01).pass, false);
  assert.equal(compareReconciledValues('250 Diamonds', '250', 'contains').pass, true);
  assert.equal(compareReconciledValues('Approved', 'approved', 'exact').pass, true);

  const persistOk = evaluatePersistedLabels(['Wishlist', 'TA M1 VAT discounted 100->80'], ['TA M1']);
  assert.equal(persistOk.pass, true);
  const persistLost = evaluatePersistedLabels(['Wishlist is empty'], ['TA M1']);
  assert.equal(persistLost.pass, false);
  assert.deepEqual(persistLost.missingLabels, ['TA M1']);

  const recipes: EntryRecipe[] = [];
  recordEntryRecipe(recipes, '/ecom-home', '/view-product/:id', {kind: 'tap', actionId: 'a1', label: 'TA M1', center: [100, 200]});
  recordEntryRecipe(recipes, '/ecom-home', '/view-product/:id', {kind: 'tap', actionId: 'a1', label: 'TA M1', center: [100, 200]});
  assert.equal(recipes.length, 1, 'duplicate entry recipes are deduplicated');
});

test('M6 6C: DeviceBroker allowlist permits KEYCODE_SEARCH and swipe durations 350/650/750 while rejecting unsafe inputs', () => {
  const pkg = 'com.nepolive.nepo_live.dev';
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'input', 'keyevent', 'KEYCODE_SEARCH'], pkg));
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'input', 'swipe', '540', '600', '540', '1600', '350'], pkg));
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'input', 'swipe', '540', '600', '540', '1600', '650'], pkg));
  assert.doesNotThrow(() => checkAdbCommand(['shell', 'input', 'swipe', '540', '600', '540', '600', '750'], pkg));
  assert.throws(() => checkAdbCommand(['shell', 'input', 'keyevent', 'KEYCODE_HOME'], pkg), /not allowlisted/);
  assert.throws(() => checkAdbCommand(['shell', 'input', 'swipe', '540', '600', '540', '1600', '9999'], pkg), /not allowlisted/);
  assert.throws(() => checkAdbCommand(['shell', 'settings', 'put', 'system', 'font_scale', '1.3'], pkg), /not allowlisted/);

  for (const h of [780, 1080, 2400]) {
    const ptr = pullToRefreshCoords({width: 1080, height: h});
    assert.ok(ptr.y1 >= Math.ceil(h * 0.22), `pull-to-refresh y1=${ptr.y1} must stay >= 22% of height ${h}`);
    assert.ok(ptr.y2 > ptr.y1);
    assert.equal(ptr.durationMs, '650');
  }
});

test('M6 6C: fault-ux enforces loopback Toxiproxy and guarantees toxic cleanup in finally even on errors', async () => {
  assert.doesNotThrow(() => assertLoopbackToxiproxyUrl('http://127.0.0.1:18474'));
  assert.throws(() => assertLoopbackToxiproxyUrl('https://evil.example.com:8474'), /non-loopback/);
  assert.equal(toxicSpecForProfile('slow-3g').attributes.latency, 800);
  assert.equal(toxicSpecForProfile('timeout').attributes.timeout, 12000);

  const calls: {method: string; url: string}[] = [];
  const fakeFetch = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({method, url});
    if (url.endsWith('/proxies')) return {ok: true, status: 200, json: async () => ({nepolive_api: {enabled: true}}), text: async () => ''};
    return {ok: true, status: 200, json: async () => ({}), text: async () => ''};
  };

  const snap = {
    route: '/ecom-home',
    stateId: '/ecom-home#1',
    imeShown: false,
    actions: [{
      id: 'b0',
      controlKey: 'b0',
      kind: 'button' as const,
      label: 'Add to Cart',
      hint: '',
      identifier: '',
      obscured: false,
      focused: false,
      enabled: true,
      box: {left: 10, top: 10, right: 110, bottom: 60},
      center: [60, 35] as [number, number],
    }],
    rawLabels: ['Add to Cart'],
  };

  const res = await runFaultUxPass({
    profile: 'slow-3g',
    toxiproxyUrl: 'http://127.0.0.1:18474',
    deviceProfile: 'small-phone-360',
    routes: ['/ecom-home'],
    deadline: Date.now() + 30_000,
    observe: async () => snap,
    performAction: async () => ({after: snap, changed: true, defects: []}),
    ensureBridge: async () => undefined,
    maybeSnap: async () => undefined,
    fetchFn: fakeFetch,
  });

  assert.equal(res.report.status, 'completed');
  assert.equal(res.report.toxicsCleaned, true);
  assert.ok(calls.some(c => c.method === 'POST' && c.url.includes('/proxies/nepolive_api/toxics')));
  assert.ok(calls.some(c => c.method === 'DELETE' && c.url.includes('/proxies/nepolive_api/toxics/ta_m6_slow3g')));
});

test('M6+M7 gap fixes: long-press grading/compaction, glob routes, stall-only skills, per-step compaction, persona matrix & lock', async () => {
  // 1. routePatternMatches supports trailing * prefix globs alongside exact and :param patterns.
  assert.equal(routePatternMatches('/cart*', '/cart'), true);
  assert.equal(routePatternMatches('/cart*', '/cart/summary'), true);
  assert.equal(routePatternMatches('/cart*', '/checkout'), false);
  assert.equal(routePatternMatches('/view-product/:id', '/view-product/41'), true);

  // 2. long-press actionId validation in both explore-ai and Harness² tune grading.
  const cands = [{id: 'a1', kind: 'button', label: 'Item', tried: false}];
  assert.equal(countInvalidActionIds({kind: 'long-press', actionId: 'zz'}, cands), 1);
  assert.equal(countInvalidActionIds({kind: 'long-press', actionId: 'a1'}, cands), 0);
  assert.equal(gradeDecision({trigger: 'stall-recovery', route: '/home', stateHash: 'h', persona: 'default', candidates: cands}, {kind: 'long-press', actionId: 'zz'}).valid, false);
  assert.equal(gradeDecision({trigger: 'stall-recovery', route: '/home', stateHash: 'h', persona: 'default', candidates: cands}, {kind: 'long-press', actionId: 'a1'}).valid, true);

  // 3. compactCandidates drops off-screen horizontal items and known-inert long-press controls.
  const compacted = compactCandidates(
    [
      {id: 'a1', kind: 'button', label: 'Visible', controlKey: 'k1', center: [100, 200]},
      {id: 'a2', kind: 'button', label: 'OffRight', controlKey: 'k2', center: [900, 200]},
      {id: 'a3', kind: 'button', label: 'InertLP', controlKey: 'k3', center: [120, 300]},
    ],
    {
      stateId: 's1',
      screenHeight: 800,
      screenWidth: 400,
      trace: [{fromState: 's1', changed: false, action: {kind: 'long-press', actionId: 'a3', label: 'InertLP'}}],
    },
  );
  assert.deepEqual(compacted.kept.map(x => x.id), ['a1']);
  assert.equal(compacted.offscreen, 1);
  assert.equal(compacted.knownInert, 1);

  // 4. M7Explore loads skills on stall-recovery by default (not routine new-route) and records per-step compaction delta.
  const m7 = new M7Explore({project: {knowledge: {memoryFile: 'targets/nepolive/MEMORY.md', skillsDir: 'targets/nepolive/skills'}}}, {});
  assert.equal(m7.skills('/ecom-home', 'new-route'), undefined, 'routine step skips skills to avoid prompt bloat');
  assert.ok((m7.skills('/ecom-home', 'stall-recovery') ?? '').length > 0, 'stall-recovery loads matching route skill');
  m7.compact(
    [{id: 'a1', controlKey: 'k1', kind: 'button', label: 'A', hint: '', identifier: '', obscured: false, focused: false, enabled: true, box: {left: 0, top: 0, right: 10, bottom: 10}, center: [100, 200]}],
    's1', [], 800, 400,
  );
  m7.beginDecision({step: 1, trigger: 'stall-recovery', route: '/ecom-home', stateHash: 'h', actions: [], full: 1, tried: new Set()});
  m7.endDecision(undefined, {newState: false, newRoute: false});
  assert.deepEqual(m7.decisionPoints[0].hiddenByCompaction, {offscreen: 0, knownInert: 0, duplicates: 0});

  // 5. Harness² locked-files.json protects M6 independent oracle and fault-ux safety modules.
  const lock = JSON.parse(fs.readFileSync(path.resolve('scripts/harness2/locked-files.json'), 'utf8'));
  assert.ok(lock.files.includes('packages/worker/src/engines/flutter/explore-missions.ts'));
  assert.ok(lock.files.includes('packages/worker/src/engines/flutter/fault-ux.ts'));

  // 6. getPersonaMatrix displays M6 in-app adaptability modes cleanly.
  const matrix = await getPersonaMatrix({
    query: async () => ({
      rows: [{
        id: 'j1',
        status: 'passed',
        created_at: '2026-11-25T00:00:00Z',
        details: {persona: 'default', strategy: 'rule', uniqueRoutes: 14, uniqueAbstractStates: 40, adaptability: {enabled: true, modes: ['1.3x-light', '1x-dark']}},
      }],
    }),
  }, 'p1');
  assert.equal(matrix[0].display, 'in-app (1.3x-light, 1x-dark)');
});
