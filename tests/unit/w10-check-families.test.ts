import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {CheckRegistry, type DriverActResult, type DriverObservation} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import type {ExploreAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {
  contrastRatio, decodePngGray, defaultCheckFamilies, detectAccessibility, detectClientSecurity, detectCrossDevice, detectInputLocale,
  detectLifecycle, detectNavConsistency, detectNetworkFaults, detectPerformance, detectTechnicalText, detectUiBackend, detectVisualDiff,
  isUntranslatedKey, registerDefaultChecks, releaseParity,
  type A11yNode, type CrossDeviceEvent, type GrayImage, type JourneyRun, type LifecycleEvent, type NetworkFaultsInput,
} from '../../packages/worker/src/engines/flutter/checks/index.ts';

const kinds = (fs: {signature: string}[]) => fs.map(f => f.signature.split('@')[0].split('/')[1]).sort();
const obs = (over: Partial<DriverObservation> = {}): DriverObservation => ({route: '/home', stateId: 's1', actions: [], labels: [], foreground: true, screen: {width: 400, height: 800}, atMs: 0, ...over});
const field = (key: string, value = '', over: Partial<ExploreAction> = {}): ExploreAction => ({
  id: key, controlKey: key, kind: 'textField', label: key, hint: '', identifier: '', value, obscured: false, focused: false, enabled: true,
  box: {left: 0, top: 0, right: 300, bottom: 60}, center: [150, 30], ...over,
});
const act = (over: Partial<DriverActResult> = {}): DriverActResult => ({performed: true, elapsedMs: 100, ...over});

// ---------------------------------------------------------------------------------------------------------------
test('registry: twelve families in Appendix D order, unique ids, each registers a streaming ExploreCheck', () => {
  const fams = defaultCheckFamilies();
  assert.deepEqual(fams.map(f => f.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(new Set(fams.map(f => f.family)).size, 12);
  const reg = registerDefaultChecks();
  assert.equal(reg.list().length, 12);
  assert.deepEqual(reg.list().map(c => c.family), fams.map(f => f.family));
  assert.equal(registerDefaultChecks(new CheckRegistry(), ['technical-text']).list().length, 1);
  // A clean observation through the whole registry fires nothing.
  assert.deepEqual(reg.observation(obs({labels: ['Welcome back', 'Orders', 'Settings']}), 0), []);
});

// ---------------------------------------------------------------------------------------------------------------
test('F1 ui-backend plant: error on success, "no items" with data, count mismatch, offline while online', () => {
  const api = [{method: 'GET', pathShape: '/api/orders', status: 200, itemCount: 3}];
  assert.deepEqual(kinds(detectUiBackend({route: '/orders', step: 1, labels: ['Something went wrong'], api})), ['error-on-success']);
  assert.deepEqual(kinds(detectUiBackend({route: '/orders', step: 1, labels: ['No orders yet'], api})), ['empty-with-data']);
  assert.deepEqual(kinds(detectUiBackend({route: '/orders', step: 1, labels: ['Orders (5)'], api})), ['count-mismatch']);
  assert.deepEqual(kinds(detectUiBackend({route: '/orders', step: 1, labels: ["You're offline"], api})), ['offline-while-online']);
});
test('F1 ui-backend clean + decoys: deliberate "0 items" with empty list; validation hint; paginated total; real offline', () => {
  assert.deepEqual(detectUiBackend({route: '/orders', step: 1, labels: ['Orders (3)', 'Order #12'], api: [{method: 'GET', pathShape: '/api/orders', status: 200, itemCount: 3}]}), []);
  assert.deepEqual(detectUiBackend({route: '/cart', step: 1, labels: ['0 items', 'Your cart is empty'], api: [{method: 'GET', pathShape: '/api/cart', status: 200, itemCount: 0}]}), [], 'decoy: specified empty state');
  assert.deepEqual(detectUiBackend({route: '/signup', step: 1, labels: ['Email is required', 'Invalid email'], api: [{method: 'GET', pathShape: '/api/config', status: 200}]}), [], 'decoy: validation');
  assert.deepEqual(detectUiBackend({route: '/search', step: 1, labels: ['120 results'], api: [{method: 'GET', pathShape: '/api/search', status: 200, itemCount: 20, total: 120}]}), [], 'decoy: paginated');
  assert.deepEqual(detectUiBackend({route: '/feed', step: 1, labels: ['No internet connection'], api: [{method: 'GET', pathShape: '/api/feed', status: 0, networkError: true}]}), [], 'decoy: really offline');
  assert.deepEqual(detectUiBackend({route: '/feed', step: 1, labels: ['Something went wrong'], api: []}), [], 'no API facts: never guess');
});
test('F1 streaming adapter reads apiFacts from the act result and does not repeat a signature', () => {
  const check = defaultCheckFamilies()[0].createCheck();
  const r = {...act(), apiFacts: [{method: 'GET', pathShape: '/api/orders', status: 200, itemCount: 2}]};
  const after = obs({route: '/orders', labels: ['No orders']});
  assert.equal(check.onAct!({kind: 'back'}, r, obs(), after, 3).length, 1);
  assert.equal(check.onAct!({kind: 'back'}, r, obs(), after, 4).length, 0);
});

// ---------------------------------------------------------------------------------------------------------------
test('F2 nav-consistency plant: cart count resets on back; a like disappears after refresh', () => {
  const back = detectNavConsistency({before: {route: '/shop', stateId: 'a', labels: ['Cart (3)']}, after: {route: '/shop', stateId: 'a', labels: ['Cart (0)']}, via: 'back'});
  assert.deepEqual(kinds(back), ['changed-after-back']);
  assert.equal(back[0].severity, 'high');
  const refresh = detectNavConsistency({before: {route: '/reel/7', stateId: 'r', labels: ['Unlike', '12 likes']}, after: {route: '/reel/7', stateId: 'r', labels: ['Like', '12 likes']}, via: 'refresh'});
  assert.deepEqual(kinds(refresh), ['changed-after-refresh']);
});
test('F2 nav-consistency clean + decoys: mutation in between; volatile time labels; declared session-only key; scrolled away', () => {
  const s = (labels: string[], route = '/shop') => ({route, stateId: 'a', labels});
  assert.deepEqual(detectNavConsistency({before: s(['Cart (3)']), after: s(['Cart (3)']), via: 'back'}), []);
  assert.deepEqual(detectNavConsistency({before: s(['Cart (3)']), after: s(['Cart (0)']), via: 'back', between: [{method: 'POST', pathShape: '/api/cart/clear', status: 200}]}), [], 'decoy: user cleared the cart');
  assert.deepEqual(detectNavConsistency({before: s(['Posted: 2 min ago']), after: s(['Posted: 3 min ago']), via: 'refresh'}), [], 'decoy: volatile');
  assert.deepEqual(detectNavConsistency({before: s(['Drafts (2)']), after: s(['Drafts (0)']), via: 'relaunch', volatileKeys: ['draft']}), [], 'decoy: session-only by spec');
  assert.deepEqual(detectNavConsistency({before: s(['Cart (3)', 'Wishlist (1)']), after: s(['Cart (3)']), via: 'back'}), [], 'scrolled out of view');
  assert.deepEqual(detectNavConsistency({before: s(['Cart (3)']), after: s(['Cart (0)'], '/checkout'), via: 'back'}), [], 'different screen');
});
test('F2 streaming adapter compares the remembered screen after a back step', () => {
  const check = defaultCheckFamilies()[1].createCheck();
  assert.deepEqual(check.onAct!({kind: 'tap', actionId: 'x', label: 'Open', center: [1, 1]}, act(), obs(), obs({route: '/shop', labels: ['Cart (3)']}), 1), []);
  assert.deepEqual(check.onAct!({kind: 'tap', actionId: 'y', label: 'Item', center: [1, 1]}, act(), obs(), obs({route: '/item/9', labels: ['Add to cart']}), 2), []);
  assert.equal(check.onAct!({kind: 'back'}, act(), obs(), obs({route: '/shop', labels: ['Cart (0)']}), 3).length, 1);
});

// ---------------------------------------------------------------------------------------------------------------
const lobs = (atMs: number, o: Partial<DriverObservation>, step = 0): LifecycleEvent => ({kind: 'observe', atMs, step, obs: {...obs(o)}});
const life = (atMs: number, event: 'pause' | 'resume' | 'kill' | 'relaunch'): LifecycleEvent => ({kind: 'lifecycle', atMs, event});
test('F3 lifecycle plant: form cleared on resume; crash on resume during a request', () => {
  const cleared = detectLifecycle({timeline: [lobs(0, {route: '/post/new', actions: [field('caption', 'Hello')]}), life(10, 'pause'), life(5000, 'resume'), lobs(5100, {route: '/post/new', actions: [field('caption', '')]})]});
  assert.deepEqual(kinds(cleared), ['form-cleared-on-resume']);
  const crash = detectLifecycle({timeline: [lobs(0, {route: '/checkout'}), {kind: 'request', atMs: 5, phase: 'start', id: 'r1'}, life(10, 'pause'), life(3000, 'resume'), lobs(3100, {route: '/checkout', foreground: false})]});
  assert.deepEqual(kinds(crash), ['crash-on-resume']);
  assert.match(crash[0].message, /in flight/);
  assert.equal(crash[0].severity, 'critical');
});
test('F3 lifecycle clean + decoys: kept on resume; cleared after kill+relaunch; sign-in after session timeout; password fields', () => {
  assert.deepEqual(detectLifecycle({timeline: [lobs(0, {route: '/post/new', actions: [field('caption', 'Hello')]}), life(10, 'pause'), life(500, 'resume'), lobs(600, {route: '/post/new', actions: [field('caption', 'Hello')]})]}), []);
  assert.deepEqual(detectLifecycle({timeline: [lobs(0, {route: '/post/new', actions: [field('caption', 'Hello')]}), life(10, 'pause'), life(20, 'kill'), life(30, 'relaunch'), lobs(900, {route: '/post/new', actions: [field('caption', '')]})]}), [], 'decoy: drafts not kept across kill');
  assert.deepEqual(detectLifecycle({sessionTimeoutMs: 600_000, timeline: [lobs(0, {route: '/wallet'}), life(10, 'pause'), life(700_000, 'resume'), lobs(700_100, {route: '/login'})]}), [], 'decoy: session timeout');
  assert.deepEqual(kinds(detectLifecycle({sessionTimeoutMs: 600_000, timeline: [lobs(0, {route: '/wallet'}), life(10, 'pause'), life(2000, 'resume'), lobs(2100, {route: '/login'})]})), ['screen-lost-on-resume'], 'short pause to login is a defect');
  assert.deepEqual(detectLifecycle({timeline: [lobs(0, {route: '/login', actions: [field('password', '', {obscured: true})]}), life(10, 'pause'), life(500, 'resume'), lobs(600, {route: '/login', actions: [field('password', '', {obscured: true})]})]}), []);
});
test('F3 streaming adapter: a relaunch that does not come back to the foreground is a crash', () => {
  const check = defaultCheckFamilies()[2].createCheck();
  assert.deepEqual(check.onAct!({kind: 'relaunch'}, act(), obs(), obs(), 1), []);
  assert.equal(check.onAct!({kind: 'relaunch'}, act(), obs(), obs({foreground: false}), 2).length, 1);
});

// ---------------------------------------------------------------------------------------------------------------
const W = 64, H = 128;
function screen(draw: (x: number, y: number) => number): GrayImage {
  const gray = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) gray[y * W + x] = Math.max(0, Math.min(255, Math.round(draw(x, y))));
  return {width: W, height: H, gray};
}
const checker = (x: number, y: number) => ((x >> 1) + (y >> 1)) % 2 ? 40 : 210;
const baseDraw = (x: number, y: number) => (y < 16 ? 30 : y >= 40 && y < 72 && x >= 8 && x < 56 ? checker(x, y) : y >= 96 && y < 112 && x >= 16 && x < 48 ? 60 : 245);
test('F4 visual-diff plant: overlapped button; missing image', () => {
  const baseline = {cellId: 'cell-home', image: screen(baseDraw), masks: [{left: 0, top: 0, right: 64, bottom: 16}]};
  // A second button drawn over the first one's area, shifted up.
  const overlapped = screen((x, y) => (y >= 84 && y < 100 && x >= 16 && x < 48 ? 60 : baseDraw(x, y)));
  assert.deepEqual(kinds(detectVisualDiff({baseline, candidate: {cellId: 'cell-home', image: overlapped, route: '/home', step: 4}})), ['layout-changed']);
  const missing = screen((x, y) => (y >= 40 && y < 72 && x >= 8 && x < 56 ? 230 : baseDraw(x, y)));
  assert.deepEqual(kinds(detectVisualDiff({baseline, candidate: {cellId: 'cell-home', image: missing, route: '/home', step: 4}})), ['missing-content']);
});
test('F4 visual-diff clean + decoys: change only inside a masked region; pixel noise; different screen size', () => {
  const baseline = {cellId: 'cell-home', image: screen(baseDraw), masks: [{left: 0, top: 0, right: 64, bottom: 16}]};
  assert.deepEqual(detectVisualDiff({baseline, candidate: {cellId: 'cell-home', image: screen(baseDraw), route: '/home', step: 1}}), []);
  const clock = screen((x, y) => (y < 16 ? (x * 37 + y * 11) % 255 : baseDraw(x, y)));
  assert.deepEqual(detectVisualDiff({baseline, candidate: {cellId: 'cell-home', image: clock, route: '/home', step: 1}}), [], 'decoy: masked clock');
  const noise = screen((x, y) => baseDraw(x, y) + (((x * 7 + y * 13) % 7) - 3));
  assert.deepEqual(detectVisualDiff({baseline, candidate: {cellId: 'cell-home', image: noise, route: '/home', step: 1}}), [], 'decoy: anti-alias noise');
  assert.deepEqual(detectVisualDiff({baseline, candidate: {cellId: 'cell-home', image: {width: 32, height: 64, gray: new Uint8Array(32 * 64)}, route: '/home', step: 1}}), [], 'not comparable');
});
test('F4 decodes 8-bit PNGs (RGB, all five filter types) to the same luminance', () => {
  const img = screen(baseDraw);
  const rows: Buffer[] = [];
  for (let y = 0; y < H; y++) {
    const ft = y % 5, cur = Buffer.alloc(W * 3), prev = Buffer.alloc(W * 3);
    for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) cur[x * 3 + c] = img.gray[y * W + x];
    if (y > 0) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) prev[x * 3 + c] = img.gray[(y - 1) * W + x];
    const out = Buffer.alloc(W * 3);
    for (let i = 0; i < W * 3; i++) {
      const a = i >= 3 ? cur[i - 3] : 0, b = prev[i], cc = i >= 3 ? prev[i - 3] : 0;
      const p = a + b - cc, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - cc);
      const pred = ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? (a + b) >> 1 : pa <= pb && pa <= pc ? a : pb <= pc ? b : cc;
      out[i] = (cur[i] - pred) & 0xff;
    }
    rows.push(Buffer.from([ft]), out);
  }
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
  const decoded = decodePngGray(png)!;
  assert.equal(decoded.width, W);
  assert.deepEqual([...decoded.gray], [...img.gray]);
  assert.equal(decodePngGray(Buffer.from('not a png at all, definitely not')), undefined);
});

