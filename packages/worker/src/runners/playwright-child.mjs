// Isolated browser-check child. Receives a non-secret spec path as argv[2]; runs with an allowlisted
// environment and a private HOME (runners/process-runner.ts). Writes outcome.json beside the evidence.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';

const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const dir = spec.dir;
const outcome = {failure: null, consoleLog: [], screenshot: false, trace: false};
const browser = await chromium.launch({headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
const context = await browser.newContext({recordVideo: {dir: path.join(dir, 'video'), size: {width: 960, height: 720}}});
const page = await context.newPage();
await context.tracing.start({screenshots: true, snapshots: true, sources: true});
page.on('console', m => outcome.consoleLog.push(`${m.type()}: ${m.text()}`));
page.on('pageerror', e => outcome.consoleLog.push('pageerror: ' + e.message));
page.on('requestfailed', r => outcome.consoleLog.push('requestfailed: ' + r.url() + ' ' + r.failure()?.errorText));
try {
  const response = await page.goto(spec.baseUrl, {waitUntil: 'domcontentloaded', timeout: 20000});
  if (response && response.status() >= 400) throw Error('Navigation returned HTTP ' + response.status());
  if (spec.browserTest) {
    const test = await import(pathToFileURL(spec.browserTest).href + '?t=' + Date.now());
    await test.check(page, spec.baseUrl);
  } else {
    await page.locator('body').waitFor({state: 'visible', timeout: 10000});
    if (outcome.consoleLog.some(line => line.startsWith('pageerror:'))) throw Error('Page raised an unhandled JavaScript error');
  }
} catch (e) {
  outcome.failure = String(e);
}
try {
  await page.screenshot({path: path.join(dir, 'screen.png'), fullPage: true});
  outcome.screenshot = true;
} catch (e) {
  outcome.screenshotError = String(e);
}
await context.tracing.stop({path: path.join(dir, 'trace.zip')}).catch(() => {});
outcome.trace = fs.existsSync(path.join(dir, 'trace.zip'));
await context.close();
await browser.close();
fs.writeFileSync(path.join(dir, 'outcome.json'), JSON.stringify(outcome));
