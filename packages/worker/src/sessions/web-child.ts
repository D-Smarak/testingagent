// M9 warm web session child (isolated like engines/web/matrix-child.ts: process runner, allowlisted env, private HOME).
// Line 1 on stdin is the non-secret spec; then JSON-lines requests {id, method, params} → {id, result | error}.
// Same-origin navigation only, `X-TestingAgent-Run` on same-origin requests, third-party egress blocked unless allowlisted.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {chromium, type Page} from 'playwright';
import {pathTemplate, RUN_HEADER, traceparent} from '../shared/correlation.ts';
import {redactText} from '../shared/redact.ts';
import {egressArgs, httpOrigin, isSelfBlockedMessage, onRedirect} from '../engines/web/egress.ts';

type Spec = {origin: string; basePath: string; jobId: string; ignoreHTTPSErrors: boolean; allowedThirdParty: string[]; firstPartyOrigins?: string[]; outDir: string; startRoute: string;
  viewport: {width: number; height: number}};
const rl = readline.createInterface({input: process.stdin});
const lines = rl[Symbol.asyncIterator]();
const spec: Spec = JSON.parse((await lines.next()).value ?? '{}');
const origin = new URL(spec.origin).origin;
const base = spec.basePath.replace(/\/$/, '');
const toUrl = (route: string) => {
  const u = /^https?:\/\//i.test(route) ? new URL(route) : new URL(origin + base + (route.startsWith('/') ? route : '/' + route));
  if (u.origin !== origin) throw Error('Session navigation must stay on the target origin');
  return u.toString();
};
const routeOf = (u: string) => {
  try {
    const p = new URL(u).pathname;
    return pathTemplate(p.startsWith(base) ? p.slice(base.length) || '/' : p);
  } catch {
    return null;
  }
};

