import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {parseStatusBarPx, safeShotCropFilter} from '../../packages/worker/src/android/diagnostics.ts';
import {parseDisplay, parseWmDensity} from '../../packages/worker/src/android/device-profile.ts';
import {parseStepSnapshot, parseUiHealthResult, summarizeUiHealth} from '../../packages/worker/src/android/flutter-bridge.ts';
import {redactText} from '../../packages/worker/src/shared/redact.ts';
import {adaptabilityCandidateRoutes} from '../../packages/worker/src/engines/flutter/explore-passes.ts';
import {exploreRunStatus, failsRun, shotRoute, stepsToScreen} from '../../packages/worker/src/engines/flutter/explore-report.ts';
import type {ExploreStepRecord} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {conclusivePassKeys} from '../../apps/coordinator/src/services/incidents.ts';

/**
 * W10 X0.2: false signals the reward ledger would otherwise pay for. One failing-first test per item
 * (`.state/reports/fleet/W10/X0.2/evidence.md` records the failing run before the fixes).
 */

test('X0.2 crop: the physical-device screenshot crop follows the real status bar, with the 8% crop only as fail-safe', () => {
  const displays = [
    'Display: mDisplayId=0',
    '  init=1080x2400 420dpi cur=1080x2400 app=1080x2337 rng=1080x1017-2337x2274',
    '  InsetsStateController',
    '      InsetsSource id=3a1c0000 type=statusBars frame=[0,0][1080,128] visible=true',
    '      InsetsSource id=3a1c0001 type=navigationBars frame=[0,2337][1080,2400] visible=true',
  ].join('\n');
  assert.equal(parseStatusBarPx(displays), 128);
  assert.equal(parseStatusBarPx('InsetsSource type=ITYPE_STATUS_BAR frame=[0,0][720,48] visible=true'), 48);
  assert.equal(parseStatusBarPx('init=720x1280 320dpi cur=720x1280'), undefined);
  // A frame that does not start at the top edge is not a status bar.
  assert.equal(parseStatusBarPx('InsetsSource type=statusBars frame=[0,2300][1080,2400] visible=true'), undefined);

  // 128 / 2400 = 5.33%: the crop removes exactly the bar (rounded up), not a fixed 8%.
  assert.equal(safeShotCropFilter({width: 1080, height: 2400}, 128), 'crop=iw:ih*0.9466:0:ih*0.0534');
  // A tall cut-out bar (190 px on 2400 = 7.9%) and a short one (48 px on 1280 = 3.75%) each get their own crop.
  assert.equal(safeShotCropFilter({width: 1080, height: 2400}, 190), 'crop=iw:ih*0.9208:0:ih*0.0792');
  assert.equal(safeShotCropFilter({width: 720, height: 1280}, 48), 'crop=iw:ih*0.9625:0:ih*0.0375');
  // Unknown or implausible heights keep the previous fail-safe crop (owner notifications are never persisted).
  assert.equal(safeShotCropFilter({width: 1080, height: 2400}), 'crop=iw:ih*0.92:0:ih*0.08');
  assert.equal(safeShotCropFilter({width: 1080, height: 2400}, 0), 'crop=iw:ih*0.92:0:ih*0.08');
  assert.equal(safeShotCropFilter({width: 1080, height: 2400}, 900), 'crop=iw:ih*0.92:0:ih*0.08');
});

test('X0.2 redact: 10- and 13-digit epoch values in timestamp contexts survive; phone numbers are still redacted', () => {
  for (const line of [
    'deviceSince=1763954123 sweepStartSec=1763954180',
    '{"timestampMs":1763954123456,"atSec":1763954123}',
    'ts=1763954123 route=/home',
    'created_at: 1763954123',
    'logcat since 1763954123 for pid 4321',
    '"expiresAt": "1763954123"',
  ]) assert.equal(redactText(line), line, line);
  // Real phones keep being redacted, including in key/value form and next to a timestamp.
  assert.equal(redactText('phone=9841234567'), 'phone=[REDACTED-PHONE]');
  assert.equal(redactText('ts=1763954123 phone=9841234567'), 'ts=1763954123 phone=[REDACTED-PHONE]');
  // A timestamp-like key does not protect a number that is not epoch-like.
  assert.equal(redactText('ts=9841234567'), 'ts=[REDACTED-PHONE]');
  // A bare 10-digit number with no timestamp context is still treated as a phone.
  assert.equal(redactText('call 1763954123 now'), 'call [REDACTED-PHONE] now');
});

