import test from 'node:test';
import assert from 'node:assert/strict';
import {
  redactForShare, confidenceOf, bugBucket, plainTitle, screenName, featureAreaOf, plainStep, plainSteps, buildRunMap, routeCoverage,
  groupShotsByScreen, routeFromShotName, paginate, parseHash, routeHash, bugReportText, deviceName, connectionState, parseShotName, runShots, runFiles, runFileKind, projectParts, testedShare,
} from '../../apps/dashboard/src/plain.ts';

test('redactForShare hides emails, phones, tokens, secrets but keeps dates', () => {
  const s = redactForShare('mail a.b@x.com call +49 170 1234567 or 0044-20-7946-0958 Bearer abcdefghijkl123 password=hunter2 on 2026-12-04 at step 12');
  assert.ok(!/a\.b@x\.com|1234567|7946|abcdefghijkl|hunter2/.test(s), s);
  assert.ok(s.includes('2026-12-04') && s.includes('step 12'));
  assert.equal(redactForShare('eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abcd1234xyz'), '[token hidden]');
  assert.equal(redactForShare(null), '');
});

test('confidence: 3 of 3 = Confirmed, partial = Likely, ladder and fallbacks', () => {
  assert.deepEqual(confidenceOf({details: {reproduction: {reproduced: 3, attempts: 3}}}).label, 'Confirmed');
  assert.equal(confidenceOf({details: {reproduction: {reproduced: 3, attempts: 3}}}).detail, 'Reproduced 3 of 3 times');
  assert.equal(confidenceOf({details: {reproduction: {reproduced: 1, attempts: 3}}}).label, 'Likely');
  assert.equal(confidenceOf({details: {reproduction: {reproduced: 0, attempts: 2}}}).label, 'Seen once');
  assert.equal(confidenceOf({evidence_level: 2}).label, 'Confirmed');
  assert.equal(confidenceOf({evidence_level: 1}).label, 'Likely');
  assert.equal(confidenceOf({evidence_level: 0}).label, 'Seen once');
  assert.equal(confidenceOf({occurrence_count: 4}).label, 'Likely');
  assert.equal(confidenceOf({}).label, 'Not checked yet');
  assert.equal(bugBucket({evidence_level: 3}), 'confirmed');
  assert.equal(bugBucket({evidence_level: 0}), 'new');
  assert.equal(bugBucket({status: 'resolved', evidence_level: 5}), 'closed');
});

test('plain titles drop signatures and jargon, never blank', () => {
  assert.equal(plainTitle({title: 'ui-backend/balance-sum@/me/gifts: HTTP 500 on send (at lib/x.dart:12)'}), 'HTTP 500 on send'.replace('HTTP 500', 'A server error'));
  assert.equal(plainTitle({title: '', location: '/me/settings'}), 'Something went wrong on Settings');
  assert.ok(plainTitle({title: 'x'.repeat(400)}).length <= 140);
});

test('screen names and feature areas', () => {
  assert.equal(screenName('/'), 'Home screen');
  assert.equal(screenName('/me/settings/language'), 'Settings / Language');
  assert.equal(screenName('/gifts/:id'), 'Gifts / Item');
  const fm = [{name: 'Gifts', routes: ['/gifts/*']}, {name: 'Gift sending', routes: ['/gifts/send']}];
  assert.equal(featureAreaOf('/gifts/send', fm), 'Gift sending');
  assert.equal(featureAreaOf('/gifts/42', fm), 'Gifts');
  assert.equal(featureAreaOf('/profile/edit', fm), 'Profile');
  assert.equal(featureAreaOf(null, []), 'General');
});

test('steps in plain words, numbered by the view', () => {
  assert.equal(plainStep('tap #btn-login'), 'Tap "login"');
  assert.equal(plainStep('2. Tap Send gift'), 'Tap "Send gift"');
  assert.equal(plainStep('open /me/settings'), 'Open Settings');
  assert.equal(plainStep('go back'), 'Go back');
  assert.equal(plainStep('enter hello into #search-box'), 'Type in the "search box" field');
  assert.deepEqual(plainSteps({location: '/home'}, {minimal_steps: ['tap Login', 'tap Buy']}), ['Tap "Login"', 'Tap "Buy"']);
  assert.equal(plainSteps({location: '/x'}).length, 2);
  assert.deepEqual(plainSteps({}, null, [{plainTitle: 'Opened the app'}]), ['Opened the app']);
});