const browser = await chromium.launch({headless: true, args: egressArgs(origin, spec.allowedThirdParty), executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
const context = await browser.newContext({viewport: spec.viewport, ignoreHTTPSErrors: spec.ignoreHTTPSErrors, serviceWorkers: 'block'});
// tsx/esbuild (keepNames) wraps named functions in `__name(...)`; functions passed to page.evaluate run in the page,
// where that helper does not exist. A no-op shim keeps evaluate callbacks (DOM-quiet settle, candidate extraction) working.
await context.addInitScript({content: 'globalThis.__name = globalThis.__name || ((f) => f);'});
const http: {method: string; path: string; status: number; ms?: number}[] = [];
const errors: string[] = [];
const blockedUrls = new Set<string>();
/** The app's own origins: its API may run on another port, and its responses belong to the step like the page's own. */
const firstParty = new Set([origin, ...(spec.firstPartyOrigins ?? [])]);
const leaves = (u: string) => httpOrigin(u) !== origin && !spec.allowedThirdParty.includes(httpOrigin(u));
const started = new Map<any, number>();
await context.route('**/*', async route => {
  const req = route.request();
  const target = new URL(req.url());
  if (target.origin === origin) return route.continue({headers: {...req.headers(), [RUN_HEADER.toLowerCase()]: spec.jobId, traceparent: traceparent(spec.jobId)}});
  if (target.protocol === 'data:' || target.protocol === 'blob:' || spec.allowedThirdParty.includes(target.origin)) return route.continue();
  blockedUrls.add(req.url());
  return route.abort('blockedbyclient');
});
context.on('request', r => started.set(r, performance.now()));
context.on('response', r => {
  const u = new URL(r.url());
  // A redirect hop skips context.route; on loopback targets the resolver rules stop it.
  const location = r.status() >= 300 && r.status() < 400 ? r.headers().location : undefined;
  if (location && URL.canParse(location, r.url()) && leaves(new URL(location, r.url()).href)) blockedUrls.add(new URL(location, r.url()).href);
  if (!firstParty.has(u.origin) || ['image', 'font', 'stylesheet', 'media'].includes(r.request().resourceType())) return;
  const t = started.get(r.request());
  http.push({method: r.request().method(), path: pathTemplate(u.pathname), status: r.status(), ...(t ? {ms: Math.round(performance.now() - t)} : {})});
  if (http.length > 500) http.splice(0, http.length - 500);
});
const page: Page = await context.newPage();
page.on('console', m => m.type() === 'error' && !isSelfBlockedMessage(m.text(), m.location().url, blockedUrls) && errors.push('console: ' + redactText(m.text()).slice(0, 300)));
page.on('websocket', ws => leaves(ws.url()) && blockedUrls.add(ws.url()));
page.on('pageerror', e => errors.push('pageerror: ' + redactText(String(e?.message ?? e)).slice(0, 300)));
await onRedirect(page, next => leaves(next.href) && blockedUrls.add(next.href));
await page.goto(toUrl(spec.startRoute || '/'), {waitUntil: 'domcontentloaded', timeout: 30_000});

/** Interactive, visible elements with accessible name, role, rect and neighbourhood (no DOM mutation; handles kept in-page). */
async function candidates() {
  return page.evaluate(() => {
    const sel = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=option],[onclick],[contenteditable=true]';
    const implicit: Record<string, string> = {A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button'};
    const landmarks = new Set(['NAV', 'HEADER', 'FOOTER', 'MAIN', 'FORM', 'DIALOG', 'ASIDE', 'TABLE', 'UL', 'SECTION']);
    const out: any[] = [];
    const all = Array.from(document.querySelectorAll(sel)) as HTMLElement[];
    // Nested interactive duplicates (`<a><button>Checkout</button></a>`) are one control: keep the innermost element.
    const same = (a: HTMLElement, b: HTMLElement) => (a.innerText || '').trim() === (b.innerText || '').trim();
    const els = all.filter(el => !all.some(other => other !== el && el.contains(other) && same(el, other)));
    (window as any).__taCandidates = [];
    for (const el of els) {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (r.width < 1 || r.height < 1 || style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
      const input = el as HTMLInputElement;
      const type = (input.type || '').toLowerCase();
      const role = el.getAttribute('role') || (el.tagName === 'INPUT' ? (['checkbox', 'radio'].includes(type) ? type : ['submit', 'button'].includes(type) ? 'button' : 'textbox') : implicit[el.tagName] || el.tagName.toLowerCase());
      const labelled = el.getAttribute('aria-labelledby');
      const label = el.getAttribute('aria-label') || (labelled ? document.getElementById(labelled)?.textContent : '') ||
        (input.labels && input.labels[0]?.textContent) || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '';
      const ancestors: string[] = [];
      let heading = '';
      for (let p = el.parentElement, depth = 0; p && depth < 12; p = p.parentElement, depth++) {
        if (landmarks.has(p.tagName) || p.getAttribute('role')) ancestors.push((p.getAttribute('role') || p.tagName).toLowerCase());
        if (!heading) heading = (p.querySelector('h1,h2,h3,legend,[role=heading]')?.textContent || '').trim().slice(0, 60);
      }
      const editable = el.tagName === 'TEXTAREA' || el.isContentEditable || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'submit', 'button', 'file'].includes(type));
      (window as any).__taCandidates.push(el);
      out.push({
        index: out.length,
        // Visible text only: typed field values are never reported (they may be credentials or personal data).
        text: (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? '' : (el.innerText || '').trim()).replace(/\s+/g, ' ').slice(0, 100),
        role, label: String(label).replace(/\s+/g, ' ').trim().slice(0, 100),
        identifier: (el.id || el.getAttribute('name') || el.getAttribute('data-testid') || '').slice(0, 80),
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        enabled: !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true',
        editable, ancestorRoles: ancestors.slice(0, 4), neighborText: heading, obscured: type === 'password',
      });
      if (out.length >= 250) break;
    }
    return {candidates: out, viewport: {width: innerWidth, height: innerHeight}};
  });
}

/** Smart settle: network quiet (no new same-origin response for `quietMs`) and DOM quiet (MutationObserver) or timeout. */
async function settle(timeoutMs: number, quietMs = 300) {
  const t0 = performance.now();
  const domQuiet = page.evaluate(([q, limit]) => new Promise<boolean>(resolve => {
    let timer = setTimeout(() => done(true), q);
    const stop = setTimeout(() => done(false), limit);
    const obs = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => done(true), q);
    });
    function done(v: boolean) {
      obs.disconnect();
      clearTimeout(timer);
      clearTimeout(stop);
      resolve(v);
    }
    obs.observe(document.documentElement, {subtree: true, childList: true, attributes: true, characterData: true});
  }), [quietMs, timeoutMs] as const).catch(() => false);
  const net = page.waitForLoadState('networkidle', {timeout: timeoutMs}).then(() => true, () => false);
  const [dom, network] = await Promise.all([domQuiet, net]);
  return {settled: dom && network, dom, network, waitedMs: Math.round(performance.now() - t0)};
}