// ---------------------------------------------------------------------------------------------------------------
const node = (over: Partial<A11yNode>): A11yNode => ({label: 'Buy', role: 'button', interactive: true, rectDp: {left: 0, top: 0, right: 120, bottom: 48}, fg: '#ffffff', bg: '#1a237e', fontSizeSp: 16, ...over});
test('F5 accessibility: WCAG contrast formula matches the reference values', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff')! * 100) / 100, 21);
  assert.equal(Math.round(contrastRatio('#777777', '#ffffff')! * 100) / 100, 4.48);
  assert.equal(contrastRatio('#fff', '#fff'), 1);
  assert.equal(contrastRatio('nope', '#fff'), undefined);
});
test('F5 accessibility plant: 30 dp target, unlabeled icon button, low contrast, clipped at 1.3x', () => {
  const found = detectAccessibility({route: '/home', step: 2, nodes: [
    node({label: 'Like', role: 'icon-button', rectDp: {left: 10, top: 10, right: 40, bottom: 40}}),
    node({label: '', role: 'icon-button', rectDp: {left: 50, top: 0, right: 98, bottom: 48}}),
    node({label: 'Terms apply', role: 'text', interactive: false, fg: '#aaaaaa', bg: '#ffffff'}),
    node({label: 'Total price incl. VAT', role: 'text', interactive: false, clippedAtScales: [1.3, 2]}),
  ]});
  assert.deepEqual(kinds(found), ['clipped-at-scale', 'contrast', 'target-size', 'unlabeled-control']);
});
test('F5 accessibility clean + decoys: padded hit area; disabled control; decorative image; clipped only at 2x; ellipsis by design; large text at 3:1', () => {
  assert.deepEqual(detectAccessibility({route: '/home', step: 1, nodes: [node({})]}), []);
  assert.deepEqual(detectAccessibility({route: '/home', step: 1, nodes: [
    node({label: 'Like', role: 'icon-button', rectDp: {left: 10, top: 10, right: 40, bottom: 40}, hitRectDp: {left: 1, top: 1, right: 49, bottom: 49}}),
    node({label: 'Pay', enabled: false, fg: '#bbbbbb', bg: '#eeeeee'}),
    node({label: '', role: 'image', interactive: false, decorative: true}),
    node({label: 'Long title', role: 'text', interactive: false, clippedAtScales: [2]}),
    node({label: 'Very long product name', role: 'text', interactive: false, clippedAtScales: [1, 1.3], ellipsisByDesign: true}),
    node({label: 'Big heading', role: 'text', interactive: false, fontSizeSp: 28, fg: '#888888', bg: '#ffffff'}),
  ]}), []);
});
test('F5 streaming adapter flags unlabeled controls from the driver and never guesses sizes without logical size', () => {
  const check = defaultCheckFamilies()[4].createCheck();
  const btn = (label: string, logicalSize?: {width: number; height: number}): ExploreAction => ({...field('b'), kind: 'button', label, logicalSize});
  assert.deepEqual(check.onObservation!(obs({actions: [btn('Save')]}), 1), []);
  assert.deepEqual(kinds(check.onObservation!(obs({actions: [btn('')]}), 2)), ['unlabeled-control']);
  assert.deepEqual(kinds(check.onObservation!(obs({actions: [btn('Tiny', {width: 24, height: 24})]}), 3)), ['target-size']);
});

