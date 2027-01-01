// Isolated run of the `web-compare` engine (process runner: allowlisted env, private HOME). Spec = argv[2]; the account
// arrives on stdin and is never written to disk. One browser at a time, to stay small.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium, firefox, webkit, type Browser, type BrowserContext, type Page} from 'playwright';
import {WEB_VIEWPORTS} from '../../../../contracts/src/device-profiles.ts';
import {pictureName, type OtherBrowser} from '../../../../contracts/src/web-compare.ts';
import {pathTemplate, RUN_HEADER, traceparent} from '../../shared/correlation.ts';
import {redactSecretValuesDeep, redactText} from '../../shared/redact.ts';
import {browserDifferences, ignoresLanguage, languageProblems, pictureChange, readPng, textsOf, writePng, type PageRead} from './compare-rules.ts';
import {contentCutOff} from './content-cut-off.ts';
import {egressArgs, otherBrowserEgress} from './egress.ts';
import {openPage} from './navigate.ts';
import type {CompareSpec} from './compare.ts';
import type {WebAssertion, WebOutcome} from './types.ts';

const spec: CompareSpec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
const secrets = JSON.parse(input || '{}');
const origin = new URL(spec.origin).origin, base = spec.basePath.replace(/\/$/, ''), allowed = new Set([origin, ...spec.allowed]);
const url = (route: string) => origin + base + route;
const deadline = Date.now() + spec.maxMinutes * 60_000;
const matrix: NonNullable<WebOutcome['matrix']> = {requestedViewports: 0, requestedProbes: 0, completedViewports: [], completedProbes: 0, truncated: false, skipped: []};
const outcome: WebOutcome & {browser?: string} = {assertions: [], coverage: [], files: [], notes: [], blockedThirdParty: [], matrix};
const add = (route: string, deviceProfile: string, defectClass: string, a: Omit<WebAssertion, 'probe'>) =>
  void outcome.assertions.push({probe: {surface: 'web', location: pathTemplate(route), deviceProfile, defectClass}, ...a});

