import type {Page} from 'playwright';
import {redactText} from '../../shared/redact.ts';

export type StructureCheck = 'missing-main-heading' | 'general-title' | 'dead-end';
export type StructureResult = {defectClass: StructureCheck; failure?: {signature: string; title: string}};

/** Words of a page that could not show what it was opened for. English only. */
export const NOTHING_HERE = /\b(?:not (?:found|available|complete|allowed)|unavailable|no longer|required|invalid|expired|denied|forbidden|failed|error|went wrong|(?:could|can|does|do) ?n[o'’]t|cannot|unable|missing|empty|nothing|no \S+(?: \S+){0,3} (?:yet|found))\b/i;
/** A longer page has something to read, so having no link is normal there. */
const SHORT_PAGE = 400;

/**
 * The site's general title: the one in the HTML of the start page, before any script. An app that never sets a title for
 * a page leaves this one in the browser tab. Undefined when the start page gives no answer (redirect, error, not HTML).
 * The request skips the browser's own network rules, so it stays on this one address and follows no redirect.
 */
export async function siteTitle(page: Page, startUrl: string, headers: Record<string, string> = {}): Promise<string | undefined> {
  const context = page.context();
  const response = await context.request.get(startUrl, {maxRedirects: 0, timeout: 10_000, headers}).catch(() => undefined);
  if (!response || response.status() !== 200 || !/\bhtml\b/i.test(response.headers()['content-type'] ?? '')) return undefined;
  const html = await response.text();
  const blank = await context.newPage(); // The tested page may forbid parsing HTML (Trusted Types).
  try {
    return (await blank.evaluate(h => new DOMParser().parseFromString(h, 'text/html').title, html)).trim();
  } finally {
    await blank.close();
  }
}

/**
 * Heading, title and way out of a page that has finished loading. A check that does not apply is left out, so it never
 * counts as passed: a start page may carry the general title, and dead ends are looked for signed out only.
 */
export async function pageStructure(page: Page, o: {location: string; viewport: string; status?: number; startUrl: string; generalTitle?: string; signedOut: boolean}): Promise<StructureResult[]> {
  const seen = await page.evaluate(() => {
    // tsx (esbuild keepNames) wraps named helpers in __name(); the page has no such function.
    (globalThis as any).__name ??= (f: unknown) => f;
    if (document.contentType !== 'text/html' && document.contentType !== 'application/xhtml+xml') return undefined;
    const all = (from: ParentNode): HTMLElement[] => [...from.querySelectorAll<HTMLElement>('*')].flatMap(e => (e.shadowRoot ? [e, ...all(e.shadowRoot)] : [e]));
    const visible = (e: Element) => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true});
    const named = (e: HTMLElement) => Boolean((e.textContent ?? '').trim() || e.getAttribute('aria-label') || e.querySelector('img[alt]:not([alt=""]),svg'));
    const elements = all(document);
    const h1 = elements.some(e => (e.localName === 'h1' || (e.getAttribute('role') === 'heading' && e.getAttribute('aria-level') === '1')) && visible(e) && named(e));
    const main = document.querySelector<HTMLElement>('main,[role=main]');
    const site = 'header,nav,footer,[role=banner],[role=navigation],[role=contentinfo]';
    const inside = (main ? all(main) : elements.filter(e => !e.closest(site))).concat([...document.querySelectorAll<HTMLElement>('[role=dialog],[role=alertdialog],dialog[open]')].filter(visible).flatMap(all));
    const action = 'a[href],button,input:not([type=hidden]),select,textarea,summary,iframe,[onclick],[contenteditable=true],[role=button],[role=link],[role=tab],[tabindex]:not([tabindex="-1"])';
    const actions = inside.filter(e => (e.matches(action) || getComputedStyle(e).cursor === 'pointer') && !e.matches(':disabled,[aria-disabled=true]') && visible(e)).length;
    let text = main?.innerText;
    if (text === undefined) {
      const chrome = [...document.querySelectorAll<HTMLElement>(site)].filter(e => !e.parentElement?.closest(site)).map(e => e.innerText.trim()).filter(Boolean);
      text = chrome.reduce((t, c) => t.replace(c, ''), document.body?.innerText ?? '');
    }
    return {title: document.title.trim(), url: location.origin + location.pathname, h1, actions, text: text.replace(/\s+/g, ' ').trim(),
      alert: inside.some(e => e.getAttribute('role') === 'alert' && visible(e) && e.innerText.trim() !== ''),
      busy: [...document.querySelectorAll('[aria-busy=true]')].some(visible)};
  });
  if (!seen || seen.busy) return [];
  const where = `${o.location} at ${o.viewport}`;
  const results: StructureResult[] = [{defectClass: 'missing-main-heading', ...(seen.h1 ? {} : {failure: {signature: 'no visible h1', title: `No visible main heading (h1) on ${where}`}})}];
  const plain = (u: string) => u.replace(/\/+$/, '');
  if (!seen.title) results.push({defectClass: 'general-title', failure: {signature: 'no title', title: `${o.location} has no page title`}});
  else if (o.generalTitle !== undefined && plain(seen.url) !== plain(o.startUrl))
    results.push({defectClass: 'general-title', ...(seen.title === o.generalTitle ? {failure: {signature: 'general site title', title: `${o.location} has only the general site title "${redactText(seen.title).slice(0, 80)}"`}} : {})});
  if (o.signedOut) {
    const nothing = (o.status ?? 200) >= 400 || !seen.text || (seen.text.length <= SHORT_PAGE && (seen.alert || NOTHING_HERE.test(seen.text)));
    results.push({defectClass: 'dead-end', ...(nothing && !seen.actions ? {failure: {signature: 'no link or button in the main area',
      title: `Dead end: ${where} says "${redactText(seen.text).slice(0, 100)}" and its main area has no link or button`}} : {})});
  }
  return results;
}
