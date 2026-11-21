// A5 dashboard check: every view renders without page errors at desktop and phone widths; screenshots for review.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {runtime, state} from '../../apps/coordinator/src/config.ts';

const out = path.join(state, 'reports/phase-a/A5/dashboard');
fs.mkdirSync(out, {recursive: true});
const views: [string, string][] = [['Runs', 'Runs'], ['Incidents', 'Incidents'], ['Dossier', 'Bug Dossier'], ['Matrix', 'Device matrix'], ['Coverage', 'Coverage'],
  ['Schedules', 'Schedules'], ['Devices', 'Devices and workers'], ['Projects', 'Projects'], ['Integrations', 'Integration readiness'], ['Settings', 'Settings']];
const browser = await chromium.launch({headless: true});
const result: any = {time: new Date().toISOString(), viewports: {}};
try {
  for (const [label, viewport] of [['desktop', {width: 1440, height: 1000}], ['phone', {width: 390, height: 844}]] as const) {
    const page = await browser.newPage({viewport});
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(process.argv[2] || 'http://127.0.0.1:18401');
    await page.getByLabel('Local administrator token').fill(runtime.adminToken);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    await page.getByRole('heading', {name: 'Runs', exact: true}).waitFor();
    const seen: string[] = [];
    for (const [tab, heading] of views) {
      await page.getByRole('button', {name: tab, exact: true}).click();
      await page.getByRole('heading', {name: heading, exact: true}).waitFor({timeout: 20000});
      await page.waitForTimeout(tab === 'Dossier' || tab === 'Matrix' ? 3000 : 500);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      seen.push(`${tab}:${overflow > 2 ? 'horizontal-overflow ' + overflow + 'px' : 'ok'}`);
      await page.screenshot({path: path.join(out, `${label}-${tab.toLowerCase()}.png`), fullPage: tab !== 'Dossier'});
    }
    result.viewports[label] = {views: seen, pageErrors: errors};
    assert.equal(errors.length, 0, errors.join('\n'));
    await page.close();
  }
  result.status = Object.values(result.viewports).every((v: any) => v.views.every((s: string) => s.endsWith(':ok'))) ? 'pass' : 'pass-with-overflow';
} catch (e) {
  result.status = 'fail';
  result.error = String((e as Error).message ?? e).slice(0, 500);
  process.exitCode = 1;
} finally {
  await browser.close();
  fs.writeFileSync(path.join(out, 'dashboard-check.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 1));
}
