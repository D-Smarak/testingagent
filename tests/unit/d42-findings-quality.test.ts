/**
 * D-42 (owner, 2026-12-06): "90% are 48dp bugs, and 10% are bluff wording. We expect new findings and better findings."
 * Touch targets are grouped per screen (low severity, 2 dp tolerance); titles never carry user content and state only
 * what was observed; app-side API health (HTTP errors after an action, identical repeated requests, slow responses).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {rankScore} from '../../packages/contracts/src/finding-rank.ts';
import {classifyFinding} from '../../packages/contracts/src/log-correlation.ts';
import {
  apiEventsFromAppLog, defaultCheckFamilies, detectAccessibility, detectApiHealth, detectNavConsistency, detectUiBackend,
  type A11yNode, type ApiEvent,
} from '../../packages/worker/src/engines/flutter/checks/index.ts';
import type {DriverActResult, DriverObservation} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {extractBridgeActions, isDynamicContentLabel, type ExploreAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {fallbackOpKey} from '../../packages/worker/src/engines/flutter/explore-oracles.ts';
import {deadControlSignature, deadControlTitle, stuckLoaderTitle} from '../../packages/worker/src/engines/flutter/explore-report.ts';
import {
  controlShort, describeControl, endpointShape, isUserContentLabel, maskUserText, parseNetworkLogLine, safeLabel,
} from '../../packages/worker/src/engines/flutter/finding-text.ts';

// Labels of the kind a live staging server shows: people, hashtags, songs, counts. None may reach a title.
const USER_CONTENT = ['Elegance', 'Sita Sharma', '@ram_99', '#nepalisong', 'Kutu Ma Kutu', '12.5K views', 'Resham Firiri\nby Ram', 'Rs 1,500', '🔥 Lit'];
const assertNoUserContent = (text: string) => {
  for (const u of USER_CONTENT) for (const part of u.split(/\s+|\n/).filter(p => p.length >= 3 && !/^(?:by|views?)$/i.test(p))) {
    assert.ok(!text.includes(part), `"${part}" leaked into: ${text}`);
  }
};

const obs = (over: Partial<DriverObservation> = {}): DriverObservation => ({route: '/home', stateId: 's1', actions: [], labels: [], foreground: true, screen: {width: 400, height: 800}, atMs: 0, ...over});
const btn = (label: string, w: number, h: number, i = 0): ExploreAction => ({
  id: `a${i}`, controlKey: `button:${i}`, kind: 'button', label, hint: '', identifier: '', obscured: false, focused: false, enabled: true,
  box: {left: 0, top: i * 100, right: w * 2, bottom: i * 100 + h * 2}, center: [w, i * 100 + h], logicalSize: {width: w, height: h},
});
const act = (over: Partial<DriverActResult> = {}): DriverActResult => ({performed: true, elapsedMs: 100, ...over});

// ---------------------------------------------------------------------------------------------------------------
test('D-42 labels: user content (names, handles, hashtags, songs, counts, multi-line items, emoji) is never safe; app chrome is', () => {
  for (const u of USER_CONTENT) assert.equal(isUserContentLabel(u), true, u);
  for (const chrome of ['Back', 'Send', 'Settings', 'Go Live', 'Sign in', 'Add to cart', 'Home Tab 1 of 5', 'Follow', 'Share']) {
    assert.equal(isUserContentLabel(chrome), false, chrome);
  }
  assert.equal(safeLabel('Home Tab 1 of 5'), 'Home');
  assert.equal(isDynamicContentLabel('#nepalisong'), true, 'hashtags are dynamic content');
  assert.equal(isDynamicContentLabel('Home'), false);
  assert.equal(describeControl('Elegance', 'button'), 'a button showing user content');
  assert.equal(describeControl('Send', 'button'), 'the "Send" button');
  assert.equal(describeControl('', 'textField'), 'an unlabelled text field');
  assert.equal(describeControl('button@(120,300)', 'button'), 'an unlabelled button');
  assert.equal(controlShort('@ram_99', 'icon-button'), 'icon button');
});

test('D-42 free text: quoted strings, handles, hashtags, e-mails, phone numbers and URLs are masked', () => {
  const m = maskUserText('Exception: user "Sita Sharma" (@ram_99, ram@example.com, +977 9812345678) not found in #nepalisong at https://api.example.com/v1/users/ram_99?x=1');
  assertNoUserContent(m);
  assert.ok(!m.includes('example.com') && !m.includes('9812345678'), m);
  assert.match(m, /<handle>/);
  assert.match(m, /\/v1\/users\/:param/);
});

test('D-42 endpoints: ids, uuids, tokens, handles and user-named segments become shapes; API words stay', () => {
  assert.equal(endpointShape('/api/v1/users/ram_99/posts/12/'), '/api/v1/users/:param/posts/:id/');
  assert.equal(endpointShape('https://api.x.com/api/v1/orders/0f3e9a1b-1c2d-4e5f-8a9b-0c1d2e3f4a5b?page=2'), '/api/v1/orders/:id');
  assert.equal(endpointShape('/api/v1/users/me/'), '/api/v1/users/me/');
  assert.equal(endpointShape('/api/v1/tags/nepalisong/videos'), '/api/v1/tags/:param/videos');
  assert.equal(endpointShape('/api/v1/profile/@sita'), '/api/v1/profile/:param');
  assert.equal(endpointShape('/api/v2/feed/'), '/api/v2/feed/');
  // The coverage fallback key masks the same way (and keeps its brace style).
  assert.equal(fallbackOpKey('get', '/api/v1/users/ram_99/posts/12/'), 'GET /api/v1/users/{param}/posts/{id}/');
});

test('D-42 network log lines: method, endpoint shape, status and duration; identity tells identical calls apart', () => {
  const a = parseNetworkLogLine('flutter: [nepo_perf] GET https://api.nepolive.example/api/v1/users/42/feed?page=1 → 200 (812 ms)')!;
  assert.deepEqual({method: a.method, endpoint: a.endpoint, status: a.status, ms: a.ms}, {method: 'GET', endpoint: '/api/v1/users/:id/feed', status: 200, ms: 812});
  const b = parseNetworkLogLine('flutter: POST /api/v1/comments/ status=500 duration_ms=1530')!;
  assert.deepEqual({method: b.method, endpoint: b.endpoint, status: b.status, ms: b.ms}, {method: 'POST', endpoint: '/api/v1/comments/', status: 500, ms: 1530});
  const c = parseNetworkLogLine('flutter: GET /api/v1/users/43/feed?page=1 200 1.2s')!;
  assert.equal(c.ms, 1200);
  assert.notEqual(a.identity, c.identity, 'a different id is a different request');
  assert.equal(parseNetworkLogLine('flutter: GET /api/v1/users/42/feed?page=1 → 304')!.identity, a.identity);
  assert.equal(parseNetworkLogLine('flutter: Getting ready'), undefined);
});

// ---------------------------------------------------------------------------------------------------------------
const a11y = (over: Partial<A11yNode>): A11yNode => ({label: 'Like', role: 'button', interactive: true, rectDp: {left: 0, top: 0, right: 120, bottom: 48}, ...over});
const box = (w: number, h: number) => ({left: 0, top: 0, right: w, bottom: h});

test('D-42 touch targets: one low-severity finding per screen with the count and at most three role-described examples', () => {
  const nodes = USER_CONTENT.map((label, i) => a11y({label, rectDp: box(125, 30 + i)}));
  const found = detectAccessibility({route: '/my-reel/123', step: 4, nodes});
  assert.equal(found.length, 1);
  const f = found[0];
  assert.equal(f.severity, 'low');
  assert.equal(f.signature, 'accessibility/target-size@/my-reel/:id', 'one signature per screen route, no label');
  assert.match(f.message, /^9 tappable controls on \/my-reel\/:id measured under 48×48 dp \(e\.g\. button 125×30 dp, button 125×31 dp, button 125×32 dp\)$/);
  assertNoUserContent(f.message);
  // Plain app chrome keeps its label.
  assert.match(detectAccessibility({route: '/chat', step: 1, nodes: [a11y({label: 'Send', rectDp: box(30, 30)})]})[0].message, /"Send" button 30×30 dp/);
});

test('D-42 touch targets: within 2 dp of 48 dp is not a finding; 45 dp is', () => {
  assert.deepEqual(detectAccessibility({route: '/home', step: 1, nodes: [a11y({rectDp: box(46, 46)}), a11y({rectDp: box(120, 47)})]}), []);
  assert.equal(detectAccessibility({route: '/home', step: 1, nodes: [a11y({rectDp: box(120, 45)})]}).length, 1);
  // The explorer's accessibility audit uses the same tolerance (46 dp at dpr 2 = 92 px is not small; 44 dp is).
  const snap = (h: number) => ({route: '/home', devicePixelRatio: 2, nodes: [
    {id: 1, label: 'Close', hint: '', identifier: '', rect: [100, 300, 340, 300 + h] as [number, number, number, number], textField: false, focused: false, button: true, enabled: true, obscured: false, tap: true}]});
  assert.equal(extractBridgeActions(snap(92), {width: 720, height: 1280}, /logout/i).smallTouchTargets.length, 0);
  assert.equal(extractBridgeActions(snap(88), {width: 720, height: 1280}, /logout/i).smallTouchTargets.length, 1);
});

test('D-42 touch targets: the streaming check reports a screen once, however many controls and visits', () => {
  const check = defaultCheckFamilies()[4].createCheck();
  const first = check.onObservation!(obs({route: '/feed', actions: [btn('Elegance', 125, 42, 0), btn('@ram_99', 40, 40, 1), btn('Send', 120, 60, 2)]}), 1);
  assert.equal(first.length, 1);
  assert.match(first[0].message, /^2 tappable controls on \/feed/);
  assertNoUserContent(first[0].message);
  assert.deepEqual(check.onObservation!(obs({route: '/feed', actions: [btn('Kutu Ma Kutu', 30, 30, 3)]}), 2), [], 'same screen: no second finding');
  assert.equal(check.onObservation!(obs({route: '/profile', actions: [btn('Sita Sharma', 30, 30, 0)]}), 3).length, 1);
});

test('D-42 ranking: a touch-target finding ranks below a functional bug at the same evidence level', () => {
  // CHECK_SEVERITY maps low → P3; dead controls and HTTP errors are P2/P1.
  assert.ok(rankScore({severity: 'P3', level: 'E2'}) < rankScore({severity: 'P2', level: 'E2'}));
  assert.ok(rankScore({severity: 'P3', level: 'E2', routes: 3}) < rankScore({severity: 'P1', level: 'E2'}));
});

// ---------------------------------------------------------------------------------------------------------------
test('D-42 dead control: observed-only wording, role instead of user content, no user content in the signature', () => {
  assert.equal(deadControlTitle('Elegance', '/my-reel', 10), 'Tapping a button showing user content on /my-reel changed nothing in 10 taps (no UI, route or keyboard change)');
  assert.equal(deadControlTitle('Share', '/reel/:id', 3), 'Tapping the "Share" button on /reel/:id changed nothing in 3 taps (no UI, route or keyboard change)');
  assert.equal(deadControlSignature('button:elegance', 'Elegance'), 'button:user-content');
  assert.equal(deadControlSignature('button:share', 'Share'), 'button:share');
});

test('D-42 stuck loader: two checks N s apart; "no request in between" only when requests were observable', () => {
  const s = {spinnerType: 'CircularProgressIndicator', route: '/live', displayMode: 'portrait', durationMs: 6200};
  assert.equal(stuckLoaderTitle(s, false), 'CircularProgressIndicator was showing on /live (portrait) in two checks 6 s apart; app requests were not observable in this run');
  assert.match(stuckLoaderTitle(s, true), /the backend logged no request from the app in between$/);
  assert.doesNotMatch(stuckLoaderTitle(s, false), /zero API activity|remained/);
});

test('D-42 nav-consistency: a counter named after a user is "A counter"; no "no change request" claim without request data', () => {
  const f = detectNavConsistency({before: {route: '/u/7', stateId: 'a', labels: ['Sita (3)']}, after: {route: '/u/7', stateId: 'a', labels: ['Sita (0)']}, via: 'back'});
  assert.equal(f.length, 1);
  assert.match(f[0].message, /^A counter on \/u\/:id showed "3" and then "0" after back \(requests between the two views were not observed\)$/);
  assertNoUserContent(f[0].message + f[0].signature);
  const g = detectNavConsistency({before: {route: '/shop', stateId: 'a', labels: ['Cart (3)']}, after: {route: '/shop', stateId: 'a', labels: ['Cart (0)']}, via: 'back', between: []});
  assert.match(g[0].message, /^The "cart" count on \/shop showed "3" and then "0" after back with no change request in between$/);
});

test('D-42 ui-backend: only the matched app phrase is quoted; user-named counts become "A count"', () => {
  const api = [{method: 'GET', pathShape: '/api/v1/users/ram_99/orders', status: 200, itemCount: 3}];
  const err = detectUiBackend({route: '/orders', step: 1, labels: ['Something went wrong loading Sita Sharma\'s orders'], api});
  assert.equal(err[0].message, '/orders showed a failure message ("Something went wrong") while all 1 API responses in the same step succeeded');
  const count = detectUiBackend({route: '/orders', step: 1, labels: ['Sita Sharma (5)'], api});
  assert.equal(count[0].message, 'A count on /orders showed 5; GET /api/v1/users/:param/orders returned 3');
});

// ---------------------------------------------------------------------------------------------------------------
const ev = (over: Partial<ApiEvent>): ApiEvent => ({route: '/feed', step: 1, group: 'g1', method: 'GET', endpoint: '/api/v1/feed', ...over});

test('D-42 API health: HTTP 5xx/4xx after an action, masked endpoint, merged across ids; 401 is not a finding', () => {
  const found = detectApiHealth([
    ev({method: 'POST', endpoint: '/api/v1/posts/12/like', status: 500, trigger: 'Tapping the "Like" button'}),
    ev({method: 'POST', endpoint: '/api/v1/posts/99/like', status: 503, trigger: 'Tapping the "Like" button'}),
    ev({endpoint: '/api/v1/users/ram_99/', status: 404}),
    ev({endpoint: '/api/v1/me', status: 401}),
  ]);
  const errs = found.filter(f => f.signature.startsWith('ui-backend/http-error'));
  assert.equal(errs.length, 2);
  assert.equal(errs[0].message, 'Tapping the "Like" button on /feed was followed by HTTP 500 from POST /api/v1/posts/:id/like (2 times)');
  assert.equal(errs[0].severity, 'high');
  assert.equal(errs[1].message, 'While /feed was showing, the app got HTTP 404 from GET /api/v1/users/:param/');
  assert.equal(errs[1].severity, 'medium');
  for (const f of found) assertNoUserContent(f.message + f.signature);
  // Same defect in another run on another id and route instance: same signature (merges into one incident).
  const again = detectApiHealth([ev({route: '/feed', method: 'POST', endpoint: '/api/v1/posts/7/like', status: 502})]);
  assert.equal(again[0].signature, errs[0].signature);
});

test('D-42 API health: identical repeated requests in one visit are reported; different ids, failures or far-apart calls are not', () => {
  const twice = detectApiHealth([ev({identity: 'x1', atMs: 1000}), ev({identity: 'x1', atMs: 1400})]);
  assert.equal(twice.length, 1);
  assert.equal(twice[0].message, 'While /feed was showing, the app sent 2 identical GET /api/v1/feed requests within 0.4 s');
  assert.equal(twice[0].severity, 'low');
  assert.equal(detectApiHealth([ev({identity: 'x1', atMs: 0}), ev({identity: 'x1', atMs: 100}), ev({identity: 'x1', atMs: 200}), ev({identity: 'x1', atMs: 300})])[0].severity, 'medium');
  assert.deepEqual(detectApiHealth([ev({identity: 'x1', atMs: 0}), ev({identity: 'x1', atMs: 10_000})]), [], 'far apart: not a repeat');
  assert.deepEqual(detectApiHealth([ev({identity: 'x1', atMs: 0}), ev({identity: 'x1', atMs: 100, group: 'g2'})]), [], 'another visit');
  assert.deepEqual(detectApiHealth([ev({endpoint: '/api/v1/posts/:id', atMs: 0}), ev({endpoint: '/api/v1/posts/:id', atMs: 100})]), [], 'shape with an id and no identity: never assumed identical');
  const change = detectApiHealth([ev({method: 'POST', endpoint: '/api/v1/orders', identity: 'o', atMs: 0, trigger: 'Tapping the "Pay" button'}), ev({method: 'POST', endpoint: '/api/v1/orders', identity: 'o', atMs: 300})]);
  assert.equal(change[0].message, 'Tapping the "Pay" button on /feed was followed by 2 identical POST /api/v1/orders requests within 0.3 s');
  assert.equal(change[0].severity, 'medium');
});

test('D-42 API health: slow responses, slowest reported; under the threshold nothing', () => {
  const found = detectApiHealth([ev({ms: 3400, status: 200, group: 'v1'}), ev({ms: 9100, status: 200, group: 'v2'}), ev({ms: 800, group: 'v3'})]);
  assert.equal(found.length, 1);
  assert.equal(found[0].message, 'GET /api/v1/feed took 9.1 s to respond (HTTP 200) on /feed (slowest of 2 responses over 3.0 s)');
  assert.equal(found[0].severity, 'medium');
  assert.deepEqual(detectApiHealth([ev({ms: 2900})]), []);
});

test('D-42 API health streaming: the ui-backend check reads apiOps per action and names the control by role', () => {
  const check = defaultCheckFamilies()[0].createCheck();
  const before = obs({route: '/reel/5', actions: [btn('Elegance', 120, 60, 0)]});
  const step = {kind: 'tap' as const, actionId: 'a0', label: 'Elegance', center: [1, 1] as [number, number]};
  const r = act({apiOps: [{method: 'POST', pathShape: '/api/v1/effects/:id/apply', status: 500, ms: 0}]});
  const found = check.onAct!(step, r, before, obs({route: '/reel/5'}), 7);
  assert.equal(found.length, 1);
  assert.equal(found[0].message, 'Tapping a button showing user content on /reel/:id was followed by HTTP 500 from POST /api/v1/effects/:id/apply');
  assert.equal(check.onAct!(step, r, before, obs({route: '/reel/5'}), 8).length, 0, 'same signature is not repeated');
});

test('D-42 API health from logcat: TA_ROUTE attribution, step attribution, visits; query strings never kept', () => {
  const t0 = 1_765_000_000;
  const log = [
    `${t0}.000  100 100 I flutter : TA_ROUTE /feed`,
    `${t0}.500  100 100 I flutter : GET https://api.x.com/api/v1/feed?cursor=abc 200 120ms`,
    `${t0}.900  100 100 I flutter : GET https://api.x.com/api/v1/feed?cursor=abc 200 130ms`,
    `${t0 + 5}.000  100 100 I flutter : POST /api/v1/posts/31/comments status=500`,
    `${t0 + 9}.000  100 100 I flutter : TA_ROUTE /profile/:username`,
    `${t0 + 9}.300  100 100 I flutter : GET /api/v1/users/sita/ 200 4200 ms`,
    `${t0 - 50}.000  100 100 I flutter : GET /api/v1/old 500`,
  ].join('\n');
  const steps = [{route: '/feed', stepIndex: 4, actionKind: 'tap', actionLabel: 'Sita Sharma', startedAtMs: (t0 + 4) * 1000, endedAtMs: (t0 + 4.5) * 1000}];
  const events = apiEventsFromAppLog(log, t0, steps);
  assert.equal(events.length, 4, 'the line before sinceSec is ignored');
  assert.ok(events.every(e => !JSON.stringify(e).includes('cursor') && !JSON.stringify(e).includes('abc')));
  const found = detectApiHealth(events);
  const msgs = found.map(f => f.message).sort();
  assert.deepEqual(msgs, [
    'GET /api/v1/users/:param/ took 4.2 s to respond (HTTP 200) on /profile/:username',
    'Tapping a button showing user content on /feed was followed by HTTP 500 from POST /api/v1/posts/:id/comments',
    'While /feed was showing, the app sent 2 identical GET /api/v1/feed requests within 0.4 s',
  ].sort());
  assert.equal(found.find(f => f.signature.includes('http-error'))!.step, 4);
});

test('D-42 log correlation still classifies the reworded Flutter error titles as frontend', () => {
  assert.equal(classifyFinding({id: 'f', text: 'Flutter logged 2 overflow error(s) on /home: A RenderFlex overflowed'}, []).side, 'frontend');
  assert.equal(classifyFinding({id: 'g', text: 'Flutter logged 1 uncaught-exception error(s) (screen not attributed)'}, []).side, 'frontend');
});