test('device name prefers phone model, then profile', () => {
  assert.equal(deviceName({}, {device_id: 'd1'}, [{id: 'd1', info: {description: 'usb model:Pixel_7 device'}}]), 'Pixel 7');
  assert.equal(deviceName({device_profile: 'pixel_7'}), 'pixel 7');
  assert.equal(deviceName({}, {surface: 'web'}), 'Web browser');
});

test('run map: layers, counts visits and defects, picks thumbnails', () => {
  const steps = [
    {fromRoute: '/', toRoute: '/', afterShot: {artifact: {id: 'a'}}, defects: []},
    {fromRoute: '/', toRoute: '/shop', afterShot: {artifact: {id: 'b'}}, defects: [{}]},
    {fromRoute: '/shop', toRoute: '/cart', defects: []},
    {fromRoute: '/cart', toRoute: '/', defects: []},
    {fromRoute: '/', toRoute: '/shop', defects: []},
  ];
  const m = buildRunMap(steps);
  assert.equal(m.nodes.length, 3);
  const by = Object.fromEntries(m.nodes.map(n => [n.route, n]));
  assert.equal(by['/'].level, 0);
  assert.equal(by['/shop'].level, 1);
  assert.equal(by['/cart'].level, 2);
  assert.equal(by['/shop'].visits, 2);
  assert.equal(by['/shop'].defects, 1);
  assert.equal(by['/'].shotId, 'a');
  assert.equal(m.edges.find(e => e.from === '/' && e.to === '/shop')!.count, 2);
  assert.deepEqual(buildRunMap([]).nodes, []);
});

test('route coverage against the feature map', () => {
  const c = routeCoverage(['/shop/1', '/home?x=1'], [{name: 'Shop', routes: ['/shop/*']}, {name: 'Chat', routes: ['/chat']}]);
  assert.equal(c.covered, 1);
  assert.equal(c.pct, 50);
  assert.equal(routeCoverage(['/a'], []).pct, null);
});

test('gallery grouping and name-to-screen guess', () => {
  const g = groupShotsByScreen([
    {id: '1', name: 'a', route: '/a', jobId: 'j', at: '2026-01-01'}, {id: '2', name: 'b', route: '/a', jobId: 'j', at: '2026-02-01'}, {id: '3', name: 'c', route: '/b', jobId: 'j'},
  ]);
  assert.equal(g[0].route, '/a');
  assert.equal(g[0].shots[0].id, '2');
  assert.equal(routeFromShotName('ux-pixel7-me-settings.png', ['/me/settings', '/']), '/me/settings');
  assert.equal(routeFromShotName('step-004-checkout.png'), '/checkout');
});

test('paginate clamps pages', () => {
  const r = paginate([1, 2, 3, 4, 5], 9, 2);
  assert.deepEqual([r.items, r.pages, r.page], [[5], 3, 2]);
  assert.deepEqual(paginate([], 0, 10).items, []);
});

test('hash routes round-trip and reject bad ids', () => {
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const tabs = ['Bugs', 'Runs'];
  assert.deepEqual(parseHash('#bug/' + id, tabs, 'Bugs'), {kind: 'bug', id});
  assert.deepEqual(parseHash('#report/run/' + id, tabs, 'Bugs'), {kind: 'report-run', id});
  assert.deepEqual(parseHash('#report/bug/not-an-id', tabs, 'Bugs'), {kind: 'tab', tab: 'Bugs'});
  assert.deepEqual(parseHash('#Runs', tabs, 'Bugs'), {kind: 'tab', tab: 'Runs'});
  assert.equal(routeHash({kind: 'report-bug', id}), '#report/bug/' + id);
  assert.equal(routeHash({kind: 'tab', tab: 'Runs'}), '#Runs');
});

