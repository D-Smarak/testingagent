import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {chromium, type Browser} from 'playwright';
import {explore} from '../../packages/worker/src/engines/web/explorer.ts';

/** A workspace whose page frame (menu, switch, link to the public site) comes back on every page. */
let server: http.Server;
let browser: Browser;
let origin = '';
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/tabs') return void res.writeHead(200, {'content-type': 'text/html'}).end('<h1>Tabs</h1><button role="tab" aria-selected="true">Chosen</button><button role="tab" aria-selected="false">Broken</button><button aria-current="page">Page 1</button><button onclick="print()">Print view</button><button onclick="const a=document.createElement(\'a\');a.download=\'x.csv\';a.href=window.URL.createObjectURL(new Blob([1]));a.click()">Export</button>');
    // Two searches that work once there is text, one that is broken, and a broken button next to a filled field.
    if (req.url === '/search') return void res.writeHead(200, {'content-type': 'text/html'}).end(`<h1>Search</h1>
      <div><input type="search" id="a"><button onclick="if(a.value)out.textContent='No cards for '+a.value">Search cards</button></div>
      <form onsubmit="event.preventDefault();if(b.value)history.pushState(0,'','/search?q='+b.value)"><input id="b"><button>Apply filters</button></form>
      <div><input type="search"><button>Search shops</button></div><div><input value="x"><button>Find orders</button></div><p id="out"></p>`);
    const name = req.url!.split('/').pop() || 'home';
    res.writeHead(200, {'content-type': 'text/html'}).end(`<!doctype html><title>${name}</title><button onclick="this.dataset.n=1;document.title+='x';out.textContent+='.'">Dark mode</button>
      <button onclick="out.textContent+=','">Collapse menu</button><a href="/">Public site</a> <a href="/shop/cards">Cards</a> <a href="/shop/money">Money</a>
      <h1>${name}</h1><button onclick="out.textContent+='!'">Only on ${name}</button><p id="out"></p>`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser.close();
  server.close();
});

test('without a model: every start page is reached, page-frame buttons are not repeated first, and the area comes before the public site', async () => {
  const page = await browser.newPage();
  const outcome: any = {coverage: []};
  const startRoutes = ['/shop/cards', '/shop/settings', '/shop/help'];
  await explore(page, {responses: [], pageErrors: [], console: [], requests: 0}, {
    spec: {viewports: ['web-desktop'], explorer: {maxSteps: 9, startRoutes, allowedPathPrefixes: ['/'], denyActionPattern: 'delete'}} as any,
    secrets: {}, url: r => origin + r, routeOf: u => new URL(u).pathname, add: () => {}, outcome, deadline: Date.now() + 90_000,
  });
  const {routes, trace} = outcome.explorer;
  for (const route of [...startRoutes, '/shop/money']) assert.ok(routes.includes(route), `${route} in ${routes}`);
  const pressed = trace.map((t: any) => t.action);
  for (const name of ['cards', 'money', 'settings', 'help']) assert.ok(pressed.includes(`button "Only on ${name}"`), `${name}: ${pressed.join(', ')}`);
  assert.equal(pressed.slice(0, 7).filter((a: string) => /Dark mode/.test(a)).length, 1);
  const publicAt = trace.findIndex((t: any) => t.landed === '/');
  assert.ok(publicAt < 0 || publicAt >= 7, 'the public site comes last');
});

test('an already chosen tab, printing and a download are not dead controls; a tab that does nothing is', async () => {
  const page = await browser.newPage();
  const found: any[] = [];
  await explore(page, {responses: [], pageErrors: [], console: [], requests: 0}, {
    spec: {viewports: ['web-desktop'], explorer: {maxSteps: 5, startRoutes: ['/tabs'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete'}} as any,
    secrets: {}, url: r => origin + r, routeOf: u => new URL(u).pathname, add: a => found.push(a), outcome: {coverage: []} as any, deadline: Date.now() + 60_000,
  });
  assert.deepEqual(found.filter(a => a.status === 'failed').map(a => a.signature), ['tab "Broken"']);
  // Controls seen working are passes at their own place, never at the page itself, where they could close another finding.
  const passes = found.filter(a => a.status === 'passed');
  assert.ok(passes.length && passes.some(a => a.probe.defectClass === 'page-error') && passes.some(a => a.probe.defectClass === 'dead-control') && passes.every(a => ['dead-control', 'page-error'].includes(a.probe.defectClass) && a.probe.location.startsWith('/tabs ') && !a.probe.location.includes('Broken')), JSON.stringify(passes));
});

test('a search button is judged with text in its field: a working one is no finding, a broken one still is', async () => {
  const page = await browser.newPage();
  const found: any[] = [];
  const outcome: any = {coverage: []};
  await explore(page, {responses: [], pageErrors: [], console: [], requests: 0}, {
    spec: {viewports: ['web-desktop'], explorer: {maxSteps: 4, startRoutes: ['/search'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete'}} as any,
    secrets: {}, url: r => origin + r, routeOf: u => new URL(u).pathname, add: a => found.push(a), outcome, deadline: Date.now() + 90_000,
  });
  assert.deepEqual(found.filter(a => a.status === 'failed').map(a => a.signature).sort(), ['button "Find orders"', 'button "Search shops"']);
  assert.deepEqual(outcome.explorer.trace.map((t: any) => [t.action, t.typed]), [
    ['button "Search cards"', 'TA-Check'], ['button "Apply filters"', 'TA-Check'], ['button "Search shops"', 'TA-Check'], ['button "Find orders"', undefined]]);
});
