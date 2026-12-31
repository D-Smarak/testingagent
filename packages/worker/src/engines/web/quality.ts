import type {BrowserContext, Page} from 'playwright';

/**
 * In-page quality checks that reuse the existing Playwright session (no extra browser, container or daemon):
 * accessibility (axe-core), Core Web Vitals and long tasks, broken images, and passive HTTP security headers
 * and cookie flags. Thresholds follow the published "poor" boundaries; local numbers are noisy, so these are P3.
 */
export type QualityOptions = {axe: 'off' | 'first-viewport' | 'all'; vitals: boolean; headers: boolean; content?: boolean};
export const DEFAULT_QUALITY: QualityOptions = {axe: 'first-viewport', vitals: true, headers: true};
export const POOR = {lcpMs: 4000, cls: 0.25, totalBlockingMs: 600};

/**
 * Buffered PerformanceObservers installed before any page script runs. A layout shift just after real input is expected and
 * not counted. Phone emulation also marks every shift in the first half second as "recent input", so real input is noted here.
 */
export const VITALS_INIT_SCRIPT = `(() => {
  const v = window.__taVitals = {lcp: 0, cls: 0, longTasks: 0, blockingMs: 0};
  let input = 0;
  for (const type of ['pointerdown', 'keydown']) addEventListener(type, e => { input = e.timeStamp; }, {capture: true, passive: true});
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) v.lcp = Math.max(v.lcp, e.renderTime || e.loadTime || e.startTime); }).observe({type: 'largest-contentful-paint', buffered: true}); } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput || !input || e.startTime - input > 500) v.cls += e.value; }).observe({type: 'layout-shift', buffered: true}); } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) { v.longTasks++; v.blockingMs += Math.max(0, e.duration - 50); } }).observe({type: 'longtask', buffered: true}); } catch {}
})();`;

export async function installVitals(context: BrowserContext) {
  await context.addInitScript({content: VITALS_INIT_SCRIPT});
}

export async function readVitals(page: Page) {
  return page.evaluate(() => {
    const v = (window as any).__taVitals ?? {lcp: 0, cls: 0, longTasks: 0, blockingMs: 0};
    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    return {
      lcpMs: Math.round(v.lcp), cls: Number(v.cls.toFixed(3)), longTasks: v.longTasks, totalBlockingMs: Math.round(v.blockingMs),
      ttfbMs: nav ? Math.round(nav.responseStart - nav.requestStart) : null, domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null, loadMs: nav ? Math.round(nav.loadEventEnd) : null,
    };
  });
}

/** Same-origin images that finished loading but cannot be decoded (cross-origin ones are blocked by policy, not broken). */
export async function brokenImages(page: Page) {
  return page.evaluate(() => [...document.images]
    .filter(img => img.complete && img.naturalWidth === 0 && img.currentSrc && !img.currentSrc.startsWith('data:') && new URL(img.currentSrc, location.href).origin === location.origin && (img as HTMLElement).offsetParent !== null)
    .map(img => new URL(img.currentSrc, location.href).pathname).slice(0, 20));
}

type Finding = {defectClass: string; signature: string; title: string};