test('X0.2 density: the device profile uses the active (override) density, not the initial one', () => {
  // `base=` is the forced (active) size/density that `dumpsys window displays` prints next to `init=`.
  assert.deepEqual(parseDisplay('  init=1080x2400 420dpi base=1080x2400 480dpi cur=1080x2400 app=1080x2253'), {w: 1080, h: 2400, dpi: 480});
  assert.deepEqual(parseDisplay('  init=1080x2400 420dpi cur=1080x2400'), {w: 1080, h: 2400, dpi: 420});
  // `wm density` output: the override wins over the physical density when present.
  assert.equal(parseWmDensity('Physical density: 420\nOverride density: 480\n'), 480);
  assert.equal(parseWmDensity('Physical density: 420\n'), 420);
  assert.equal(parseWmDensity('nonsense'), undefined);
  assert.deepEqual(parseDisplay('  init=1080x2400 420dpi cur=1080x2400', 'Physical density: 420\nOverride density: 560'), {w: 1080, h: 2400, dpi: 560});
});

test('X0.2 error screen: the bridge reports Flutter ErrorWidget screens and the TS side maps them', () => {
  const dart = fs.readFileSync('targets/nepolive/flutter/testingagent_bridge.dart', 'utf8');
  assert.match(dart, /widget is ErrorWidget/);
  assert.match(dart, /ro is RenderErrorBox/);
  assert.match(dart, /'errorScreen': errorWidgetCount > 0/);
  assert.match(dart, /'routeHasExtra': _currentRouteHasExtra\(\)/);

  const health = parseUiHealthResult({
    route: '/cart', errorScreen: true,
    errorWidgets: {count: 2, samples: [{text: "type 'Null' is not a subtype of type 'Cart'", rect: [0, 0, 392, 800]}]},
    rawErrorTexts: {count: 1, samples: [{text: 'DioException: 500', rect: [1, 2, 3, 4]}]},
    activeSpinners: {count: 1, samples: []},
  });
  assert.equal(health.errorScreen, true);
  assert.equal(health.errorWidgets?.count, 2);
  assert.equal(health.errorWidgets?.samples[0].text, "type 'Null' is not a subtype of type 'Cart'");
  assert.deepEqual(summarizeUiHealth(health), {errorScreen: true, spinners: 1, clippedText: 0, brokenImages: 0, rawErrorText: ['DioException: 500']});
  // Older APKs (no field) and healthy screens map to `false`, never to undefined-as-healthy ambiguity.
  assert.equal(parseUiHealthResult({route: '/home'}).errorScreen, false);
  assert.equal(parseUiHealthResult({errorWidgets: {count: 1, samples: []}}).errorScreen, true);
  assert.equal(parseStepSnapshot({route: '/checkout', routeHasExtra: true}).routeHasExtra, true);
  assert.equal(parseStepSnapshot({route: '/checkout'}).routeHasExtra, undefined);
});

test('X0.2 sign-in: with sign-in blocked, a dead control alone does not fail the run; every other failure still does', () => {
  // P1 at d29d932 (run 20261204T222537Z-7742): "Sign in" and "Send reset link" were confirmed dead across 2 taps while
  // no request reached the backend, and the run became `failed` instead of `blocked`.
  const dead = {status: 'failed', probe: {defectClass: 'dead-control'}};
  assert.equal(failsRun(dead, true), false);
  assert.equal(failsRun(dead, false), true, 'with a working backend a dead control is a real finding');
  for (const defectClass of ['flutter-exception', 'crash', 'error-screen', 'anr']) {
    assert.equal(failsRun({status: 'failed', probe: {defectClass}}, true), true, `${defectClass} must still fail a sign-in-blocked run`);
  }
  assert.equal(failsRun({status: 'passed', probe: {defectClass: 'dead-control'}}, false), false);
  assert.equal(failsRun({status: 'failed'}, true), true, 'an assertion without a class still fails the run');
});

