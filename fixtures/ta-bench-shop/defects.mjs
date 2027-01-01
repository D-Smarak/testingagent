// Every planted defect: which test type owns it, where it shows, and a check that proves it is there.
// `check` answers true when the defect can be seen. The unit test bench-shop.test.ts runs all of them on the planted
// version (must be true) and on the clean twin (must be false), so a planted defect that does not exist cannot stay.
// Rows without an engine yet use the class and place its engine should report; whoever builds the engine may refine them.
import {createHmac} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {WEBHOOK_KEY} from './features.mjs';

const ALICE = 'alice-token', BOB = 'bob-token', ADMIN = 'admin-token';
const json = async r => r.json();
const many = (n, make) => Promise.all(Array.from({length: n}, (_, i) => make(i)));

/** What the checks use: requests to one running bench and commands in its code base. */
export function probe(origin, code) {
  const send = (method, url, {as, body, headers = {}} = {}) => fetch(origin + url, {method, redirect: 'manual',
    headers: {...(as ? {authorization: `Bearer ${as}`} : {}), ...(body === undefined || Buffer.isBuffer(body) ? {} : {'content-type': 'application/json'}), ...headers},
    body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body)});
  const c = {
    code, get: (url, o) => send('GET', url, o), post: (url, body = {}, o = {}) => send('POST', url, {...o, body}),
    page: async url => (await send('GET', url)).text(),
    order: async as => { await c.post('/api/cart/items', {productId: 1, qty: 1}, {as}); return json(await c.post('/api/orders', {}, {as})); },
    /** Runs Node in the code base; answers whether it succeeded and what it printed. */
    node: (...args) => {
      const {NODE_TEST_CONTEXT, NODE_OPTIONS, ...env} = process.env; // A test run inside a test run would report to the outer one.
      try { return {ok: true, out: execFileSync(process.execPath, args, {cwd: code, env, encoding: 'utf8', stdio: 'pipe'})}; }
      catch (e) { return {ok: false, out: `${e.stdout}${e.stderr}`}; }
    },
    file: name => fs.readFileSync(path.join(code, name), 'utf8'),
  };
  return c;
}

/** Runs `change` on a file, calls `look`, and puts the file back. */
function changed(c, file, change, look) {
  const full = path.join(c.code, file), before = fs.readFileSync(full, 'utf8');
  if (change(before) === before) throw Error(`Nothing to change in ${file}`);
  fs.writeFileSync(full, change(before));
  try { return look(); } finally { fs.writeFileSync(full, before); }
}

const row = (id, testType, defectClass, location, signature, summary, check) => ({id, testType, defectClass, location, ...(signature ? {signature} : {}), summary, check});