/** Passive checks on the document response headers of a page. */
export function headerFindings(headers: Record<string, string>, https: boolean): {checked: string[]; findings: Finding[]} {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const csp = h['content-security-policy'] ?? '';
  const reportOnly = h['content-security-policy-report-only'] ?? ''; // Browsers log violations of this one but block nothing.
  const findings: Finding[] = [];
  const checked = ['missing-csp', 'missing-nosniff', 'missing-frame-protection', 'cors-wildcard-credentials', ...(https ? ['missing-hsts'] : [])];
  if (!csp) findings.push(reportOnly
    ? {defectClass: 'missing-csp', signature: 'content-security-policy report-only', title: 'Content-Security-Policy is report-only: violations are logged, nothing is blocked'}
    : {defectClass: 'missing-csp', signature: 'content-security-policy', title: 'Page is served without a Content-Security-Policy'});
  // A header sent twice (app and proxy) arrives joined; browsers read the first value (Fetch standard, "determine nosniff").
  if ((h['x-content-type-options'] ?? '').split(/[,\n]/)[0].trim().toLowerCase() !== 'nosniff') findings.push({defectClass: 'missing-nosniff', signature: 'x-content-type-options', title: 'Page lacks X-Content-Type-Options: nosniff'});
  if (!h['x-frame-options'] && !/frame-ancestors/i.test(csp)) findings.push({defectClass: 'missing-frame-protection', signature: 'x-frame-options', title: /frame-ancestors/i.test(reportOnly) ? 'Page can be framed (frame-ancestors is only in a report-only policy, and there is no X-Frame-Options)' : 'Page can be framed (no X-Frame-Options or frame-ancestors)'});
  if (https && !h['strict-transport-security']) findings.push({defectClass: 'missing-hsts', signature: 'strict-transport-security', title: 'HTTPS page lacks Strict-Transport-Security'});
  if (h['access-control-allow-origin'] === '*' && h['access-control-allow-credentials'] === 'true') findings.push({defectClass: 'cors-wildcard-credentials', signature: 'acao * with credentials', title: 'Wildcard CORS together with credentials'});
  return {checked, findings};
}

/** Session-like cookies must be HttpOnly; on HTTPS every cookie should be Secure; SameSite=None requires Secure. */
export function cookieFindings(cookies: {name: string; httpOnly: boolean; secure: boolean; sameSite: string}[], https: boolean): Finding[] {
  const out: Finding[] = [];
  const session = /sess|sid|auth|token|jwt|csrf|xsrf/i;
  for (const c of cookies) {
    if (session.test(c.name) && !/csrf|xsrf/i.test(c.name) && !c.httpOnly) out.push({defectClass: 'cookie-not-httponly', signature: c.name, title: `Session-like cookie ${c.name} is readable by scripts (no HttpOnly)`});
    if (https && !c.secure) out.push({defectClass: 'cookie-not-secure', signature: c.name, title: `Cookie ${c.name} is sent without the Secure flag`});
    if (c.sameSite === 'None' && !c.secure) out.push({defectClass: 'cookie-samesite-none-insecure', signature: c.name, title: `Cookie ${c.name} is SameSite=None without Secure`});
  }
  return out;
}

/** axe-core WCAG 2.x A/AA scan of the current page; one entry per violated rule. */
export async function runAxe(page: Page) {
  const {default: AxeBuilder} = await import('@axe-core/playwright');
  const result = await new AxeBuilder({page}).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const label = result.violations.find(v => v.id === 'label-content-name-mismatch');
  if (label) label.nodes = await reallyMismatched(page, label.nodes);
  return result.violations.filter(v => v.nodes.length).map(v => ({id: v.id, impact: v.impact ?? 'minor', help: v.help, nodes: v.nodes.length, first: v.nodes[0]?.target.flat().join(' ') ?? ''}));
}

/** True when the name contains every visible word, next to each other and in order (WCAG 2.5.3). */
export function nameContainsText(name: string, text: string): boolean {
  const words = (value: string) => ` ${value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `;
  return words(text).trim() !== '' && words(name).includes(words(text));
}

/** axe drops text in brackets from the name first, so a badge "3" on a "Notifications (3)" button looks like a mismatch. */
async function reallyMismatched<T extends {target: unknown[]}>(page: Page, nodes: T[]): Promise<T[]> {
  const seen = await page.evaluate(selectors => selectors.map(selector => {
    const element = selector ? document.querySelector<HTMLElement>(selector) : null;
    return element?.hasAttribute('aria-label') && !element.hasAttribute('aria-labelledby') ? {name: element.getAttribute('aria-label')!, text: element.innerText} : null;
  }), nodes.map(n => (n.target.length === 1 && typeof n.target[0] === 'string' ? n.target[0] : null))); // Elements inside frames keep axe's verdict.
  return nodes.filter((_, i) => !seen[i] || !nameContainsText(seen[i]!.name, seen[i]!.text));
}
