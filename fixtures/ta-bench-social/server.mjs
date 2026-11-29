// ta-bench-social — zero-dependency backend for the ta-bench-mobile Flutter fixture (W10 X1.2, ta-bench Suites C and D).
//
// A small social + shop service: five synthetic accounts, sign-in with expiring session tokens, a feed with likes and
// comments, follows, private messages with read status, notifications, a wallet with gifts, a shop with stock and
// orders, profile and settings. Seed data is fixed, ids are sequential, and with `frozenClock` every response is
// byte-for-byte reproducible. Specified behaviour: fixtures/ta-bench-mobile/requirements.md.
//
// Control endpoints (`/__*`) answer loopback callers only:
//   POST /__reset            reseed all data, clear faults and clock offset (plants are kept unless the body names them)
//   GET|POST /__plants       list or set the active server plants: {"active": ["id", ...] | "all" | "clean"}
//   GET|POST /__faults       network fault injection (realism class D): {"mode": "none|slow|offline|drop-response|error|timeout",
//                            "match": "/api/feed", "method": "GET", "delayMs": 4000, "status": 500, "times": 1}
//   POST /__expire           expire sessions: {"userId": "u-a"} or {} for every session
//   POST /__clock            move the server clock: {"advanceMs": 600000}
//   POST /__tick             the world moves on: one new post by the creator account
//   GET  /__stats            request counters
//
// Plants: every server plant is off unless named in TA_BENCH_PLANTS (comma list, "all" or "clean"), `--plants=` or
// POST /__plants. With no plants the server is the clean reference. Plant ids and their meaning are recorded only in
// the bench ground truth, never in TestingAgent core code.
import http from 'node:http';
import crypto from 'node:crypto';

/** Server-side plant switches known to this build of the fixture. */
export const SERVER_PLANTS = Object.freeze(['TBM-04', 'TBM-18', 'TBM-19', 'TBM-20', 'TBM-H02', 'TBM-H08', 'TBM-H10']);
export const BASE_EPOCH = Date.parse('2026-11-01T08:00:00.000Z');
export const SESSION_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_PORT = 18490;

/** Synthetic bench accounts. These are documented fixture credentials, not secrets. */
export const ACCOUNTS = Object.freeze([
  {id: 'u-a', handle: 'userA', name: 'Asha Gurung', email: 'usera@bench.test', password: 'bench-usera-1', role: 'user', city: 'Pokhara', bio: 'Tea, trails and photos.', private: false},
  {id: 'u-b', handle: 'userB', name: 'Bikash Thapa', email: 'userb@bench.test', password: 'bench-userb-1', role: 'user', city: 'Lalitpur', bio: 'Weekend climber.', private: true},
  {id: 'u-admin', handle: 'admin', name: 'Sita Admin', email: 'admin@bench.test', password: 'bench-admin-1', role: 'admin', city: 'Kathmandu', bio: 'Keeps the bench tidy.', private: false},
  {id: 'u-vendor', handle: 'vendor', name: 'Kathmandu Crafts', email: 'vendor@bench.test', password: 'bench-vendor-1', role: 'vendor', city: 'Bhaktapur', bio: 'Handmade goods since 1998.', private: false},
  {id: 'u-creator', handle: 'creator', name: 'Chhaya Rai', email: 'creator@bench.test', password: 'bench-creator-1', role: 'creator', city: 'Dharan', bio: 'Songs from the hills.', private: false},
]);

export const GIFTS = Object.freeze([
  {id: 'rose', name: 'Rose', price: 10},
  {id: 'star', name: 'Star', price: 50},
  {id: 'crown', name: 'Crown', price: 200},
]);
export const CREATOR_SHARE = 0.8;

const PRODUCTS = [
  {id: 1, name: 'Himalayan Tea', price: 450, stock: 25, category: 'tea'},
  {id: 2, name: 'Pashmina Scarf', price: 2500, stock: 8, category: 'textile'},
  {id: 3, name: 'Prayer Flags', price: 300, stock: 40, category: 'decor'},
  {id: 4, name: 'Singing Bowl', price: 1800, stock: 3, category: 'decor'},
  {id: 5, name: 'Brass Diya', price: 650, stock: 1, category: 'decor'},
  {id: 6, name: 'Lokta Notebook', price: 220, stock: 12, category: 'paper'},
  {id: 7, name: 'Dhaka Topi', price: 900, stock: 0, category: 'textile'},
  {id: 8, name: 'Thangka Print', price: 3200, stock: 5, category: 'art'},
];
const REVIEWS = [
  {productId: 1, userId: 'u-b', rating: 5, text: 'Fresh and fragrant.'},
  {productId: 1, userId: 'u-creator', rating: 4, text: 'Good morning tea.'},
  {productId: 2, userId: 'u-a', rating: 5, text: 'Soft and warm.'},
];
const POSTS = [
  ['u-creator', 'New song recording this weekend #music #nepal'],
  ['u-a', 'Sunrise over Phewa lake #pokhara #nepal'],
  ['u-vendor', 'Hand-beaten singing bowls, back in stock. #shop'],
  ['u-b', 'Sport climbing at Nagarjun #climb'],
  ['u-a', 'Best milk tea in Lakeside? #tea'],
  ['u-creator', 'Rehearsal notes #music'],
  ['u-admin', 'Community guidelines were updated. #news'],
  ['u-a', 'Trail to Australian Camp #trek'],
  ['u-creator', 'हाम्रो गीत #नेपाल'],
  ['u-vendor', 'Lokta paper notebooks #shop #paper'],
  ['u-b', 'Rope check before the climb #climb'],
  ['u-a', 'Momo night #food'],
  ['u-creator', 'Tour dates soon #music'],
  ['u-a', 'Rain in the valley #monsoon'],
];
const TAG_RE = /#([\p{L}\p{M}\p{N}_]+)/gu;
const NEPALI_DIGITS = '०१२३४५६७८९';

/** Nepali digits (०-९) normalised to Latin digits; other characters are untouched. */
export const toLatinDigits = s => String(s).replace(/[०-९]/g, d => String(NEPALI_DIGITS.indexOf(d)));

/** Parse the plant switch value: comma list, "all" or "clean"/empty. Unknown ids throw. */
export function parsePlants(value, known = SERVER_PLANTS) {
  const v = String(value ?? '').trim();
  if (!v || v === 'clean' || v === 'none') return [];
  if (v === 'all') return [...known];
  const ids = [...new Set(v.split(',').map(s => s.trim()).filter(Boolean))];
  const unknown = ids.filter(id => !known.includes(id));
  if (unknown.length) throw new Error('Unknown server plant: ' + unknown.join(', '));
  return ids.sort();
}

export const isLoopback = addr => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(String(addr ?? ''));