async function handleFor(params: any) {
  if (typeof params.index === 'number') {
    const h = await page.evaluateHandle(i => (window as any).__taCandidates?.[i] ?? null, params.index);
    const el = h.asElement();
    if (!el) throw Error('Candidate index is stale; take a new snapshot');
    return el;
  }
  if (typeof params.selector === 'string') {
    const el = await page.$(params.selector);
    if (!el) throw Error('Selector matched nothing');
    return el;
  }
  return undefined;
}

const methods: Record<string, (p: any) => Promise<any>> = {
  async snapshot(p) {
    const c = await candidates();
    let screenshotFile: string | undefined;
    if (p?.screenshot) {
      screenshotFile = path.join(spec.outDir, `session-${Date.now()}.png`);
      await page.screenshot({path: screenshotFile});
    }
    return {url: page.url(), route: routeOf(page.url()), title: redactText(await page.title()).slice(0, 200), ...c, screenshotFile};
  },
  async act(p) {
    const httpMark = http.length, errMark = errors.length;
    const routeBefore = routeOf(page.url());
    const t0 = performance.now();
    switch (p.action) {
      case 'goto': await page.goto(toUrl(p.route), {waitUntil: 'domcontentloaded', timeout: 30_000}); break;
      case 'tap': {
        const el = await handleFor(p);
        if (el) await el.click({timeout: 10_000});
        else if (Array.isArray(p.point)) await page.mouse.click(p.point[0], p.point[1]);
        else throw Error('tap needs index, selector or point');
        break;
      }
      case 'type': {
        const el = await handleFor(p);
        if (el) await el.fill(p.text, {timeout: 10_000});
        else await page.keyboard.type(p.text);
        break;
      }
      case 'press': await page.keyboard.press(p.key === 'Back' ? 'Alt+ArrowLeft' : p.key); break;
      case 'scroll': await page.mouse.wheel(0, p.direction === 'down' ? 600 : -600); break;
      case 'wait': await page.waitForTimeout(Math.min(10_000, p.ms)); break;
      case 'visible': {
        const el = await handleFor(p);
        return {visible: !!el && (await el.isVisible()), routeBefore, routeAfter: routeOf(page.url()), http: [], errors: [], latencyMs: Math.round(performance.now() - t0)};
      }
      default: throw Error('Unknown action');
    }
    return {routeBefore, routeAfter: routeOf(page.url()), http: http.slice(httpMark), errors: errors.slice(errMark), latencyMs: Math.round(performance.now() - t0), httpMark, errMark};
  },
  /** Requests/errors since an act() mark: responses to fetches started by a click arrive after the click returns. */
  async since(p) {
    return {http: http.slice(Number(p?.httpMark) || 0), errors: errors.slice(Number(p?.errMark) || 0)};
  },
  async texts() {
    // Visible page text (for UI↔API persistence oracles); typed field values are not part of innerText.
    const text = await page.evaluate(() => document.body?.innerText ?? '');
    return {texts: redactText(text).split('\n').map(s => s.trim()).filter(Boolean).slice(0, 400)};
  },
  async settle(p) {
    return settle(Math.min(10_000, Number(p?.timeoutMs) || 5000));
  },
};

for (;;) {
  const next = await lines.next();
  if (next.done) break;
  let req: any;
  try {
    req = JSON.parse(next.value);
  } catch {
    continue;
  }
  try {
    const fn = methods[req.method];
    if (!fn) throw Error('Unknown method');
    process.stdout.write(JSON.stringify({id: req.id, result: await fn(req.params ?? {})}) + '\n');
  } catch (e: any) {
    process.stdout.write(JSON.stringify({id: req.id, error: redactText(String(e?.message ?? e)).slice(0, 400)}) + '\n');
  }
}
await context.close().catch(() => undefined);
await browser.close().catch(() => undefined);
fs.writeFileSync(path.join(spec.outDir, 'session-closed.txt'), new Date().toISOString());