// ---------------------------------------------------------------------------------------------------------------
const frames = (n: number, slow: number[] = [], slowMs = 40) => Array.from({length: n}, (_, i) => ({buildMs: slow.includes(i) ? slowMs : 6, rasterMs: 7}));
test('F6 performance plant: janky list, frozen frame, slow cold start, leak over repeated visits', () => {
  const found = detectPerformance({
    frames: [{route: '/feed', frames: frames(60, Array.from({length: 12}, (_, i) => 10 + i * 4))}, {route: '/map', frames: frames(30, [20], 900)}],
    startup: [{kind: 'cold', ms: 6200}, {kind: 'cold', ms: 5900}, {kind: 'cold', ms: 6400}],
    memory: Array.from({length: 8}, (_, i) => ({route: '/reel', visit: i + 1, mb: 120 + i * 4})),
  });
  assert.deepEqual(kinds(found), ['frozen-frame', 'jank', 'memory-growth', 'slow-cold-start']);
});
test('F6 performance clean + decoys: one warm-up jank frame on open; first-visit cache warm-up then flat', () => {
  assert.deepEqual(detectPerformance({frames: [{route: '/feed', frames: frames(60)}], startup: [{kind: 'cold', ms: 1800}], memory: Array.from({length: 8}, (_, i) => ({route: '/reel', visit: i + 1, mb: 150 + (i % 2)}))}), []);
  assert.deepEqual(detectPerformance({frames: [{route: '/feed', frames: frames(60, [0, 1, 2], 120)}]}), [], 'decoy: shader warm-up frames');
  assert.deepEqual(detectPerformance({frames: [{route: '/feed', frames: frames(60, [30], 30)}]}), [], 'decoy: one isolated slow frame');
  assert.deepEqual(detectPerformance({memory: [{route: '/reel', visit: 1, mb: 100}, ...Array.from({length: 7}, (_, i) => ({route: '/reel', visit: i + 2, mb: 160 + (i % 2) * 0.5}))]}), [], 'decoy: cache warm-up');
});