function seed() {
  const users = new Map(ACCOUNTS.map(a => [a.id, {...a}]));
  const iso = ms => new Date(BASE_EPOCH + ms).toISOString();
  const posts = POSTS.map(([authorId, text], i) => ({
    id: 'p-' + String(i + 1).padStart(2, '0'), authorId, text, tags: tagsOf(text), createdAt: iso(i * 3600_000),
    sponsored: i === 2, likes: new Set(), comments: [],
  }));
  posts[1].likes.add('u-creator');
  posts[1].likes.add('u-vendor');
  posts[0].likes.add('u-a');
  posts[4].comments.push({id: 'c-1', authorId: 'u-creator', text: 'Try the place near the boat stand!', createdAt: iso(5 * 3600_000)});
  posts[1].comments.push({id: 'c-2', authorId: 'u-b', text: 'Beautiful.', createdAt: iso(2 * 3600_000)});
  const follows = new Set(['u-b>u-a', 'u-a>u-creator', 'u-b>u-creator', 'u-creator>u-a', 'u-vendor>u-a']);
  const threads = [
    {id: 't-1', members: ['u-a', 'u-b']},
    {id: 't-2', members: ['u-a', 'u-creator']},
    {id: 't-3', members: ['u-b', 'u-vendor']},
  ];
  const messages = [
    {id: 'm-1', threadId: 't-1', senderId: 'u-b', text: 'Climbing on Saturday?', createdAt: iso(60_000), status: 'read', clientId: null, hiddenFor: null},
    {id: 'm-2', threadId: 't-1', senderId: 'u-a', text: 'Yes! 7 am at the gate.', createdAt: iso(120_000), status: 'read', clientId: null, hiddenFor: null},
    {id: 'm-3', threadId: 't-1', senderId: 'u-b', text: 'Great, bring the rope.', createdAt: iso(180_000), status: 'sent', clientId: null, hiddenFor: null},
    {id: 'm-4', threadId: 't-2', senderId: 'u-creator', text: 'Thanks for the support!', createdAt: iso(240_000), status: 'read', clientId: null, hiddenFor: null},
    {id: 'm-5', threadId: 't-2', senderId: 'u-a', text: 'Loved the new song.', createdAt: iso(300_000), status: 'read', clientId: null, hiddenFor: null},
    {id: 'm-6', threadId: 't-3', senderId: 'u-b', text: 'Is the scarf available in red?', createdAt: iso(360_000), status: 'sent', clientId: null, hiddenFor: null},
  ];
  const notifications = [
    {id: 'n-1', userId: 'u-a', type: 'like', text: 'Chhaya Rai liked your post', createdAt: iso(400_000), read: false},
    {id: 'n-2', userId: 'u-a', type: 'follow', text: 'Bikash Thapa followed you', createdAt: iso(500_000), read: false},
    {id: 'n-3', userId: 'u-a', type: 'comment', text: 'Bikash Thapa commented: Beautiful.', createdAt: iso(600_000), read: true},
    {id: 'n-4', userId: 'u-b', type: 'message', text: 'Asha Gurung sent you a message', createdAt: iso(120_000), read: true},
    {id: 'n-5', userId: 'u-creator', type: 'follow', text: 'Asha Gurung followed you', createdAt: iso(700_000), read: false},
  ].reverse();
  const wallets = new Map([['u-a', 500], ['u-b', 300], ['u-admin', 0], ['u-vendor', 0], ['u-creator', 50]]);
  const history = [];
  for (let i = 0; i < 60; i++) {
    const topUp = i % 3 === 0;
    history.push({id: 'w-' + String(i + 1).padStart(3, '0'), userId: 'u-a', kind: topUp ? 'top-up' : 'gift-sent',
      amount: topUp ? 100 : -10, note: topUp ? 'Top-up' : 'Rose to Chhaya Rai', createdAt: iso(-(60 - i) * 86400_000)});
  }
  history.push({id: 'w-061', userId: 'u-b', kind: 'top-up', amount: 300, note: 'Top-up', createdAt: iso(-86400_000)});
  history.reverse();
  const reports = [
    {id: 'r-1', postId: 'p-07', reason: 'Spam', status: 'open', reporterId: 'u-b'},
    {id: 'r-2', postId: 'p-12', reason: 'Off topic', status: 'open', reporterId: 'u-creator'},
    {id: 'r-3', postId: 'p-04', reason: 'Unsafe climbing advice', status: 'resolved', reporterId: 'u-a'},
  ];
  const settings = new Map(ACCOUNTS.map(a => [a.id, {notifyMessages: true, notifyLikes: true, language: 'en', theme: 'system'}]));
  return {
    users, posts, follows, threads, messages, notifications, wallets, history, reports, settings,
    products: PRODUCTS.map(p => ({...p})), reviews: REVIEWS.map(r => ({...r})),
    carts: new Map(), orders: [], idempotency: new Map(), topUps: [], blocks: new Set(), giftsReceived: [],
    sessions: new Map(), failures: new Map(), seq: {post: POSTS.length, comment: 2, message: 6, notification: 5, order: 1000, wallet: 61, session: 0, thread: 3, tick: 0, product: PRODUCTS.length},
  };
}

function tagsOf(text) {
  return [...new Set([...String(text).matchAll(TAG_RE)].map(m => m[1].toLowerCase()))];
}

/**
 * Start the backend. Options: port (0 = ephemeral), host (default 127.0.0.1), plants (array or switch string),
 * orderDelayMs (default 1000, the specified order processing time), topUpPendingMs (default 2000),
 * frozenClock (true: the clock moves only through /__clock, for reproducible tests).
 */
