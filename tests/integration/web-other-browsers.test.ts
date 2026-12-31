import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import test from 'node:test';
import {firefox, webkit} from 'playwright';
import {otherBrowserEgress} from '../../packages/worker/src/engines/web/egress.ts';

for (const [name, type] of [['firefox', firefox], ['webkit', webkit]] as const) {
  const executablePath = process.env[`PLAYWRIGHT_${name.toUpperCase()}_EXECUTABLE_PATH`];
  test(`${name} opens the target and follows no redirect to another port of this machine`, {skip: !executablePath && 'not set up here'}, async () => {
    const hits: string[] = [], servers: http.Server[] = [];
    const listen = async (handler: http.RequestListener) => {
      const s = http.createServer(handler);
      servers.push(s);
      await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    };
    const other = await listen((q, s) => { hits.push(q.url!); s.end('other'); });
    const target = await listen((q, s) => { if (q.url === '/away') s.writeHead(302, {location: other + '/leak'}).end(); else s.end('<h1>ok</h1>'); });
    const browser = await type.launch({executablePath, ...otherBrowserEgress(name, target, [])});
    try {
      const page = await browser.newPage();
      await page.goto(target + '/');
      assert.equal(await page.innerText('h1'), 'ok');
      await assert.rejects(page.goto(target + '/away', {timeout: 8000}));
      await assert.rejects(page.goto(other + '/direct', {timeout: 8000}));
      assert.deepEqual(hits, []);
    } finally {
      await browser.close();
      for (const s of servers) s.close();
    }
  });
}