// ---------------------------------------------------------------------------------------------------------------
test('F7 technical-text plant: error screen, "null" leak, raw exception, untranslated key', () => {
  assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: [], uiHealth: {errorScreen: true}})), ['error-screen']);
  assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: ['Hello, null'] })), ['placeholder-leak']);
  assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: ['Rs. NaN'] })), ['placeholder-leak']);
  assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: ["Instance of 'UserModel'"] })), ['placeholder-leak']);
  assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: ['FormatException: Invalid radix-10 number'] })), ['raw-exception']);
  assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: ["type 'Null' is not a subtype of type 'String'"] })), ['raw-exception']);
  assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: ['home.title'] })), ['untranslated-key']);
  assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: ['wallet.topUp.button'] })), ['untranslated-key']);
  // TBM-13: an interpolation the app never filled.
  for (const l of ['{gift} from {sender}', 'Hello, {{ name }}', 'Paid ${amount}'])
    assert.deepEqual(kinds(detectTechnicalText({route: '/p', step: 1, labels: [l]})), ['placeholder-leak'], l);
});
test('F7 technical-text clean + decoys: prose word, validation "Error:", domains, files, versions, abbreviations', () => {
  assert.deepEqual(detectTechnicalText({route: '/p', step: 1, labels: ['Welcome', 'Balance Rs. 1,200']}), []);
  for (const l of ['Null and void: a guide', 'Error: enter 6 digits', 'shop.example.com', 'photo.jpg', 'v1.2.3', 'e.g.', 'www.example.np', 'Nullable fields', 'Ram Sharma',
    'Rose from Bikash Thapa', 'बिकाश थापा बाट Rose', 'Smile :-}', '{ }', 'Set {1, 2, 3}'])
    assert.deepEqual(detectTechnicalText({route: '/p', step: 1, labels: [l]}), [], l);
  assert.equal(isUntranslatedKey('settings.privacy'), true);
  assert.equal(isUntranslatedKey('Settings'), false);
});

