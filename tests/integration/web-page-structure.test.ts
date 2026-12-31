import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {chromium, type Browser} from 'playwright';
import {pageStructure, siteTitle} from '../../packages/worker/src/engines/web/page-structure.ts';
import {web} from '../../packages/worker/src/engines/web/index.ts';
import {state} from '../../packages/worker/src/config.ts';

const NAV = '<header><nav><a href="/">Home</a> <a href="/cards">Cards</a></nav></header>';
/** Path → [title set by the page's script (none: the general one stays), body]. */
const PAGES: Record<string, [string | undefined, string]> = {
  '/': [undefined, `${NAV}<main><h1>Gifts</h1><a href="/cards">Cards</a></main>`],
  '/cards': ['Cards | Shop', `${NAV}<main><h1>Cards</h1><button>Search</button></main>`],
  '/order': ['Order reference required | Shop', `${NAV}<main><main><h1>Order reference required</h1><p>Open your order to see if the payment went through.</p></main></main><footer><a href="/help">Help</a></footer>`],
  '/claim': [undefined, `${NAV}<main><h2>Claim unavailable</h2><p>Reopen the complete private link from your gift message.</p></main>`],
  '/brand': [undefined, `${NAV}<main><h2>Brand not found</h2><a href="/cards">See all cards</a></main>`],
  '/invite': ['Invitation | Shop', '<main><h1>Set up access</h1><p role="alert">Open the invitation again from your email.</p></main>'],
  '/no-main': ['Gone | Shop', `${NAV}<div><h1>This offer has expired</h1></div><footer><a href="/help">Help</a></footer>`],
  '/note': ['Our logo | Shop', `${NAV}<main><h1>Our logo</h1><p>Two hands and a bow.</p></main>`],
  '/policy': ['Policy | Shop', `${NAV}<main><h1>Policy</h1><p>${'Cards that are not available any more can be exchanged. '.repeat(12)}</p></main>`],
  '/card-click': ['Expired | Shop', `${NAV}<main><h1>Expired</h1><div style="cursor:pointer">Choose another card</div></main>`],
  '/hidden-h1': ['Hidden | Shop', `${NAV}<main><h1 style="display:none">Hidden</h1><a href="/">Home</a></main>`],
  '/reader-h1': ['Reader | Shop', `${NAV}<main><h1 style="position:absolute;width:1px;height:1px;overflow:hidden">For screen readers</h1><a href="/">Home</a></main>`],
  '/role-h1': ['Role | Shop', `${NAV}<main><div role="heading" aria-level="1">Role heading</div><a href="/">Home</a></main>`],
  '/disabled': ['Failed | Shop', `${NAV}<main><h1>Payment failed</h1><button disabled>Continue</button></main>`],
  '/untitled': ['', `${NAV}<main><h1>Untitled</h1><a href="/">Home</a></main>`],
  '/orders': ['Orders | Shop', `${NAV}<main><h1>Orders</h1><a href="https://elsewhere.example/orders/1">Other site</a><a href="/orders/new">New</a><a href="/orders/41?tab=pay">41</a><a href="/orders/42">42</a></main>`],
  '/orders/new': ['New order | Shop', `${NAV}<main><h1>New order</h1></main>`],
  '/orders/41': ['Order | Shop', `${NAV}<main><h2>Order 41</h2><a href="/orders">Orders</a></main>`],
  '/groups': ['Groups | Shop', `${NAV}<main><h1>Groups</h1><button onclick="document.title='wrong'">New</button>${[5, 6, 7].map(n => `<button onclick="history.pushState({}, '', '/groups/${n}?list=1')">Group ${n}: 3 members</button>`).join('')}</main>`],
  '/groups/5': ['Group 5 | Shop', `${NAV}<main><h1>Group 5</h1></main>`],
  '/groups/6': ['Group 6 | Shop', `${NAV}<main><h2>Group 6</h2></main>`],
  '/loading': [undefined, `${NAV}<main aria-busy="true"><p>Nothing here yet</p></main>`],
};
let server: http.Server, origin = '', browser: Browser;
before(async () => {
  server = http.createServer((req, res) => {
    const p = new URL(req.url!, 'http://x').pathname;
    if (p === '/api/card') return void res.writeHead(404, {'content-type': 'application/json'}).end('{}');
    if (p === '/moved') return void res.writeHead(302, {location: '/'}).end();
    const [title, body] = PAGES[p] ?? ['Not found | Shop', `${NAV}<main><h1>Not found</h1><a href="/">Home</a></main><script>fetch('/api/card')</script>`];
    const script = title === undefined ? '' : `<script>document.title=${JSON.stringify(title)}</script>`;
    res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}).end(`<!doctype html><html lang="en"><head><title>Shop &amp; gifts</title><link rel="icon" href="data:,"></head><body>${body}${script}</body></html>`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  browser = await chromium.launch();
});
const ids: string[] = [];
after(async () => {
  await browser.close();
  server.close();
  server.closeAllConnections();
  for (const id of ids) fs.rmSync(path.join(state, 'spool', id), {recursive: true, force: true});
});

async function look(route: string, signedOut = true) {
  const page = await (await browser.newContext()).newPage();
  const status = (await page.goto(origin + route))?.status();
  const results = await pageStructure(page, {location: route, viewport: 'web-desktop', status, startUrl: origin + '/', generalTitle: await siteTitle(page, origin + '/'), signedOut});
  await page.context().close();
  return {failed: results.filter(r => r.failure).map(r => r.defectClass), checked: results.map(r => r.defectClass)};
}

test('pages without a main heading, with only the general title, or without a way on are reported', async () => {
  const expected: Record<string, string[]> = {
    '/order': ['dead-end'], '/claim': ['missing-main-heading', 'general-title', 'dead-end'], '/brand': ['missing-main-heading', 'general-title'],
    '/invite': ['dead-end'], '/no-main': ['dead-end'], '/disabled': ['dead-end'], '/hidden-h1': ['missing-main-heading'], '/untitled': ['general-title'],
  };
  for (const [route, classes] of Object.entries(expected)) assert.deepEqual((await look(route)).failed, classes, route);
});

test('normal pages stay quiet: short and long texts without a link, headings for screen readers, clickable cards', async () => {
  for (const route of ['/', '/cards', '/note', '/policy', '/card-click', '/reader-h1', '/role-h1', '/missing']) assert.deepEqual((await look(route)).failed, [], route);
});

test('a check that does not apply is not counted as passed', async () => {
  assert.deepEqual((await look('/')).checked, ['missing-main-heading', 'dead-end'], 'the start page may carry the general title');
  assert.deepEqual((await look('/order', false)).checked, ['missing-main-heading', 'general-title'], 'dead ends are looked for signed out');
  assert.deepEqual((await look('/loading')).checked, [], 'still loading');
});

test('the general title comes from the start page itself, never from behind a redirect', async () => {
  const page = await (await browser.newContext()).newPage();
  assert.equal(await siteTitle(page, origin + '/'), 'Shop & gifts');
  assert.equal(await siteTitle(page, origin + '/moved'), undefined);
  assert.equal(await siteTitle(page, origin + '/api/card'), undefined);
  await page.context().close();
});

test('a web job reports them, and opens missing addresses without calling their 404 a fault', async () => {
  const run = async (target: object) => {
    const id = crypto.randomUUID();
    ids.push(id);
    const r: any = await web({id, project_id: crypto.randomUUID(), input: {quality: {axe: 'off', vitals: false, headers: false}},
      project: {targets: [{kind: 'web', id: 'fx', environment: 'local', basePath: '/', viewports: ['web-desktop'], explorer: {enabled: false}, ...target}]},
      environment: {name: 'local', kind: 'local', safety: {}, config: {origin, tls: {allowSelfSigned: false}}}});
    return r.assertions.filter((a: any) => a.status === 'failed').map((a: any) => `${a.probe.location} ${a.probe.defectClass}`).sort();
  };
  const [listed, seeded] = await Promise.all([run({routeSeeds: ['/', '/claim'], missingRoutes: ['/cards/none']}), run({routeSeeds: ['/cards/none']})]);
  assert.deepEqual(listed, ['/claim dead-end', '/claim general-title', '/claim missing-main-heading']);
  assert.deepEqual(seeded, ['/cards/none console-error', '/cards/none http-4xx'], 'the same page as a normal address is a fault');
});

test('pages of single records are opened from the links on a list; a list without links is named, not passed', async () => {
  const id = crypto.randomUUID();
  ids.push(id);
  const r: any = await web({id, project_id: crypto.randomUUID(), input: {quality: {axe: 'off', vitals: false, headers: false}},
    project: {targets: [{kind: 'web', id: 'fx', environment: 'local', basePath: '/', viewports: ['web-desktop'], explorer: {enabled: false}, routeSeeds: ['/orders', '/cards', '/groups', '/orders/new'],
      detailRoutes: [{from: '/groups', pattern: '/groups/:id', limit: 2, button: 'members'}, {from: '/orders', pattern: '/orders/:id', limit: 1}, {from: '/cards', pattern: '/cards/:id', limit: 1}, {from: '/not-opened', pattern: '/x/:id', limit: 1}]}]},
    environment: {name: 'local', kind: 'local', safety: {}, config: {origin, tls: {allowSelfSigned: false}}}});
  assert.deepEqual(r.assertions.filter((a: any) => a.status === 'failed').map((a: any) => `${a.probe.location} ${a.probe.defectClass}`), ['/orders/{id} missing-main-heading', '/groups/{id} missing-main-heading'], 'group 6 is the second button');
  assert.deepEqual(r.details.matrix.detailsNotReached, [{viewport: 'web-desktop', from: '/cards', pattern: '/cards/:id'}]);
  assert.equal(r.details.matrix.completedProbes, 7);
  assert.deepEqual(fs.readdirSync(path.join(state, 'spool', id), {recursive: true}).map(f => path.basename(String(f))).filter(f => /groups-id/.test(f)).sort(), ['shot-web-desktop-groups-id-2.png', 'shot-web-desktop-groups-id.png']);
  assert.equal(r.details.matrix.truncated, false);
  assert.match(r.summary, /not tested, no link found: \/cards\/:id from \/cards$/);
});
