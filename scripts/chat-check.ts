import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {runtime} from '../apps/coordinator/src/config.ts';

/**
 * The chat page against a running coordinator, worker and target, with the real model. Starts one real test run.
 * Usage: tsx scripts/chat-check.ts <project> <message> <test type to untick, by name> <question about the result> <folder for screenshots>
 */
const [project, message, untick, question, out] = process.argv.slice(2);
if (!out) throw Error('usage: chat-check.ts <project> <message> <test to untick> <question> <folder>');
fs.mkdirSync(out, {recursive: true});
const browser = await chromium.launch({headless: true});
try {
  const errors: string[] = [];
  const page = await browser.newPage({viewport: {width: 1280, height: 900}});
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://127.0.0.1:18401');
  await page.getByLabel('Local administrator token').fill(runtime.adminToken);
  await page.getByRole('button', {name: 'Sign in', exact: true}).click();
  await page.getByLabel('Active project').selectOption(project);
  await page.getByRole('button', {name: 'Chat', exact: true}).click();
  const fresh = page.getByRole('button', {name: 'New conversation'});
  if (await fresh.waitFor({timeout: 3000}).then(() => true, () => false)) await fresh.click();
  const log = page.getByRole('log', {name: 'Conversation'});
  const send = async (text: string) => {
    await page.getByLabel('Your message').fill(text);
    const answered = page.waitForResponse(r => r.url().endsWith('/api/v1/chat') && r.request().method() === 'POST', {timeout: 90_000});
    await page.getByRole('button', {name: 'Send'}).click();
    const r = await (await answered).json();
    assert.equal(r.message?.data.by, 'model', JSON.stringify(r).slice(0, 300));
    return r;
  };

  const asked = await send(message);
  const plan = page.getByRole('region', {name: 'Plan'}), start = plan.getByRole('button', {name: /^Start \d/});
  await start.waitFor();
  const before = await start.textContent();
  await plan.getByRole('checkbox', {name: new RegExp(untick)}).uncheck();
  await page.waitForFunction(old => [...document.querySelectorAll('button')].some(b => /^Start \d/.test(b.textContent ?? '') && b.textContent !== old && !b.disabled), before);
  await page.screenshot({path: path.join(out, 'plan.png'), fullPage: true});
  await start.click();
  const run = page.getByRole('region', {name: 'Test run'}).last();
  await run.getByText(/\d+ of \d+ done/).waitFor();
  const progress = await send('how far is it?');
  await run.getByText(/^(\d+) of \1 done$/).waitFor({timeout: 300_000});
  assert.equal(await run.getByText(untick).count(), 0, 'the unticked test did not run');
  const result = await send(question);
  await page.screenshot({path: path.join(out, 'result.png'), fullPage: true});

  await page.setViewportSize({width: 390, height: 844});
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `horizontal overflow ${overflow}px on a phone`);
  await page.screenshot({path: path.join(out, 'phone.png')});
  await page.setViewportSize({width: 1280, height: 900});
  assert.match(result.message.text, /: finished, /);
  // Every job the answer names must be a real one of this run, and its link must open it.
  const links = result.message.data.links.filter((l: any) => l.kind === 'run');
  assert.ok(links.length, 'the answer names no job');
  const items = await page.evaluate(id => fetch('/api/v1/test-runs/' + id).then(r => r.json()), result.message.data.runId);
  for (const l of links) assert.ok(items.items.some((i: any) => i.jobId === l.id), `job ${l.id} is not in the run`);
  await log.locator(`a[href="#run/${links[0].id}"]`).last().click();
  await page.waitForFunction(id => location.hash === '#run/' + id, links[0].id);
  await page.getByRole('main').getByRole('heading').first().waitFor();
  assert.equal(errors.length, 0, errors.join('\n'));
  fs.writeFileSync(path.join(out, 'conversation.json'), JSON.stringify({plan: asked, progress, result, run: items}, null, 2) + '\n');
  console.log([asked, progress, result].map(r => r.message.text).join('\n----\n'));
  console.log(`\nRun ${items.id}: ${items.result}. Chat page passed without browser errors`);
} finally {
  await browser.close();
}