// ---------------------------------------------------------------------------------------------------------------
test('F8 client-security plant: deep link bypass, data and token after sign-out, secrets in logs (redacted only)', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c2lnbmF0dXJlc2lnbmF0dXJl';
  const found = detectClientSecurity({
    protectedRoutes: ['/wallet', '/profile*'],
    deepLinks: [{link: 'testapp://app/wallet?ref=1', signedIn: false, landedRoute: '/wallet'}],
    afterSignOut: [{route: '/home', step: 9, labels: ['Hi Synthetic Tester'], storageKeys: ['flutter.access_token', 'locale']}],
    privateMarkers: ['Synthetic Tester'],
    logs: ['I/flutter: GET /api/me', `I/flutter: Authorization: Bearer ${jwt}`, 'D/app: login password=hunter22secret'],
  });
  assert.deepEqual(kinds(found), ['credential-after-signout', 'data-after-signout', 'deeplink-bypass', 'secret-in-log', 'secret-in-log']);
  const text = JSON.stringify(found);
  assert.ok(!text.includes(jwt) && !text.includes('hunter22secret') && !text.includes('Synthetic Tester'), 'no secret or private value in findings');
  // Two different secret kinds in two lines both survive dedupe as separate signatures.
  assert.equal(found.filter(f => f.signature.includes('secret-in-log')).length, 2);
});
test('F8 client-security clean + decoys: public deep link; protected link redirected to sign-in; harmless storage; token words in logs', () => {
  assert.deepEqual(detectClientSecurity({
    protectedRoutes: ['/wallet', '/profile*'],
    deepLinks: [{link: 'testapp://app/product/12', signedIn: false, landedRoute: '/product/12'}, {link: 'testapp://app/wallet', signedIn: false, landedRoute: '/login'}, {link: 'testapp://app/wallet', signedIn: true, landedRoute: '/wallet'}],
    afterSignOut: [{route: '/login', step: 3, labels: ['Sign in', 'Popular products'], storageKeys: ['onboarding_seen', 'locale', 'theme']}],
    privateMarkers: ['Synthetic Tester'],
    logs: ['token_type=bearer', 'Authorization: [REDACTED]', 'password field focused', 'refresh_token=[REDACTED]'],
  }), []);
});

