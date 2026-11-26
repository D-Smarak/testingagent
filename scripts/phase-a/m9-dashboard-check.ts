// M9 Phase 9F dashboard check (Playwright): live SSE stream connected, every sidebar view renders without page or
// console errors, Cmd+K palette opens, the Benchmarks & Experiments view lists the ledger and its owner-review modal
// opens and cancels; desktop 1440×900 and mobile 390×844 screenshots under .state/reports/phase-a/M9/dashboard/.
//   npx tsx scripts/phase-a/m9-dashboard-check.ts [http://127.0.0.1:18401]
import fs from 'node:fs';
import path from 'node:path';
import {chromium} from 'playwright';
import {runtime, state} from '../../apps/coordinator/src/config.ts';

const out = path.join(state, 'reports/phase-a/M9/dashboard');
fs.mkdirSync(out, {recursive: true});
const VIEWS = ['New session', 'Sessions', 'Findings', 'Schedules', 'Knowledge', 'Overview', 'Replays', 'Board', 'Rules', 'Coverage', 'Insights',
  'Benchmarks & Experiments', 'Devices', 'Integrations', 'Run launcher', 'Incident details', 'Dossier', 'Matrix', 'Projects', 'Settings'];
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
// Nav items may carry count badges ("Incidents 12"): match the label prefix.
const navName = (v: string) => new RegExp('^\\s*' + v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s|$)');
const browser = await chromium.launch({headless: true});
const result: any = {time: new Date().toISOString(), viewports: {}};
try {
  for (const [label, viewport] of [['desktop', {width: 1440, height: 900}], ['mobile', {width: 390, height: 844}]] as const) {
    const page = await browser.newPage({viewport});
    const pageErrors: string[] = [], consoleErrors: string[] = [];
    page.on('pageerror', e => pageErrors.push(e.message));
    // Console errors count from sign-in on: before it, the app's own /overview probe answering 401 is how it detects "no session".
    let signedIn = false;
    page.on('console', m => signedIn && m.type() === 'error' && consoleErrors.push(m.text().slice(0, 200)));
    await page.goto(process.argv[2] || 'http://127.0.0.1:18401');
    await page.getByLabel('Local administrator token').fill(runtime.adminToken);
    await page.getByRole('button', {name: 'Sign in', exact: true}).click();
    signedIn = true;
    await page.locator('.live-pill.on').first().waitFor({timeout: 15_000});
    const checks: Record<string, string> = {sse: 'connected'};
    const openNav = async () => {
      if (label === 'mobile') {
        const menu = page.getByRole('button', {name: /menu|navigation/i}).first();
        if (await menu.isVisible().catch(() => false)) await menu.click();
      }
    };
    for (const view of VIEWS) {
      await openNav();
      const more = page.locator('.sidebar-toggle');
      if (await more.getAttribute('aria-expanded') === 'false' && !(await page.locator('.sidebar').getByRole('button', {name: navName(view)}).first().isVisible().catch(() => false))) await more.click();
      await page.locator('.sidebar').getByRole('button', {name: navName(view)}).first().click();
      await page.waitForTimeout(view === 'Dossier' || view === 'Matrix' ? 2500 : 700);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      checks[view] = overflow > 2 ? `horizontal-overflow ${overflow}px` : 'ok';
      await page.screenshot({path: path.join(out, `${label}-${slug(view)}.png`), fullPage: false});
    }
    // Experiments: ledger rows and the accessible owner-review modal (opened and cancelled; nothing is approved).
    await openNav();
    await page.locator('.sidebar').getByRole('button', {name: navName('Benchmarks & Experiments')}).first().click();
    await page.getByRole('heading', {name: /Benchmarks & Experiments/}).waitFor();
    const rows = await page.locator('table.data-table tbody tr').count();
    checks.experimentRows = String(rows);
    const approve = page.getByRole('button', {name: 'Approve'}).first();
    if (await approve.isVisible().catch(() => false)) {
      await approve.click();
      await page.getByRole('button', {name: 'Cancel'}).waitFor();
      await page.screenshot({path: path.join(out, `${label}-experiments-review-modal.png`)});
      await page.getByRole('button', {name: 'Cancel'}).click();
      checks.reviewModal = 'opened-and-cancelled';
    }
    // Cmd+K quick-jump palette.
    await page.keyboard.press('Control+k');
    await page.getByPlaceholder(/Search pages/).waitFor({timeout: 5000});
    checks.palette = 'opened';
    await page.keyboard.press('Escape');
    result.viewports[label] = {checks, pageErrors, consoleErrors};
    await page.close();
  }
  const all = Object.values(result.viewports) as any[];
  result.status = all.every(v => !v.pageErrors.length && !v.consoleErrors.length) ? (all.every(v => Object.values(v.checks).every(c => !String(c).startsWith('horizontal'))) ? 'pass' : 'pass-with-overflow') : 'fail';
  if (result.status === 'fail') process.exitCode = 1;
} catch (e) {
  result.status = 'fail';
  result.error = String((e as Error).message ?? e).slice(0, 500);
  process.exitCode = 1;
} finally {
  await browser.close();
  fs.writeFileSync(path.join(out, 'dashboard-check.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 1));
}
