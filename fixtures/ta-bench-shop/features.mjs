// The parts of the bench shop that carry the planted defects of the 64 test types (catalog: defects.mjs).
// `has(id)` says whether a defect is planted; without it every branch below is the correct behaviour.
// `/__…` paths are test controls of this fixture (clock, mail inbox, faults), not part of the shop, and not in its schema.
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ACCOUNTS = {
  'alice@shop.test': {id: 'u1', name: 'Alice', password: 'bench-alice-1'},
  'bob@shop.test': {id: 'u2', name: 'Bob', password: 'bench-bob-1'},
  'admin@shop.test': {id: 'u9', name: 'Admin', password: 'bench-admin-1', admin: true},
  // Only for sign-in attempts that are meant to fail.
  'lockme@shop.test': {id: 'u8', name: 'Lock', password: 'bench-lock-1'},
};
export const WEBHOOK_KEY = 'bench-webhook-key';
const DAY = 86_400_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fresh = () => ({
  clock: 0, seq: 0, sessions: new Map(), fails: new Map(), guesses: 0, mail: [], logs: [], audit: [], prices: new Map(),
  addresses: new Map(), payments: [], charges: [], couponUsed: false, lists: new Map(), notes: [], tips: new Map(), queries: [], cache: [], down: new Set(), backup: null,
  holds: [{id: 'h1', state: 'held', expiresAt: Date.now() - DAY}, {id: 'h2', state: 'held', expiresAt: Date.now() + DAY}],
  reviews: [{id: 1, productId: 1, rating: 5, text: 'Lovely tea', author: 'Bob', email: 'bob@shop.test'}],
  ledger: [{kind: 'payment', amount: 452}, {kind: 'payment', amount: 2825}, {kind: 'refund', amount: 452}],
  avatars: new Map(), site: null, broken: false, busy: 0, burst: [], queue: Promise.resolve(),
});
const STOCK = {type: 'object', required: ['items'], properties: {items: {type: 'array', items: {type: 'object'}}}};
const CATEGORIES = {type: 'object', required: ['items'], properties: {items: {type: 'array', items: {type: 'object', required: ['id', 'name'], properties: {id: {type: 'integer'}, name: {type: 'string'}}}}}};