test('bug report text is redacted', () => {
  const t = bugReportText({title: 'Cannot pay', screen: 'Cart', area: 'Shop', steps: ['Open Cart', 'Email jo@x.org'], confidence: 'Confirmed', device: 'Pixel 7', when: 'today'});
  assert.ok(t.includes('1. Open Cart') && !t.includes('jo@x.org'));
});

test('connection notice stays quiet for the first 10 seconds', () => {
  assert.equal(connectionState(true, null, 0), 'ok');
  assert.equal(connectionState(false, null, 5), 'blip');
  assert.equal(connectionState(false, 1000, 9000), 'blip');
  assert.equal(connectionState(false, 1000, 11001), 'down');
  assert.equal(connectionState(true, 1000, 99999), 'ok');
});

test('parseShotName reads the run-order number and screen words', () => {
  assert.equal(parseShotName('shot-pixel7-me-settings-12.png').n, 12);
  assert.equal(parseShotName('shot-pixel7-me-settings-12.png').words, 'me settings');
  assert.equal(parseShotName('weird.png').n, null);
});

test('runShots orders by file number, falls back to upload order, captions from capturedScreens', () => {
  const a = (id: string, name: string, extra: any = {}) => ({id, name, mime: 'image/png', status: 'available', size: 10, ...extra});
  const arts = [a('c', 'shot-p-orders-3.png'), a('a', 'shot-p-home-1.png'), a('b', 'shot-p-me-settings-2.png'), a('z', 'odd.png'), a('x', 'x.png', {status: 'pending'}), {id: 'l', name: 'a.log', mime: 'text/plain', status: 'available'}];
  const out = runShots(arts, [{artifactName: 'shot-p-me-settings-2.png', route: '/me/settings/language'}]);
  assert.deepEqual(out.map(s => s.id), ['a', 'b', 'c', 'z']);
  assert.equal(out[1].caption, '2. Settings / Language');
  assert.equal(out[0].caption, '1. Home');
  assert.equal(runShots(null).length, 0);
});

test('runFiles splits kinds, sorts, counts files that never finished uploading', () => {
  const r = runFiles([
    {id: '1', name: 'shot-p-home-1.png', mime: 'image/png', size: 5}, {id: '2', name: 'flutter-errors.log', mime: 'text/plain', size: 7},
    {id: '3', name: 'w10-explorer.json', mime: 'application/json', size: 9}, {id: '4', name: 'replay-journey.yaml', mime: 'text/yaml', size: 1},
    {id: '5', name: 'gone.json', status: 'pending', size: 1},
  ]);
  assert.deepEqual(r.files.map(f => f.kind), ['data', 'log', 'test', 'picture']);
  assert.equal(r.unavailable, 1);
  assert.equal(runFileKind({name: 'x.bin'}).kind, 'other');
});

test('a project with only a website is not offered phone runs', () => {
  const parts = (...kinds: string[]) => projectParts({config: {targets: kinds.map(kind => ({kind}))}});
  assert.deepEqual(parts('web', 'api'), {mobile: false, web: true, api: true});
  assert.deepEqual(parts('flutter', 'web'), {mobile: true, web: true, api: false});
  assert.equal(projectParts({config: {packageName: 'internal.testingagent.pilot', targets: [{kind: 'web'}]}}).mobile, true);
  assert.deepEqual(projectParts(null), {mobile: true, web: true, api: true});
});

test('tested share: a page with findings was tested, a skipped or unvisited one was not', () => {
  const ledger = {flutterRoutes: {total: 0, uncovered: 0}, apiOps: {total: 576, covered: 0, uncovered: 576}, webRoutes: {total: 119, covered: 33, error: 84, skipped: 0, uncovered: 2}};
  assert.deepEqual(testedShare(ledger), {total: 695, tested: 117, pct: 17, mobilePct: 0, apiPct: 0, webPct: 98});
  assert.equal(testedShare(undefined), null);
  assert.equal(testedShare({})!.pct, null);
});
