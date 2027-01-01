import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {chromium, type Browser} from 'playwright';
import {descriptionMissing} from '../../packages/worker/src/engines/web/page-content.ts';

let browser: Browser;
before(async () => { browser = await chromium.launch(); });
after(() => browser.close());

test('a description is asked for only where search engines are welcome', async () => {
  const page = await browser.newPage(), missing = async (head: string) => { await page.setContent(`<html><head>${head}</head><body>x</body></html>`); return descriptionMissing(page); };
  assert.equal(await missing(''), true);
  assert.equal(await missing('<meta name="description" content=" ">'), true);
  assert.equal(await missing('<meta name="description" content="Bills for cafés">'), false);
  assert.equal(await missing('<meta name="robots" content="noindex, follow">'), false);
  assert.equal(await missing('<meta name="robots" content="index, follow">'), true);
});