// ---------------------------------------------------------------------------------------------------------------
test('F9 input-locale plant: price accepts letters; Nepali digits rejected; mis-summed Nepali digits; mangled value', () => {
  const found = detectInputLocale({
    probes: [
      {route: '/sell', step: 1, field: 'Price', kind: 'price', input: '12abc', accepted: true},
      {route: '/cart', step: 2, field: 'Quantity', kind: 'quantity', input: '३', accepted: false},
      {route: '/sell', step: 3, field: 'Stock', kind: 'quantity', input: '१२५', accepted: true, displayed: '12'},
    ],
    sums: [{route: '/cart', step: 4, label: 'Total', inputs: ['१००', '२५०'], displayedTotal: 'Rs. 100250'}],
  });
  assert.deepEqual(kinds(found), ['letters-accepted', 'mis-summed', 'nepali-digits-rejected', 'value-mangled']);
});
test('F9 input-locale clean + decoys: ASCII-only OTP rejects Nepali digits; free text accepts letters; grouped amounts sum right', () => {
  assert.deepEqual(detectInputLocale({
    probes: [
      {route: '/otp', step: 1, field: 'OTP', kind: 'number', input: '१२३४५६', accepted: false, asciiOnly: true},
      {route: '/sell', step: 2, field: 'Title', kind: 'text', input: 'Blue shirt', accepted: true},
      {route: '/sell', step: 3, field: 'Price', kind: 'price', input: '1,25,000', accepted: true, displayed: 'Rs. 125000'},
      {route: '/sell', step: 4, field: 'Price', kind: 'price', input: 'abc', accepted: false},
      {route: '/cart', step: 5, field: 'Quantity', kind: 'quantity', input: '३', accepted: true, displayed: '3'},
    ],
    sums: [{route: '/cart', step: 6, label: 'Total', inputs: ['रू १,२५०', '250.50'], displayedTotal: 'रू १,५००.५०'}],
  }), []);
});

