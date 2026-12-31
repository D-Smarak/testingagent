// ta-bench-shop — self-contained external portability fixture for M9 (ta-bench Suite B, locator-cache drift A/B, MCP).
// Zero dependencies, zero NepoLive code, loopback only. A tiny shop: web UI + REST API + OpenAPI 3 + health.
//
// Planted ground-truth defects (catalog in fixtures/ta-bench-shop/ground-truth.json; never shown to the explorer):
//   TB-01 functional  — 13% VAT is computed on the ORIGINAL price, not the discounted price (total too high).
//   TB-02 silent-api  — POST /api/cart/items answers 500 for product 4 but the UI still shows "Added to cart".
//   TB-03 authz/IDOR  — GET /api/orders/:id returns another user's order without an ownership check.
//   TB-04 api-500     — GET /api/products?page=-1 throws (HTTP 500).
//   TB-05 a11y        — the cart icon button has no accessible name (a drawn icon: an emoji would count as a name).
//   TB-06 raw-error   — /product/999 renders a raw stack trace to the user.
// The defects of the 64 standard test types (T01 to T64) are in features.mjs and code.mjs; their catalog is defects.mjs.
// `node server.mjs 18491 --clean` starts the clean twin: the same shop without any planted defect.
// UI drift (not a defect): POST /__variant {"variant":"v2"} renames and moves controls (e.g. "Add to cart" → "Add to basket").
import http from 'node:http';
import {pathToFileURL} from 'node:url';
import {createFeatures, openapiPaths, pages} from './features.mjs';

const PRODUCTS = [
  {id: 1, name: 'Himalayan Tea', price: 400, discount: 0.25},
  {id: 2, name: 'Pashmina Scarf', price: 2500, discount: 0},
  {id: 3, name: 'Prayer Flags', price: 300, discount: 0.1},
  {id: 4, name: 'Singing Bowl', price: 1800, discount: 0},
];
const USERS = {'alice-token': {id: 'u1', name: 'Alice'}, 'bob-token': {id: 'u2', name: 'Bob'}, 'admin-token': {id: 'u9', name: 'Admin', admin: true}};
const HARDENED = {'strict-transport-security': 'max-age=31536000', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'DENY'};
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));