export function start(opts = {}) {
  if (typeof opts === 'number') opts = {port: opts};
  const {port = 0, host = '127.0.0.1', orderDelayMs = 1000, topUpPendingMs = 2000, frozenClock = false} = opts;
  const startedAt = Date.now();
  const state = {
    data: seed(),
    plants: new Set(Array.isArray(opts.plants) ? parsePlants(opts.plants.join(',')) : parsePlants(opts.plants ?? process.env.TA_BENCH_PLANTS ?? '')),
    fault: {mode: 'none'},
    clockOffset: 0,
    held: new Set(),
    stats: {requests: 0, api: 0, runHeader: 0, faulted: 0},
  };
  const plant = id => state.plants.has(id);
  const feedCache = new Map();
  const invalidateFeed = userId => { for (const k of [...feedCache.keys()]) if (k.startsWith(userId + ':')) feedCache.delete(k); };
  const nowMs = () => BASE_EPOCH + 86400_000 * 30 + state.clockOffset + (frozenClock ? 0 : Date.now() - startedAt);
  const nowIso = () => new Date(nowMs()).toISOString();
  const D = () => state.data;
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ---- views --------------------------------------------------------------------------------------------------
  const userById = id => D().users.get(id);
  const brief = u => (u ? {id: u.id, name: u.name, handle: u.handle, role: u.role} : null);
  const follows = (a, b) => D().follows.has(a + '>' + b);
  const blocked = (blocker, other) => D().blocks.has(blocker + '>' + other);
  const canSeePosts = (viewer, author) => !author.private || viewer === author.id || follows(viewer, author.id);
  const postView = (p, viewer) => ({
    id: p.id, author: brief(userById(p.authorId)), text: p.text, tags: p.tags, createdAt: p.createdAt, sponsored: p.sponsored,
    likeCount: p.likes.size, likedByMe: p.likes.has(viewer), commentCount: p.comments.length,
  });
  const profileView = (u, viewer) => {
    const followerCount = [...D().follows].filter(f => f.endsWith('>' + u.id)).length;
    const followingCount = [...D().follows].filter(f => f.startsWith(u.id + '>')).length;
    const visible = canSeePosts(viewer, u);
    return {
      ...brief(u), bio: u.bio, city: u.city, private: u.private, followerCount, followingCount,
      followedByMe: follows(viewer, u.id), postsVisible: visible,
      postCount: D().posts.filter(p => p.authorId === u.id).length,
    };
  };
  const meView = u => ({...profileView(u, u.id), email: u.email});
  const maskEmail = e => e.replace(/^(.)[^@]*(@.*)$/, '$1***$2');
  const visibleMessages = (t, viewer) => D().messages.filter(m => m.threadId === t.id && m.hiddenFor !== viewer);
  const messageView = (m, viewer) => {
    let text = m.text;
    if (viewer !== m.senderId && plant('TBM-18') && /[^\x00-\x7f]/.test(text)) text = Buffer.from(text, 'utf8').toString('latin1');
    return {id: m.id, threadId: m.threadId, senderId: m.senderId, text, createdAt: m.createdAt, status: m.status, clientId: m.clientId};
  };
  const recipientCanSee = (m, viewer) => !(plant('TBM-19') && viewer !== m.senderId && m.text.length > 120);
  const threadView = (t, viewer) => {
    const msgs = visibleMessages(t, viewer).filter(m => recipientCanSee(m, viewer));
    const last = msgs[msgs.length - 1] ?? null;
    const other = brief(userById(t.members.find(m => m !== viewer)));
    return {id: t.id, other, lastMessage: last ? messageView(last, viewer) : null, unread: !!last && last.senderId !== viewer && last.status === 'sent'};
  };
  const cartOf = uid => D().carts.get(uid) ?? (D().carts.set(uid, []), D().carts.get(uid));
  const cartView = uid => {
    const items = cartOf(uid).map(i => {
      const p = D().products.find(x => x.id === i.productId);
      return {productId: i.productId, name: p.name, price: p.price, qty: i.qty, lineTotal: p.price * i.qty, stock: p.stock};
    });
    return {items, count: items.reduce((n, i) => n + i.qty, 0), total: items.reduce((n, i) => n + i.lineTotal, 0)};
  };
  const productView = p => {
    const rs = D().reviews.filter(r => r.productId === p.id);
    return {...p, reviewCount: rs.length, averageRating: rs.length ? Math.round((rs.reduce((n, r) => n + r.rating, 0) / rs.length) * 10) / 10 : null};
  };
  const orderView = o => ({id: o.id, userId: o.userId, items: o.items, total: o.total, status: o.status, createdAt: o.createdAt, name: o.name, address: o.address, phone: o.phone});
  const settleTopUps = uid => {
    const now = nowMs();
    for (const t of D().topUps) {
      if (!t.applied && t.userId === uid && t.availableAt <= now) {
        t.applied = true;
        D().wallets.set(uid, (D().wallets.get(uid) ?? 0) + t.amount);
        D().history.unshift({id: 'w-' + String(++D().seq.wallet).padStart(3, '0'), userId: uid, kind: 'top-up', amount: t.amount, note: 'Top-up', createdAt: new Date(t.availableAt).toISOString()});
      }
    }
  };
  const walletView = uid => {
    settleTopUps(uid);
    return {balance: D().wallets.get(uid) ?? 0, pending: D().topUps.filter(t => t.userId === uid && !t.applied).reduce((n, t) => n + t.amount, 0), currency: 'NPR'};
  };
  const notify = (userId, type, text) => {
    D().notifications.unshift({id: 'n-' + ++D().seq.notification, userId, type, text, createdAt: nowIso(), read: false});
  };

  // ---- helpers ------------------------------------------------------------------------------------------------
  class HttpError extends Error {
    constructor(status, error, message, extra = {}) { super(message); this.status = status; this.error = error; this.extra = extra; }
  }
  const fail = (status, error, message, extra) => { throw new HttpError(status, error, message, extra); };
  const str = (v, field, min, max) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s.length < min || s.length > max) fail(422, 'invalid_' + field, `${field} must be ${min}–${max} characters.`, {field});
    return s;
  };
  const wholeNumber = (v, field, min, max) => {
    const s = toLatinDigits(typeof v === 'number' ? String(v) : String(v ?? '').trim());
    if (!/^\d+$/.test(s)) fail(422, 'invalid_' + field, `${field} must be a whole number.`, {field});
    const n = Number(s);
    if (n < min || n > max) fail(422, 'invalid_' + field, `${field} must be between ${min} and ${max}.`, {field});
    return n;
  };
  const need = (ctx, ...roles) => {
    if (!ctx.user) fail(401, 'unauthenticated', 'Sign in to continue.');
    if (roles.length && !roles.includes(ctx.user.role)) fail(403, 'forbidden', "You don't have access to this.");
    return ctx.user;
  };

  // ---- routes -------------------------------------------------------------------------------------------------
  // [method, path pattern, operationId, handler(ctx) -> [status, body]]
  const R = [];
  const route = (method, pattern, operationId, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\{(\w+)\}/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    R.push({method, pattern, operationId, handler, re, keys});
  };

  route('GET', '/healthz', 'health', () => [200, {ok: true, service: 'ta-bench-social', version: 1}]);
  route('GET', '/openapi.json', 'openapi', () => [200, openapi()]);

  route('POST', '/api/auth/sign-in', 'signIn', ({body}) => {
    const email = typeof body.email === 'string' ? body.email : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const key = email.toLowerCase();
    const f = D().failures.get(key);
    if (f && f.lockedUntil > nowMs()) {
      const retryAfterSec = Math.ceil((f.lockedUntil - nowMs()) / 1000);
      fail(429, 'locked', `Too many attempts. Try again in ${retryAfterSec} s.`, {retryAfterSec});
    }
    const u = [...D().users.values()].find(x => x.email === email && x.password === password);
    if (!u) {
      const count = (f && f.lockedUntil <= nowMs() && f.count >= 3 ? 0 : f?.count ?? 0) + 1;
      D().failures.set(key, {count, lockedUntil: count >= 3 ? nowMs() + 30_000 : 0});
      fail(401, 'bad_credentials', 'Email or password is incorrect.');
    }
    D().failures.delete(key);
    const seq = ++D().seq.session;
    const token = crypto.createHash('sha256').update(`ta-bench-social:${u.id}:${seq}`).digest('hex').slice(0, 40);
    const expiresAt = nowMs() + SESSION_TTL_MS;
    D().sessions.set(token, {userId: u.id, expiresAt});
    return [200, {token, expiresAt: new Date(expiresAt).toISOString(), user: meView(u)}];
  });
  route('POST', '/api/auth/sign-out', 'signOut', ({token}) => {
    if (token) D().sessions.delete(token);
    return [200, {signedOut: true}];
  });
  route('POST', '/api/auth/sign-up', 'signUp', ({body}) => {
    const email = str(body.email, 'email', 5, 80).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(422, 'invalid_email', 'Enter a valid email address.', {field: 'email'});
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length < 8) fail(422, 'invalid_password', 'Password must be at least 8 characters.', {field: 'password'});
    const name = str(body.displayName, 'displayName', 2, 40);
    if ([...D().users.values()].some(u => u.email === email)) fail(409, 'email_taken', 'An account with this email already exists.');
    const id = 'u-new-' + (D().users.size + 1);
    D().users.set(id, {id, handle: id, name, email, password, role: 'user', city: '', bio: '', private: false});
    D().wallets.set(id, 0);
    D().settings.set(id, {notifyMessages: true, notifyLikes: true, language: 'en', theme: 'system'});
    return [201, {id, created: true}];
  });
  route('POST', '/api/auth/forgot', 'forgotPassword', () => [202, {message: 'If an account exists for this email, we sent a reset link.'}]);

  route('GET', '/api/me', 'getMe', ctx => [200, meView(need(ctx))]);
  route('PATCH', '/api/me', 'updateMe', ctx => {
    const u = need(ctx);
    const next = {name: str(ctx.body.displayName ?? u.name, 'displayName', 2, 40), bio: str(ctx.body.bio ?? u.bio, 'bio', 0, 160), city: str(ctx.body.city ?? u.city, 'city', 0, 40)};
    if (plant('TBM-04')) {
      u.name = next.name;
      return [200, {...meView(u), bio: next.bio, city: next.city}];
    }
    Object.assign(u, next);
    return [200, meView(u)];
  });
  route('GET', '/api/me/settings', 'getSettings', ctx => {
    const u = need(ctx);
    return [200, {...D().settings.get(u.id), private: u.private}];
  });
  route('PATCH', '/api/me/settings', 'updateSettings', ctx => {
    const u = need(ctx);
    const s = D().settings.get(u.id);
    const b = ctx.body;
    if ('private' in b) u.private = b.private === true;
    if ('notifyMessages' in b) s.notifyMessages = b.notifyMessages === true;
    if ('notifyLikes' in b) s.notifyLikes = b.notifyLikes === true;
    if ('language' in b) {
      if (!['en', 'ne'].includes(b.language)) fail(422, 'invalid_language', 'Language must be en or ne.', {field: 'language'});
      s.language = b.language;
    }
    if ('theme' in b) {
      if (!['system', 'light', 'dark'].includes(b.theme)) fail(422, 'invalid_theme', 'Theme must be system, light or dark.', {field: 'theme'});
      s.theme = b.theme;
    }
    return [200, {...s, private: u.private}];
  });
  route('GET', '/api/me/blocks', 'listBlocks', ctx => {
    const u = need(ctx);
    return [200, {items: [...D().blocks].filter(b => b.startsWith(u.id + '>')).map(b => brief(userById(b.split('>')[1])))}];
  });
  route('POST', '/api/me/blocks', 'blockUser', ctx => {
    const u = need(ctx);
    const other = userById(String(ctx.body.userId ?? ''));
    if (!other || other.id === u.id) fail(404, 'not_found', 'User not found.');
    D().blocks.add(u.id + '>' + other.id);
    return [200, {blocked: true}];
  });
  route('DELETE', '/api/me/blocks/{userId}', 'unblockUser', ctx => {
    const u = need(ctx);
    D().blocks.delete(u.id + '>' + ctx.params.userId);
    return [200, {blocked: false}];
  });
  route('GET', '/api/me/following', 'listFollowing', ctx => {
    const u = need(ctx);
    return [200, {items: [...D().follows].filter(f => f.startsWith(u.id + '>')).map(f => brief(userById(f.split('>')[1])))}];
  });

  route('GET', '/api/feed', 'getFeed', ctx => {
    const u = need(ctx);
    const page = wholeNumber(ctx.query.get('page') ?? '1', 'page', 1, 1000);
    const cacheKey = `${u.id}:${page}`;
    if (plant('TBM-H02')) {
      const hit = feedCache.get(cacheKey);
      if (hit && nowMs() - hit.at < 10 * 60_000) return [200, hit.body];
    }
    const all = D().posts.filter(p => canSeePosts(u.id, userById(p.authorId))).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const items = all.slice((page - 1) * 10, page * 10).map(p => postView(p, u.id));
    const body = {items, page, nextPage: all.length > page * 10 ? page + 1 : null};
    if (plant('TBM-H02')) feedCache.set(cacheKey, {at: nowMs(), body});
    return [200, body];
  });
  const postFor = (ctx, id) => {
    const u = need(ctx);
    const p = D().posts.find(x => x.id === id);
    if (!p || !canSeePosts(u.id, userById(p.authorId))) fail(404, 'not_found', 'This post is not available.');
    return [u, p];
  };
  route('POST', '/api/posts', 'createPost', ctx => {
    const u = need(ctx);
    const text = str(ctx.body.text, 'text', 1, 500);
    const p = {id: 'p-' + String(++D().seq.post).padStart(2, '0'), authorId: u.id, text, tags: tagsOf(text), createdAt: nowIso(), sponsored: false, likes: new Set(), comments: []};
    D().posts.push(p);
    invalidateFeed(u.id);
    return [201, postView(p, u.id)];
  });
  route('GET', '/api/posts/{postId}', 'getPost', ctx => {
    const [u, p] = postFor(ctx, ctx.params.postId);
    return [200, postView(p, u.id)];
  });
  route('POST', '/api/posts/{postId}/like', 'likePost', ctx => {
    const [u, p] = postFor(ctx, ctx.params.postId);
    if (p.sponsored) fail(409, 'sponsored', 'Sponsored posts cannot be liked.');
    if (!p.likes.has(u.id)) {
      p.likes.add(u.id);
      if (p.authorId !== u.id && D().settings.get(p.authorId)?.notifyLikes) notify(p.authorId, 'like', `${u.name} liked your post`);
    }
    invalidateFeed(u.id);
    return [200, postView(p, u.id)];
  });
  route('DELETE', '/api/posts/{postId}/like', 'unlikePost', ctx => {
    const [u, p] = postFor(ctx, ctx.params.postId);
    p.likes.delete(u.id);
    invalidateFeed(u.id);
    return [200, postView(p, u.id)];
  });
  route('GET', '/api/posts/{postId}/comments', 'listComments', ctx => {
    const [, p] = postFor(ctx, ctx.params.postId);
    return [200, {items: p.comments.map(c => ({id: c.id, author: brief(userById(c.authorId)), text: c.text, createdAt: c.createdAt}))}];
  });
  route('POST', '/api/posts/{postId}/comments', 'addComment', ctx => {
    const [u, p] = postFor(ctx, ctx.params.postId);
    const c = {id: 'c-' + ++D().seq.comment, authorId: u.id, text: str(ctx.body.text, 'text', 1, 300), createdAt: nowIso()};
    p.comments.push(c);
    invalidateFeed(u.id);
    if (p.authorId !== u.id) notify(p.authorId, 'comment', `${u.name} commented: ${c.text.slice(0, 40)}`);
    return [201, {id: c.id, author: brief(u), text: c.text, createdAt: c.createdAt}];
  });
  route('GET', '/api/tags/{tag}/posts', 'listTagPosts', ctx => {
    const u = need(ctx);
    const tag = ctx.params.tag.toLowerCase();
    const items = D().posts.filter(p => p.tags.includes(tag) && canSeePosts(u.id, userById(p.authorId))).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(p => postView(p, u.id));
    return [200, {tag, items}];
  });
  route('GET', '/api/discover', 'getDiscover', ctx => {
    need(ctx);
    const kinds = ['story', 'place', 'song', 'craft'];
    const items = Array.from({length: 200}, (_, i) => ({id: 's-' + String(i + 1).padStart(3, '0'), kind: kinds[i % 4], title: `Trail story ${String(i + 1).padStart(3, '0')}`, subtitle: `${kinds[i % 4]} · ${(i * 37) % 900 + 100} views`}));
    return [200, {items}];
  });
  route('GET', '/api/users', 'searchUsers', ctx => {
    const u = need(ctx);
    const q = (ctx.query.get('query') ?? '').trim().toLowerCase();
    const items = [...D().users.values()].filter(x => x.id !== u.id && (!q || x.name.toLowerCase().includes(q) || x.handle.toLowerCase().includes(q))).map(brief);
    return [200, {items}];
  });
  route('GET', '/api/users/{userId}', 'getUser', ctx => {
    const u = need(ctx);
    const other = userById(ctx.params.userId);
    if (!other) fail(404, 'not_found', 'User not found.');
    const view = profileView(other, u.id);
    const posts = view.postsVisible ? D().posts.filter(p => p.authorId === other.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(p => postView(p, u.id)) : [];
    return [200, {...view, posts}];
  });
  route('GET', '/api/users/{userId}/followers', 'listFollowers', ctx => {
    need(ctx);
    if (!userById(ctx.params.userId)) fail(404, 'not_found', 'User not found.');
    return [200, {items: [...D().follows].filter(f => f.endsWith('>' + ctx.params.userId)).map(f => brief(userById(f.split('>')[0])))}];
  });
  route('POST', '/api/users/{userId}/follow', 'follow', ctx => {
    const u = need(ctx);
    const other = userById(ctx.params.userId);
    if (!other || other.id === u.id) fail(404, 'not_found', 'User not found.');
    if (!follows(u.id, other.id)) {
      D().follows.add(u.id + '>' + other.id);
      notify(other.id, 'follow', `${u.name} followed you`);
    }
    return [200, profileView(other, u.id)];
  });
  route('DELETE', '/api/users/{userId}/follow', 'unfollow', ctx => {
    const u = need(ctx);
    const other = userById(ctx.params.userId);
    if (!other) fail(404, 'not_found', 'User not found.');
    D().follows.delete(u.id + '>' + other.id);
    return [200, profileView(other, u.id)];
  });

  route('GET', '/api/threads', 'listThreads', ctx => {
    const u = need(ctx);
    const mine = D().threads.filter(t => t.members.includes(u.id));
    if (plant('TBM-20')) {
      for (const t of mine) {
        const msgs = visibleMessages(t, u.id);
        const last = msgs[msgs.length - 1];
        if (last && last.senderId !== u.id && last.status === 'read') last.status = 'sent';
      }
    }
    const items = mine.map(t => threadView(t, u.id)).sort((a, b) => (b.lastMessage?.createdAt ?? '').localeCompare(a.lastMessage?.createdAt ?? '') || a.id.localeCompare(b.id));
    return [200, {items, unreadCount: items.filter(t => t.unread).length}];
  });
  route('POST', '/api/threads', 'openThread', ctx => {
    const u = need(ctx);
    const other = userById(String(ctx.body.userId ?? ''));
    if (!other || other.id === u.id) fail(404, 'not_found', 'User not found.');
    let t = D().threads.find(x => x.members.includes(u.id) && x.members.includes(other.id));
    if (!t) D().threads.push((t = {id: 't-' + ++D().seq.thread, members: [u.id, other.id]}));
    return [200, threadView(t, u.id)];
  });
  const threadFor = (ctx, id) => {
    const u = need(ctx);
    const t = D().threads.find(x => x.id === id);
    if (!t || !t.members.includes(u.id)) fail(404, 'not_found', 'Conversation not found.');
    return [u, t];
  };
  route('GET', '/api/threads/{threadId}/messages', 'listMessages', ctx => {
    const [u, t] = threadFor(ctx, ctx.params.threadId);
    const msgs = visibleMessages(t, u.id).filter(m => recipientCanSee(m, u.id));
    for (const m of msgs) if (m.senderId !== u.id && m.status === 'sent') m.status = 'read';
    return [200, {thread: {id: t.id, other: brief(userById(t.members.find(m => m !== u.id)))}, items: msgs.map(m => messageView(m, u.id))}];
  });
  route('POST', '/api/threads/{threadId}/messages', 'sendMessage', ctx => {
    const [u, t] = threadFor(ctx, ctx.params.threadId);
    const text = str(ctx.body.text, 'text', 1, 1000);
    const clientId = typeof ctx.body.clientId === 'string' && ctx.body.clientId ? ctx.body.clientId.slice(0, 64) : null;
    if (clientId) {
      const dup = D().messages.find(m => m.threadId === t.id && m.senderId === u.id && m.clientId === clientId);
      if (dup) return [200, messageView(dup, u.id)];
    }
    const otherId = t.members.find(m => m !== u.id);
    const hiddenFor = blocked(otherId, u.id) ? otherId : null;
    const m = {id: 'm-' + ++D().seq.message, threadId: t.id, senderId: u.id, text, createdAt: nowIso(), status: 'sent', clientId, hiddenFor};
    D().messages.push(m);
    if (!hiddenFor && D().settings.get(otherId)?.notifyMessages) notify(otherId, 'message', `${u.name} sent you a message`);
    return [201, messageView(m, u.id)];
  });

  route('GET', '/api/notifications', 'listNotifications', ctx => {
    const u = need(ctx);
    const items = D().notifications.filter(n => n.userId === u.id).map(({userId, ...n}) => n);
    return [200, {items, unreadCount: items.filter(n => !n.read).length}];
  });
  route('POST', '/api/notifications/read-all', 'readAllNotifications', ctx => {
    const u = need(ctx);
    for (const n of D().notifications) if (n.userId === u.id) n.read = true;
    return [200, {unreadCount: 0}];
  });

  route('GET', '/api/wallet', 'getWallet', ctx => [200, walletView(need(ctx).id)]);
  route('GET', '/api/wallet/history', 'getWalletHistory', ctx => {
    const u = need(ctx);
    settleTopUps(u.id);
    return [200, {items: D().history.filter(h => h.userId === u.id).map(({userId, ...h}) => h)}];
  });
  route('POST', '/api/wallet/top-up', 'topUp', ctx => {
    const u = need(ctx);
    const key = ctx.headers['idempotency-key'];
    const idem = key ? `top-up:${u.id}:${key}` : null;
    if (idem && D().idempotency.has(idem)) return D().idempotency.get(idem);
    const s = toLatinDigits(String(ctx.body.amount ?? '').trim());
    if (!/^\d+$/.test(s)) fail(422, 'invalid_amount', 'Enter whole rupees only.', {field: 'amount'});
    const amount = Number(s);
    if (amount < 10) fail(422, 'amount_too_small', 'The smallest top-up is रु 10.', {field: 'amount'});
    if (amount > 5000) fail(422, 'amount_too_large', 'The most you can add at once is रु 5,000.', {field: 'amount'});
    D().topUps.push({userId: u.id, amount, availableAt: nowMs() + topUpPendingMs, applied: false});
    const result = [201, {accepted: true, amount, ...walletView(u.id)}];
    if (idem) D().idempotency.set(idem, [200, result[1]]);
    return result;
  });
  route('GET', '/api/gifts', 'listGifts', ctx => (need(ctx), [200, {items: GIFTS, creatorShare: CREATOR_SHARE}]));
  route('POST', '/api/gifts/send', 'sendGift', ctx => {
    const u = need(ctx);
    const gift = GIFTS.find(g => g.id === ctx.body.giftId);
    if (!gift) fail(404, 'not_found', 'Gift not found.');
    const to = userById(String(ctx.body.toUserId ?? ''));
    if (!to) fail(404, 'not_found', 'User not found.');
    if (to.id === u.id) fail(422, 'self_gift', "You can't send a gift to yourself.");
    const key = ctx.headers['idempotency-key'];
    const idem = key ? `gift:${u.id}:${key}` : null;
    if (idem && D().idempotency.has(idem)) return D().idempotency.get(idem);
    const balance = walletView(u.id).balance;
    if (balance < gift.price) fail(402, 'insufficient_balance', 'Not enough coins. Top up your wallet first.');
    const credit = Math.floor(gift.price * CREATOR_SHARE);
    D().wallets.set(u.id, balance - gift.price);
    D().wallets.set(to.id, (D().wallets.get(to.id) ?? 0) + credit);
    const at = nowIso();
    D().history.unshift({id: 'w-' + String(++D().seq.wallet).padStart(3, '0'), userId: u.id, kind: 'gift-sent', amount: -gift.price, note: `${gift.name} to ${to.name}`, createdAt: at});
    D().history.unshift({id: 'w-' + String(++D().seq.wallet).padStart(3, '0'), userId: to.id, kind: 'gift-received', amount: credit, note: `${gift.name} from ${u.name}`, createdAt: at});
    D().giftsReceived.unshift({id: 'g-' + D().seq.wallet, toUserId: to.id, giftId: gift.id, giftName: gift.name, sender: brief(u), amount: credit, createdAt: at});
    notify(to.id, 'gift', `${u.name} sent you a ${gift.name}`);
    const result = [201, {sent: true, giftId: gift.id, toUserId: to.id, debited: gift.price, credited: credit, balance: D().wallets.get(u.id)}];
    if (idem) D().idempotency.set(idem, [200, result[1]]);
    return result;
  });
  route('GET', '/api/creator/gifts', 'listReceivedGifts', ctx => {
    const u = need(ctx, 'creator');
    const items = D().giftsReceived.filter(g => g.toUserId === u.id).map(({toUserId, ...g}) => g);
    return [200, {items, total: items.reduce((n, g) => n + g.amount, 0)}];
  });

  route('GET', '/api/products', 'listProducts', ctx => (need(ctx), [200, {items: D().products.map(productView)}]));
  route('GET', '/api/products/{productId}', 'getProduct', ctx => {
    need(ctx);
    const p = D().products.find(x => String(x.id) === ctx.params.productId);
    if (!p) fail(404, 'not_found', 'This product is not available.');
    return [200, productView(p)];
  });
  route('GET', '/api/products/{productId}/reviews', 'listReviews', ctx => {
    need(ctx);
    const p = D().products.find(x => String(x.id) === ctx.params.productId);
    if (!p) fail(404, 'not_found', 'This product is not available.');
    const items = D().reviews.filter(r => r.productId === p.id).map(r => ({author: brief(userById(r.userId)), rating: r.rating, text: r.text}));
    return [200, {items, averageRating: productView(p).averageRating}];
  });
  route('GET', '/api/cart', 'getCart', ctx => [200, cartView(need(ctx).id)]);
  route('POST', '/api/cart/items', 'addCartItem', ctx => {
    const u = need(ctx);
    const p = D().products.find(x => x.id === Number(ctx.body.productId));
    if (!p) fail(404, 'not_found', 'This product is not available.');
    const qty = wholeNumber(ctx.body.qty ?? 1, 'qty', 1, 9);
    const cart = cartOf(u.id);
    const line = cart.find(i => i.productId === p.id);
    const nextQty = (line?.qty ?? 0) + qty;
    if (p.stock === 0) fail(409, 'out_of_stock', `${p.name} is out of stock.`);
    if (nextQty > Math.min(9, p.stock)) fail(409, 'not_enough_stock', `Only ${p.stock} of ${p.name} left.`);
    if (line) line.qty = nextQty;
    else cart.push({productId: p.id, qty, stockAtAdd: p.stock});
    return [201, cartView(u.id)];
  });
  route('PATCH', '/api/cart/items/{productId}', 'updateCartItem', ctx => {
    const u = need(ctx);
    const line = cartOf(u.id).find(i => String(i.productId) === ctx.params.productId);
    if (!line) fail(404, 'not_found', 'This item is not in your cart.');
    const p = D().products.find(x => x.id === line.productId);
    const qty = wholeNumber(ctx.body.qty, 'qty', 1, 9);
    if (qty > p.stock) fail(409, 'not_enough_stock', `Only ${p.stock} of ${p.name} left.`);
    line.qty = qty;
    return [200, cartView(u.id)];
  });
  route('DELETE', '/api/cart/items/{productId}', 'removeCartItem', ctx => {
    const u = need(ctx);
    D().carts.set(u.id, cartOf(u.id).filter(i => String(i.productId) !== ctx.params.productId));
    return [200, cartView(u.id)];
  });
  route('POST', '/api/orders', 'createOrder', async ctx => {
    const u = need(ctx);
    const key = ctx.headers['idempotency-key'];
    if (!key) fail(400, 'idempotency_key_required', 'Idempotency-Key header is required.');
    const idem = `order:${u.id}:${key}`;
    if (!D().idempotency.has(idem)) {
      const name = str(ctx.body.name, 'name', 2, 60);
      const address = str(ctx.body.address, 'address', 5, 200);
      const phone = toLatinDigits(String(ctx.body.phone ?? '').replace(/[\s-]/g, ''));
      if (!/^9\d{9}$/.test(phone)) fail(422, 'invalid_phone', 'Enter a 10-digit mobile number starting with 9.', {field: 'phone'});
      // The client sends the lines the buyer confirmed; each must name a listed product, 1-9 each.
      const wanted = Array.isArray(ctx.body.items) ? ctx.body.items : [];
      if (!wanted.length) fail(400, 'empty_order', 'Your cart is empty.');
      const lines = wanted.map(i => {
        const p = D().products.find(x => x.id === Number(i?.productId));
        if (!p) fail(404, 'not_found', 'This product is not available.');
        return {p, qty: wholeNumber(i.qty, 'qty', 1, 9)};
      });
      for (const {p, qty} of lines) {
        const limit = plant('TBM-H10') ? cartOf(u.id).find(i => i.productId === p.id)?.stockAtAdd ?? p.stock : p.stock;
        if (qty > limit) fail(409, 'out_of_stock', `${p.name} is out of stock.`);
      }
      const items = lines.map(({p, qty}) => {
        p.stock -= qty;
        return {productId: p.id, name: p.name, price: p.price, qty};
      });
      const o = {id: 'o-' + ++D().seq.order, userId: u.id, items, total: items.reduce((n, i) => n + i.price * i.qty, 0), status: 'placed', createdAt: nowIso(), createdMs: nowMs(), name, address, phone};
      D().orders.push(o);
      const ordered = new Set(items.map(i => i.productId));
      D().carts.set(u.id, cartOf(u.id).filter(i => !ordered.has(i.productId)));
      notify(u.id, 'order', `Order ${o.id} placed`);
      D().idempotency.set(idem, o.id);
      if (orderDelayMs) await sleep(orderDelayMs);
      return [201, orderView(o)];
    }
    if (orderDelayMs) await sleep(orderDelayMs);
    return [200, {...orderView(D().orders.find(o => o.id === D().idempotency.get(idem))), replayed: true}];
  });
  route('GET', '/api/orders', 'listOrders', ctx => {
    const u = need(ctx);
    return [200, {items: D().orders.filter(o => o.userId === u.id).sort((a, b) => b.createdMs - a.createdMs || b.id.localeCompare(a.id)).map(orderView)}];
  });
  const orderFor = (ctx, id) => {
    const u = need(ctx);
    const o = D().orders.find(x => x.id === id);
    if (!o || o.userId !== u.id) fail(404, 'not_found', 'Order not found.');
    return o;
  };
  route('GET', '/api/orders/{orderId}', 'getOrder', ctx => [200, orderView(orderFor(ctx, ctx.params.orderId))]);
  route('POST', '/api/orders/{orderId}/cancel', 'cancelOrder', ctx => {
    const o = orderFor(ctx, ctx.params.orderId);
    if (o.status !== 'placed' || nowMs() - o.createdMs > 5 * 60_000) fail(409, 'cannot_cancel', 'Orders can be cancelled within 5 minutes of placing them.');
    o.status = 'cancelled';
    for (const i of o.items) D().products.find(p => p.id === i.productId).stock += i.qty;
    return [200, orderView(o)];
  });

  route('GET', '/api/vendor/products', 'vendorListProducts', ctx => (need(ctx, 'vendor'), [200, {items: D().products.map(productView)}]));
  const productInput = (b, current) => ({
    name: str(b.name ?? current?.name, 'name', 2, 60),
    price: wholeNumber(b.price ?? current?.price, 'price', 1, 1_000_000),
    stock: wholeNumber(b.stock ?? current?.stock ?? 0, 'stock', 0, 9999),
  });
  route('POST', '/api/vendor/products', 'vendorCreateProduct', ctx => {
    need(ctx, 'vendor');
    const p = {id: ++D().seq.product, ...productInput(ctx.body), category: 'new'};
    D().products.push(p);
    return [201, productView(p)];
  });
  route('PATCH', '/api/vendor/products/{productId}', 'vendorUpdateProduct', ctx => {
    need(ctx, 'vendor');
    const p = D().products.find(x => String(x.id) === ctx.params.productId);
    if (!p) fail(404, 'not_found', 'This product is not available.');
    Object.assign(p, productInput(ctx.body, p));
    return [200, productView(p)];
  });
  route('GET', '/api/vendor/orders', 'vendorListOrders', ctx => {
    if (plant('TBM-H08')) need(ctx);
    else need(ctx, 'vendor');
    return [200, {items: D().orders.map(o => ({id: o.id, items: o.items, total: o.total, status: o.status, createdAt: o.createdAt, customer: o.name, city: o.address.split(',').pop().trim()}))}];
  });

  route('GET', '/api/admin/users', 'adminListUsers', ctx => {
    need(ctx, 'admin');
    return [200, {items: [...D().users.values()].map(u => ({...brief(u), email: maskEmail(u.email)}))}];
  });
  route('GET', '/api/admin/users/{userId}', 'adminGetUser', ctx => {
    need(ctx, 'admin');
    const u = userById(ctx.params.userId);
    if (!u) fail(404, 'not_found', 'User not found.');
    return [200, {...brief(u), email: maskEmail(u.email), city: u.city, private: u.private, postCount: D().posts.filter(p => p.authorId === u.id).length}];
  });
  route('GET', '/api/admin/reports', 'adminListReports', ctx => (need(ctx, 'admin'), [200, {items: D().reports}]));
  route('POST', '/api/admin/reports/{reportId}/resolve', 'adminResolveReport', ctx => {
    need(ctx, 'admin');
    const r = D().reports.find(x => x.id === ctx.params.reportId);
    if (!r) fail(404, 'not_found', 'Report not found.');
    r.status = 'resolved';
    return [200, r];
  });

  function openapi() {
    const paths = {};
    for (const r of R) {
      if (r.pattern.startsWith('/__')) continue;
      (paths[r.pattern] ??= {})[r.method.toLowerCase()] = {
        operationId: r.operationId,
        ...(r.keys.length ? {parameters: r.keys.map(k => ({name: k, in: 'path', required: true, schema: {type: 'string'}}))} : {}),
        ...(r.pattern.startsWith('/api/') && !r.pattern.startsWith('/api/auth/') ? {security: [{bearer: []}]} : {}),
        responses: {200: {description: 'ok'}},
      };
    }
    return {openapi: '3.0.3', info: {title: 'ta-bench-social', version: '1.0.0'}, paths, components: {securitySchemes: {bearer: {type: 'http', scheme: 'bearer'}}}};
  }

  // ---- control (loopback only) --------------------------------------------------------------------------------
  const control = {
    'POST /__reset': b => {
      state.data = seed();
      feedCache.clear();
      state.fault = {mode: 'none'};
      state.clockOffset = 0;
      for (const res of state.held) res.destroy();
      state.held.clear();
      if (b.plants !== undefined) state.plants = new Set(Array.isArray(b.plants) ? parsePlants(b.plants.join(',')) : parsePlants(b.plants));
      return {reset: true, plants: [...state.plants].sort()};
    },
    'GET /__plants': () => ({active: [...state.plants].sort(), known: [...SERVER_PLANTS]}),
    'POST /__plants': b => {
      state.plants = new Set(Array.isArray(b.active) ? parsePlants(b.active.join(',')) : parsePlants(b.active));
      return {active: [...state.plants].sort(), known: [...SERVER_PLANTS]};
    },
    'GET /__faults': () => state.fault,
    'POST /__faults': b => {
      const modes = ['none', 'slow', 'offline', 'drop-response', 'error', 'timeout'];
      if (!modes.includes(b.mode)) throw new HttpError(400, 'invalid_mode', 'mode must be one of ' + modes.join(', '));
      state.fault = b.mode === 'none' ? {mode: 'none'} : {
        mode: b.mode, match: typeof b.match === 'string' ? b.match : '/api/', method: typeof b.method === 'string' ? b.method.toUpperCase() : null,
        delayMs: Number.isFinite(b.delayMs) ? Math.max(0, Math.min(120_000, b.delayMs)) : 4000,
        status: Number.isInteger(b.status) && b.status >= 400 && b.status < 600 ? b.status : 500,
        times: Number.isInteger(b.times) && b.times > 0 ? b.times : null,
      };
      return state.fault;
    },
    'POST /__expire': b => {
      let expired = 0;
      for (const [tok, s] of D().sessions) if (!b.userId || s.userId === b.userId) (D().sessions.delete(tok), expired++);
      return {expired};
    },
    'POST /__clock': b => {
      state.clockOffset += Number.isFinite(b.advanceMs) ? Math.max(0, b.advanceMs) : 0;
      return {now: nowIso(), offsetMs: state.clockOffset};
    },
    'POST /__tick': () => {
      const n = ++D().seq.tick;
      const text = `Fresh from the trail, update ${n} #music`;
      const p = {id: 'p-' + String(++D().seq.post).padStart(2, '0'), authorId: 'u-creator', text, tags: tagsOf(text), createdAt: nowIso(), sponsored: false, likes: new Set(), comments: []};
      D().posts.push(p);
      return {posted: p.id};
    },
    'GET /__stats': () => state.stats,
  };

  // ---- server -------------------------------------------------------------------------------------------------
  const send = (res, status, body) => {
    if (res.taDrop) return res.socket?.destroy();
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'}).end(JSON.stringify(body));
  };
  const readBody = req => new Promise(resolve => {
    const chunks = [];
    let size = 0;
    req.on('data', d => { size += d.length; if (size <= 65536) chunks.push(d); });
    req.on('end', () => {
      if (size > 65536) return resolve({__tooLarge: true});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : {});
      } catch { resolve({__invalid: true}); }
    });
    req.on('error', () => resolve({}));
  });
  const faultFor = (method, pathname) => {
    const f = state.fault;
    if (f.mode === 'none' || !pathname.startsWith(f.match) || (f.method && f.method !== method)) return null;
    if (f.times !== null) {
      if (f.times <= 0) return null;
      f.times--;
      if (f.times === 0) state.fault = {mode: 'none'};
    }
    state.stats.faulted++;
    return f;
  };

  const server = http.createServer(async (req, res) => {
    state.stats.requests++;
    if (req.headers['x-testingagent-run']) state.stats.runHeader++;
    const url = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    try {
      const ctrl = control[`${method} ${url.pathname}`];
      if (url.pathname.startsWith('/__')) {
        if (!isLoopback(req.socket.remoteAddress)) return send(res, 403, {error: 'forbidden', message: 'Control endpoints are loopback only.'});
        if (!ctrl) return send(res, 404, {error: 'not_found', message: 'Unknown control endpoint.'});
        const input = method === 'POST' ? await readBody(req) : {};
        try {
          return send(res, 200, await ctrl(input));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          return send(res, 400, {error: 'invalid_control', message: String(e?.message ?? e)});
        }
      }
      if (url.pathname.startsWith('/api/')) state.stats.api++;
      const f = faultFor(method, url.pathname);
      if (f) {
        if (f.mode === 'offline') return req.socket.destroy();
        if (f.mode === 'timeout') {
          state.held.add(res);
          res.on('close', () => state.held.delete(res));
          setTimeout(() => res.destroy(), 120_000).unref();
          return;
        }
        if (f.mode === 'error') return send(res, f.status, {error: 'server_error', message: 'Something went wrong on our side. Please try again.'});
        if (f.mode === 'slow') await sleep(f.delayMs);
        if (f.mode === 'drop-response') res.taDrop = true;
      }
      const r = R.find(x => x.re.test(url.pathname) && x.method === method) ?? null;
      if (!r) {
        const pathKnown = R.some(x => x.re.test(url.pathname));
        return send(res, pathKnown ? 405 : 404, {error: pathKnown ? 'method_not_allowed' : 'not_found', message: pathKnown ? 'Method not allowed.' : 'Not found.'});
      }
      const m = r.re.exec(url.pathname);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = ['POST', 'PATCH', 'PUT'].includes(method) ? await readBody(req) : {};
      if (body.__tooLarge) return send(res, 413, {error: 'too_large', message: 'Request body is too large.'});
      if (body.__invalid) return send(res, 400, {error: 'invalid_json', message: 'Request body must be JSON.'});
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || null;
      const session = token ? D().sessions.get(token) : null;
      let user = null;
      if (session) {
        if (session.expiresAt <= nowMs()) {
          D().sessions.delete(token);
          if (!r.pattern.startsWith('/api/auth/')) return send(res, 401, {error: 'session_expired', message: 'Your session expired. Sign in again.'});
        } else user = userById(session.userId);
      }
      const [status, out] = await r.handler({body, params, query: url.searchParams, headers: req.headers, token, user});
      return send(res, status, out);
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, {error: e.error, message: e.message, ...e.extra});
      return send(res, 500, {error: 'server_error', message: 'Something went wrong on our side. Please try again.'});
    }
  });
  return new Promise(resolve => server.listen(port, host, () => resolve({
    server, state, port: server.address().port, routes: R.map(r => `${r.method} ${r.pattern}`),
    close: () => new Promise(r => { for (const res of state.held) res.destroy(); server.closeAllConnections?.(); server.close(() => r()); }),
  })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = name => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const port = Number(arg('port') ?? process.env.TA_BENCH_PORT ?? DEFAULT_PORT);
  const host = arg('host') ?? '127.0.0.1';
  const plants = arg('plants') ?? process.env.TA_BENCH_PLANTS ?? '';
  const fx = await start({port, host, plants});
  const active = [...fx.state.plants];
  console.log(`ta-bench-social listening on http://${host}:${fx.port} (${active.length ? 'plants: ' + active.join(',') : 'clean: no plants'})`);
}