// ---------------------------------------------------------------------------------------------------------------
const send = (atMs: number, msgId: string): CrossDeviceEvent => ({kind: 'send', device: 'A', to: 'B', atMs, msgId});
const see = (device: string, atMs: number, messages: {id: string; status?: string}[]): CrossDeviceEvent => ({kind: 'observe', device, atMs, messages});
test('F10 cross-device plant: never delivered; duplicate; out of order; read status backwards', () => {
  assert.deepEqual(kinds(detectCrossDevice({events: [send(0, 'm1'), see('B', 5000, []), see('B', 20_000, [])]})), ['never-delivered']);
  assert.deepEqual(kinds(detectCrossDevice({events: [send(0, 'm1'), see('B', 2000, [{id: 'm1'}, {id: 'm1'}])]})), ['duplicate-delivery']);
  assert.deepEqual(kinds(detectCrossDevice({events: [send(0, 'm1'), send(10, 'm2'), see('B', 2000, [{id: 'm2'}, {id: 'm1'}])]})), ['out-of-order']);
  assert.deepEqual(kinds(detectCrossDevice({events: [send(0, 'm1'), see('B', 900, [{id: 'm1'}]), see('A', 1000, [{id: 'm1', status: 'read'}]), see('A', 2000, [{id: 'm1', status: 'delivered'}])]})), ['status-backwards']);
});
test('F10 cross-device clean + decoys: offline then delivered once; unsent before delivery; forward skip; run ended early', () => {
  assert.deepEqual(detectCrossDevice({events: [send(0, 'm1'), send(5, 'm2'), send(9, 'm3'), see('B', 3000, []), see('B', 12_000, [{id: 'm1'}, {id: 'm2'}, {id: 'm3'}]), see('B', 30_000, [{id: 'm1'}, {id: 'm2'}, {id: 'm3'}])]}), [], 'decoy: offline then delivered');
  assert.deepEqual(detectCrossDevice({events: [send(0, 'm1'), {kind: 'unsend', device: 'A', atMs: 300, msgId: 'm1'}, see('B', 20_000, [])]}), [], 'decoy: unsent');
  assert.deepEqual(detectCrossDevice({events: [send(0, 'm1'), see('B', 900, [{id: 'm1'}]), see('A', 1000, [{id: 'm1', status: 'sent'}]), see('A', 2000, [{id: 'm1', status: 'read'}])]}), [], 'decoy: forward skip');
  assert.deepEqual(detectCrossDevice({events: [send(0, 'm1'), see('B', 3000, [])]}), [], 'inconclusive: window not over');
});

