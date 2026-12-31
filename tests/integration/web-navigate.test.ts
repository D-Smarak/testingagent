import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {chromium, type Browser} from 'playwright';
import {openPage} from '../../packages/worker/src/engines/web/navigate.ts';

let server: http.Server;
let browser: Browser;
let origin = '';
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/stream') return void res.writeHead(200, {'content-type': 'text/event-stream'}).write('data: hello\n\n');
    if (req.url === '/hang') return;
    if (req.url === '/slow') return void setTimeout(() => res.end('late'), 900);
    if (req.url === '/leaving') return void res.writeHead(200, {'content-type': 'text/html'}).end(`<h1>x</h1><script>setInterval(() => fetch('/hang').catch(() => {}), 5)</script>`);
    if (req.url === '/slow-page') return void setTimeout(() => res.writeHead(200, {'content-type': 'text/html'}).end('<h1>next</h1>'), 300);
    const call = {'/live': '/stream', '/stuck': '/hang', '/late': '/slow'}[req.url!];
    res.writeHead(200, {'content-type': 'text/html'}).end(`<h1>x</h1><script>fetch('${call}').then(r => r.body.getReader().read()).then(() => document.title = 'answered')</script>`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as any).port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser.close();
  server.closeAllConnections();
  server.close();
});

test('a live event stream does not keep a page from counting as loaded', async () => {
  const page = await browser.newPage();
  const start = Date.now();
  assert.equal((await openPage(page, origin + '/live', 8000))?.status(), 200);
  assert.ok(Date.now() - start < 5000);
});

test('a slow request is waited for, and one that never answers is an error that names it', async () => {
  const page = await browser.newPage();
  await openPage(page, origin + '/late', 8000);
  assert.equal(await page.title(), 'answered');
  await assert.rejects(openPage(page, origin + '/stuck', 2000), /still waiting for GET \/hang after 2 s/);
});

test('requests of the page being left do not count against the next page', async () => {
  const page = await browser.newPage();
  await page.goto(origin + '/leaving', {waitUntil: 'commit'});
  await page.waitForTimeout(100);
  await openPage(page, origin + '/slow-page', 4000);
  assert.equal(await page.locator('h1').innerText(), 'next');
});
