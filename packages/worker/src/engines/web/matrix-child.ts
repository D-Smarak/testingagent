// Isolated web run (process runner: allowlisted env, private HOME). Spec = argv[2] (non-secret);
// credentials and the job model token arrive on stdin and are never written to disk by this process.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {chromium, type BrowserContext, type Page} from 'playwright';
import {WEB_VIEWPORTS} from '../../../../contracts/src/device-profiles.ts';
import {redactBody, redactHar, redactSecretValuesDeep, redactText, registerSecretValues} from '../../shared/redact.ts';
import {pathTemplate, RUN_HEADER, traceparent} from '../../shared/correlation.ts';
import {explore} from './explorer.ts';
import {openPage} from './navigate.ts';
import {detailLinks} from './detail-links.ts';
import {contentCutOff} from './content-cut-off.ts';
import {pageOracleFindings} from './page-oracles.ts';
import {pageStructure, siteTitle} from './page-structure.ts';
import {checkLinks, descriptionMissing, internalLinks} from './page-content.ts';
import {DEFAULT_QUALITY, POOR, brokenImages, cookieFindings, headerFindings, installVitals, readVitals, runAxe} from './quality.ts';
import {availableMemoryBytes} from '../../platform/memory.ts';
import {matchHostRule} from '../../../../contracts/src/environment.ts';
import {egressArgs, httpOrigin, isSelfBlockedMessage, onRedirect} from './egress.ts';
import type {WebSpec, WebOutcome, WebAssertion} from './types.ts';

const spec: WebSpec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const secrets = JSON.parse((await new Promise<string>(r => {
  let s = '';
  process.stdin.on('data', d => (s += d)).on('end', () => r(s));
})) || '{}');
if (Array.isArray(secrets.sessionSecrets)) registerSecretValues('child', secrets.sessionSecrets);
const outcome: WebOutcome = {assertions: [], coverage: [], files: [], notes: [], blockedThirdParty: []};
const deadline = Date.now() + spec.maxMinutes * 60_000;
const origin = new URL(spec.origin).origin;
const url = (route: string) => origin + spec.basePath.replace(/\/$/, '') + route;
const routeOf = (u: string) => {
  const p = new URL(u).pathname;
  const base = spec.basePath.replace(/\/$/, '');
  return pathTemplate(p.startsWith(base) ? p.slice(base.length) || '/' : p);
};
const slug = (s: string) => s.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'root';
const add = (a: WebAssertion) => outcome.assertions.push(a);
const quality = {...DEFAULT_QUALITY, ...(spec.quality ?? {})};
const https = new URL(spec.origin).protocol === 'https:';
outcome.metrics = [];
/** Environment-declared hosts a build must never call (the host itself or any subdomain). */
const isForbidden = (u: string | URL) => matchHostRule(u, spec.forbiddenExternalHosts) !== undefined;
const firstParty = new Set([origin, ...(spec.firstPartyOrigins ?? [])]);
/** Exact URLs refused by this run, to tell the browser's messages about them from the product's own errors. */
const blockedUrls = new Set<string>();
/** Redirect hops skip context.route; the resolver rules (egress.ts) stop them on loopback targets, this records them. */
const noteHop = (next: URL) => {
  if (next.origin === origin || spec.allowedThirdParty.includes(next.origin) || blockedUrls.has(next.href)) return;
  noteBlocked(next);
  blockedUrls.add(next.href);
};
const noteBlocked = (u: URL) => outcome.blockedThirdParty.push({origin: u.origin, path: pathTemplate(u.pathname), forbidden: isForbidden(u)});

const browser = await chromium.launch({headless: true, args: egressArgs(origin, spec.allowedThirdParty), executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});