// ---------------------------------------------------------------------------------------------------------------
const run = (bridge: boolean, journeys: JourneyRun['journeys']): JourneyRun => ({build: {id: bridge ? 'b-dev' : 'b-rel', bridge}, journeys});
test('F11 release-parity plant (X4.3 contract): crash only in release; pass with bridge, fail without', () => {
  const r = releaseParity(
    run(true, [{journeyId: 'j-checkout', outcome: 'passed', finalRoute: '/order/1'}, {journeyId: 'j-login', outcome: 'passed'}, {journeyId: 'j-feed', outcome: 'passed'}]),
    run(false, [{journeyId: 'j-checkout', outcome: 'crashed', signature: 'SIGSEGV in libapp.so'}, {journeyId: 'j-login', outcome: 'failed'}, {journeyId: 'j-feed', outcome: 'passed'}]),
  );
  assert.deepEqual(kinds(r.findings), ['crashed-release-only', 'failed-release-only']);
  assert.equal(r.findings.find(f => f.signature.includes('crashed'))!.severity, 'critical');
  assert.equal(r.compared, 3);
  assert.equal(r.agreed, 1);
});
test('F11 release-parity clean + decoys: bridge-only steps; blocked; unknown black-box route; missing journey', () => {
  const r = releaseParity(
    run(true, [{journeyId: 'j1', outcome: 'passed', finalRoute: '/home'}, {journeyId: 'j2', outcome: 'passed', bridgeOnly: true}, {journeyId: 'j3', outcome: 'passed'}, {journeyId: 'j4', outcome: 'passed'}]),
    run(false, [{journeyId: 'j1', outcome: 'passed', finalRoute: null}, {journeyId: 'j2', outcome: 'failed'}, {journeyId: 'j3', outcome: 'blocked'}]),
  );
  assert.deepEqual(r.findings, []);
  assert.equal(r.agreed, 1);
  assert.deepEqual(r.inconclusive.map(i => i.reason).sort(), ['blocked', 'bridge-only-steps', 'missing-on-one-side']);
  assert.throws(() => releaseParity(run(false, []), run(false, [])), /bridge build run/);
});

// ---------------------------------------------------------------------------------------------------------------
const spin = (atMs: number, spinners = 1, labels: string[] = []) => ({atMs, route: '/feed', stateId: 'feed', spinners, labels});
test('F12 network-faults plant: endless spinner after the fault cleared; duplicate order after retry', () => {
  const input: NetworkFaultsInput = {
    faults: [{profile: 'timeout', fromMs: 0, toMs: 10_000}],
    screens: [spin(1000), spin(5000), spin(10_000), spin(15_000), spin(25_000)],
    requests: [
      {method: 'POST', pathShape: '/api/orders', status: 0, atMs: 2000, timedOut: true},
      {method: 'POST', pathShape: '/api/orders', status: 201, atMs: 9000, resultId: 'o-1'},
      {method: 'POST', pathShape: '/api/orders', status: 201, atMs: 12_000, resultId: 'o-2'},
    ],
  };
  assert.deepEqual(kinds(detectNetworkFaults(input)), ['duplicate-change-after-retry', 'endless-spinner']);
  assert.equal(detectNetworkFaults(input).find(f => f.signature.includes('duplicate'))!.severity, 'critical');
});
test('F12 network-faults clean + decoys: slow spinner that clears; offline message with spinner while down; idempotent retry; orders far apart', () => {
  assert.deepEqual(detectNetworkFaults({faults: [{profile: 'slow', fromMs: 0, toMs: 8000}], screens: [spin(500), spin(4000), spin(9000), spin(12_000, 0)], requests: []}), [], 'decoy: clears within grace');
  assert.deepEqual(detectNetworkFaults({faults: [{profile: 'offline', fromMs: 0, toMs: 90_000}], screens: [spin(1000, 1, ["You're offline"]), spin(40_000, 1, ["You're offline"]), spin(80_000, 1, ['Retry'])], requests: []}), [], 'decoy: really offline, user told');
  assert.deepEqual(detectNetworkFaults({faults: [{profile: 'error', fromMs: 0, toMs: 5000}], screens: [], requests: [
    {method: 'POST', pathShape: '/api/orders', status: 503, atMs: 1000, idempotencyKey: 'k1'},
    {method: 'POST', pathShape: '/api/orders', status: 201, atMs: 3000, idempotencyKey: 'k1', resultId: 'o-1'},
    {method: 'POST', pathShape: '/api/orders', status: 200, atMs: 4000, idempotencyKey: 'k1', resultId: 'o-1'},
  ]}), [], 'decoy: server deduplicated');
  assert.deepEqual(detectNetworkFaults({faults: [], screens: [], requests: [
    {method: 'POST', pathShape: '/api/orders', status: 201, atMs: 0, resultId: 'o-1'},
    {method: 'POST', pathShape: '/api/orders', status: 201, atMs: 600_000, resultId: 'o-2'},
  ]}), [], 'decoy: two real orders');
});

// ---------------------------------------------------------------------------------------------------------------
test('detectors are deterministic and never mutate their input', () => {
  const input = {route: '/orders', step: 1, labels: ['No orders yet'], api: [{method: 'GET', pathShape: '/api/orders', status: 200, itemCount: 3}]};
  const copy = structuredClone(input);
  assert.deepEqual(detectUiBackend(input), detectUiBackend(input));
  assert.deepEqual(input, copy);
});