/** OpenAPI paths of these features. Every operation also declares `default`, the common error answer. */
export function openapiPaths() {
  const op = (operationId, {auth, params = [], body, ok = 200, schema} = {}) => ({
    operationId, ...(auth ? {security: [{bearer: []}]} : {}),
    ...(params.length ? {parameters: params.map(([name, where, type = 'string', extra = {}]) => ({name, in: where, required: where === 'path', schema: {type, ...extra}}))} : {}),
    ...(body ? {requestBody: {required: true, content: {'application/json': {schema: {type: 'object', required: Object.keys(body), properties: body}}}}} : {}),
    responses: {[ok]: {description: 'ok', ...(schema ? {content: {'application/json': {schema}}} : {})}, default: {description: 'error'}},
  });
  const text = {type: 'string', minLength: 1}, id = ['id', 'path'];
  return {
    '/readyz': {get: op('ready')},
    '/api/auth/login': {post: op('login', {body: {email: text, password: text}})},
    '/api/auth/logout': {post: op('logout', {auth: true})},
    '/api/stock': {get: op('listStock', {schema: STOCK})},
    '/api/categories': {get: op('listCategories', {schema: CATEGORIES})},
    '/api/delivery-days': {get: op('deliveryDays')},
    '/api/stock/live': {get: op('stockStream')}, // An endless event stream, in both versions: it must not count as slow or dead.
    '/api/search': {get: op('search', {params: [['q', 'query']]})},
    '/api/shipping': {get: op('shippingPrice', {params: [['method', 'query', 'string', {enum: ['standard', 'express']}], ['region', 'query', 'string', {enum: ['city', 'remote']}], ['wrap', 'query', 'string', {enum: ['yes', 'no']}]]})},
    '/api/quotes': {post: op('quote', {body: {productId: {type: 'integer'}, qty: {type: 'integer', minimum: 1, maximum: 9}}})},
    '/api/reviews': {get: op('listReviews')},
    '/api/addresses': {post: op('addAddress', {auth: true, ok: 201, body: {city: text}})},
    '/api/addresses/{id}': {get: op('getAddress', {auth: true, params: [id]})},
    '/api/orders/{id}/cancel': {post: op('cancelOrder', {auth: true, params: [id]})},
    '/api/orders/{id}/ship': {post: op('shipOrder', {auth: true, params: [id]})},
    '/api/orders/{id}/receipt': {get: op('getReceipt', {auth: true, params: [id]})},
    '/api/payments': {get: op('listPayments', {auth: true}), post: op('pay', {auth: true, ok: 201, body: {amount: {type: 'integer', minimum: 1}}, params: [['idempotency-key', 'header']]})},
    '/api/payments/{id}': {get: op('getPayment', {auth: true, params: [id]})},
    '/api/wallet': {get: op('getWallet', {auth: true})},
    '/api/webhooks/payment': {post: op('paymentWebhook', {body: {paymentId: text}, params: [['x-signature', 'header']]})},
    '/api/coupons/redeem': {post: op('redeemCoupon', {auth: true, body: {code: text}})},
    '/api/vouchers/{code}': {get: op('getVoucher', {params: [['code', 'path']]})},
    '/api/vouchers/check': {post: op('checkVoucher', {body: {code: text}})},
    '/api/holds': {get: op('listHolds', {auth: true})},
    '/api/lists': {post: op('createList', {auth: true, ok: 201, body: {name: text}})},
    '/api/lists/{id}': {get: op('getList', {auth: true, params: [id]})},
    '/api/lists/{id}/share': {post: op('shareList', {auth: true, params: [id], body: {email: text}})},
    '/api/lists/{id}/items': {post: op('addListItem', {auth: true, params: [id], ok: 201, body: {text}})},
    '/api/tips': {post: op('addTip', {ok: 201, body: {amount: {type: 'integer', minimum: 1, maximum: 5000}, key: text}})},
    '/api/notes': {get: op('listNotes'), post: op('addNote', {ok: 201, body: {text}})},
    '/api/ledger': {get: op('ledger')},
    '/api/reports/sales': {get: op('salesReport')},
    '/api/home': {get: op('home')},
    '/api/catalog': {get: op('catalog')},
    '/api/stock-check': {get: op('stockCheck')},
    '/api/flash-sale': {get: op('flashSale')},
    '/api/ping': {get: op('ping')},
    '/api/history': {get: op('history')},
    '/api/admin/prices': {get: op('listPrices', {auth: true}), post: op('setPrice', {auth: true, body: {productId: {type: 'integer'}, price: {type: 'integer', minimum: 1}}})},
    '/api/admin/audit': {get: op('auditTrail', {auth: true})},
  };
}