/** Context with correlation headers on same-origin requests only, third-party egress blocked unless allowlisted. */
async function newContext(viewportId: string, storageState?: string): Promise<{context: BrowserContext; harPath: string; events: any}> {
  const vp = WEB_VIEWPORTS.find(v => v.id === viewportId)!;
  const harPath = path.join(spec.outDir, `raw-${viewportId}.har`);
  const context = await browser.newContext({
    viewport: {width: vp.w, height: vp.h}, isMobile: vp.mobile, hasTouch: vp.mobile, deviceScaleFactor: vp.mobile ? 2 : 1,
    ignoreHTTPSErrors: spec.ignoreHTTPSErrors, serviceWorkers: 'block', recordHar: {path: harPath, content: 'omit', mode: 'minimal'},
    ...(storageState && fs.existsSync(storageState) ? {storageState} : {}),
  });
  if (quality.vitals) await installVitals(context);
  const events = {responses: [] as any[], console: [] as {text: string; url: string}[], pageErrors: [] as string[], failed: [] as string[], requests: 0};
  await context.route('**/*', async route => {
    const req = route.request();
    const target = new URL(req.url());
    if (target.origin === origin) return route.continue({headers: {...req.headers(), [RUN_HEADER.toLowerCase()]: spec.jobId, traceparent: traceparent(spec.jobId)}});
    if (target.protocol === 'data:' || target.protocol === 'blob:' || (spec.allowedThirdParty.includes(target.origin) && !isForbidden(target))) return route.continue();
    noteBlocked(target);
    blockedUrls.add(req.url());
    return route.abort('blockedbyclient');
  });
  context.on('request', () => events.requests++);
  context.on('response', async r => {
    // Also covers popups and other-site frames, which onRedirect does not watch.
    const location = r.status() >= 300 && r.status() < 400 ? r.headers().location : undefined;
    if (location && URL.canParse(location, r.url())) noteHop(new URL(location, r.url()));
    if (r.status() < 400 || !firstParty.has(new URL(r.url()).origin)) return;
    const req = r.request();
    let body = '';
    if (['xhr', 'fetch'].includes(req.resourceType())) body = await r.text().then(t => redactBody(t, 600)).catch(() => '');
    events.responses.push({method: req.method(), template: pathTemplate(new URL(r.url()).pathname), status: r.status(), body});
  });
  return {context, harPath, events};
}

async function attach(page: Page, events: any) {
  page.on('console', m => m.type() === 'error' && events.console.push({text: m.text(), url: m.location().url}));
  page.on('pageerror', e => events.pageErrors.push(redactText(e.message).slice(0, 400)));
  page.on('websocket', ws => {
    const o = httpOrigin(ws.url());
    if (o !== origin && !spec.allowedThirdParty.includes(o)) {
      noteBlocked(new URL(ws.url().replace(/^ws/i, 'http')));
      blockedUrls.add(ws.url());
    }
  });
  page.on('dialog', d => void d.dismiss());
  await onRedirect(page, noteHop);
}

/** Run the reviewed login scenario in this page and record the outcome as a finding or a pass. */
async function signIn(page: Page, viewportId: string, save?: () => Promise<void>) {
  const probe = {surface: 'web' as const, location: '/login', deviceProfile: viewportId, defectClass: 'login-failed'};
  try {
    const scenario = await import(pathToFileURL(spec.login!.scenario).href);
    await scenario.login(page, {url, credentials: secrets.credentials});
    await save?.();
    add({probe, status: 'passed'});
    return true;
  } catch (e) {
    add({probe, status: 'failed', severity: 'P1', signature: redactText(String(e)).slice(0, 300), title: `Sign-in failed for the ${spec.login!.role ?? 'configured'} account`});
    return false;
  }
}

/** Log in once per run through the reviewed scenario; persist storage state for reuse within its TTL. */
async function ensureLogin(viewportId: string) {
  if (!spec.login || spec.login.perContext || !secrets.credentials) return undefined;
  const fresh = spec.storageStatePath && fs.existsSync(spec.storageStatePath) && Date.now() - fs.statSync(spec.storageStatePath).mtimeMs < spec.storageTtlMinutes * 60_000;
  if (fresh) return spec.storageStatePath;
  const {context, events} = await newContext(viewportId);
  const page = await context.newPage();
  await attach(page, events);
  try {
    const ok = await signIn(page, viewportId, async () => {
      fs.mkdirSync(path.dirname(spec.storageStatePath!), {recursive: true, mode: 0o700});
      const file = spec.storageStatePath!;
      const temporary = file + '.' + crypto.randomUUID() + '.tmp';
      try {
        const storage = await context.storageState();
        fs.writeFileSync(temporary, JSON.stringify(storage), {mode: 0o600, flag: 'wx'});
        fs.renameSync(temporary, file);
      } finally {
        fs.rmSync(temporary, {force: true});
      }
    });
    return ok ? spec.storageStatePath : undefined;
  } finally {
    await context.close();
    fs.rmSync(path.join(spec.outDir, `raw-${viewportId}.har`), {force: true});
  }
}