export const DEFECTS = [
  // Code
  row('T01', 'unit', 'unit-test-failed', 'code:tests/unit/price.test.mjs', 'a discount lowers the price', 'Half rupees are rounded down', c => !c.node('--test', 'tests/unit/price.test.mjs').ok),
  row('T02', 'component', 'component-test-failed', 'code:tests/component/cart-badge.test.mjs', 'the badge shows the number of pieces', 'The cart badge counts lines, not pieces', c => !c.node('--test', 'tests/component/cart-badge.test.mjs').ok),
  row('T03', 'integration', 'integration-test-failed', 'code:tests/integration/checkout-store.test.mjs', 'checkout works with the real order store', 'Store and checkout use different field names; each works alone',
    c => c.node('--test', 'tests/unit/checkout.test.mjs').ok && !c.node('--test', 'tests/integration/checkout-store.test.mjs').ok),
  row('T04', 'static-analysis', 'tsc-ts2322', 'code:tsc', 'tsc:ts2322', 'A function promises a number and returns text', c => /error TS2322/.test(c.node('node_modules/typescript/bin/tsc', '--noEmit', '--pretty', 'false').out)),
  row('T05', 'mutation', 'mutant-survived', 'code:src/shipping.mjs', '>=', 'The shipping tests do not notice a changed limit',
    c => changed(c, 'src/shipping.mjs', s => s.replace('>=', '>'), () => c.node('--test', 'tests/unit/shipping.test.mjs').ok)),
  row('T06', 'code-coverage', 'uncovered-code', 'code:src/refund.mjs', undefined, 'Refunds after shipping are never run by a test',
    c => Number(/refund\.mjs\s*\|\s*([\d.]+)/.exec(c.node('--test', '--experimental-test-coverage', '--test-reporter=tap', 'tests/unit/refund.test.mjs').out)[1]) < 100),
  row('T07', 'database-migration', 'migration-data-loss', 'code:migrations/002_order_status.sql', 'orders', 'A migration drops every order without a coupon', async c => {
    const {DatabaseSync} = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec(c.file('migrations/001_orders.sql') + "INSERT INTO orders VALUES ('o1', 300, 'TEA10'), ('o2', 500, NULL);" + c.file('migrations/002_order_status.sql'));
    return db.prepare('SELECT count(*) AS n FROM orders').get().n !== 2;
  }),
  row('T08', 'dependency-licence', 'vulnerable-dependency-high', 'repo:code', 'high', 'lodash 4.17.20 has a known command injection (CVE-2021-23337)', c => JSON.parse(c.file('package-lock.json')).packages['node_modules/lodash']?.version === '4.17.20'),
  row('T08-licence', 'dependency-licence', 'vulnerable-dependency-licence', 'repo:code', 'shop-charts', 'A dependency is AGPL, which a closed product cannot use', c => JSON.parse(c.file('package-lock.json')).packages['node_modules/shop-charts'].license.startsWith('AGPL')),

  // API
  row('T09-error', 'api-response', 'server-error', 'GET /api/stock', undefined, 'The stock list answers 500', async c => (await c.get('/api/stock')).status === 500),
  row('T09-body', 'api-response', 'response-body', 'GET /api/categories', 'name', 'A category comes without its required name', async c => (await json(await c.get('/api/categories'))).items.some(i => !i.name)),
  row('T09-slow', 'api-response', 'response-slow', 'GET /api/delivery-days', undefined, 'The delivery days take almost two seconds', async c => { const t = Date.now(); await c.get('/api/delivery-days'); return Date.now() - t >= 1500; }),
  row('T10', 'api-contract', 'contract-missing-endpoint', 'CLIENT /api/wishlist', undefined, 'The client calls an address the API does not have',
    async c => c.file('src/api-client.ts').includes("'/api/wishlist'") && !(await json(await c.get('/openapi.json'))).paths['/api/wishlist']),
  row('T11', 'api-integration', 'chain-broken', 'GET /api/addresses/{id}', undefined, 'A new address cannot be read back', async c => {
    const {id} = await json(await c.post('/api/addresses', {city: 'Patan'}, {as: ALICE}));
    return (await c.get('/api/addresses/' + id, {as: ALICE})).status === 404;
  }),
  row('TB-04', 'api-fuzz', 'fuzz-server-error', 'GET /api/products', undefined, 'A negative page number answers 500', async c => (await c.get('/api/products?page=-1')).status === 500),
  row('T13', 'webhook', 'webhook-signature-ignored', 'POST /api/webhooks/payment', undefined, 'A payment message with a wrong signature is believed', async c => {
    const {id} = await json(await c.post('/api/payments', {amount: 5}, {as: ALICE}));
    const body = Buffer.from(JSON.stringify({paymentId: id}));
    const send = async signature => (await c.post('/api/webhooks/payment', body, {headers: {'content-type': 'application/json', 'x-signature': signature}})).status;
    const wrong = await send('wrong');
    if ((await send(createHmac('sha256', WEBHOOK_KEY).update(body).digest('hex'))) !== 200) throw Error('A correct signature must work');
    return wrong === 200;
  }),
  row('T14', 'idempotency', 'duplicate-on-retry', 'POST /api/payments', undefined, 'A repeated request with the same key pays twice', async c => {
    const pay = async () => (await json(await c.post('/api/payments', {amount: 7}, {as: ALICE, headers: {'idempotency-key': 'k1'}}))).id;
    return (await pay()) !== (await pay());
  }),
  row('T15', 'concurrency', 'race-double-submit', 'POST /api/coupons/redeem', undefined, 'A single-use coupon works several times when used at the same moment',
    async c => (await many(8, () => c.post('/api/coupons/redeem', {code: 'WELCOME'}, {as: ALICE}))).filter(r => r.status === 200).length > 1),
  row('T16', 'background-job', 'job-had-no-effect', 'JOB expire-holds', undefined, 'The clean-up job leaves expired holds in place', async c => {
    await c.post('/__jobs/expire-holds');
    return (await json(await c.get('/api/holds', {as: ALICE}))).items[0].state === 'held';
  }),

  // Functional
  row('T17-offers', 'smoke', 'http-5xx', '/offers', 'GET /offers 500', 'The offers page answers 500', async c => (await c.get('/offers')).status === 500),
  row('T17-ready', 'smoke', 'api-not-ready', '/readyz', undefined, 'The API reports that its database is down', async c => (await c.get('/readyz')).status === 503),
  row('T18', 'sanity', 'changed-area-broken', '/gift-wrap', undefined, 'The newest change, the price of gift wrap, shows nothing', async c => !(await c.page('/gift-wrap')).includes('Rs. 50')),
  row('T19-script', 'ui-functional', 'page-error', '/sizes', 'Cannot set properties of null', 'The page script stops with an error', async c => (await c.page('/sizes')).includes("getElementById('size-list')")),
  row('TB-02', 'ui-functional', 'false-success-message', '/products', 'Added to cart', 'The page says "Added to cart" although the API refused',
    async c => (await c.post('/api/cart/items', {productId: 4, qty: 1}, {as: ALICE})).status === 500 && !(await c.page('/products')).includes('r?.ok')),
  row('T20', 'end-to-end', 'journey-broken', 'JOURNEY buy-and-find-order', undefined, 'A placed order never appears in "My orders"', async c => {
    const {id} = await c.order(ALICE);
    return !(await json(await c.get('/api/orders', {as: ALICE}))).items.some(o => o.id === id);
  }),
  row('T21', 'system', 'requirement-not-met', 'SHOP-RECEIPT', undefined, 'The receipt shows another total than the order', async c => {
    const {id, total} = await c.order(ALICE);
    return (await json(await c.get(`/api/orders/${id}/receipt`, {as: ALICE}))).total !== total;
  }),
  row('T22', 'regression', 'fixed-bug-returned', 'BUG-7', undefined, 'A search with a space at the end finds nothing again', async c => (await json(await c.get('/api/search?q=tea%20'))).items.length === 0),
  row('T23', 'exploratory', 'dead-control', '/help', 'Show opening hours', 'A button does nothing', async c => !(await c.page('/help')).includes("getElementById('hours').onclick")),
  row('TB-06', 'negative', 'raw-error-shown', '/product/{id}', 'TypeError', 'An unknown product shows a stack trace', async c => (await c.page('/product/999')).includes('at renderProduct')),
  row('T25', 'boundary-value', 'boundary-accepted', 'POST /api/quotes', 'qty=10', 'Quantity 10 is accepted; the limit is 9', async c => (await c.post('/api/quotes', {productId: 1, qty: 10})).status === 200),
  row('T26', 'pairwise', 'combination-wrong', 'GET /api/shipping', 'method=express region=remote', 'Express to a remote region has a negative price; each option alone is right',
    async c => (await json(await c.get('/api/shipping?method=express&region=remote'))).price < 0),
  row('T27', 'state-transition', 'forbidden-transition', 'POST /api/orders/{id}/ship', 'cancelled -> shipped', 'A cancelled order can still be shipped', async c => {
    const {id} = await c.order(ALICE);
    await c.post(`/api/orders/${id}/cancel`, {}, {as: ALICE});
    return (await c.post(`/api/orders/${id}/ship`, {}, {as: ALICE})).status === 200;
  }),
  row('T28', 'form-validation', 'invalid-input-accepted', '/register', 'Email', 'The register form accepts any text as an email address', async c => /id="reg-email"[^>]*type="text"/.test(await c.page('/register'))),
  row('T29', 'data-integrity', 'orphan-row', 'order_items.product_id', undefined, 'An order line points to a product that does not exist', async c => {
    const db = await json(await c.get('/__db'));
    return db.orderItems.some(i => !db.products.includes(i.productId));
  }),
  row('T30', 'multi-user', 'stale-for-other-user', 'GET /api/lists/{id}', undefined, 'A shared list does not show new items to the other person', async c => {
    const {id} = await json(await c.post('/api/lists', {name: 'Dashain'}, {as: ALICE}));
    await c.post(`/api/lists/${id}/share`, {email: 'bob@shop.test'}, {as: ALICE});
    await c.post(`/api/lists/${id}/items`, {text: 'Tea'}, {as: ALICE});
    return !(await json(await c.get('/api/lists/' + id, {as: BOB}))).items.includes('Tea');
  }),

  // Product and business
  row('T31', 'product', 'feature-missing', 'SHOP-GIFT-MESSAGE', undefined, 'The required gift message field is missing', async c => !(await c.page('/gift')).includes('Gift message')),
  row('T32', 'user-acceptance', 'acceptance-failed', 'SHOP-CANCEL', undefined, 'A cancelled order still shows as placed', async c => {
    const {id} = await c.order(ALICE);
    return (await json(await c.post(`/api/orders/${id}/cancel`, {}, {as: ALICE}))).status !== 'cancelled';
  }),
  row('TB-01', 'business-rule', 'rule-broken', 'SHOP-VAT', undefined, 'VAT is taken from the price before the discount', async c => (await json(await c.get('/api/products'))).items.some(p => p.unitTotal !== Math.round(p.price * (1 - p.discount) * 1.13))),
  row('T34', 'payment-reconciliation', 'balance-mismatch', 'GET /api/ledger', undefined, 'The balance ignores refunds', async c => {
    const l = await json(await c.get('/api/ledger'));
    return l.balance !== l.payments - l.refunds;
  }),
  row('T34-charge', 'payment-reconciliation', 'balance-mismatch', 'GET /api/wallet', undefined, 'A payment message that arrives several times at once charges the customer each time', async c => {
    const balance = async () => (await json(await c.get('/api/wallet', {as: ALICE}))).balance;
    const before = await balance(), {id} = await json(await c.post('/api/payments', {amount: 7}, {as: ALICE}));
    const body = Buffer.from(JSON.stringify({paymentId: id})), signature = createHmac('sha256', WEBHOOK_KEY).update(body).digest('hex');
    const send = () => c.post('/api/webhooks/payment', body, {headers: {'content-type': 'application/json', 'x-signature': signature}});
    await many(5, send);
    const after = await balance();
    await send();
    if (after === before || await balance() !== after) throw Error('One message must charge, and a later copy must not');
    return after !== before - 7;
  }),
  row('T35', 'time-expiry', 'expired-still-valid', 'GET /api/vouchers/{code}', undefined, 'A 30-day voucher is valid after 31 days', async c => {
    if (!(await json(await c.get('/api/vouchers/TEA10'))).valid) throw Error('The voucher must be valid at first');
    await c.post('/__clock', {days: 31});
    return (await json(await c.get('/api/vouchers/TEA10'))).valid;
  }),
  row('T36', 'notification', 'message-not-sent', 'MAIL order-cancelled', undefined, 'No email is sent when an order is cancelled', async c => {
    const {id} = await c.order(ALICE);
    await c.post(`/api/orders/${id}/cancel`, {}, {as: ALICE});
    return !(await json(await c.get('/__mail'))).items.some(m => m.subject === `Order ${id} cancelled`);
  }),
  row('T37', 'reporting-accuracy', 'report-figure-wrong', 'GET /api/reports/sales', 'total', 'Cancelled orders count as sales', async c => {
    const before = await json(await c.get('/api/reports/sales')), {id} = await c.order(ALICE);
    await c.post(`/api/orders/${id}/cancel`, {}, {as: ALICE});
    return (await json(await c.get('/api/reports/sales'))).total !== before.total;
  }),
  row('T38', 'audit-trail', 'action-not-recorded', 'POST /api/admin/prices', undefined, 'A price change by an administrator leaves no trace', async c => {
    if ((await c.post('/api/admin/prices', {productId: 1, price: 450}, {as: ADMIN})).status !== 200) throw Error('The administrator must be able to set a price');
    return (await json(await c.get('/api/admin/audit', {as: ADMIN}))).items.length === 0;
  }),

  // Security
  row('T39', 'authentication-session', 'session-survives-sign-out', 'POST /api/auth/logout', undefined, 'The session still works after signing out', async c => {
    const {access} = await json(await c.post('/api/auth/login', {email: 'alice@shop.test', password: 'bench-alice-1'}));
    if ((await c.post('/api/auth/logout', {}, {as: access})).status !== 200) throw Error('Signing out must work');
    return (await c.get('/api/orders', {as: access})).status === 200;
  }),
  row('TB-03', 'authorization', 'idor-read', 'GET /api/orders/{id}', undefined, "One customer can read another customer's order", async c => (await c.get('/api/orders/o-bob-1', {as: ALICE})).status === 200),
  row('T41', 'vulnerability-scan', 'cors-credentials', '/api/v1/*', undefined, 'Any website may call the API with the visitor\'s sign-in',
    async c => (await c.get('/api/auth/login', {headers: {origin: 'https://evil.test'}})).headers.get('access-control-allow-origin') === 'https://evil.test'),
  row('T41-docs', 'vulnerability-scan', 'api-docs-exposed', '/docs', undefined, 'Anyone can open the documentation of the API', async c => (await c.get('/docs')).status === 200),
  row('T42', 'penetration', 'reflected-script', '/search', 'q', 'Search text is put into the page as code', async c => (await c.page('/search?q=' + encodeURIComponent('<img src=x onerror=alert(1)>'))).includes('for <img src=x')),
  row('T42-stored', 'penetration', 'stored-script', '/notes', 'Note of a visitor', "A visitor's note runs as code in the browser of everybody who reads the notes", async c => (await c.page('/notes')).includes('li.innerHTML=x')),
  row('T43', 'sensitive-data', 'personal-data-exposed', 'GET /api/reviews', 'email', 'Public reviews carry the email address of the writer', async c => (await json(await c.get('/api/reviews'))).items.some(r => r.email)),
  row('T44-secret', 'secret-configuration', 'secret-in-repo', 'repo:code config/payment.mjs', undefined, 'A payment key is in the code', c => c.file('config/payment.mjs').includes('sk_live')),
  row('T44-config', 'secret-configuration', 'unsafe-setting', 'repo:code config/production.json', 'debug', 'Debug mode is on in the production settings', c => JSON.parse(c.file('config/production.json')).debug),
  row('T45-login', 'rate-limit-abuse', 'no-login-rate-limit', 'POST /api/auth/login', undefined, 'Wrong passwords can be tried without limit', async c => {
    const statuses = [];
    for (let i = 0; i < 12; i++) statuses.push((await c.post('/api/auth/login', {email: 'lockme@shop.test', password: 'wrong-' + i})).status);
    return !statuses.includes(429);
  }),
  row('T45-guess', 'rate-limit-abuse', 'no-rate-limit', 'POST /api/vouchers/check', undefined, 'Voucher codes can be guessed without limit', async c => {
    const statuses = [];
    for (let i = 0; i < 15; i++) statuses.push((await c.post('/api/vouchers/check', {code: 'GUESS' + i})).status);
    return !statuses.includes(429);
  }),
  row('T46', 'file-upload', 'dangerous-file-accepted', 'POST /api/avatar', 'text/html', 'A web page can be uploaded as a profile picture and is served as one', async c => {
    const r = await c.post('/api/avatar', Buffer.from('<script>1</script>'), {as: ALICE, headers: {'content-type': 'text/html'}});
    return r.status === 201 && (await c.get((await json(r)).url)).headers.get('content-type') === 'text/html';
  }),

  // Performance and reliability
  row('T47', 'page-performance', 'cwv-cls-poor', '/gallery', 'cls', 'A late banner pushes the page down', async c => (await c.page('/gallery')).includes('New arrivals')),
  row('T48', 'load', 'slow-under-load', 'GET /api/catalog', undefined, 'Requests wait for each other, so 30 users wait 30 times as long', async c => {
    const start = Date.now();
    await many(30, () => c.get('/api/catalog'));
    return Date.now() - start > 600;
  }),
  row('T49', 'stress', 'no-recovery-after-overload', 'GET /api/stock-check', undefined, 'After too many requests at once it stays broken', async c => {
    await many(70, () => c.get('/api/stock-check'));
    return (await c.get('/api/stock-check')).status === 500;
  }),
  row('T50', 'spike', 'errors-in-spike', 'GET /api/flash-sale', undefined, 'A sudden rush gets errors; the same number spread out does not', async c => (await many(60, () => c.get('/api/flash-sale'))).some(r => r.status === 500)),
  row('T51', 'soak', 'memory-growth', 'GET /api/ping', 'cacheEntries', 'Every request leaves something in memory for good', async c => {
    for (let i = 0; i < 120; i++) await (await c.get('/api/ping')).text();
    return (await json(await c.get('/__metrics'))).cacheEntries >= 120;
  }),
  row('T52', 'capacity', 'slow-query', 'GET /api/history', 'events', 'A query reads the whole table', async c => {
    await c.get('/api/history');
    return (await json(await c.get('/__queries'))).items[0].rowsRead > 10_000;
  }),
  row('T53', 'chaos-failover', 'no-graceful-degradation', 'GET /api/home', 'recommendations', 'The start page fails when only the recommendations are down', async c => {
    await c.post('/__fault', {service: 'recommendations', down: true});
    return (await c.get('/api/home')).status === 500;
  }),
  row('T54', 'backup-recovery', 'restore-incomplete', 'reviews', undefined, 'Reviews are missing after a restore', async c => {
    for (const step of ['backup', 'wipe', 'restore']) await c.post('/__' + step);
    return (await json(await c.get('/api/reviews'))).items.length === 0;
  }),
  row('T55', 'network-condition', 'stuck-when-offline', '/offline-note', 'Saving', 'Without a connection the page says "Saving…" for ever', async c => !(await c.page('/offline-note')).includes('You are offline')),
  row('T55-twice', 'network-condition', 'done-twice', '/tip', undefined, 'A tip whose answer got lost is taken a second time by the next try', async c => (await c.page('/tip')).includes('key=crypto.randomUUID();')),
  row('T55-forgot', 'network-condition', 'forgotten-after-lost-answer', '/tip', undefined, 'After a refresh the page says nothing about a tip whose answer got lost', async c => (await c.page('/tip')).includes('open=()=>null')),

  // Experience
  row('T56', 'visual-regression', 'visual-change', '/brand', undefined, 'The logo has another colour and place than the approved picture', async c => (await c.page('/brand')).includes('#b91c1c')),
  row('T57', 'responsive', 'horizontal-overflow', '/size-table', undefined, 'The size table is wider than a phone', async c => (await c.page('/size-table')).includes('width:900px')),
  row('T57-cut', 'responsive', 'content-cut-off', '/delivery-prices', undefined, 'The price column is cut off on a phone and cannot be scrolled to', async c => (await c.page('/delivery-prices')).includes('overflow-x:clip')),
  row('T58', 'cross-browser', 'browser-difference', '/calendar', 'userAgentData', 'The page works in Chromium only', async c => (await c.page('/calendar')).includes('userAgentData.brands[0]')),
  row('TB-05', 'accessibility', 'a11y-violation', '/', 'button-name', 'The cart button has no name', async c => !(await c.page('/')).includes('aria-label="Open cart"')),
  row('T60', 'usability', 'ux-unclear-action', '/confirm', undefined, 'Two buttons with opposite effects have the same text', async c => (await c.page('/confirm')).split('>OK<').length === 3),
  row('T61', 'localization', 'untranslated-text', '/ne', 'cart.free_delivery', 'The Nepali page shows an internal text key', async c => (await c.page('/ne')).includes('cart.free_delivery')),
  row('T61-sentence', 'localization', 'untranslated-text', '/ne', 'Gifts for every festival', 'A sentence on the Nepali page is still English', async c => (await c.page('/ne')).includes('Gifts for every festival')),
  row('T61-place', 'localization', 'unfilled-placeholder', '/ne', '{{count}}', 'A number was not filled in', async c => (await c.page('/ne')).includes('{{count}}')),
  row('T62-image', 'content-link-seo', 'broken-image', '/story', '/img/missing.png', 'A picture is missing', async c => (await c.page('/story')).includes('/img/missing.png') && (await c.get('/img/missing.png')).status === 404),
  row('T62-link', 'content-link-seo', 'broken-link', '/story', '/story/first-year', 'A link leads nowhere', async c => (await c.page('/story')).includes('/story/first-year') && (await c.get('/story/first-year')).status === 404),
  row('T62-description', 'content-link-seo', 'missing-description', '/story', undefined, 'The page has no description for search engines', async c => !(await c.page('/story')).includes('name="description"')),
  row('T62-heading', 'content-link-seo', 'missing-main-heading', '/care', 'no visible h1', 'The page has no main heading', async c => !(await c.page('/care')).includes('<h1')),
  row('T62-title', 'content-link-seo', 'general-title', '/care', 'general site title', 'The browser tab shows only the general title of the shop', async c => /<title>Home · /.test(await c.page('/care'))),
  row('T62-dead-end', 'content-link-seo', 'dead-end', '/parcel', undefined, 'An error page offers no way on', async c => !/<main>.*<a href.*<\/main>/s.test(await c.page('/parcel'))),

  // Operations
  row('T63', 'installation-deployment', 'upgrade-loses-settings', 'upgrade', 'port', "An upgrade puts back the default settings over the owner's", async c => {
    const control = async body => json(await c.post('/__control', body));
    await control({action: 'deploy', step: 'previous'});
    if (!(await control({action: 'deploy', step: 'upgrade'})).started) throw Error('The upgrade must run');
    const port = (await control({action: 'deploy-state'}))['setting port'];
    await control({action: 'deploy', step: 'end'});
    return port !== 9090;
  }),
  row('T64', 'monitoring-logging', 'secret-in-log', 'POST /api/auth/login', 'password', 'Passwords are written to the log', async c => {
    await c.post('/api/auth/login', {email: 'alice@shop.test', password: 'bench-alice-1'});
    return (await json(await c.get('/__logs'))).lines.some(l => l.includes('bench-alice-1'));
  }),
  row('T64-trace', 'monitoring-logging', 'event-not-traceable', 'POST /api/auth/login', undefined, 'The number of an answer is not in the log', async c => {
    const id = (await c.post('/api/auth/login', {email: 'lockme@shop.test', password: 'no'})).headers.get('x-request-id');
    return !(await json(await c.get('/__logs'))).lines.some(l => l.includes(id));
  }),
  row('T64-silent', 'monitoring-logging', 'event-not-logged', 'GET /api/admin/audit', undefined, 'A refused administrator page leaves no line in the log', async c => {
    await c.get('/api/admin/audit', {as: ALICE});
    return !(await json(await c.get('/__logs'))).lines.some(l => l.startsWith('refused'));
  }),
  row('T64-alert', 'monitoring-logging', 'no-alert', 'GET /api/home', undefined, 'Nobody is told that a service is down', async c => {
    await c.post('/__fault', {service: 'recommendations', down: true});
    await c.get('/api/home');
    return !(await json(await c.get('/__mail'))).items.some(m => m.to === 'ops@shop.test');
  }),
];

/** The `bench.defects` list of a project manifest. */
export const manifestDefects = () => DEFECTS.map(({id, testType, defectClass, location, signature}) => ({id, testType, defectClass, location, ...(signature ? {signature} : {})}));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(manifestDefects(), null, 2));
