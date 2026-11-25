import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildExploreStatechart,
  checkLiveTemporalGuard,
  evaluateTemporalInvariants,
  type FeatureMapEntry,
  type MonotonicStatusRule,
} from '../../packages/contracts/src/index.ts';
import {ScreenGraph} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {runFastCheckWalk, shrinkFailingSteps, type WalkerSnapshot} from '../../packages/worker/src/engines/flutter/explore-fastcheck.ts';

const SAMPLE_FEATURES: FeatureMapEntry[] = [
  {
    id: 'ecom-browse',
    name: 'Shop & Search',
    summary: 'Browse and search products.',
    area: 'commerce',
    routes: ['/ecom-home', '/view-product*'],
    apiPrefixes: ['/api/v1/ecommerce/products/'],
    keyControls: ['Shop', 'Search'],
    brdRuleIds: ['EC-05'],
    missionIds: [],
  },
  {
    id: 'cart-checkout',
    name: 'Cart & Checkout',
    summary: 'Cart summary and 3-step checkout.',
    area: 'commerce',
    routes: ['/cart', '/checkout'],
    apiPrefixes: ['/api/v1/ecommerce/cart/'],
    keyControls: ['Cart', 'Checkout'],
    brdRuleIds: ['EC-07', 'VAT-2052'],
    missionIds: ['buyer-cart-vat-reconcile'],
  },
];

test('M8 Phase 8C: Statechart builds layered route & abstract-state graphs with Feature Map labels, badges and safe Mermaid', () => {
  const trace = [
    {step: 1, fromRoute: '/home', fromState: '/home#111', toRoute: '/ecom-home', toState: '/ecom-home#222', action: {kind: 'tap', label: 'Shop'}, changed: true, defects: []},
    {step: 2, fromRoute: '/ecom-home', fromState: '/ecom-home#222', toRoute: '/cart', toState: '/cart#333', action: {kind: 'tap', label: 'Cart "Open" {now}'}, changed: true, defects: ['vat-mismatch']},
    {step: 3, fromRoute: '/cart', fromState: '/cart#333', toRoute: '/cart', toState: '/cart#333', action: {kind: 'tap', label: 'Apply'}, changed: false, defects: []},
    {step: 4, fromRoute: '/cart', fromState: '/cart#333', toRoute: '/checkout', toState: '/checkout#444', action: {kind: 'tap', label: 'Checkout'}, changed: true, defects: []},
  ];
  const chart = buildExploreStatechart({
    trace,
    graph: {
      nodes: [
        {stateId: '/home#111', route: '/home', visits: 1, totalActions: 4, triedActions: 1, screenshotRef: 'step-01.png'},
        {stateId: '/cart#333', route: '/cart', visits: 2, totalActions: 5, triedActions: 3, screenshotRef: 'step-02.png'},
      ],
      deadControls: [{route: '/cart', label: 'Apply'}],
    },
    uiHealth: {clippedTextFindings: [{route: '/cart', text: 'Delivery Guarantee'}]},
    silentApiFailures: [{route: '/checkout', actionLabel: 'Confirm', method: 'POST', path: '/api/v1/ecommerce/orders/', status: 500}],
    featureMap: SAMPLE_FEATURES,
    mode: 'route',
  });

  assert.equal(chart.entryNodeId, '/home');
  assert.equal(chart.nodes.length, 4);
  assert.equal(chart.stats.defectNodes, 2); // /cart (defect) and /checkout (silent API error)
  assert.equal(chart.stats.selfLoops, 1);
  assert.deepEqual(chart.stats.featuresCovered, ['Cart & Checkout', 'Shop & Search']);

  const cartNode = chart.nodes.find(n => n.id === '/cart')!;
  assert.equal(cartNode.featureName, 'Cart & Checkout');
  assert.equal(cartNode.status, 'defect');
  assert.ok(cartNode.badges.includes('dead control'));
  assert.ok(cartNode.badges.includes('clipped text'));
  assert.equal(cartNode.screenshotRef, 'step-02.png');

  // Mermaid export must be sanitized (no raw quotes/braces from labels breaking stateDiagram-v2 syntax).
  assert.ok(chart.mermaid.startsWith('stateDiagram-v2\n'));
  assert.ok(chart.mermaid.includes('[*] --> S0'));
  assert.ok(!chart.mermaid.includes('{now}'));

  // ScreenGraph.summary() now exposes transitions and deadControls alongside backward-compatible edges count.
  const g = new ScreenGraph();
  g.observe('/home', '/home#a', [], false, 0);
  g.observe('/cart', '/cart#b', [], false, 1);
  g.recordTransition('/home#a', '/cart#b', '/home', 'button:cart', 'Cart', 'tap', true, 1);
  g.recordTransition('/cart#b', '/cart#b', '/cart', 'button:dead', 'DeadBtn', 'tap', false, 2);
  g.recordTransition('/cart#b', '/cart#b', '/cart', 'button:dead', 'DeadBtn', 'tap', false, 3);
  const sum = g.summary();
  assert.equal(sum.edges, 2);
  assert.equal(sum.transitions.length, 2);
  assert.equal(sum.deadControls.length, 1);
  assert.equal(sum.deadControls[0].label, 'DeadBtn');
});