async function launch(name: 'chromium' | OtherBrowser): Promise<Browser> {
  if (name === 'chromium') return chromium.launch({headless: true, args: egressArgs(origin, spec.allowed), executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  // These two have no resolver rules; see egress.ts.
  return {firefox, webkit}[name].launch({headless: true, ...otherBrowserEgress(name, origin, spec.allowed), executablePath: process.env[`PLAYWRIGHT_${name.toUpperCase()}_EXECUTABLE_PATH`] || undefined});
}

type Window = {context: BrowserContext; page: Page; errors: string[]; data: Set<string>};
async function open(browser: Browser, viewport: string, phone = true, clock?: string): Promise<Window> {
  const vp = WEB_VIEWPORTS.find(v => v.id === viewport)!;
  const context = await browser.newContext({viewport: {width: vp.w, height: vp.h}, ...(phone ? {isMobile: vp.mobile, hasTouch: vp.mobile} : {}), ignoreHTTPSErrors: spec.ignoreHTTPSErrors, serviceWorkers: 'block', reducedMotion: 'reduce'});
  await context.addInitScript({content: 'globalThis.__name = globalThis.__name || ((f) => f);'});
  await context.route('**/*', async route => {
    const target = new URL(route.request().url());
    if (target.origin === origin) return route.continue({headers: {...route.request().headers(), [RUN_HEADER.toLowerCase()]: spec.jobId, traceparent: traceparent(spec.jobId)}});
    if (['data:', 'blob:'].includes(target.protocol) || allowed.has(target.origin)) return route.continue();
    outcome.blockedThirdParty.push({origin: target.origin, path: pathTemplate(target.pathname), forbidden: false});
    return route.abort('blockedbyclient');
  });
  const page = await context.newPage(), errors: string[] = [], data = new Set<string>();
  page.on('pageerror', e => errors.push(redactText(e.message).slice(0, 300)));
  page.on('dialog', d => void d.dismiss());
  page.on('response', r => { if (allowed.has(new URL(r.url()).origin) && /\bjson\b/i.test(r.headers()['content-type'] ?? '')) void r.json().then(v => textsOf(v, data), () => {}); });
  if (spec.login) await (await import(pathToFileURL(spec.login).href)).login(page, {url, credentials: secrets.credentials});
  if (clock) await page.clock.setFixedTime(new Date(clock));
  return {context, page, errors, data};
}

/** Opens a page and gives late content a moment. Answers why it could not be opened. */
async function visit(w: Window, route: string): Promise<string | undefined> {
  w.errors.length = 0;
  const failed = await openPage(w.page, url(route)).then(() => undefined, e => redactText(String((e as Error).message).split('\n')[0]).slice(0, 160));
  await w.page.waitForTimeout(spec.settleMs);
  return failed;
}
/** Visible lines of text, without code and what people type. */
const linesOf = (page: Page) => page.evaluate(() => (document.body?.innerText ?? '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean));

async function read(w: Window, route: string): Promise<PageRead> {
  const failed = await visit(w, route);
  const seen = await w.page.evaluate(() => {
    const visible = (e: Element) => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    // A label around a list holds the options too, and the browsers read those differently.
    const labelOf = (e: HTMLSelectElement) => [...e.labels?.[0]?.childNodes ?? []].filter(n => !n.contains(e)).map(n => n.textContent).join(' ');
    const controls = [...document.querySelectorAll<HTMLElement>('a[href],button,input:not([type=hidden]),select,textarea,[role=button]')].filter(visible)
      .map(e => `${e.localName} ${(e.getAttribute('aria-label') || (e instanceof HTMLSelectElement ? labelOf(e) : e.innerText) || e.getAttribute('placeholder') || e.getAttribute('name') || '').replace(/\s+/g, ' ').trim()}`.slice(0, 120));
    // Chromium counts the options of a closed list as text of the page; the other browsers do not.
    const options = [...document.querySelectorAll('option')].map(o => (o.textContent ?? '').replace(/\s+/g, ' ').trim());
    return {text: document.body?.innerText ?? '', options, controls, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth};
  });
  const options = new Set(seen.options);
  return {...seen, lines: seen.text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(l => l && !options.has(l)), errors: [...w.errors], failed};
}
const shot = async (w: Window, name: string, options: {fullPage?: boolean} = {}) => {
  const file = path.join(spec.outDir, name);
  await w.page.screenshot({path: file, ...options, timeout: 15_000}).then(() => outcome.files.push(file), () => {});
};
/** Runs `each` for the pages of one window; what the time does not allow is recorded as not done. */
async function walk(profile: string, pages: string[], each: (route: string) => Promise<void>) {
  matrix.requestedViewports++;
  matrix.requestedProbes += pages.length;
  let done = 0;
  for (const route of pages) {
    if (Date.now() > deadline) break;
    await each(route);
    done++;
    outcome.coverage.push({surface: 'web', location: pathTemplate(route), deviceProfile: profile});
  }
  matrix.completedProbes += done;
  if (done === pages.length) matrix.completedViewports.push(profile);
  else matrix.skipped.push({viewport: profile, routes: pages.length - done});
}

async function visual() {
  const {visual: v} = spec, browser = await launch('chromium');
  outcome.browser = `chromium ${browser.version()}`;
  try {
    for (const viewport of spec.viewports) {
      const w = await open(browser, viewport, true, v!.clock);
      const vp = WEB_VIEWPORTS.find(x => x.id === viewport)!;
      const picture = async () => {
        await w.page.addStyleTag({content: `*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}${v!.mask.map(m => `${m}{visibility:hidden!important}`).join('')}`});
        // Pictures below the fold load when they come into view.
        await w.page.evaluate(async () => { for (let y = 0; y < Math.min(document.body.scrollHeight, 2400); y += 600) { scrollTo(0, y); await new Promise(r => setTimeout(r, 60)); } scrollTo(0, 0); await document.fonts.ready; });
        await w.page.waitForTimeout(400);
        const height = Math.min(2400, await w.page.evaluate(() => Math.max(document.documentElement.scrollHeight, innerHeight)));
        return w.page.screenshot({fullPage: true, clip: {x: 0, y: 0, width: vp.w, height}, animations: 'disabled', caret: 'hide', timeout: 20_000});
      };
      await walk(viewport, v!.pages, async route => {
        const name = pictureName(viewport, route), known = spec.approved?.pictures[name];
        const failed = await visit(w, route);
        if (failed) return add(route, viewport, 'visual-change', {status: 'blocked', title: `${route} did not open, so there is no picture to compare: ${failed}`});
        let now = await picture();
        const keep = (prefix: string, data: Buffer) => { const file = path.join(spec.outDir, prefix + name); fs.writeFileSync(file, data); outcome.files.push(file); };
        const no = (title: string) => (keep('shot-', now), add(route, viewport, 'visual-change', {status: 'blocked', title}));
        if (!known) return no(`${route} at ${viewport} has no approved picture yet`);
        if (spec.approved!.browser !== outcome.browser) return no(`The approved pictures were made by ${spec.approved!.browser}, this is ${outcome.browser}: look at the new ones and approve them`);
        const before = fs.readFileSync(path.join(spec.baselineDir!, name));
        if (crypto.createHash('sha256').update(before).digest('hex') !== known.sha256) return no(`The approved picture of ${route} at ${viewport} is not the one that was approved`);
        const approved = readPng(before);
        let change = pictureChange(approved, readPng(now));
        if (change) {
          // A page that was still moving is no change: open it again and compare once more.
          await visit(w, route);
          now = await picture();
          change = pictureChange(approved, readPng(now));
        }
        keep('shot-', now);
        if (!change) return add(route, viewport, 'visual-change', {status: 'passed'});
        keep('approved-', before);
        keep('difference-', writePng(change.picture));
        const b = change.box;
        add(route, viewport, 'visual-change', {status: 'failed', severity: 'P3', signature: `changed ${change.cell}`,
          title: `${route} at ${viewport} looks different from the approved picture: ${change.pixels} pixels in the area ${b.w}x${b.h} at ${b.x},${b.y}${change.size ? `; ${change.size}` : ''}`});
      });
      await w.context.close();
    }
  } finally {
    await browser.close();
  }
}

async function browsers() {
  // One desktop and one phone size. Firefox has no phone mode here, so it is compared at desktop size.
  const sizes = [spec.viewports.find(v => !WEB_VIEWPORTS.find(x => x.id === v)?.mobile), spec.viewports.find(v => WEB_VIEWPORTS.find(x => x.id === v)?.mobile)].filter((v): v is string => !!v);
  const reference = await launch('chromium');
  try {
    const known = new Map<string, PageRead>();
    for (const size of sizes) {
      const w = await open(reference, size);
      for (const route of spec.pages) if (Date.now() < deadline) known.set(size + route, await read(w, route));
      await w.context.close();
    }
    for (const name of spec.also) {
      const browser = await launch(name), without = spec.without.filter(x => x.browser === name).map(x => x.text);
      outcome.notes.push(`${name} ${browser.version()}`);
      try {
        for (const size of sizes) {
          if (name === 'firefox' && WEB_VIEWPORTS.find(v => v.id === size)!.mobile) continue;
          const w = await open(browser, size), profile = `${size}@${name}`;
          await walk(profile, spec.pages, async route => {
            const chrome = known.get(size + route);
            if (!chrome || chrome.failed) return add(route, profile, 'browser-difference', {status: 'blocked', title: `${route} did not open in Chromium, so there is nothing to compare: ${chrome?.failed ?? 'no time left'}`});
            let found = browserDifferences(chrome, await read(w, route), without);
            if (found.length) {
              // Content can change between two visits. Only what differs from a fresh look in Chromium, again, counts.
              const c = await open(reference, size), again = browserDifferences(await read(c, route), await read(w, route), without).map(d => d.signature);
              await c.context.close();
              found = found.filter(d => again.includes(d.signature));
            }
            if (!found.length) return add(route, profile, 'browser-difference', {status: 'passed'});
            await shot(w, `shot-${profile.replace('@', '-')}-${pictureName('', route).slice(1)}`);
            for (const d of found.slice(0, 5)) add(route, profile, 'browser-difference', {status: 'failed', severity: d.severity, signature: d.signature, title: `${route} in ${name} at ${size}: ${d.title}`});
          });
          await w.context.close();
        }
      } finally {
        await browser.close();
      }
    }
  } finally {
    await reference.close();
  }
}

async function languages() {
  const browser = await launch('chromium');
  try {
    for (const language of spec.languages!) for (const viewport of spec.viewports) {
      const w = await open(browser, viewport), profile = `${viewport}@${language.code}`, seen = new Set<string>();
      // After the sign-in: its script knows the page in the language it was written for.
      if (language.storage) await w.context.addInitScript(s => { for (const [k, v] of Object.entries(s)) try { localStorage.setItem(k, v); } catch { /* No storage on this page. */ } }, language.storage);
      await walk(profile, language.pages ?? spec.pages, async route => {
        const classes = ['untranslated-text', 'unfilled-placeholder', 'garbled-text', 'wrong-page-language', 'translation-cut-off'];
        const failed = await visit(w, route);
        if (failed) return classes.forEach(c => add(route, profile, c, {status: 'blocked', title: `${route} did not open: ${failed}`}));
        const lang = await w.page.evaluate(() => document.documentElement.lang.trim());
        const lines = await linesOf(w.page), other = lang.toLowerCase().split('-')[0] !== language.code.split('-')[0], ignored = other && ignoresLanguage(lines, language.code);
        // Some servers write the data of a page into the page itself instead of sending it as an answer of its own.
        for (const text of await w.page.locator('script[type="application/json"]').allTextContents().catch(() => [])) try { textsOf(JSON.parse(text), w.data); } catch { /* not data */ }
        const found: {defectClass: string; signature: string; title: string}[] = languageProblems(lines, {code: language.code, keep: language.keep, data: w.data})
          // One cause, one finding: every text of such a page is in the other language.
          .filter(p => !ignored || p.defectClass !== 'untranslated-text' || !p.signature.includes(' '));
        if (other) found.push({defectClass: 'wrong-page-language', signature: `lang=${lang || 'none'}`, title: ignored ? `takes no notice of the chosen language: it is marked "${lang || 'none'}" and shows nothing in ${language.code}` : `says its language is "${lang || 'none'}", so a screen reader speaks it wrongly`});
        if (found.length) {
          // A translation can still be loading. What is gone a moment later was no finding.
          await w.page.waitForTimeout(3000);
          const later = languageProblems(await linesOf(w.page), {code: language.code, keep: language.keep, data: w.data}).map(p => p.defectClass + p.signature);
          found.splice(0, found.length, ...found.filter(f => f.defectClass === 'wrong-page-language' || later.includes(f.defectClass + f.signature)));
        }
        const cut = await contentCutOff(w.page).catch(() => []);
        if (cut.length) found.push({defectClass: 'translation-cut-off', signature: 'content beyond a hidden edge', title: `cuts off ${cut.length} text(s) or control(s) at the side, first: "${cut[0].text}"`});
        for (const c of classes) {
          const own = found.filter(f => f.defectClass === c), fresh = own.filter(f => !seen.has(f.signature));
          if (!own.length) add(route, profile, c, {status: 'passed'});
          // The frame around the pages is the same everywhere; each text is reported where it was seen first.
          for (const f of fresh.slice(0, 12)) (seen.add(f.signature), add(route, profile, c, {status: 'failed', severity: 'P3', signature: f.signature, title: `${route} in ${language.code} ${f.title}`}));
        }
        await shot(w, `shot-${profile.replace('@', '-')}-${pictureName('', route).slice(1)}`);
      });
      await w.context.close();
    }
  } finally {
    await browser.close();
  }
}

try {
  await {'visual-regression': visual, 'cross-browser': browsers, localization: languages}[spec.suite]();
} catch (e) {
  outcome.notes.push('runner error: ' + redactText(String(e)).slice(0, 500));
  outcome.fatal = true;
} finally {
  matrix.truncated = matrix.completedProbes < matrix.requestedProbes;
  fs.writeFileSync(path.join(spec.outDir, 'outcome.json'), JSON.stringify(redactSecretValuesDeep(outcome)));
}
process.exit(0);