/** Browser pages, as [title, body, script, options] for the page frame in server.mjs. */
export function pages(has, esc) {
  const post = (path, body) => `fetch('${path}',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(${body})})`;
  return {
    '/offers': () => ['Offers', '<h1>Offers</h1><p>10% off prayer flags this week.</p>', '', has('T17-offers') ? {status: 500} : {}],
    '/gift-wrap': () => ['Gift wrap', `<h1>Gift wrap</h1><p>We wrap your gift for <strong id="wrap-price">${has('T18') ? '' : 'Rs. 50'}</strong>.</p>`],
    '/sizes': () => ['Sizes', `<h1>Scarf sizes</h1><ul id="sizes"><li>70 x 200 cm</li></ul>`,
      `document.getElementById('${has('T19-script') ? 'size-list' : 'sizes'}').hidden=false;`],
    '/orders': () => ['My orders', '<h1>My orders</h1><ul id="orders"></ul>',
      `fetch('/api/orders',{headers:{authorization:'Bearer '+token()}}).then(r=>r.json()).then(o=>{for(const x of o.items){const li=document.createElement('li');li.textContent=x.id+', '+x.status+', Rs. '+x.total;document.getElementById('orders').append(li)}});`],
    '/search': url => {
      const q = url.searchParams.get('q') ?? '';
      return ['Search', `<h1>Search</h1><form action="/search"><label>Search <input name="q" value="${esc(q)}"></label> <button>Search</button></form><p id="for">Results for ${has('T42') ? q : esc(q)}</p>`];
    },
    '/help': () => ['Help', '<h1>Help</h1><button id="hours">Show opening hours</button><p id="hours-text" hidden>Sunday to Friday, 10:00 to 17:00</p>',
      has('T23') ? '' : "document.getElementById('hours').onclick=()=>{document.getElementById('hours-text').hidden=false};"],
    '/register': () => ['Register', `<h1>Create an account</h1><form id="reg" ${has('T28') ? 'novalidate' : ''}><label>Email <input id="reg-email" name="email" type="${has('T28') ? 'text' : 'email'}" ${has('T28') ? '' : 'required'}></label> <button>Create account</button></form><p id="reg-done"></p>`,
      "document.getElementById('reg').onsubmit=e=>{e.preventDefault();document.getElementById('reg-done').textContent='Account created'};"],
    '/gift': () => ['Send a gift', `<h1>Send a gift</h1><form id="gift"><label>Recipient email <input name="to" type="email" required></label>${has('T31') ? '' : ' <label>Gift message <textarea name="message" maxlength="200"></textarea></label>'} <button>Send gift</button></form><p id="gift-done"></p>`,
      "document.getElementById('gift').onsubmit=e=>{e.preventDefault();document.getElementById('gift-done').textContent='Gift sent'};"],
    '/gallery': () => ['Gallery', `<div id="banner"></div><h1>Gallery</h1><p>${'Photos from the workshop in Patan. '.repeat(120)}</p>`,
      has('T47') ? "setTimeout(()=>{const b=document.getElementById('banner');b.style.height=innerHeight*0.7+'px';b.textContent='New arrivals'},300);" : ''],
    '/offline-note': () => ['Leave a note', '<h1>Leave a note</h1><form id="note"><label>Note <input name="text" required></label> <button>Save</button></form><p id="note-state" role="status"></p>',
      `document.getElementById('note').onsubmit=async e=>{e.preventDefault();const s=document.getElementById('note-state');s.textContent='Saving…';${has('T55')
        ? `const r=await ${post('/api/notes', "{text:e.target.text.value}")}.catch(()=>null);if(r)s.textContent='Saved';`
        : `try{const r=await ${post('/api/notes', "{text:e.target.text.value}")};s.textContent=r.ok?'Saved':'Not saved. Try again.'}catch{s.textContent='You are offline. Your note is not saved. Try again.'}`}};`],
    '/notes': () => ['Notes from visitors', '<h1>Notes from visitors</h1><ul id="notes"></ul>',
      `fetch('/api/notes').then(r=>r.json()).then(o=>{for(const x of o.items){const li=document.createElement('li');li.${has('T42-stored') ? 'innerHTML' : 'textContent'}=x;document.getElementById('notes').append(li)}});`],
    // The answer to a tip can get lost. The page keeps the key of an open tip, so a second try is the same tip.
    '/tip': () => ['Leave a tip', '<h1>Leave a tip</h1><form id="tip"><label>Amount <input name="amount" inputmode="numeric" required></label> <button>Give tip</button></form><p id="tip-state" role="status"></p>',
      `const s=document.getElementById('tip-state'),open=()=>${has('T55-forgot') ? 'null' : "sessionStorage.getItem('tip')"};let key=open();if(key)s.textContent='Your last tip is not confirmed yet. Give it again to check; it counts once.';
document.getElementById('tip').onsubmit=async e=>{e.preventDefault();s.textContent='Sending…';${has('T55-twice') ? 'key=crypto.randomUUID()' : 'key??=crypto.randomUUID()'};sessionStorage.setItem('tip',key);
try{const r=await ${post('/api/tips', '{amount:Number(e.target.amount.value),key}')};if(r.ok){s.textContent='Thank you for the tip';key=null;sessionStorage.removeItem('tip')}else s.textContent='The tip was not taken. Try again.'}catch{s.textContent='No connection. We do not know whether your tip arrived. Try again; it counts once.'}};`],
    '/brand': () => ['Our brand', `<h1>Our brand</h1><div style="width:160px;height:80px;background:${has('T56') ? '#b91c1c;margin-left:24px' : '#14532d'};color:#fff;display:grid;place-items:center">TA Shop</div>`],
    '/size-table': () => ['Size table', `<h1>Size table</h1><div style="${has('T57') ? 'width:900px' : 'max-width:100%;overflow-x:auto'}" tabindex="0"><table><tr><th>Item</th><th>Length</th></tr><tr><td>Scarf</td><td>200 cm</td></tr></table></div>`],
    '/delivery-prices': () => ['Delivery prices', `<h1>Delivery prices</h1><div style="max-width:100%;overflow-x:${has('T57-cut') ? 'clip' : 'auto'}" tabindex="0"><table style="width:700px"><tr><th>City</th><th>Price</th></tr><tr><td>Pokhara</td><td>Rs 150</td></tr></table></div>`],
    '/calendar': () => ['Delivery calendar', '<h1>Delivery calendar</h1><label>City <select><option>Kathmandu</option><option>Pokhara</option></select></label><p id="next">Loading</p>',
      `const brand=navigator.userAgentData${has('T58') ? '.brands[0].brand' : '?.brands?.[0]?.brand'};document.getElementById('next').textContent='Next delivery: Sunday';document.body.dataset.browser=brand??'other';`],
    '/confirm': () => ['Cancel your order?', has('T60')
      ? '<h1>Cancel your order?</h1><p>Are you sure you do not want to keep it?</p><button onclick="document.getElementById(\'did\').textContent=\'Kept\'">OK</button> <button onclick="document.getElementById(\'did\').textContent=\'Cancelled\'">OK</button><p id="did"></p>'
      : '<h1>Cancel your order?</h1><p>You get your money back within two days.</p><button onclick="document.getElementById(\'did\').textContent=\'Kept\'">Keep order</button> <button onclick="document.getElementById(\'did\').textContent=\'Cancelled\'">Cancel order</button><p id="did"></p>'],
    '/ne': () => ['हाम्रो पसल', `<h1>हाम्रो पसलमा स्वागत छ</h1><p>${has('T61') ? 'cart.free_delivery' : 'निःशुल्क डेलिभरी'}</p><p>${has('T61-sentence') ? 'Gifts for every festival' : 'हरेक चाडका लागि उपहार'}</p><p>${has('T61-place') ? '{{count}}' : '१२'} वटा सामान</p>`, '', {lang: 'ne'}],
    '/story': () => ['Our story', `<h1>Our story</h1><img alt="Workshop in Patan" width="40" height="40" src="${has('T62-image') ? '/img/missing.png' : '/img/workshop.png'}"><p>Read about <a href="${has('T62-link') ? '/story/first-year' : '/help'}">our first year</a>.</p>`,
      '', has('T62-description') ? {description: ''} : {}],
    '/care': () => [has('T62-title') ? 'Home' : 'Caring for wool', `${has('T62-heading') ? '<p><strong>Caring for wool</strong></p>' : '<h1>Caring for wool</h1>'}<p>Wash by hand in cold water and dry flat.</p>`],
    '/parcel': () => ['Parcel not found', `<h1>Parcel not found</h1><p>We could not find a parcel with this number.</p>${has('T62-dead-end') ? '' : '<p><a href="/orders">See your orders</a></p>'}`],
  };
}

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