test('M8 Phase 8D: Temporal invariants catch infinite spinners, navigation traps, foreground escape, silent errors, raw errors, and status regressions', () => {
  const monoRule: MonotonicStatusRule = {
    id: 'chat-status',
    routePattern: '/chat*',
    orderedStates: ['sent', 'delivered', 'read'],
    severity: 'P1',
    title: 'Private message status must be monotonic',
    brdCitation: 'PLAN.md §2.6',
  };

  // Clean trace -> 0 violations across all 6 properties.
  const clean = evaluateTemporalInvariants({
    trace: [
      {step: 1, fromRoute: '/home', toRoute: '/chat-room', action: {kind: 'tap', label: 'Chat'}, changed: true, observedLabels: ['sent']},
      {step: 2, fromRoute: '/chat-room', toRoute: '/chat-room', action: {kind: 'tap', label: 'Refresh'}, changed: true, observedLabels: ['delivered']},
      {step: 3, fromRoute: '/chat-room', toRoute: '/chat-room', action: {kind: 'tap', label: 'Refresh'}, changed: true, observedLabels: ['read']},
      {step: 4, fromRoute: '/chat-room', toRoute: '/home', action: {kind: 'back'}, changed: true, observedLabels: ['Home']},
    ],
    monotonicRules: [monoRule],
  });
  assert.equal(clean.checkedProperties, 6);
  assert.equal(clean.failedProperties, 0);
  assert.deepEqual(clean.violations, []);

  // Violating trace covering all 6 properties.
  const bad = evaluateTemporalInvariants({
    trace: [
      {step: 1, fromRoute: '/chat-room', toRoute: '/chat-room', action: {kind: 'tap', label: 'Send'}, changed: true, observedLabels: ['delivered']},
      {step: 2, fromRoute: '/chat-room', toRoute: '/chat-room', action: {kind: 'tap', label: 'Echo'}, changed: true, observedLabels: ['sent']}, // regression!
      {step: 3, fromRoute: '/modal', toRoute: '/modal', action: {kind: 'back'}, changed: false},
      {step: 4, fromRoute: '/modal', toRoute: '/modal', action: {kind: 'back'}, changed: false},
      {step: 5, fromRoute: '/modal', toRoute: '/modal', action: {kind: 'back'}, changed: false}, // navigation trap!
      {step: 6, fromRoute: '/modal', toRoute: '/modal', action: {kind: 'tap', label: 'Crash'}, changed: true, rawErrorText: "type 'Null' is not a subtype of type 'Conversation'"},
      {step: 7, fromRoute: '/modal', toRoute: '/modal', action: {kind: 'tap', label: 'External'}, changed: false, foregroundLost: true}, // ends outside app!
    ],
    uiHealth: {
      stuckLoaderFindings: [{route: '/orders', durationMs: 6200}],
    },
    silentApiFailures: [{route: '/cart', actionLabel: 'Checkout', method: 'POST', path: '/api/v1/ecommerce/checkout/', status: 500}],
    monotonicRules: [monoRule],
  });
  const ids = new Set(bad.violations.map(v => v.propertyId));
  assert.ok(ids.has('no-status-regression:chat-status'));
  assert.ok(ids.has('no-navigation-trap'));
  assert.ok(ids.has('no-raw-error-leak'));
  assert.ok(ids.has('no-foreground-escape'));
  assert.ok(ids.has('no-infinite-spinner'));
  assert.ok(ids.has('no-silent-error-swallow'));
  assert.equal(bad.failedProperties, 6);
});

test('M8 Phase 8D: fast-check live temporal guard catches monotonic regression mid-walk and shrinks to minimal sequence', async () => {
  const monoRule: MonotonicStatusRule = {
    id: 'msg-monotonic',
    routePattern: '/chat-room',
    orderedStates: ['sent', 'delivered', 'read'],
    severity: 'P1',
    title: 'Message delivery monotonic',
  };
  let call = 0;
  const labelsByStep = ['delivered', 'delivered', 'sent', 'sent', 'sent'];
  const snapFor = (lbl: string): WalkerSnapshot => ({
    route: '/chat-room',
    stateId: `/chat-room#${lbl}`,
    imeShown: false,
    actions: [
      {
        id: 'a0',
        controlKey: 'button:poll',
        kind: 'button',
        label: lbl,
        hint: '',
        identifier: '',
        obscured: false,
        focused: false,
        enabled: true,
        box: {left: 0, top: 100, right: 200, bottom: 200},
        center: [100, 150],
      },
    ],
  });
  const graph = new ScreenGraph();
  const res = await runFastCheckWalk({
    seed: 42,
    maxSteps: 5,
    monotonicRules: [monoRule],
    initialSnapshot: snapFor('delivered'),
    real: {
      graph,
      shouldStop: () => false,
      observe: async () => snapFor(labelsByStep[Math.min(call, labelsByStep.length - 1)]),
      execute: async () => {
        const after = snapFor(labelsByStep[Math.min(call++, labelsByStep.length - 1)]);
        return {changed: true, defects: [], after};
      },
    },
  });
  assert.ok(res.temporalViolations.some(v => v.propertyId === 'no-status-regression:msg-monotonic'));

  // Verify shrinking reduces a noisy 6-step trace to the minimal 2-step regression pair.
  const noisy = ['sent', 'sent', 'delivered', 'delivered', 'sent', 'sent'];
  const shrunk = await shrinkFailingSteps(noisy, candidate => {
    const steps = candidate.map((lbl, idx) => ({step: idx + 1, fromRoute: '/chat-room', toRoute: '/chat-room', observedLabels: [lbl]}));
    return checkLiveTemporalGuard(steps, [monoRule]).length > 0;
  });
  assert.deepEqual(shrunk.minimized, ['delivered', 'sent']);
});
