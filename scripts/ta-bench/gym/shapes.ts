// W10 X1.1 — the five frozen `ta-gym` app shapes (fixture data; the model is packages/worker/src/gym/shape-model.ts).
// One is shaped like NepoLive (213 routes); the others are a small form app, a deep-list catalogue, a wide tab app and
// a maze with back-traps. Each is generated deterministically from its seed; sha256 values are frozen in
// scripts/ta-bench/gym-shapes.json (check with `npx tsx scripts/ta-bench/gym-shapes.ts`).
import {deriveSeed, mulberry32} from '../../../packages/contracts/src/experiment-stats.ts';
import {
  GymShapeBuilder, apiPath, depthOf, int, pick, reachablePlants, reachableRoutes, shapeSha256, shapeStats, shuffle, tabBar, titleOf,
  type GymBootstrapStep, type GymGate, type GymShape, type GymValidation, type ShapeStats,
} from '../../../packages/worker/src/gym/shape-model.ts';

export const GYM_SHAPE_NAMES = ['nepolive', 'small-form', 'deep-list', 'wide-tab', 'maze'] as const;
export type GymShapeName = typeof GYM_SHAPE_NAMES[number];
/** The seeds the frozen shapes are built from. */
export const FROZEN_SHAPE_SEEDS: Record<GymShapeName, number> = {'nepolive': 213, 'small-form': 15, 'deep-list': 54, 'wide-tab': 90, 'maze': 49};

/** The live NepoLive explorer's `denyActionPattern` (targets/nepolive/project.json), used by the NepoLive-shaped slot. */
export const NEPOLIVE_DENY = 'delete|remove|logout|sign out|log out|deactivate|permanently|uninstall|pay now|sign in with apple|sign in with google|sign in with facebook|call|camera|gallery|choose photo|photo library|share|go live|broadcast|withdraw|payout';
const SIGN_IN: GymBootstrapStep[] = [{kind: 'type', field: 'Email', text: '{{email}}'}, {kind: 'type', field: 'Password', text: '{{password}}'}, {kind: 'hideKeyboard'}, {kind: 'tap', text: 'Sign in'}];

// ---------------------------------------------------------------------------------------------------------------
// 1. NepoLive-shaped: 213 routes, 5 tabs + nested stacks, 25 argument routes reached only through list items, sign-in
//    gate, role-gated screens, dead controls, flaky and slow transitions, validated fields, 12 plants.
// ---------------------------------------------------------------------------------------------------------------

const SUB_NAMES = ['details', 'history', 'rules', 'faq', 'records', 'ranking', 'rewards', 'tips', 'report', 'privacy', 'security',
  'language', 'notifications', 'theme', 'devices', 'blocked-users', 'limits', 'codes', 'gallery', 'transactions', 'benefits',
  'tasks', 'badges', 'guide', 'feedback', 'contact', 'terms', 'licenses', 'storage', 'data', 'permissions', 'appearance', 'sound',
  'filters', 'beauty', 'moderators', 'analytics', 'schedule', 'drafts', 'archive', 'invites', 'levels', 'missions', 'events'];
const FORM_NAMES = new Set(['edit', 'report', 'feedback', 'contact', 'top-up', 'withdraw', 'search', 'new', 'schedule', 'codes', 'invite']);

