import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {runtime, state} from '../apps/coordinator/src/config.ts';

/**
 * Dashboard smoke check against a running coordinator (usage: tsx scripts/dashboard-check.ts [url]).
 * Signs in, lands on the plain "Bugs" home, visits the current navigation (desktop, then a phone viewport),
 * checks the friendly pages open without browser errors, that the technical switch lives in Display settings, and saves a screenshot.
 */
const url = process.argv[2] || 'http://127.0.0.1:18401';
const browser = await chromium.launch({headless: true});
try {
  const errors: string[] = [];
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}});
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url);
  await page.getByLabel('Local administrator token').fill(runtime.adminToken);
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await page.getByRole('heading', {name: 'Bugs', exact: true}).waitFor();
  for (const [nav, heading] of [['Test runs', 'Sessions'], ['Screens', 'Screens'], ['Bugs', 'Bugs']] as const) {
    await page.getByRole('button', {name: nav}).first().click();
    await page.getByRole('heading', {name: heading, exact: true}).waitFor();
  }
  // Settings page still saves the budget
  await page.getByRole('button', {name: 'Settings', exact: true}).first().click();
  const saved = page.waitForResponse(r => r.url().endsWith('/settings/budget') && r.request().method() === 'PUT');
  await page.getByRole('button', {name: 'Save budget', exact: true}).click();
  assert.equal((await saved).status(), 200);
  // The technical-details switch lives in Display settings, not on the home page
  await page.getByRole('button', {name: 'Bugs'}).first().click();
  assert.equal(await page.getByRole('switch', {name: /Technical details/}).count(), 0);
  await page.getByRole('button', {name: 'Display settings'}).click();
  await page.getByRole('switch', {name: /Technical details/}).waitFor();
  await page.getByRole('button', {name: 'Done'}).click();
  // Phone viewport: bottom tab bar visible, nothing wider than the screen
  await page.setViewportSize({width: 390, height: 844});
  await page.getByRole('navigation', {name: 'Quick navigation'}).waitFor();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `horizontal overflow ${overflow}px on a phone`);
  assert.equal(errors.length, 0, errors.join('\n'));
  fs.mkdirSync(path.join(state, 'reports'), {recursive: true});
  await page.screenshot({path: path.join(state, 'reports/dashboard.png'), fullPage: true});
  console.log('Dashboard sign-in, friendly navigation and phone layout passed without browser errors');
} finally {
  await browser.close();
}