test('X0.2 sign-in: a run whose sign-in failed and saw no API traffic is blocked and closes no incident', () => {
  const base = {failed: false, diagnosticsComplete: true, backendLogsRead: true, signInAttempted: true, signInSucceeded: false, observedRequests: 0};
  assert.equal(exploreRunStatus(base).status, 'blocked');
  assert.match(exploreRunStatus(base).reason ?? '', /sign-in/i);
  // Signed in, or traffic seen, or no sign-in configured: the earlier rules apply.
  assert.equal(exploreRunStatus({...base, signInSucceeded: true}).status, 'passed');
  assert.equal(exploreRunStatus({...base, observedRequests: 12}).status, 'passed');
  assert.equal(exploreRunStatus({...base, signInAttempted: false}).status, 'passed');
  // Real failures stay failures; incomplete diagnostics stay blocked.
  assert.equal(exploreRunStatus({...base, failed: true}).status, 'failed');
  assert.equal(exploreRunStatus({...base, signInSucceeded: true, diagnosticsComplete: false}).status, 'blocked');
  assert.equal(exploreRunStatus({...base, signInSucceeded: true, backendLogsRead: false}).status, 'blocked');
  // The explorer emits no passed assertion, so such a run can never resolve a probe.
  const job = {project_id: 'p', environment_id: 'e'} as any;
  assert.equal(conclusivePassKeys(job, []).size, 0);
});

test('X0.2 adaptability: the pass never jumps to routes that need an argument object', () => {
  const visited = ['/home', '/product/:id', '/checkout', '/unknown', '/cart', '/order-success'];
  assert.deepEqual(adaptabilityCandidateRoutes(visited, new Set(['/checkout', '/order-success'])), ['/home', '/cart']);
  assert.deepEqual(adaptabilityCandidateRoutes(visited, new Set()), ['/home', '/checkout', '/cart', '/order-success']);
  assert.equal(adaptabilityCandidateRoutes(Array.from({length: 20}, (_, i) => `/r${i}`), new Set()).length, 8);
});

const step = (i: number, from: [string, string], to: [string, string], label: string): ExploreStepRecord => ({
  step: i, at: new Date(1_700_000_000_000 + i * 1000).toISOString(), source: 'rule', fromRoute: from[0], fromState: from[1],
  action: {kind: 'tap', actionId: 'a' + i, label, center: [10, 10]}, toRoute: to[0], toState: to[1], changed: true,
});

test('X0.2 decision cards: minimal steps lead to the card\'s own screen, not to wherever the run ended', () => {
  const trace = [
    step(1, ['/home', 'h#1'], ['/cart', 'c#1'], 'Cart'),
    step(2, ['/cart', 'c#1'], ['/checkout', 'k#1'], 'Checkout'),
    step(3, ['/checkout', 'k#1'], ['/profile', 'p#1'], 'Profile'),
    step(4, ['/profile', 'p#1'], ['/settings', 's#1'], 'Settings'),
  ];
  assert.deepEqual(stepsToScreen(trace, {route: '/checkout', stateId: 'k#1'}), ['On /home, tap "Cart"', 'On /cart, tap "Checkout"']);
  // Route match when the exact state was not recorded; the start screen needs no steps.
  assert.deepEqual(stepsToScreen(trace, {route: '/cart', stateId: 'c#other'}), ['On /home, tap "Cart"']);
  assert.deepEqual(stepsToScreen(trace, {route: '/home', stateId: 'h#1'}), ['Launch the app and observe the current screen']);
  // Unknown screens fall back to the whole recent trace (previous behaviour).
  assert.equal(stepsToScreen(trace, {route: '/nowhere', stateId: 'x'}).length, 4);
});

test('X0.2 screenshots: a shot is recorded under the route it shows, never under its file label', () => {
  assert.equal(shotRoute('occlusion-/sign-in', undefined, '/sign-in'), '/sign-in');
  assert.equal(shotRoute('nepali-digits-/profile/edit', undefined, '/home'), '/profile/edit');
  assert.equal(shotRoute('decision-/cart', '/cart', '/home'), '/cart');
  assert.equal(shotRoute('mission-checkout', undefined, '/checkout'), '/checkout');
  assert.equal(shotRoute('/home', undefined, undefined), '/home');
  assert.equal(shotRoute('mission-start', undefined, undefined), '/unknown');
});
