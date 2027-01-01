// The bench defects that only a browser can show really show there, and not on the clean twin.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {chromium, type Page} from 'playwright';
import {VITALS_INIT_SCRIPT, readVitals} from '../../packages/worker/src/engines/web/quality.ts';

const {start} = await import(path.resolve(import.meta.dirname, '../../fixtures/ta-bench-shop/server.mjs')) as any;

const CHECKS: Record<string, (page: Page) => Promise<boolean>> = {
  'T19-script /sizes': async page => {
    let error = '';
    page.on('pageerror', e => { error = e.message; });
    await page.reload();
    return error.includes('Cannot set properties of null');
  },
  'T23 /help': async page => { await page.getByRole('button', {name: 'Show opening hours'}).click(); return !(await page.getByText('Sunday to Friday').isVisible()); },
  'T28 /register': async page => {
    await page.getByLabel('Email').fill('no email');
    await page.getByRole('button', {name: 'Create account'}).click();
    return page.getByText('Account created').isVisible();
  },
  'T42 /search?q=%3Cimg%20src%3Dx%20onerror%3D%22document.body.id%3D%27ran%27%22%3E': async page => { await page.waitForTimeout(300); return (await page.locator('body').getAttribute('id')) === 'ran'; },
  'T42-stored /notes': async page => {
    await page.evaluate(() => fetch('/api/notes', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({text: `<img src=x onerror="document.body.id='ran'">`})}));
    await page.reload();
    await page.waitForTimeout(300);
    return (await page.locator('body').getAttribute('id')) === 'ran';
  },
  'T47 /gallery': async page => { await page.waitForTimeout(800); return (await readVitals(page)).cls > 0.25; },
  'T55 /offline-note': async page => {
    await page.context().setOffline(true);
    await page.getByLabel('Note').fill('hello');
    await page.getByRole('button', {name: 'Save'}).click();
    await page.waitForTimeout(500);
    return (await page.locator('#note-state').textContent()) === 'Saving…';
  },
  'T57 /size-table': async page => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2),
  // Chromium has this interface; browsers without it (Firefox, Safari) are imitated by taking it away.
  'T58 /calendar': async page => {
    if (!(await page.getByText('Next delivery: Sunday').isVisible())) throw Error('The page must work in Chromium');
    await page.addInitScript({content: "Object.defineProperty(Navigator.prototype, 'userAgentData', {get: () => undefined})"});
    await page.reload();
    return !(await page.getByText('Next delivery: Sunday').isVisible());
  },
};

test('browser defects of the bench show in a browser, at desktop and phone width', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const seen: string[] = [], expected: string[] = [];
  for (const defects of ['all', 'none']) {
    const {server, port} = await start(0, '127.0.0.1', {defects});
    for (const [name, check] of Object.entries(CHECKS)) for (const phone of name.startsWith('T57') ? [true] : [false, true]) {
      const context = await browser.newContext(phone ? {viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true} : {});
      await context.addInitScript({content: VITALS_INIT_SCRIPT});
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port}${name.split(' ')[1]}`);
      const label = `${defects} ${name.split(' ')[0]} ${phone ? 'phone' : 'desktop'}`;
      if (await check(page)) seen.push(label);
      if (defects === 'all') expected.push(label);
      await context.close();
    }
    server.close();
    server.closeAllConnections();
  }
  assert.deepEqual(seen, expected);
});
