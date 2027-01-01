import type {Page} from 'playwright';
import {pathTemplate} from '../../shared/correlation.ts';
import {redactText} from '../../shared/redact.ts';

/** Opening these could end the session or change something, whatever the method says. */
const RISKY = /log-?_?out|sign-?_?out|delete|remove|unsubscribe|revoke|cancel/i;
export const MAX_LINKS = 80;

/** A page that asks search engines to stay away (`noindex`) needs no description for them. */
export const descriptionMissing = (page: Page) => page.evaluate(() => document.contentType === 'text/html'
  && ![...document.querySelectorAll('meta[name="robots" i]')].some(m => /\b(noindex|none)\b/i.test(m.getAttribute('content') ?? ''))
  && !document.querySelector('meta[name="description" i]')?.getAttribute('content')?.trim());

/** Paths of the links that stay inside the app, without the base path, query and fragment. */
export function insideApp(hrefs: string[], app: {origin: string; basePath: string}): string[] {
  const base = app.basePath.replace(/\/$/, '');
  return [...new Set(hrefs.flatMap(h => {
    if (!URL.canParse(h)) return [];
    const u = new URL(h);
    return u.origin === app.origin && /^https?:$/.test(u.protocol) && (!base || u.pathname.startsWith(base + '/')) && !RISKY.test(u.pathname) ? [u.pathname.slice(base.length) || '/'] : [];
  }))];
}
export const internalLinks = async (page: Page, app: {origin: string; basePath: string}) => insideApp(await page.evaluate(() => [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].map(a => a.href)), app);

export type LinkReport = {checked: number; places: Set<string>; broken: {from: string; link: string; why: string}[]; unsure?: string};
/**
 * Opens every link once. An app that draws its pages in the browser answers 200 for any address; there, a link is broken
 * when it shows the same main heading as an address that cannot exist.
 */
export async function checkLinks(page: Page, links: Map<string, string>, o: {url: (route: string) => string; deadline: number; settleMs: number}): Promise<LinkReport> {
  const report: LinkReport = {checked: 0, places: new Set(), broken: []};
  const heading = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('h1')].filter(h => h.checkVisibility()).map(h => h.innerText.trim()).join(' | ')).catch(() => '');
  const open = async (route: string) => {
    const r = await page.goto(o.url(route), {waitUntil: 'load', timeout: 20_000});
    return r?.status() ?? 200;
  };
  let nothing: string | undefined;
  try {
    if (await open('/ta-no-such-page-7f3a') < 400) {
      await page.waitForTimeout(o.settleMs);
      nothing = await heading();
      if (!nothing) report.unsure = 'an address that does not exist shows no heading, so only the status of links was judged';
    }
  } catch { report.unsure = 'the page for unknown addresses did not open, so only the status of links was judged'; }
  for (const [route, from] of [...links].slice(0, MAX_LINKS)) {
    if (Date.now() > o.deadline) break;
    let why: string | undefined;
    try {
      const status = await open(route);
      if (status === 404 || status === 410 || status >= 500) why = `HTTP ${status}`;
      else if (nothing) {
        // The heading of the last page is gone after a full load; wait for the new one.
        let seen = '';
        for (let i = 0; i < 12 && !(seen = await heading()); i++) await page.waitForTimeout(250);
        if (seen === nothing) {
          await page.waitForTimeout(o.settleMs);
          if (await heading() === nothing) why = `it shows "${redactText(nothing).slice(0, 60)}"`;
        }
      }
    } catch (e) {
      const text = String((e as Error).message).split('\n')[0];
      // A file is downloaded, not opened; a page that is only slow is no broken link.
      if (!/Download is starting|ERR_ABORTED|Timeout/i.test(text)) why = redactText(text).slice(0, 120);
    }
    report.checked++;
    report.places.add(from);
    if (why) report.broken.push({from, link: pathTemplate(route), why});
  }
  return report;
}