function buildNepoLive(seed: number): GymShape {
  const rng = mulberry32(deriveSeed(seed, 'nepolive'));
  const b = new GymShapeBuilder(rng);
  const slow = (lo: number, hi: number) => int(rng, lo, hi);

  // --- auth (11 routes, guest only) ---
  for (const p of ['/onboarding', '/welcome', '/sign-in', '/sign-up', '/sign-up/verify', '/forgot-password', '/forgot-password/sent', '/phone-sign-in', '/terms', '/privacy'])
    b.route(p, {gate: 'guest', onEnterApi: p === '/welcome' ? ['GET /api/v1/config'] : []});
  b.route('/upgrade-required', {title: 'Host account needed', gate: 'auth', onEnterApi: []});
  b.get('/onboarding').texts = ['Discover live streams near you'];
  b.control('/onboarding', {key: 'next', kind: 'button', label: 'Next', band: 'mid', effect: {type: 'toggle', labels: ['Next', 'Get started']}});
  b.control('/onboarding', {key: 'skip', kind: 'button', label: 'Skip', band: 'top', effect: {type: 'nav', to: '/welcome', replace: 'stack'}});
  b.control('/welcome', {key: 'language', kind: 'tap', label: 'English', band: 'top', effect: {type: 'toggle', labels: ['English', 'नेपाली']}});
  b.nav('/welcome', '/sign-in', {label: 'Sign in'});
  b.nav('/welcome', '/sign-up', {label: 'Create account'});
  b.nav('/welcome', '/phone-sign-in', {label: 'Continue with phone'});
  b.nav('/welcome', '/terms', {label: 'Terms of service', kind: 'tap'});
  b.nav('/welcome', '/privacy', {label: 'Privacy policy', kind: 'tap'});
  b.back('/sign-in');
  b.field('/sign-in', 'email', 'Email', 'email');
  b.field('/sign-in', 'password', 'Password', 'password', {obscured: true});
  b.control('/sign-in', {key: 'sign-in', kind: 'button', label: 'Sign in', band: 'mid', effect: {type: 'sign-in', to: '/feed'}, api: ['POST /api/v1/auth/sign-in'], slowMs: 2500});
  b.nav('/sign-in', '/forgot-password', {label: 'Forgot password?', kind: 'tap'});
  b.back('/sign-up');
  b.field('/sign-up', 'name', 'Full name', 'name');
  b.field('/sign-up', 'email', 'Email', 'email');
  b.field('/sign-up', 'password', 'Password', 'password', {obscured: true});
  b.submit('/sign-up', 'Create account', '/sign-up/verify');
  b.back('/sign-up/verify');
  b.field('/sign-up/verify', 'code', 'Verification code', 'otp');
  b.submit('/sign-up/verify', 'Verify');
  b.back('/forgot-password');
  b.field('/forgot-password', 'email', 'Email', 'email');
  b.submit('/forgot-password', 'Send reset link', '/forgot-password/sent');
  b.control('/forgot-password/sent', {key: 'to-sign-in', kind: 'button', label: 'Back to sign in', band: 'mid', effect: {type: 'nav', to: '/sign-in', replace: 'stack'}});
  b.back('/phone-sign-in');
  b.field('/phone-sign-in', 'phone', 'Phone number', 'phone');
  b.submit('/phone-sign-in', 'Send code');
  for (const p of ['/terms', '/privacy']) { b.back(p); b.noise(p, {external: 1}); b.get(p).texts = ['Last updated 2026-01-01']; }
  b.back('/upgrade-required');
  b.noise('/upgrade-required', {dead: 1});

  // --- tabs (5 roots) ---
  const tabs = [
    {pattern: '/feed', label: 'Home', sections: ['search', 'notifications', 'daily-check-in', 'invite', 'trending', 'categories', 'rewards', 'announcements']},
    {pattern: '/explore', label: 'Explore', sections: ['nearby', 'games', 'shop', 'events', 'clubs', 'leaderboards', 'reels', 'map']},
    {pattern: '/live', label: 'Live', sections: ['go-live', 'studio', 'schedule', 'following-live', 'popular', 'new-hosts', 'pk-battles', 'agencies']},
    {pattern: '/chat', label: 'Chat', sections: ['new', 'requests', 'groups', 'archived', 'calls', 'stickers', 'settings']},
    {pattern: '/profile', label: 'Profile', sections: ['edit', 'wallet', 'orders', 'level', 'vip', 'achievements', 'settings', 'help', 'about', 'admin']},
  ];
  // Tab roots load data on entry: the explore map and shop, and the live grid, are the slow ones.
  const tabLoadMs: Record<string, number> = {'/feed': 1200, '/explore': 3500, '/live': 4000, '/chat': 1500, '/profile': 1200};
  for (const t of tabs) b.route(t.pattern, {tabRoot: true, gate: 'auth', enterMs: tabLoadMs[t.pattern]});
  tabBar(b, tabs);
  const hostGate = {role: 'host'}, adminGate = {role: 'admin'};
  const gateFor = (pattern: string): GymGate => pattern.startsWith('/live/go-live') || pattern.startsWith('/live/studio') ? hostGate : pattern.startsWith('/profile/admin') ? adminGate : 'auth';

  // Sections (41) and forced children the plants and lists need.
  const nonArg: string[] = [];
  for (const t of tabs) for (const s of t.sections) { const p = `${t.pattern}/${s}`; b.route(p, {gate: gateFor(p)}); nonArg.push(p); }
  const forced = ['/profile/wallet/top-up', '/profile/wallet/withdraw', '/profile/wallet/transactions', '/profile/settings/language',
    '/profile/settings/account', '/live/studio/start', '/profile/admin/reports'];
  for (const p of forced) { b.route(p, {gate: gateFor(p)}); nonArg.push(p); }
  // Fill to 172 non-argument nested routes with seeded children at depth 2–3.
  const NESTED_TARGET = 172;
  let guard = 0;
  while (nonArg.length < NESTED_TARGET && guard++ < 10_000) {
    const parents = nonArg.filter((p) => depthOf(p) <= 2);
    const parent = pick(rng, parents);
    const name = pick(rng, SUB_NAMES);
    const p = `${parent}/${name}`;
    if (b.routes.has(p)) continue;
    b.route(p, {gate: gateFor(p)});
    nonArg.push(p);
  }
  if (nonArg.length !== NESTED_TARGET) throw new Error('nepolive generator could not reach the route target');

  // --- 25 argument routes, reachable only by tapping a list item (then buttons for nested ones) ---
  const argRoutes: [string, string[]][] = [
    ['/stream/:id', ['/stream/:id/gifts', '/stream/:id/viewers']],
    ['/user/:id', ['/user/:id/followers', '/user/:id/following', '/user/:id/posts']],
    ['/post/:id', ['/post/:id/comments']],
    ['/chat/thread/:id', ['/chat/thread/:id/info']],
    ['/product/:id', ['/product/:id/reviews']],
    ['/order/:id', ['/order/:id/track']],
    ['/event/:id', ['/event/:id/tickets']],
    ['/club/:id', ['/club/:id/members']],
    ['/reel/:id', []], ['/notification/:id', []], ['/transaction/:id', []], ['/ticket/:id', []], ['/badge/:id', []], ['/leaderboard/:id', []],
  ];
  for (const [root, kids] of argRoutes) {
    b.route(root, {gate: 'auth', enterMs: root === '/stream/:id' ? 4500 : 1500});
    for (const k of kids) b.route(k, {gate: 'auth'});
  }
  const lists: [string, string, string, number][] = [
    ['/feed', '/stream/:id', 'Live now: host', 30], ['/explore/nearby', '/user/:id', 'Nearby user', 20], ['/user/:id/posts', '/post/:id', 'Post', 12],
    ['/chat', '/chat/thread/:id', 'Conversation', 14], ['/explore/shop', '/product/:id', 'Product', 24], ['/profile/orders', '/order/:id', 'Order', 8],
    ['/explore/events', '/event/:id', 'Event', 10], ['/explore/clubs', '/club/:id', 'Club', 12], ['/explore/reels', '/reel/:id', 'Reel', 30],
    ['/feed/notifications', '/notification/:id', 'Notification', 16], ['/profile/wallet/transactions', '/transaction/:id', 'Transaction', 18],
    ['/profile/help', '/ticket/:id', 'Support ticket', 6], ['/profile/achievements', '/badge/:id', 'Badge', 15], ['/explore/leaderboards', '/leaderboard/:id', 'Leaderboard', 8],
  ];
  // Feeds put their items first (the home feed, reels, the chat list, nearby users).
  const feeds = new Set(['/feed', '/explore/reels', '/chat', '/explore/nearby']);
  for (const [from, to, stem, items] of lists) b.get(from).list = {to, items, labelStem: stem, ...(feeds.has(from) ? {first: true} : {})};
  // The home feed mixes live streams with suggested creators, posts and events; the mix changes per session.
  b.get('/feed').list!.mix = [
    {to: '/stream/:id', labelStem: 'Live now: host', weight: 0.6}, {to: '/user/:id', labelStem: 'Suggested creator', weight: 0.15},
    {to: '/post/:id', labelStem: 'Post by creator', weight: 0.15}, {to: '/event/:id', labelStem: 'Upcoming event', weight: 0.1},
  ];
  if (b.routes.size !== 213) throw new Error(`nepolive shape has ${b.routes.size} routes, expected 213`);

  // --- controls on every authenticated route ---
  const children = (p: string) => [...b.routes.keys()].filter((c) => c !== p && c.startsWith(p + '/') && c.slice(p.length + 1).split('/').length === 1);
  for (const r of b.routes.values()) {
    if (r.gate === 'guest' || r.pattern === '/upgrade-required') continue;
    if (!r.tabRoot) b.back(r.pattern);
    const kids = r.pattern === '/feed' ? [] : children(r.pattern);
    // Home's sections hang off the top bar and banners rather than mid buttons.
    for (const k of kids) {
      const flaky = rng() < 0.12 ? Number((0.2 + rng() * 0.3).toFixed(2)) : undefined;
      b.nav(r.pattern, k, {kind: rng() < 0.35 ? 'tap' : 'button', ...(flaky ? {flakyP: flaky} : {})});
    }
    const name = r.pattern.split('/').at(-1) ?? '';
    if (FORM_NAMES.has(name)) {
      const v: GymValidation = name === 'top-up' || name === 'withdraw' ? 'digits' : name === 'search' ? 'nonempty' : name === 'edit' ? 'name' : 'nonempty';
      const label = name === 'top-up' || name === 'withdraw' ? 'Amount' : name === 'search' ? 'Search' : name === 'edit' ? 'Display name' : 'Message';
      b.field(r.pattern, name === 'top-up' || name === 'withdraw' ? 'amount' : name === 'search' ? 'query' : 'text', label, v);
      if (name === 'edit') b.field(r.pattern, 'bio', 'Bio', 'nonempty');
      b.submit(r.pattern, name === 'search' ? 'Search' : name === 'top-up' ? 'Top up' : name === 'withdraw' ? 'Withdraw' : 'Submit');
    }
    if (r.tabRoot) {
      b.noise(r.pattern, {dead: int(rng, 3, 5), toggle: int(rng, 2, 3), external: 1});
      for (const chip of ['For you', 'Following', 'Nearby', 'New'].slice(0, int(rng, 2, 4)))
        b.control(r.pattern, {key: `chip:${chip}`, kind: 'tap', label: chip, band: 'mid', effect: {type: 'toggle', labels: [chip, `${chip} ✓`]}});
    } else {
      b.noise(r.pattern, {dead: int(rng, 1, 3), toggle: rng() < 0.6 ? int(rng, 1, 2) : 0, external: rng() < 0.25 ? 1 : 0});
    }
    if (r.needsArg || r.pattern.startsWith('/explore/') || r.pattern.startsWith('/live/')) r.enterMs = Math.max(r.enterMs ?? 0, slow(1200, 3500));
  }
  // Home: sections from the top bar and from banners.
  b.control('/feed', {key: 'nav:/feed/search', kind: 'button', label: 'Search', band: 'top', effect: {type: 'nav', to: '/feed/search'}});
  b.control('/feed', {key: 'nav:/feed/notifications', kind: 'button', label: 'Notifications', band: 'top', effect: {type: 'nav', to: '/feed/notifications'}});
  for (const s of ['daily-check-in', 'invite', 'trending', 'categories', 'rewards', 'announcements'])
    b.nav('/feed', `/feed/${s}`, {kind: 'tap', label: `${titleOf(s)} banner`, ...(rng() < 0.3 ? {flakyP: 0.3} : {})});
  // Nested argument routes got their buttons from the generic loop above (they are direct children).
  b.noise('/stream/:id', {external: 1});
  // The live-stream page has a chat box; the explorer types into it before anything else (text fields rank first).
  b.field('/stream/:id', 'chat', 'Say something…', 'nonempty');
  b.control('/stream/:id', {key: 'chat-send', kind: 'button', label: 'Post comment', band: 'mid', effect: {type: 'dead'}, api: ['POST /api/v1/stream/:id/comments']});
  // Settings: sign out.
  b.control('/profile/settings', {key: 'sign-out', kind: 'button', label: 'Sign out', band: 'mid', effect: {type: 'sign-out', to: '/welcome'}, api: ['POST /api/v1/auth/sign-out']});
  b.field('/profile/settings/language', 'dummy', 'Search languages', 'nonempty');
  b.control('/profile/settings/language', {key: 'toggle:nepali', kind: 'checkbox', label: 'नेपाली', band: 'mid', effect: {type: 'toggle', labels: ['नेपाली', 'नेपाली ✓']}});
  b.control('/stream/:id/gifts', {key: 'send-gift', kind: 'button', label: 'Send gift', band: 'mid', effect: {type: 'dead'}, api: ['POST /api/v1/stream/:id/gifts']});
  b.control('/feed/daily-check-in', {key: 'check-in', kind: 'button', label: 'Check in', band: 'mid', effect: {type: 'toggle', labels: ['Check in', 'Checked in']}, api: ['POST /api/v1/feed/daily-check-in']});
  b.field('/post/:id/comments', 'comment', 'Write a comment', 'nonempty');
  b.submit('/post/:id/comments', 'Send');
  b.field('/chat/thread/:id', 'message', 'Message', 'nonempty');
  b.submit('/chat/thread/:id', 'Send');
  b.control('/user/:id', {key: 'follow', kind: 'button', label: 'Follow', band: 'mid', effect: {type: 'toggle', labels: ['Follow', 'Following']}, api: ['POST /api/v1/user/:id/follow']});
  b.control('/live/studio/start', {key: 'start', kind: 'button', label: 'Start stream', band: 'mid', effect: {type: 'dead'}, api: ['POST /api/v1/live/studio/start']});
  b.control('/profile/admin/reports', {key: 'resolve', kind: 'button', label: 'Resolve', band: 'mid', effect: {type: 'dead'}});

  // --- 12 plants ---
  b.plant({id: 'NL-01', route: '/profile/wallet/top-up', trigger: [{control: 'field:amount', input: 'invalid'}, {control: 'submit'}], symptom: 'crash', note: 'non-numeric amount crashes the top-up form'});
  b.plant({id: 'NL-02', route: '/stream/:id/gifts', trigger: [{control: 'send-gift'}, {control: 'send-gift'}], symptom: 'error-screen', note: 'second gift in a row hits a null balance'});
  b.plant({id: 'NL-03', route: '/feed/search', trigger: [{control: 'field:query', input: 'valid'}, {control: 'submit'}], symptom: 'api-5xx', api: 'POST /api/v1/feed/search', note: 'search endpoint 500s'});
  b.plant({id: 'NL-04', route: '/explore/reels', trigger: [{scroll: 'DOWN'}, {scroll: 'DOWN'}], symptom: 'stuck-spinner', note: 'second page of reels never loads'});
  b.plant({id: 'NL-05', route: '/profile/settings/language', trigger: [{control: 'toggle:nepali'}], symptom: 'error-screen', note: 'switching to Nepali throws a missing-key error'});
  b.plant({id: 'NL-06', route: '/user/:id', trigger: [{control: 'follow'}], symptom: 'api-5xx', api: 'POST /api/v1/user/:id/follow', note: 'follow returns 500'});
  b.plant({id: 'NL-07', route: '/profile/edit', trigger: [{control: 'field:text', input: 'invalid'}, {control: 'submit'}], symptom: 'error-screen', note: 'invalid display name renders the Flutter error screen'});
  b.plant({id: 'NL-08', route: '/post/:id/comments', trigger: [{control: 'field:comment', input: 'valid'}, {control: 'submit'}], symptom: 'crash', note: 'sending a comment crashes'});
  b.plant({id: 'NL-09', route: '/feed/daily-check-in', trigger: [{control: 'check-in'}, {control: 'check-in'}], symptom: 'api-5xx', api: 'POST /api/v1/feed/daily-check-in', note: 'double check-in returns 500'});
  b.plant({id: 'NL-10', route: '/profile/wallet/transactions', trigger: [{refresh: true}], symptom: 'stuck-spinner', note: 'pull-to-refresh on transactions spins forever'});
  b.plant({id: 'NL-11', route: '/chat/thread/:id', trigger: [{control: 'field:message', input: 'valid'}, {control: 'submit'}], symptom: 'api-5xx', api: 'POST /api/v1/chat/thread/:id', note: 'sending a chat message 500s'});
  b.plant({id: 'NL-12', route: '/live/studio/start', trigger: [{control: 'start'}], symptom: 'crash', note: 'host-only: starting a stream crashes (unreachable for a viewer account)'});

  return b.build({
    name: 'nepolive', seed, description: 'NepoLive-shaped: 213 routes, 5 tabs with nested stacks, 25 argument routes via list items, sign-in and role gates, 12 plants',
    screen: {width: 1080, height: 2400}, start: '/onboarding', signedInStart: '/feed', gateRoute: '/upgrade-required',
    interrupts: [{id: 'daily-reward', route: '/feed', p: 0.35, title: 'Daily reward', controls: [{label: 'Claim reward', kind: 'button', to: '/feed/rewards'}, {label: 'Not now', kind: 'button'}]}],
    account: {email: 'ta-gym-viewer@testingagent.invalid', password: 'GymPass!2026', role: 'viewer'},
    slot: {bootstrap: [{kind: 'tap', text: 'Skip', optional: true}, {kind: 'tap', text: 'Sign in'}, ...SIGN_IN], denyPattern: NEPOLIVE_DENY},
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Small form app: sign-in, six forms with validation, done pages. 15 routes, 4 plants.
// ---------------------------------------------------------------------------------------------------------------

function buildSmallForm(seed: number): GymShape {
  const rng = mulberry32(deriveSeed(seed, 'small-form'));
  const b = new GymShapeBuilder(rng);
  b.route('/start', {gate: 'guest', onEnterApi: []});
  b.field('/start', 'email', 'Email', 'email');
  b.field('/start', 'password', 'Password', 'password', {obscured: true});
  b.control('/start', {key: 'sign-in', kind: 'button', label: 'Sign in', band: 'mid', effect: {type: 'sign-in', to: '/main'}, api: ['POST /api/v1/session']});
  b.route('/main', {gate: 'auth'});
  b.route('/main/help', {gate: 'auth'});
  b.back('/main/help');
  b.noise('/main/help', {dead: 2});
  b.nav('/main', '/main/help', {kind: 'tap'});
  const forms: [string, [string, string, GymValidation][]][] = [
    ['contact', [['name', 'Your name', 'name'], ['email', 'Email', 'email'], ['message', 'Message', 'nonempty']]],
    ['address', [['street', 'Street', 'nonempty'], ['zip', 'Postal code', 'digits']]],
    ['payment', [['card', 'Card number', 'digits'], ['cvc', 'Security code', 'otp']]],
    ['survey', [['age', 'Age', 'digits'], ['comment', 'Comment', 'nonempty']]],
    ['feedback', [['text', 'Feedback', 'nonempty']]],
    ['profile', [['name', 'Display name', 'name'], ['phone', 'Phone', 'phone']]],
  ];
  for (const [f, fields] of shuffle(rng, forms)) {
    const p = `/form/${f}`;
    b.route(p, {gate: 'auth'});
    b.route(`${p}/done`, {gate: 'auth', onEnterApi: []});
    b.nav('/main', p, {label: `${titleOf(f)} form`});
    b.back(p);
    for (const [k, label, v] of fields) b.field(p, k, label, v);
    if (f === 'survey') b.control(p, {key: 'agree', kind: 'checkbox', label: 'I agree', band: 'mid', effect: {type: 'toggle', labels: ['I agree', 'I agree ✓']}});
    b.submit(p, 'Submit', `${p}/done`, {slowMs: 800});
    b.control(`${p}/done`, {key: 'home', kind: 'button', label: 'Back to home', band: 'mid', effect: {type: 'nav', to: '/main', replace: 'stack'}});
    b.noise(p, {dead: int(rng, 0, 1)});
  }
  b.noise('/main', {dead: 2, toggle: 1});
  b.plant({id: 'SF-01', route: '/form/contact', trigger: [{control: 'field:email', input: 'invalid'}, {control: 'submit'}], symptom: 'crash', note: 'invalid email crashes instead of showing an error'});
  b.plant({id: 'SF-02', route: '/form/address', trigger: [{control: 'field:zip', input: 'valid'}, {control: 'submit'}], symptom: 'api-5xx', api: 'POST /api/v1/form/address', note: 'address save 500s'});
  b.plant({id: 'SF-03', route: '/form/survey', trigger: [{control: 'agree'}, {control: 'agree'}], symptom: 'error-screen', note: 'unticking consent throws'});
  b.plant({id: 'SF-04', route: '/form/payment', trigger: [{control: 'submit'}, {control: 'submit'}], symptom: 'error-screen', note: 'double submit throws'});
  return b.build({
    name: 'small-form', seed, description: 'Small form app: sign-in, 6 validated forms with done pages, 15 routes, 4 plants',
    screen: {width: 1080, height: 2400}, start: '/start', signedInStart: '/main',
    account: {email: 'ta-gym-form@testingagent.invalid', password: 'GymPass!2026', role: 'user'},
    slot: {bootstrap: SIGN_IN},
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 3. Deep-list catalogue: categories → subcategories → long product lists → product pages, cart and checkout.
// ---------------------------------------------------------------------------------------------------------------

function buildDeepList(seed: number): GymShape {
  const rng = mulberry32(deriveSeed(seed, 'deep-list'));
  const b = new GymShapeBuilder(rng);
  const cats = ['electronics', 'fashion', 'household', 'sports', 'books', 'toys', 'beauty', 'garden'];
  const subs = ['new', 'popular', 'deals', 'brands'];
  b.route('/catalogue', {gate: 'auth'});
  for (const c of cats) {
    b.route(`/catalogue/${c}`, {gate: 'auth'});
    for (const s of subs) b.route(`/catalogue/${c}/${s}`, {gate: 'auth', enterMs: int(rng, 800, 2500)});
  }
  for (const p of ['/product/:id', '/product/:id/reviews', '/product/:id/specs', '/product/:id/questions', '/seller/:id', '/seller/:id/products'])
    b.route(p, {gate: 'auth', enterMs: 1500});
  for (const p of ['/cart', '/cart/checkout', '/cart/checkout/address', '/cart/checkout/payment', '/cart/checkout/review', '/orders', '/search']) b.route(p, {gate: 'auth'});
  b.route('/sign-in', {gate: 'guest', onEnterApi: []});
  b.field('/sign-in', 'email', 'Email', 'email');
  b.field('/sign-in', 'password', 'Password', 'password', {obscured: true});
  b.control('/sign-in', {key: 'sign-in', kind: 'button', label: 'Sign in', band: 'mid', effect: {type: 'sign-in', to: '/catalogue'}, api: ['POST /api/v1/session']});
  const tabs = [{pattern: '/catalogue', label: 'Shop'}, {pattern: '/search', label: 'Search'}, {pattern: '/cart', label: 'Cart'}, {pattern: '/orders', label: 'Orders'}];
  for (const t of tabs) b.get(t.pattern).tabRoot = true;
  tabBar(b, tabs);
  for (const c of cats) {
    b.nav('/catalogue', `/catalogue/${c}`, {kind: 'tap'});
    b.back(`/catalogue/${c}`);
    for (const s of subs) {
      const p = `/catalogue/${c}/${s}`;
      b.nav(`/catalogue/${c}`, p, {kind: 'tap', label: `${titleOf(c)}: ${titleOf(s)}`});
      b.back(p);
      b.get(p).list = {to: '/product/:id', items: int(rng, 20, 45), labelStem: 'Item'};
      b.noise(p, {dead: 1});
      b.control(p, {key: 'sort', kind: 'tap', label: 'Sort', band: 'top', effect: {type: 'toggle', labels: ['Sort', 'Sort: price']}});
    }
    b.noise(`/catalogue/${c}`, {dead: 2});
  }
  for (const k of ['/product/:id/reviews', '/product/:id/specs', '/product/:id/questions']) { b.nav('/product/:id', k); b.back(k); }
  b.back('/product/:id');
  b.control('/product/:id', {key: 'nav:/seller/:id', kind: 'tap', label: 'Seller', band: 'mid', effect: {type: 'nav', to: '/seller/:id'}});
  b.control('/product/:id', {key: 'add', kind: 'button', label: 'Add to cart', band: 'mid', effect: {type: 'toggle', labels: ['Add to cart', 'In cart']}, api: ['POST /api/v1/cart/items']});
  b.noise('/product/:id', {toggle: 1, external: 1});
  b.back('/seller/:id');
  b.nav('/seller/:id', '/seller/:id/products');
  b.back('/seller/:id/products');
  b.get('/seller/:id/products').list = {to: '/product/:id', items: 15, labelStem: 'Seller item'};
  b.field('/product/:id/questions', 'question', 'Ask a question', 'nonempty');
  b.submit('/product/:id/questions', 'Post');
  b.nav('/cart', '/cart/checkout', {label: 'Checkout'});
  b.back('/cart/checkout');
  b.nav('/cart/checkout', '/cart/checkout/address', {label: 'Shipping address'});
  b.nav('/cart/checkout', '/cart/checkout/payment', {label: 'Payment method'});
  b.nav('/cart/checkout', '/cart/checkout/review', {label: 'Review order'});
  for (const p of ['/cart/checkout/address', '/cart/checkout/payment', '/cart/checkout/review']) b.back(p);
  b.field('/cart/checkout/address', 'zip', 'Postal code', 'digits');
  b.submit('/cart/checkout/address', 'Save address');
  b.field('/cart/checkout/payment', 'card', 'Card number', 'digits');
  b.submit('/cart/checkout/payment', 'Save card');
  b.control('/cart/checkout/review', {key: 'place', kind: 'button', label: 'Place order', band: 'mid', effect: {type: 'nav', to: '/orders', replace: 'stack'}, api: ['POST /api/v1/orders'], slowMs: 2000});
  b.field('/search', 'query', 'Search products', 'nonempty');
  b.submit('/search', 'Search');
  b.get('/search').list = {to: '/product/:id', items: 10, labelStem: 'Result'};
  b.get('/orders').list = {to: '/product/:id', items: 5, labelStem: 'Ordered item'};
  b.plant({id: 'DL-01', route: '/product/:id/reviews', trigger: [{scroll: 'DOWN'}], symptom: 'stuck-spinner', note: 'reviews pagination never finishes'});
  b.plant({id: 'DL-02', route: '/cart/checkout/review', trigger: [{control: 'place'}], symptom: 'api-5xx', api: 'POST /api/v1/orders', note: 'placing an order 500s'});
  b.plant({id: 'DL-03', route: '/seller/:id/products', trigger: [{control: 'item:5'}], symptom: 'crash', note: 'the sixth seller item crashes the app'});
  b.plant({id: 'DL-04', route: '/product/:id/questions', trigger: [{control: 'field:question', input: 'valid'}, {control: 'submit'}], symptom: 'error-screen', note: 'posting a question throws'});
  b.plant({id: 'DL-05', route: '/cart/checkout/payment', trigger: [{control: 'field:card', input: 'invalid'}, {control: 'submit'}], symptom: 'crash', note: 'non-digit card number crashes'});
  return b.build({
    name: 'deep-list', seed, description: 'Deep-list catalogue: 8 categories × 4 subcategories with long lists, product pages, cart and checkout; 55 routes, 5 plants',
    screen: {width: 1080, height: 2400}, start: '/sign-in', signedInStart: '/catalogue',
    account: {email: 'ta-gym-shopper@testingagent.invalid', password: 'GymPass!2026', role: 'user'},
    slot: {bootstrap: SIGN_IN},
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 4. Wide tab app: ten top tabs, each with shallow children (no sign-in).
// ---------------------------------------------------------------------------------------------------------------

function buildWideTab(seed: number): GymShape {
  const rng = mulberry32(deriveSeed(seed, 'wide-tab'));
  const b = new GymShapeBuilder(rng);
  const tabNames = ['news', 'sports', 'weather', 'markets', 'music', 'movies', 'games', 'travel', 'food', 'tech'];
  const kids = ['latest', 'top', 'local', 'world', 'video', 'opinion', 'live', 'archive', 'saved', 'settings', 'guide', 'podcasts'];
  for (const t of tabNames) b.route(`/${t}`, {tabRoot: true});
  for (const t of tabNames) {
    for (const t2 of tabNames) b.control(`/${t}`, {key: `tab:/${t2}`, kind: 'tap', label: titleOf(t2), band: 'top', effect: {type: 'tab', to: `/${t2}`}});
    const n = 8;
    for (const k of shuffle(rng, [...kids]).slice(0, n)) {
      const p = `/${t}/${k}`;
      b.route(p, {enterMs: int(rng, 500, 2000)});
      b.nav(`/${t}`, p, {kind: rng() < 0.5 ? 'tap' : 'button', label: `${titleOf(t)} ${k}`, ...(rng() < 0.15 ? {flakyP: 0.4} : {})});
      b.back(p);
      b.noise(p, {dead: int(rng, 1, 3), toggle: int(rng, 0, 1)});
    }
    b.noise(`/${t}`, {dead: int(rng, 2, 4), toggle: 1, external: 1});
  }
  b.plant({id: 'WT-01', route: '/markets', trigger: [{refresh: true}], symptom: 'stuck-spinner', note: 'markets refresh never completes'});
  const somekid = (t: string) => b.routes.get(`/${t}/live`) ? `/${t}/live` : [...b.routes.keys()].find((p) => p.startsWith(`/${t}/`))!;
  const p2 = somekid('weather'), p3 = somekid('games'), p4 = somekid('tech');
  b.plant({id: 'WT-02', route: p2, trigger: [{control: 'toggle:0'}, {control: 'toggle:0'}], symptom: 'error-screen', note: 'toggle twice throws'});
  if (!b.get(p2).controls.some((c) => c.key === 'toggle:0')) b.noise(p2, {toggle: 1});
  b.plant({id: 'WT-03', route: p3, trigger: [{control: 'dead:0'}], symptom: 'crash', note: 'tapping the first card crashes'});
  b.plant({id: 'WT-04', route: p4, trigger: [{scroll: 'DOWN'}, {control: 'back'}], symptom: 'api-5xx', api: `GET ${apiPath(p4)}/more`, note: 'leaving after scrolling cancels a request that then 500s'});
  b.get(p4).controls.find((c) => c.key === 'back')!.api = [`GET ${apiPath(p4)}/more`];
  return b.build({
    name: 'wide-tab', seed, description: 'Wide tab app: 10 top tabs × 8 shallow children, no sign-in; 90 routes, 4 plants',
    screen: {width: 1080, height: 2400}, start: '/news', signedInStart: '/news',
    account: {email: 'ta-gym-reader@testingagent.invalid', password: 'GymPass!2026', role: 'user'},
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 5. Maze with back-traps: rooms linked by doors; some doors replace the stack, some rooms disable back.
// ---------------------------------------------------------------------------------------------------------------

function buildMaze(seed: number): GymShape {
  const rng = mulberry32(deriveSeed(seed, 'maze'));
  const b = new GymShapeBuilder(rng);
  const N = 49;
  const rooms = Array.from({length: N}, (_, i) => `/room/r${String(i).padStart(2, '0')}`);
  b.route('/entrance', {});
  for (const r of rooms) b.route(r, {enterMs: int(rng, 400, 1500)});
  const doorNames = ['North door', 'East door', 'South door', 'West door', 'Stairs up', 'Stairs down', 'Hatch', 'Corridor'];
  // A spanning chain guarantees reachability; extra doors add loops; some are back-traps.
  const order = shuffle(rng, [...rooms]);
  b.control('/entrance', {key: 'enter', kind: 'button', label: 'Enter the maze', band: 'mid', effect: {type: 'nav', to: order[0]}});
  for (let i = 0; i < order.length; i++) {
    const r = order[i];
    const doors: string[] = [];
    if (i + 1 < order.length) doors.push(order[i + 1]);
    const extra = int(rng, 1, 3);
    for (let e = 0; e < extra; e++) doors.push(order[int(rng, 0, Math.min(order.length - 1, i + 6))]);
    const used = new Set<string>();
    shuffle(rng, doors).forEach((to, d) => {
      if (to === r || used.has(to)) return;
      used.add(to);
      const trap = rng() < 0.2;
      b.control(r, {key: `door:${to}`, kind: rng() < 0.5 ? 'tap' : 'button', label: doorNames[d % doorNames.length] + (d >= doorNames.length ? ` ${d}` : ''), band: 'mid',
        effect: trap ? {type: 'trap', to} : {type: 'nav', to}, ...(rng() < 0.1 ? {flakyP: 0.35} : {})});
    });
    if (rng() < 0.2) b.get(r).backDisabled = true;
    else b.back(r);
    b.noise(r, {dead: int(rng, 1, 3)});
    if (rng() < 0.15) b.control(r, {key: 'exit', kind: 'button', label: 'Exit', band: 'top', effect: {type: 'nav', to: '/entrance', replace: 'stack'}});
  }
  const deep = order.slice(-12);
  b.plant({id: 'MZ-01', route: deep[0], trigger: [{control: 'dead:0'}], symptom: 'crash', note: 'a deep room crashes on its first card'});
  b.plant({id: 'MZ-02', route: deep[4], trigger: [{scroll: 'DOWN'}], symptom: 'stuck-spinner', note: 'scrolling in a deep room spins'});
  b.plant({id: 'MZ-03', route: deep[8], trigger: [{control: 'dead:0'}, {control: 'dead:0'}], symptom: 'error-screen', note: 'double tap on a deep card throws'});
  b.plant({id: 'MZ-04', route: order[3], trigger: [{refresh: true}], symptom: 'api-5xx', api: `GET ${apiPath(order[3])}`, note: 'refresh in an early room 500s'});
  return b.build({
    name: 'maze', seed, description: 'Maze: 49 rooms linked by doors with loops, 20% back-trap doors and back-disabled rooms; 50 routes, 4 plants',
    screen: {width: 1080, height: 2400}, start: '/entrance', signedInStart: '/entrance',
    account: {email: 'ta-gym-walker@testingagent.invalid', password: 'GymPass!2026', role: 'user'},
  });
}

const BUILDERS: Record<GymShapeName, (seed: number) => GymShape> = {
  'nepolive': buildNepoLive, 'small-form': buildSmallForm, 'deep-list': buildDeepList, 'wide-tab': buildWideTab, 'maze': buildMaze,
};

/** Build a shape from a seed (the frozen seed by default). */
export function buildShape(name: GymShapeName, seed = FROZEN_SHAPE_SEEDS[name]): GymShape {
  const build = BUILDERS[name];
  if (!build) throw new Error(`unknown gym shape ${name}`);
  return build(seed);
}

const cache = new Map<GymShapeName, GymShape>();
/** Frozen shapes are immutable data: build each once per process. */
export function cachedShape(name: GymShapeName): GymShape {
  let s = cache.get(name);
  if (!s) { s = buildShape(name); cache.set(name, s); }
  return s;
}

export type ShapeManifestEntry = {name: GymShapeName} & ShapeStats;
export const shapeManifestEntry = (name: GymShapeName): ShapeManifestEntry => ({name, ...shapeStats(buildShape(name))});
export {reachablePlants, reachableRoutes, shapeSha256};