const oracleSeen = new Set<string>();
/** Links inside the app and the page each was seen on first, for `quality.content`. */
const links = new Map<string, string>();
let generalTitle: Promise<string | undefined> | undefined;
/** Probe one route at one viewport; every probe reports passed or failed so resolution stays precise. */
async function probeRoute(page: Page, events: any, route: string, viewportId: string) {
  events.responses.length = 0; events.console.length = 0; events.pageErrors.length = 0;
  const location = pathTemplate(route);
  const probe = (defectClass: string) => ({surface: 'web' as const, location, deviceProfile: viewportId, defectClass});
  let navError = '';
  let docHeaders: Record<string, string> | undefined;
  let docStatus: number | undefined;
  try {
    const response = await openPage(page, url(route));
    docStatus = response?.status();
    docHeaders = await response?.allHeaders().catch(() => undefined);
  } catch (e) {
    navError = String(e);
  }
  await page.waitForTimeout(spec.settleMs);
  if (spec.missingRoutes?.includes(route)) {
    // Opened to see the error page: the answer "not found" is right here, and so is the browser's message about it.
    const gone = (status: number) => status === 404 || status === 410;
    events.responses = events.responses.filter((r: any) => !gone(r.status));
    events.console = events.console.filter((m: any) => !/^Failed to load resource: .*status of (?:404|410)\b/.test(m.text));
  }
  const landed = routeOf(page.url());
  if (spec.login && landed.endsWith('/login')) {
    add({probe: probe('auth-redirect'), status: 'failed', severity: 'P2', signature: 'redirected to login', title: `Authenticated route ${location} redirected to login`});
    // Evidence of where the user actually landed (the dossier embeds it next to the finding).
    const landedShot = path.join(spec.outDir, `shot-${viewportId}-${slug(location)}.png`);
    await page.screenshot({path: landedShot}).then(() => outcome.files.push(landedShot)).catch(() => {});
    return;
  }
  add({probe: probe('auth-redirect'), status: 'passed'});
  add(navError ? {probe: probe('navigation-failed'), status: 'failed', severity: 'P2', signature: redactText(navError).slice(0, 200)} : {probe: probe('navigation-failed'), status: 'passed'});
  const byClass = (cls: string, items: {signature: string; severity: 'P0' | 'P1' | 'P2' | 'P3'; title: string}[]) => {
    if (!items.length) return add({probe: probe(cls), status: 'passed'});
    const seen = new Set<string>();
    for (const i of items) if (!seen.has(i.signature) && seen.size < 8) (seen.add(i.signature), add({probe: probe(cls), status: 'failed', ...i}));
  };
  byClass('http-5xx', events.responses.filter((r: any) => r.status >= 500).map((r: any) => ({signature: `${r.method} ${r.template} ${r.status}`, severity: 'P1' as const, title: `${r.method} ${r.template} returned ${r.status} on ${location}`})));
  byClass('http-4xx', events.responses.filter((r: any) => r.status < 500).map((r: any) => ({signature: `${r.method} ${r.template} ${r.status}`, severity: 'P2' as const, title: `${r.method} ${r.template} returned ${r.status} on ${location}`})));
  byClass('page-error', events.pageErrors.map((m: string) => ({signature: m, severity: 'P1' as const, title: `Uncaught exception on ${location}`})));
  const consoleErrors = (events.console as {text: string; url: string}[]).filter(m => !isSelfBlockedMessage(m.text, m.url, blockedUrls)).map(m => redactText(m.text).slice(0, 400));
  byClass('console-error', consoleErrors.map(m => ({signature: m, severity: 'P3' as const, title: `Console error on ${location}`})));
  const layout = await page.evaluate(() => {
    const doc = document.documentElement;
    const busy = [...document.querySelectorAll('[role=progressbar],.MuiCircularProgress-root,.MuiSkeleton-root')].filter(e => (e as HTMLElement).offsetParent !== null).length;
    // Only a visible dialog that is partly on screen counts; off-canvas drawers parked outside the viewport are hidden, not clipped.
    const dialogs = [...document.querySelectorAll('[role=dialog]')].filter(e => {
      const st = getComputedStyle(e);
      if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0 || e.closest('[aria-hidden=true]')) return false;
      const r = e.getBoundingClientRect();
      const intersects = r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
      return intersects && (r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || r.left < -1 || r.top < -1);
    });
    const text = document.body?.innerText ?? '';
    // clientWidth, not innerWidth: a phone browser zooms out until a too wide page fits, and innerWidth grows with it.
    return {overflow: doc.scrollWidth - doc.clientWidth, busy, clippedDialogs: dialogs.length, boundary: /something went wrong|unexpected application error|cannot read propert/i.test(text)};
  });
  byClass('horizontal-overflow', layout.overflow > 2 ? [{signature: 'document wider than viewport', severity: 'P2', title: `${location} overflows horizontally by ${layout.overflow}px at ${viewportId}`}] : []);
  try {
    const lost = await contentCutOff(page);
    byClass('content-cut-off', lost.length ? [{signature: 'content beyond a hidden edge', severity: 'P2', title: `${lost.length} text(s) or control(s) are cut off at the side on ${location} at ${viewportId} and cannot be scrolled to, first: "${lost[0].text}" by ${lost[0].by}px`}] : []);
  } catch (e) {
    outcome.notes.push(`cut-off check failed on ${location}: ` + redactText(String(e)).slice(0, 120));
  }
  byClass('clipped-dialog', layout.clippedDialogs ? [{signature: 'dialog outside viewport', severity: 'P2', title: `Dialog clipped on ${location} at ${viewportId}`}] : []);
  const oracleItems = await pageOracleFindings(page, location, viewportId, oracleSeen);
  for (const cls of ['technical-error-shown', 'overlay-covers-heading'])
    byClass(cls, oracleItems.filter(f => f.defectClass === cls).map(f => ({signature: f.signature, severity: 'P2' as const, title: f.title})));
  byClass('error-boundary', layout.boundary ? [{signature: 'error text visible', severity: 'P1', title: `Error screen shown on ${location}`}] : []);
  let spinning = layout.busy > 0;
  if (spinning) {
    await page.waitForTimeout(10000);
    spinning = await page.evaluate(() => [...document.querySelectorAll('[role=progressbar],.MuiCircularProgress-root')].some(e => (e as HTMLElement).offsetParent !== null));
  }
  byClass('infinite-spinner', spinning ? [{signature: 'loading indicator still visible after 10s', severity: 'P2', title: `${location} keeps loading at ${viewportId}`}] : []);
  if (!navError && !spinning) {
    const startUrl = url('/');
    generalTitle ??= siteTitle(page, startUrl, {[RUN_HEADER.toLowerCase()]: spec.jobId, traceparent: traceparent(spec.jobId)}).then(t => {
      if (t === undefined) outcome.notes.push('the start page gave no title, so general page titles were not looked for');
      return t;
    });
    try {
      for (const r of await pageStructure(page, {location, viewport: viewportId, status: docStatus, startUrl, generalTitle: await generalTitle, signedOut: !spec.login}))
        byClass(r.defectClass, r.failure ? [{...r.failure, severity: 'P3'}] : []);
    } catch (e) {
      outcome.notes.push(`heading, title and dead-end checks failed on ${location}: ` + redactText(String(e)).slice(0, 120));
    }
  }
  // B3 in-page quality checks (same session, no extra browser).
  const sample: NonNullable<WebOutcome['metrics']>[number] | undefined = quality.vitals ? {location, viewport: viewportId, ...(await readVitals(page).catch(() => ({lcpMs: 0, cls: 0, longTasks: 0, totalBlockingMs: 0, ttfbMs: null, domContentLoadedMs: null, loadMs: null})))} : undefined;
  if (sample) {
    outcome.metrics!.push(sample);
    byClass('cwv-lcp-poor', sample.lcpMs > POOR.lcpMs ? [{signature: 'lcp > 4 s', severity: 'P3', title: `Largest Contentful Paint ${sample.lcpMs} ms on ${location} at ${viewportId}`}] : []);
    byClass('cwv-cls-poor', sample.cls > POOR.cls ? [{signature: 'cls > 0.25', severity: 'P3', title: `Cumulative Layout Shift ${sample.cls} on ${location} at ${viewportId}`}] : []);
    byClass('long-tasks', sample.totalBlockingMs > POOR.totalBlockingMs ? [{signature: 'blocking > 600 ms', severity: 'P3', title: `${sample.longTasks} long tasks block the main thread for ${sample.totalBlockingMs} ms on ${location}`}] : []);
  }
  byClass('broken-image', (await brokenImages(page).catch(() => [])).map(src => ({signature: pathTemplate(src), severity: 'P3' as const, title: `Image ${pathTemplate(src)} does not render on ${location}`})));
  if (quality.content && !navError) {
    // Search engines see pages signed out; an address that leads to nothing needs no description.
    if (!spec.login && (docStatus ?? 200) < 400 && !spec.missingRoutes?.includes(route)) byClass('missing-description', await descriptionMissing(page) ? [{signature: 'no description', severity: 'P3', title: `${location} has no description for search engines`}] : []);
    // A link of a page to itself ("skip to the content") says nothing about other pages.
    for (const l of await internalLinks(page, {origin, basePath: spec.basePath})) if (l !== route.split(/[?#]/)[0] && !links.has(l)) links.set(l, location);
  }
  const firstMatrixViewport = viewportId === (spec.mode === 'explore' ? spec.viewports[1] : spec.viewports[0]);
  if (quality.axe === 'all' || (quality.axe === 'first-viewport' && firstMatrixViewport)) {
    try {
      const violations = await runAxe(page);
      if (sample) sample.a11yViolations = violations.length;
      byClass('a11y-violation', violations.map(v => ({signature: v.id, severity: v.impact === 'critical' || v.impact === 'serious' ? 'P2' as const : 'P3' as const, title: `${v.help} (${v.nodes} element(s), ${v.impact}) on ${location}${v.first ? `, first: ${redactText(v.first).slice(0, 120)}` : ''}`})));
    } catch (e) {
      outcome.notes.push('axe unavailable on ' + location + ': ' + redactText(String(e)).slice(0, 120));
    }
  }
  // Passive header checks are per page, not per viewport: recorded once, device profile 'any'.
  if (quality.headers && firstMatrixViewport && docHeaders) {
    const {checked, findings} = headerFindings(docHeaders, https);
    for (const cls of checked) {
      const hit = findings.find(f => f.defectClass === cls);
      add(hit ? {probe: {surface: 'web', location, deviceProfile: 'any', defectClass: cls}, status: 'failed', severity: 'P3', signature: hit.signature, title: `${hit.title} (${location})`}
        : {probe: {surface: 'web', location, deviceProfile: 'any', defectClass: cls}, status: 'passed'});
    }
  }
  // Several records share one location; each keeps its own picture.
  const shotName = path.join(spec.outDir, `shot-${viewportId}-${slug(location)}`);
  let shot = shotName + '.png';
  for (let n = 2; outcome.files.includes(shot); n++) shot = `${shotName}-${n}.png`;
  await page.screenshot({path: shot}).then(() => outcome.files.push(shot)).catch(() => {});
  outcome.coverage.push({surface: 'web', location, deviceProfile: viewportId, contentHash: crypto.createHash('sha256').update(await page.locator('body').ariaSnapshot().catch(() => '')).digest('hex').slice(0, 16)});
}

const matrixViewports = spec.mode === 'explore' ? spec.viewports.slice(1) : spec.viewports;
const matrix: NonNullable<WebOutcome['matrix']> = outcome.matrix = {
  requestedViewports: matrixViewports.length, requestedProbes: matrixViewports.length * spec.routes.length,
  completedViewports: [], completedProbes: 0, truncated: false, skipped: [], peakParallelViewports: 0,
};
try {
  const state = await ensureLogin(spec.viewports[0]);
  async function runViewport(viewportId: string) {
    const isMatrix = !(spec.mode === 'explore' && viewportId === spec.viewports[0]);
    if (Date.now() > deadline) {
      outcome.notes.push('time budget reached before viewport ' + viewportId);
      if (isMatrix) matrix.skipped.push({viewport: viewportId, routes: spec.routes.length});
      return;
    }
    const {context, harPath, events} = await newContext(viewportId, state);
    let finished = false;
    try {
      const page = await context.newPage();
      await attach(page, events);
      if (spec.login?.perContext && !(await signIn(page, viewportId))) {
        // Going on signed out would report every page as a redirect and look like coverage of this role.
        outcome.notes.push(`not signed in at ${viewportId}: no page was tested there`);
        if (isMatrix) matrix.skipped.push({viewport: viewportId, routes: spec.routes.length});
        return;
      }
      if (!isMatrix) await explore(page, events, {spec, secrets, url, routeOf, add, outcome, deadline});
      else {
      let done = 0;
      const routes = [...spec.routes];
      const details = [...(spec.detailRoutes ?? [])];
      // Grows while it runs: a page can lead to pages of single records.
      for (const route of routes) {
        if (Date.now() > deadline) break;
        await probeRoute(page, events, route, viewportId);
        done++;
        for (const [i, d] of details.filter(d => d.from === route).entries()) {
          const reopen = () => openPage(page, url(route));
          if (i && !page.url().startsWith(url(route))) await reopen().catch(() => {});
          const found = await detailLinks(page, d, {origin, basePath: spec.basePath}, reopen).catch(() => []);
          if (!found.length) (matrix.detailsNotReached ??= []).push({viewport: viewportId, from: d.from, pattern: d.pattern});
          const fresh = found.filter(r => !routes.includes(r));
          routes.push(...fresh);
          matrix.requestedProbes += fresh.length;
        }
      }
      if (quality.content && viewportId === spec.viewports[0]) {
        const r = await checkLinks(page, links, {url, deadline, settleMs: spec.settleMs});
        outcome.notes.push(`links: ${r.checked} of ${links.size} opened${r.unsure ? `; ${r.unsure}` : ''}`);
        for (const at of new Set(links.values())) if (r.places.has(at) && !r.broken.some(b => b.from === at)) add({probe: {surface: 'web', location: at, deviceProfile: 'any', defectClass: 'broken-link'}, status: 'passed'});
        for (const b of r.broken) add({probe: {surface: 'web', location: b.from, deviceProfile: 'any', defectClass: 'broken-link'}, status: 'failed', severity: 'P2', signature: b.link, title: `The link ${b.link} on ${b.from} leads nowhere: ${b.why}`});
      }
      if (quality.headers && viewportId === spec.viewports[0]) {
        // Cookie flags once per run, from the first matrix viewport's session (after login and every route).
        const cookies = (await context.cookies(origin)).map(c => ({name: c.name, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite}));
        const found = cookieFindings(cookies, https);
        for (const cls of ['cookie-not-httponly', 'cookie-samesite-none-insecure', ...(https ? ['cookie-not-secure'] : [])]) {
          const hits = found.filter(f => f.defectClass === cls);
          if (!hits.length) add({probe: {surface: 'web', location: '*', deviceProfile: 'any', defectClass: cls}, status: 'passed'});
          for (const f of hits) add({probe: {surface: 'web', location: '*', deviceProfile: 'any', defectClass: cls}, status: 'failed', severity: 'P3', signature: f.signature, title: f.title});
        }
      }
      matrix.completedProbes += done;
      if (done === routes.length) matrix.completedViewports.push(viewportId);
      else {
        matrix.skipped.push({viewport: viewportId, routes: routes.length - done});
        outcome.notes.push(`time budget reached after ${done}/${routes.length} routes at ${viewportId}`);
      }
      }
      finished = true;
    } finally {
      await context.close();
      if (!finished) fs.rmSync(harPath, {force: true}); // never leave an unredacted recording behind
    }
    const redacted = path.join(spec.outDir, `har-${viewportId}.json`);
    fs.writeFileSync(redacted, JSON.stringify(redactHar(JSON.parse(fs.readFileSync(harPath, 'utf8')))));
    fs.rmSync(harPath, {force: true});
    outcome.files.push(redacted);
  }
  if (spec.mode === 'explore') await runViewport(spec.viewports[0]);
  for (let start = 0; start < matrixViewports.length;) {
    // A second context shares Chromium. Recheck memory after each batch so heavy host work can take priority.
    const parallel = spec.maxParallelViewports === 2 && availableMemoryBytes() >= 5 * 1024 ** 3 ? 2 : 1;
    const batch = matrixViewports.slice(start, start + parallel);
    const settled = await Promise.allSettled(batch.map(runViewport));
    matrix.peakParallelViewports = Math.max(matrix.peakParallelViewports ?? 0, batch.length);
    const failure = settled.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
    start += batch.length;
  }
  matrix.completedViewports.sort((a, b) => matrixViewports.indexOf(a) - matrixViewports.indexOf(b));
  matrix.skipped.sort((a, b) => matrixViewports.indexOf(a.viewport) - matrixViewports.indexOf(b.viewport));
} catch (e) {
  outcome.notes.push('runner error: ' + redactText(String(e)).slice(0, 500));
  outcome.fatal = true;
} finally {
  matrix.truncated = matrix.completedProbes < matrix.requestedProbes;
  await browser.close();
  fs.writeFileSync(path.join(spec.outDir, 'outcome.json'), JSON.stringify(redactSecretValuesDeep(outcome)));
}
