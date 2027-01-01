import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {chromium, type Browser} from 'playwright';
import {pageOracleFindings} from '../../packages/worker/src/engines/web/page-oracles.ts';

let browser: Browser;
before(async () => (browser = await chromium.launch()));
after(() => browser.close());

/** A phone page with a heading at 760 px, under a 70 px menu bar fixed to the bottom of an 800 px screen. */
async function covered(pageHeight: number, bar = 'bottom:0;height:70px') {
  const page = await browser.newPage({viewport: {width: 390, height: 800}});
  await page.setContent(`<body style="margin:0"><div style="position:relative;height:${pageHeight}px"><h2 style="position:absolute;top:750px;margin:0;height:30px;width:100%">Change your store name</h2></div>
    <nav style="position:fixed;left:0;right:0;background:#fff;${bar}">Home</nav></body>`);
  const found = await pageOracleFindings(page, '/x', 'web-mobile', new Set());
  await page.close();
  return found.filter(f => f.defectClass === 'overlay-covers-heading').length;
}

test('a bottom menu bar is reported only when the heading cannot be scrolled clear of it', async () => {
  assert.equal(await covered(1400), 0, 'the page scrolls, so the heading can be read');
  assert.equal(await covered(1400, 'position:sticky;bottom:0;height:70px'), 0, 'the same for a buying bar that sticks to the bottom');
  assert.equal(await covered(790), 1, 'the page does not scroll, so the heading stays covered');
  assert.equal(await covered(1400, 'top:500px;height:300px'), 1, 'a large panel is not a menu bar');
});

test('the dimmed layer behind an open dialog is not an overlay, a layer with text of its own is', async () => {
  const layer = async (inside: string) => {
    const page = await browser.newPage({viewport: {width: 1000, height: 800}});
    await page.setContent(`<h1 style="margin:40px">Show this code</h1><div style="position:fixed;inset:0;background:#0008">${inside}</div>`);
    const found = await pageOracleFindings(page, '/x', 'web-desktop', new Set());
    await page.close();
    return found.filter(f => f.defectClass === 'overlay-covers-heading').length;
  };
  assert.equal(await layer('<div role="dialog" aria-modal="true" style="margin-top:300px"><h2>Enter your PIN</h2></div>'), 0);
  assert.equal(await layer('<p style="margin-top:300px">We are offline</p>'), 1);
  assert.equal(await layer('<p>We are offline</p><div role="dialog"><h2>Enter your PIN</h2></div>'), 1);
});

test('an action bar that rests on the bottom menu counts as part of it', async () => {
  const stacked = async (pageHeight: number, menu: string) => {
    const page = await browser.newPage({viewport: {width: 390, height: 800}});
    await page.setContent(`<body style="margin:0"><div style="position:relative;height:${pageHeight}px"><h2 style="position:absolute;top:680px;margin:0;height:30px;width:100%">What is still owed</h2></div>
      <div style="position:fixed;left:0;right:0;bottom:64px;height:70px;background:#fff">Collect</div>${menu}</body>`);
    const found = await pageOracleFindings(page, '/x', 'web-mobile', new Set());
    await page.close();
    return found.filter(f => f.defectClass === 'overlay-covers-heading').length;
  };
  const menu = '<nav style="position:fixed;left:0;right:0;bottom:0;height:64px;background:#fff">Home</nav>';
  assert.equal(await stacked(1400, menu), 0, 'the page scrolls, so the heading can be read');
  assert.equal(await stacked(790, menu), 1, 'the page does not scroll');
  assert.equal(await stacked(1400, ''), 1, 'a bar that floats above nothing is not a menu');
});