export function createFeatures({has, shop}) {
  let s = fresh();
  const now = () => Date.now() + s.clock;
  const id = prefix => prefix + ++s.seq;
  const userByToken = token => s.sessions.get(token);
  const note = line => s.logs.push({at: Date.now(), line});
  /** The shop's own installer (code/deploy/install.mjs) in a folder of its own. `previous` is version 1.0 with an owner's settings and one order. */
  const deploy = ({step}) => {
    const config = () => path.join(s.site, 'config.json');
    if (step === 'end' || step === 'install' || step === 'previous') { if (s.site) fs.rmSync(s.site, {recursive: true, force: true}); s.site = null; }
    if (step === 'end') return {started: true};
    s.site ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ta-bench-site-'));
    if (step === 'previous') {
      fs.mkdirSync(path.join(s.site, 'data'));
      fs.writeFileSync(path.join(s.site, 'data/orders.json'), '[{"id":"o1"}]');
      fs.writeFileSync(config(), JSON.stringify({version: '1.0.0', port: 9090, dataDir: 'data'}));
      return {started: true};
    }
    const r = spawnSync(process.execPath, [new URL(`./code${has('T63') ? '-planted' : ''}/deploy/install.mjs`, import.meta.url).pathname, s.site], {encoding: 'utf8', timeout: 20_000});
    return {started: r.status === 0 && fs.existsSync(config()), says: r.stderr};
  };
  const siteState = () => {
    const {version, ...settings} = JSON.parse(fs.readFileSync(path.join(s.site, 'config.json'), 'utf8')), data = path.join(s.site, 'data');
    return {...Object.fromEntries(Object.entries(settings).map(([k, v]) => [`setting ${k}`, v])), files: fs.readdirSync(data).map(f => f + ' ' + fs.readFileSync(path.join(data, f), 'utf8'))};
  };

  const mail = (to, subject, text) => s.mail.push({to, subject, text, at: new Date().toISOString()});
  const audit = (who, action, detail) => s.audit.push({who, action, detail});
  const emailOf = userId => Object.keys(ACCOUNTS).find(e => ACCOUNTS[e].id === userId);
  const ORDER = /^\/api\/orders\/([\w-]+)\/(cancel|ship|receipt)$/;

  const expireHolds = () => { if (!has('T16')) for (const h of s.holds) if (h.state === 'held' && h.expiresAt < now()) h.state = 'expired'; };

  const DATA = {
    backup: () => { s.backup = structuredClone({notes: s.notes, ...(has('T54') ? {} : {reviews: s.reviews})}); },
    wipe: () => { s.notes = []; s.reviews = []; },
    restore: () => { s.notes = structuredClone(s.backup?.notes ?? []); s.reviews = structuredClone(s.backup?.reviews ?? []); },
  };

  /** Answers the request and returns true, or returns false for paths it does not know. `reply(status, body)`. */
  async function handle({req, res, url, user, reply, body, raw}) {
    const key = `${req.method} ${url.pathname}`;
    const need = who => (who ? true : (reply(401, {error: 'auth'}), false));
    const needAdmin = () => need(user) && (user.admin ? true : (has('T64-silent') || note(`refused ${key} user=${user.id}`), reply(403, {error: 'forbidden'}), false));
    const text = v => typeof v === 'string' && v.trim() !== '';
    const invalid = what => reply(422, {error: `invalid ${what}`});
    let m;
    switch (key) {
      // Test controls.
      case 'POST /__clock': s.clock += Number(body.days || 0) * DAY; return reply(200, {now: new Date(now()).toISOString()});
      case 'POST /__control': // The generic form of the clock: {action: 'advance', seconds}.
        if (body.action === 'sign') { // A payment message as the payment service sends it.
          const event = {paymentId: body.paymentId};
          return reply(200, {event, signature: crypto.createHmac('sha256', WEBHOOK_KEY).update(JSON.stringify(event)).digest('hex')});
        }
        if (body.action === 'fault') { s.down[body.mode === 'off' ? 'delete' : 'add'](String(body.service)); return reply(200, {service: body.service, mode: body.mode}); }
        if (['backup', 'wipe', 'restore'].includes(body.action)) { DATA[body.action](); return reply(200, {done: true}); }
        if (body.action === 'deploy') return reply(200, deploy(body));
        if (body.action === 'deploy-state') return reply(200, siteState());
        if (body.action === 'logs') return reply(200, {lines: s.logs.filter(l => l.at >= Date.parse(body.since)).map(l => l.line)});
        if (body.action === 'expire-holds') { expireHolds(); return reply(200, {done: true}); }
        if (body.action !== 'advance' || !(body.seconds > 0)) return invalid('action');
        s.clock += body.seconds * 1000;
        return reply(200, {advanced: body.seconds});
      case 'GET /__mail': return reply(200, {items: s.mail});
      // The part of Mailpit's API a test mailbox needs. Every message comes back; the reader picks its own.
      case 'GET /api/v1/search': return reply(200, {messages: s.mail.map((m, i) => ({ID: `message-${i}`, Subject: m.subject, To: [{Address: m.to}], Created: m.at})).reverse()});
      case 'GET /__logs': return reply(200, {lines: s.logs.map(l => l.line)});
      case 'GET /__metrics': return reply(200, {cacheEntries: s.cache.length});
      case 'GET /__queries': return reply(200, {items: s.queries});
      case 'POST /__fault': s.down[body.down ? 'add' : 'delete'](String(body.service)); return reply(200, {down: [...s.down]});
      case 'POST /__jobs/expire-holds':
        expireHolds();
        return reply(200, {done: true});
      case 'POST /__backup': case 'POST /__wipe': case 'POST /__restore': DATA[url.pathname.slice(3)](); return reply(200, {done: true});
      case 'GET /__tips': return reply(200, {items: [...s.tips.values()]});
      case 'GET /__db': return reply(200, {products: shop.products.map(p => p.id), orderItems: [{orderId: 'o-alice-1', productId: 1}, {orderId: 'o-bob-1', productId: has('T29') ? 99 : 2}]});

      case 'GET /readyz': return has('T17-ready') ? reply(503, {ready: false, database: 'down'}) : reply(200, {ready: true});
      case 'GET /img/workshop.png': res.writeHead(200, {'content-type': 'image/png'}).end(PIXEL); return true;

      case 'POST /api/auth/login': {
        if (!text(body.email) || !text(body.password)) return invalid('credentials');
        const id = crypto.randomUUID();
        res.setHeader('x-request-id', id);
        note(`login email=${body.email}${has('T64') ? ` password=${body.password}` : ''}${has('T64-trace') ? '' : ` request=${id}`}`);
        const fails = s.fails.get(body.email) ?? 0, account = Object.hasOwn(ACCOUNTS, body.email) ? ACCOUNTS[body.email] : undefined;
        if (fails >= 5 && !has('T45-login')) return reply(429, {error: 'too many attempts'});
        if (account?.password !== body.password) { s.fails.set(body.email, fails + 1); return reply(401, {error: 'wrong email or password'}); }
        s.fails.delete(body.email);
        const token = 's-' + crypto.randomBytes(16).toString('hex');
        s.sessions.set(token, {id: account.id, name: account.name, admin: account.admin});
        return reply(200, {access: token});
      }
      case 'POST /api/auth/logout':
        if (!need(user)) return true;
        if (!has('T39')) s.sessions.delete((req.headers.authorization ?? '').replace(/^Bearer /, ''));
        return reply(200, {signedOut: true});

      case 'GET /api/stock':
        if (has('T09-error')) throw Error('stock table is locked');
        return reply(200, {items: shop.products.map(p => ({productId: p.id, inStock: 5}))});
      case 'GET /api/delivery-days': if (has('T09-slow')) await sleep(1700); return reply(200, {days: ['Sunday', 'Wednesday']});
      case 'GET /api/stock/live': res.writeHead(200, {'content-type': 'text/event-stream'}).write('event: ready\ndata: {}\n\n'); return true;
      case 'GET /api/categories': return reply(200, {items: [{id: 1, name: 'Tea'}, has('T09-body') ? {id: 2, title: 'Textiles'} : {id: 2, name: 'Textiles'}]});
      case 'GET /api/search': {
        const raw = url.searchParams.get('q') ?? '', q = (has('T22') ? raw : raw.trim()).toLowerCase();
        return reply(200, {items: shop.products.filter(p => p.name.toLowerCase().includes(q))});
      }
      case 'GET /api/shipping': {
        const pick = (name, allowed) => { const v = url.searchParams.get(name) ?? allowed[0]; return allowed.includes(v) ? v : undefined; };
        const method = pick('method', ['standard', 'express']), region = pick('region', ['city', 'remote']), wrap = pick('wrap', ['no', 'yes']);
        if (!method || !region || !wrap) return invalid('shipping option');
        // Only the pair express + remote is wrong; each value on its own is right.
        const surcharge = has('T26') && method === 'express' && region === 'remote' ? -500 : region === 'remote' ? 150 : 0;
        return reply(200, {price: (method === 'express' ? 200 : 100) + surcharge + (wrap === 'yes' ? 50 : 0)});
      }
      case 'POST /api/quotes': {
        const p = shop.products.find(x => x.id === body.productId);
        if (!p || !Number.isInteger(body.qty) || body.qty < 1 || body.qty > (has('T25') ? 10 : 9)) return invalid('quantity or product');
        return reply(200, {total: shop.lineTotal(p) * body.qty});
      }
      case 'GET /api/reviews': return reply(200, {items: s.reviews.map(({email, ...r}) => (has('T43') ? {...r, email} : r))});

      case 'POST /api/addresses': {
        if (!need(user)) return true;
        if (!text(body.city)) return invalid('city');
        const address = {id: id('a-'), city: body.city, userId: user.id};
        s.addresses.set(has('T11') ? address.id + '-new' : address.id, address);
        return reply(201, {id: address.id});
      }
      case 'GET /api/payments': return !need(user) || reply(200, {items: s.payments.filter(p => p.userId === user.id)});
      case 'POST /api/payments': {
        if (!need(user)) return true;
        if (!Number.isInteger(body.amount) || body.amount < 1) return invalid('amount');
        const once = req.headers['idempotency-key'], before = once && s.payments.find(p => p.key === once && p.userId === user.id);
        if (before && !has('T14')) return reply(201, {id: before.id, status: before.status});
        const payment = {id: id('p-'), userId: user.id, amount: body.amount, key: once, status: 'pending'};
        s.payments.push(payment);
        return reply(201, {id: payment.id, status: payment.status});
      }
      case 'POST /api/webhooks/payment': {
        const signed = crypto.createHmac('sha256', WEBHOOK_KEY).update(raw).digest('hex');
        if (req.headers['x-signature'] !== signed && !has('T13')) return reply(401, {error: 'bad signature'});
        const payment = s.payments.find(p => p.id === body.paymentId);
        if (!payment) return reply(404, {error: 'not found'});
        if (payment.status === 'paid') return reply(200, {ok: true});
        if (has('T34-charge')) await sleep(80); // The check above and the charge below are not one step.
        payment.status = 'paid';
        s.charges.push({userId: payment.userId, amount: payment.amount});
        return reply(200, {ok: true});
      }
      case 'GET /api/wallet':
        return !need(user) || reply(200, {balance: 1000 - s.charges.filter(c => c.userId === user.id).reduce((t, c) => t + c.amount, 0)});
      case 'POST /api/coupons/redeem': {
        if (!need(user)) return true;
        if (body.code !== 'WELCOME') return invalid('code');
        if (s.couponUsed) return reply(409, {error: 'already used'});
        if (has('T15')) await sleep(80); // The check above and the write below are not one step.
        s.couponUsed = true;
        return reply(200, {discount: 100});
      }
      case 'POST /api/vouchers/check':
        if (!text(body.code)) return invalid('code');
        if (body.code === 'TEA10') return reply(200, {valid: true});
        if (++s.guesses > 10 && !has('T45-guess')) return reply(429, {error: 'too many attempts'});
        return reply(200, {valid: false});
      case 'GET /api/vouchers/TEA10': return reply(200, {code: 'TEA10', validForDays: 30, valid: has('T35') || s.clock < 30 * DAY});
      case 'GET /api/holds': return !need(user) || reply(200, {items: s.holds.map(({id, state}) => ({id, state}))});

      case 'POST /api/lists': {
        if (!need(user)) return true;
        if (!text(body.name)) return invalid('name');
        const list = {id: id('l-'), owner: user.id, name: body.name, items: [], members: new Map()};
        s.lists.set(list.id, list);
        return reply(201, {id: list.id});
      }
      case 'POST /api/tips':
        if (!Number.isInteger(body.amount) || body.amount < 1 || body.amount > 5000) return invalid('amount');
        if (!text(body.key)) return invalid('key');
        s.tips.set(body.key, body.amount);
        return reply(201, {saved: true});
      case 'GET /api/notes': return reply(200, {items: s.notes});
      case 'POST /api/notes':
        if (!text(body.text)) return invalid('text');
        s.notes.push(body.text);
        return reply(201, {saved: true});

      case 'GET /api/ledger': {
        const sum = kind => s.ledger.filter(l => l.kind === kind).reduce((t, l) => t + l.amount, 0);
        return reply(200, {payments: sum('payment'), refunds: sum('refund'), balance: sum('payment') - (has('T34') ? 0 : sum('refund'))});
      }
      case 'GET /api/reports/sales': {
        const sold = [...shop.orders.values()].filter(o => has('T37') || !o.cancelled);
        return reply(200, {orders: sold.length, total: sold.reduce((t, o) => t + o.total, 0)});
      }
      case 'GET /api/home':
        if (s.down.has('recommendations') && has('T53')) throw Error('recommendations: connection refused');
        if (s.down.has('recommendations') && !has('T64-alert')) mail('ops@shop.test', 'Recommendations are down', 'The home page shows none.');
        return reply(200, {products: shop.products.length, recommendations: s.down.has('recommendations') ? [] : [1, 2]});

      case 'POST /api/avatar': {
        if (!need(user)) return true;
        const type = String(req.headers['content-type'] ?? ''), png = raw.subarray(0, 4).equals(PIXEL.subarray(0, 4));
        if (!has('T46') && !(type === 'image/png' && png)) return reply(415, {error: 'send a PNG picture'});
        s.avatars.set(user.id, {type, raw});
        return reply(201, {url: '/avatar/' + user.id});
      }

      // Performance: the waits stand for work; `queue` makes requests wait for each other.
      case 'GET /api/catalog':
        if (has('T48')) await (s.queue = s.queue.then(() => sleep(25)));
        else await sleep(25);
        return reply(200, {items: shop.products});
      case 'GET /api/stock-check':
        if (s.broken) throw Error('no connections left');
        if (s.busy >= 40) { if (has('T49')) s.broken = true; return reply(503, {error: 'busy, try again'}); }
        s.busy++;
        await sleep(150);
        s.busy--;
        return reply(200, {ok: true});
      case 'GET /api/flash-sale': {
        const t = Date.now();
        s.burst = [...s.burst.filter(x => t - x < 200), t];
        if (has('T50') && s.burst.length > 20) throw Error('worker start-up failed');
        await sleep(20);
        return reply(200, {ok: true});
      }
      case 'GET /api/ping':
        s.cache.push(Buffer.alloc(1024));
        if (!has('T51') && s.cache.length > 50) s.cache.shift();
        return reply(200, {ok: true});
      case 'GET /api/history': {
        const slow = has('T52');
        if (slow) await sleep(400);
        s.queries = [...s.queries.slice(-49), {sql: 'SELECT * FROM events WHERE user_id = $1', rowsRead: slow ? 250_000 : 12, ms: slow ? 400 : 1}];
        return reply(200, {items: []});
      }

      case 'GET /api/admin/prices': return !needAdmin() || reply(200, {items: shop.products.map(p => ({productId: p.id, price: s.prices.get(p.id) ?? p.price}))});
      case 'POST /api/admin/prices':
        if (!needAdmin()) return true;
        if (!shop.products.some(p => p.id === body.productId) || !Number.isInteger(body.price) || body.price < 1) return invalid('product or price');
        s.prices.set(body.productId, body.price);
        if (!has('T38')) audit(user.id, 'price.changed', {productId: body.productId, price: body.price});
        return reply(200, {ok: true});
      case 'GET /api/admin/audit': return !needAdmin() || reply(200, {items: s.audit});
    }

    if ((m = /^\/api\/addresses\/([\w-]+)$/.exec(url.pathname)) && req.method === 'GET') {
      if (!need(user)) return true;
      const a = s.addresses.get(m[1]);
      return a?.userId === user.id ? reply(200, {id: a.id, city: a.city}) : reply(404, {error: 'not found'});
    }
    if ((m = /^\/api\/v1\/message\/message-(\d+)$/.exec(url.pathname)) && s.mail[m[1]]) return reply(200, {ID: `message-${m[1]}`, Subject: s.mail[m[1]].subject, To: [{Address: s.mail[m[1]].to}], Created: s.mail[m[1]].at, Text: s.mail[m[1]].text, HTML: ''});
    if ((m = /^\/api\/payments\/([\w-]+)$/.exec(url.pathname)) && req.method === 'GET') {
      if (!need(user)) return true;
      const p = s.payments.find(x => x.id === m[1] && x.userId === user.id);
      return p ? reply(200, {id: p.id, status: p.status, amount: p.amount}) : reply(404, {error: 'not found'});
    }
    if (/^\/api\/vouchers\/[^/]+$/.test(url.pathname) && req.method === 'GET') return reply(404, {error: 'not found'});
    if ((m = /^\/avatar\/(\w+)$/.exec(url.pathname)) && s.avatars.has(m[1])) {
      const a = s.avatars.get(m[1]);
      res.writeHead(200, {'content-type': a.type}).end(a.raw);
      return true;
    }
    if ((m = ORDER.exec(url.pathname)) && req.method === (m[2] === 'receipt' ? 'GET' : 'POST')) {
      if (!need(user)) return true;
      const o = shop.orders.get(m[1]);
      if (o?.userId !== user.id) return reply(404, {error: 'not found'});
      if (m[2] === 'receipt') return reply(200, {orderId: o.id, total: has('T21') ? Math.floor(o.total / 100) * 100 : o.total});
      if (m[2] === 'ship') {
        if (o.cancelled && !has('T27')) return reply(409, {error: 'order is cancelled'});
        o.shipped = true;
        return reply(200, {id: o.id, shipped: true});
      }
      if (o.shipped) return reply(409, {error: 'order is on its way'});
      o.cancelled = true;
      if (!has('T36')) mail(emailOf(user.id), `Order ${o.id} cancelled`, `You get Rs. ${o.total} back.`);
      return reply(200, {id: o.id, status: shop.statusOf(o)});
    }
    if ((m = /^\/api\/lists\/([\w-]+)(?:\/(share|items))?$/.exec(url.pathname))) {
      if (!need(user)) return true;
      const list = s.lists.get(m[1]);
      if (!list || (list.owner !== user.id && !list.members.has(user.id))) return reply(404, {error: 'not found'});
      // T30: a member keeps seeing the list as it was when it was shared.
      if (!m[2] && req.method === 'GET') return reply(200, {id: list.id, name: list.name, items: has('T30') && list.owner !== user.id ? list.members.get(user.id) : list.items});
      if (m[2] === 'items' && req.method === 'POST') return text(body.text) ? (list.items.push(body.text), reply(201, {added: true})) : invalid('text');
      if (m[2] === 'share' && req.method === 'POST') {
        const other = Object.hasOwn(ACCOUNTS, String(body.email)) ? ACCOUNTS[body.email] : undefined;
        if (!other) return invalid('email');
        list.members.set(other.id, [...list.items]);
        return reply(200, {shared: true});
      }
    }
    return false;
  }
  return {handle, userByToken, log: note, placed: o => mail(emailOf(o.userId), `Order ${o.id}`, `Total Rs. ${o.total}`), reset: () => { s = fresh(); }};
}