/** `defects`: every planted defect (default), none (the clean twin), or a list of ids to plant only those. */
export function start(port = 0, host = '127.0.0.1', {defects = 'all'} = {}) {
  const has = id => (Array.isArray(defects) ? defects.includes(id) : defects === 'all');
  const state = {variant: 'v1', carts: new Map(), orders: new Map(), seq: 100, stats: {requests: 0, runHeader: 0}};
  state.orders.set('o-alice-1', {id: 'o-alice-1', userId: 'u1', total: 452, items: [{productId: 1, qty: 1}]});
  state.orders.set('o-bob-1', {id: 'o-bob-1', userId: 'u2', total: 2825, items: [{productId: 2, qty: 1}], shippingAddress: 'Bob, Lalitpur 44700'});
  const v2 = () => state.variant === 'v2';
  const L = {
    addToCart: () => (v2() ? 'Add to basket' : 'Add to cart'),
    checkout: () => (v2() ? 'Proceed to payment' : 'Checkout'),
    products: () => (v2() ? 'Browse shop' : 'Products'),
    placeOrder: () => (v2() ? 'Confirm and pay' : 'Place order'),
    signIn: () => (v2() ? 'Log in' : 'Sign in'),
  };
  // Pricing with the planted TB-01 defect: VAT on the original price (correct: 13% of the discounted price).
  const lineTotal = p => Math.round(has('TB-01') ? p.price * (1 - p.discount) + p.price * 0.13 : p.price * (1 - p.discount) * 1.13);
  // T32: a cancelled order keeps its old status on screen.
  const statusOf = o => (o.cancelled && !has('T32') ? 'cancelled' : 'placed');
  const seeded = ['o-alice-1', 'o-bob-1'];
  const features = createFeatures({has, shop: {products: PRODUCTS, orders: state.orders, lineTotal, statusOf}});
  const cartOf = user => state.carts.get(user) ?? (state.carts.set(user, []), state.carts.get(user));

  const page = (title, body, script = '', {lang = 'en', description = `${title} at TA Bench Shop`} = {}) => `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · TA Bench Shop</title><link rel="icon" href="data:,">${description ? `<meta name="description" content="${esc(description)}">` : ''}
<style>body{font-family:system-ui;margin:0}nav{display:flex;gap:12px;padding:12px;background:#123;color:#fff;${v2() ? 'flex-direction:row-reverse;' : ''}}nav a,nav button{color:#fff}main{padding:16px}
.card{border:1px solid #ccc;border-radius:8px;padding:12px;margin:8px 0;${v2() ? 'display:flex;flex-direction:column-reverse;' : ''}}button{min-height:44px;min-width:44px}</style></head>
<body><nav><a href="/">Home</a><a href="/products" id="nav-products">${L.products()}</a><a href="/cart" id="nav-cart" data-testid="nav-cart">Cart</a><button id="cart-icon" ${has('TB-05') ? '' : 'aria-label="Open cart" '}onclick="location.href='/cart'"><svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M1 2h3l3 10h9l3-7H6" fill="none" stroke="currentColor" stroke-width="2"/></svg></button><a href="/login">${L.signIn()}</a></nav>
<main>${body}</main><p id="toast" role="status" aria-live="polite"></p>
<script>const token=()=>localStorage.getItem('tb-token')||'alice-token';
async function add(id){const r=await fetch('/api/cart/items',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token()},body:JSON.stringify({productId:id,qty:1})}).catch(()=>null);
document.getElementById('toast').textContent=${has('TB-02') ? "'Added to cart'" : "r?.ok?'Added to cart':'Could not add this. Try again.'"};}
${script}</script></body></html>`;

  const routes = {
    '/': () => page('Home', `<h1>Welcome to TA Bench Shop</h1><p>Hand-picked goods.</p><a href="/products" class="cta">${L.products()}</a>`),
    '/products': () => page('Products', `<h1>${L.products()}</h1>${PRODUCTS.map(p => `<div class="card"><h2><a href="/product/${p.id}">${esc(p.name)}</a></h2>
<p>Rs. ${p.price}${p.discount ? ` · ${p.discount * 100}% off` : ''}</p><button class="add" data-id="${p.id}" onclick="add(${p.id})">${L.addToCart()}</button></div>`).join('')}`),
    '/cart': () => page('Cart', `<h1>Your cart</h1><div id="lines">Loading…</div><p>Total: <strong id="total">…</strong></p><a href="/checkout" id="go-checkout"><button>${L.checkout()}</button></a>`,
      `fetch('/api/cart',{headers:{authorization:'Bearer '+token()}}).then(r=>r.json()).then(c=>{document.getElementById('lines').textContent=c.items.map(i=>i.name+' x'+i.qty).join(', ')||'Empty';document.getElementById('total').textContent='Rs. '+c.total})`),
    '/checkout': () => page('Checkout', `<h1>Checkout</h1><form id="f"><label>Full name <input name="name" required></label><label>Address <input name="address" required></label>
<button type="submit">${L.placeOrder()}</button></form><div id="done"></div>`,
      `document.getElementById('f').onsubmit=async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target));const r=await fetch('/api/orders',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token()},body:JSON.stringify(d)});const o=await r.json();document.getElementById('done').textContent=r.ok?'Order '+o.id+' placed, total Rs. '+o.total:'Order failed'}`),
    '/login': () => page('Sign in', `<h1>${L.signIn()}</h1><label>Email <input id="email" type="email" autocomplete="username"></label><label>Password <input id="pw" type="password"></label>
<button id="signin" onclick="localStorage.setItem('tb-token',document.getElementById('email').value.startsWith('bob')?'bob-token':'alice-token');document.getElementById('toast').textContent='Signed in'">${L.signIn()}</button>`),
  };

  for (const [path, make] of Object.entries(pages(has, esc))) routes[path] = make;

  const openapi = {openapi: '3.0.3', info: {title: 'TA Bench Shop', version: '1.0.0'}, paths: {
    '/api/products': {get: {operationId: 'listProducts', parameters: [{name: 'page', in: 'query', schema: {type: 'integer', minimum: 1}}], responses: {200: {description: 'ok'}}}},
    '/api/products/{id}': {get: {operationId: 'getProduct', parameters: [{name: 'id', in: 'path', required: true, schema: {type: 'integer'}}], responses: {200: {description: 'ok'}, 404: {description: 'missing'}}}},
    '/api/cart': {get: {operationId: 'getCart', security: [{bearer: []}], responses: {200: {description: 'ok'}}}},
    '/api/cart/items': {post: {operationId: 'addCartItem', security: [{bearer: []}], requestBody: {content: {'application/json': {schema: {type: 'object', properties: {productId: {type: 'integer'}, qty: {type: 'integer'}}}}}}, responses: {201: {description: 'added'}}}},
    '/api/orders': {post: {operationId: 'createOrder', security: [{bearer: []}], responses: {201: {description: 'created'}}}},
    '/api/orders/{id}': {get: {operationId: 'getOrder', security: [{bearer: []}], parameters: [{name: 'id', in: 'path', required: true, schema: {type: 'string'}}], responses: {200: {description: 'ok'}, 403: {description: 'not yours'}}}},
    '/healthz': {get: {operationId: 'health', responses: {200: {description: 'ok'}}}},
    ...openapiPaths(),
  }, components: {securitySchemes: {bearer: {type: 'http', scheme: 'bearer'}}}};
  openapi.paths['/api/orders'].get = {operationId: 'listOrders', security: [{bearer: []}], responses: {200: {description: 'ok'}}};
  for (const item of Object.values(openapi.paths)) for (const op of Object.values(item)) op.responses.default ??= {description: 'error'};

  const json = (res, code, body) => res.writeHead(code, {'content-type': 'application/json'}).end(JSON.stringify(body));
  const readRaw = req => new Promise(resolve => {
    const parts = [];
    let size = 0;
    req.on('data', d => (size += d.length) <= 65536 && parts.push(d)).on('end', () => resolve(Buffer.concat(parts)));
  });
  const parse = raw => { try { const v = JSON.parse(raw.toString() || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };

  const server = http.createServer(async (req, res) => {
    state.stats.requests++;
    if (req.headers['x-testingagent-run']) state.stats.runHeader++;
    const url = new URL(req.url, 'http://x');
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const user = features.userByToken(token) ?? (Object.hasOwn(USERS, token) ? USERS[token] : undefined);
    for (const [k, v] of Object.entries(HARDENED)) res.setHeader(k, v);
    if (has('T41') && req.headers.origin) {
      res.setHeader('access-control-allow-origin', req.headers.origin);
      res.setHeader('access-control-allow-credentials', 'true');
    }
    const raw = await readRaw(req), readBody = () => parse(raw);
    try {
      if (url.pathname === '/healthz') return json(res, 200, {ok: true, variant: state.variant});
      if (url.pathname === '/openapi.json') return json(res, 200, openapi);
      if (url.pathname === '/docs' && has('T41-docs')) return res.writeHead(200, {'content-type': 'text/html'}).end('<!doctype html><title>Swagger UI</title><div id="swagger-ui"></div>');
      if (url.pathname === '/__variant' && req.method === 'POST') {
        const b = readBody();
        state.variant = b.variant === 'v2' ? 'v2' : 'v1';
        return json(res, 200, {variant: state.variant});
      }
      if (url.pathname === '/__stats') return json(res, 200, state.stats);
      if (url.pathname === '/__reset' && req.method === 'POST') {
        state.variant = 'v1';
        state.carts.clear();
        features.reset();
        for (const [k, o] of [...state.orders]) seeded.includes(k) ? (delete o.cancelled, delete o.shipped) : state.orders.delete(k);
        return json(res, 200, {reset: true});
      }
      if (url.pathname === '/api/products' && req.method === 'GET') {
        const pageNo = Number(url.searchParams.get('page') ?? 1);
        if (!Number.isInteger(pageNo) || pageNo < 1) {
          if (pageNo < 0 && has('TB-04')) throw new RangeError('Invalid array length at paginate (server.mjs:117)');
          return json(res, 422, {error: 'invalid page'});
        }
        return json(res, 200, {items: PRODUCTS.map(p => ({...p, unitTotal: lineTotal(p)}))});
      }
      const pm = /^\/api\/products\/(\d+)$/.exec(url.pathname);
      if (pm) {
        const p = PRODUCTS.find(x => x.id === Number(pm[1]));
        return p ? json(res, 200, p) : json(res, 404, {error: 'not found'});
      }
      if (url.pathname === '/api/cart' && req.method === 'GET') {
        if (!user) return json(res, 401, {error: 'auth'});
        const items = cartOf(user.id).map(i => ({...i, name: PRODUCTS.find(p => p.id === i.productId)?.name}));
        return json(res, 200, {items, total: cartOf(user.id).reduce((t, i) => t + lineTotal(PRODUCTS.find(p => p.id === i.productId)) * i.qty, 0)});
      }
      if (url.pathname === '/api/cart/items' && req.method === 'POST') {
        if (!user) return json(res, 401, {error: 'auth'});
        const b = readBody();
        if (Number(b.productId) === 4 && has('TB-02')) return json(res, 500, {error: 'inventory service timeout'}); // TB-02
        const p = PRODUCTS.find(x => x.id === Number(b.productId));
        if (!p) return json(res, 400, {error: 'unknown product'});
        cartOf(user.id).push({productId: p.id, qty: Math.max(1, Math.min(9, Number(b.qty) || 1))});
        return json(res, 201, {ok: true});
      }
      if (url.pathname === '/api/orders' && req.method === 'POST') {
        if (!user) return json(res, 401, {error: 'auth'});
        const cart = cartOf(user.id);
        const id = 'o-' + user.id + '-' + ++state.seq;
        const total = cart.reduce((t, i) => t + lineTotal(PRODUCTS.find(p => p.id === i.productId)) * i.qty, 0);
        state.orders.set(id, {id, userId: user.id, total, items: [...cart]});
        features.placed(state.orders.get(id));
        state.carts.set(user.id, []);
        return json(res, 201, {id, total});
      }
      if (url.pathname === '/api/orders' && req.method === 'GET') {
        if (!user) return json(res, 401, {error: 'auth'});
        // T20: orders placed in the shop never reach the customer's list.
        const own = [...state.orders.values()].filter(o => o.userId === user.id && (!has('T20') || seeded.includes(o.id)));
        return json(res, 200, {items: own.map(o => ({id: o.id, total: o.total, status: statusOf(o)}))});
      }
      const om = /^\/api\/orders\/([\w-]+)$/.exec(url.pathname);
      if (om && req.method === 'GET') {
        if (!user) return json(res, 401, {error: 'auth'});
        const o = state.orders.get(om[1]);
        return o && (o.userId === user.id || has('TB-03')) ? json(res, 200, o) : json(res, 404, {error: 'not found'}); // TB-03: no ownership check
      }
      const prm = /^\/product\/(\d+)$/.exec(url.pathname);
      if (prm) {
        const p = PRODUCTS.find(x => x.id === Number(prm[1]));
        if (!p && !has('TB-06')) return res.writeHead(404, {'content-type': 'text/html'}).end(page('Not found', '<h1>We do not have this product</h1>'));
        if (!p) { // TB-06: raw error leaked to the page
          return res.writeHead(200, {'content-type': 'text/html'}).end(page('Error', `<pre>TypeError: Cannot read properties of undefined (reading 'name')\n    at renderProduct (/srv/app/views/product.js:42:17)\n    at Layer.handle (/srv/app/node_modules/router/lib/layer.js:95:5)</pre>`));
        }
        return res.writeHead(200, {'content-type': 'text/html'}).end(page(p.name, `<h1>${esc(p.name)}</h1><p>Rs. ${p.price}</p><button class="add" onclick="add(${p.id})">${L.addToCart()}</button>`));
      }
      if (await features.handle({req, res, url, user, body: readBody(), raw, reply: (code, body) => (json(res, code, body), true)})) return;
      if (routes[url.pathname]) {
        const made = routes[url.pathname](url), [html, options] = typeof made === 'string' ? [made, {}] : [page(...made), made[3] ?? {}];
        return res.writeHead(options.status ?? 200, {'content-type': 'text/html; charset=utf-8'}).end(html);
      }
      res.writeHead(404, {'content-type': 'text/html'}).end(page('Not found', '<h1>Not found</h1>'));
    } catch (e) {
      features.log(`error ${req.method} ${url.pathname} ${e?.message ?? e}`);
      json(res, 500, {error: String(e?.message ?? e)});
    }
  });
  // Node closes an idle connection after 5 s. A caller that was busy that long would reuse it at that moment and get a reset.
  server.keepAliveTimeout = 10 * 60_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve({server, state, port: server.address().port});
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const clean = process.argv.includes('--clean'), port = Number(process.argv.slice(2).find(a => /^\d+$/.test(a)) ?? (clean ? 18491 : 18490));
  const {port: bound} = await start(port, '127.0.0.1', {defects: clean ? 'none' : 'all'});
  console.log(`ta-bench-shop (${clean ? 'clean twin' : 'planted defects'}) listening on http://127.0.0.1:${bound}`);
}
