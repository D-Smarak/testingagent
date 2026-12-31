import type {Page} from 'playwright';
import type {DetailRoute} from './types.ts';

/** Turn `/orders/:id` into an exact match; each `:name` is one path part. */
export function detailPattern(pattern: string) {
  return new RegExp('^' + pattern.split('/').map(p => (/^:[a-zA-Z]+$/.test(p) ? '[^/]+' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/') + '/?$');
}

/**
 * The first `limit` different addresses among these links that belong to this app and match the pattern, relative to
 * `basePath` and without query or fragment. Links to other sites never count.
 */
export function matchDetailLinks(hrefs: string[], detail: DetailRoute, app: {origin: string; basePath: string}): string[] {
  const base = app.basePath.replace(/\/$/, '');
  const matches = detailPattern(detail.pattern);
  const found = new Set<string>();
  for (const href of hrefs) {
    if (!URL.canParse(href)) continue;
    const u = new URL(href);
    if (u.origin !== app.origin || (base && !u.pathname.startsWith(base + '/'))) continue;
    const route = u.pathname.slice(base.length);
    if (matches.test(route) && !detail.except?.includes(route.replace(/\/$/, ''))) found.add(route);
    if (found.size >= detail.limit) break;
  }
  return [...found];
}

/**
 * Addresses of record pages reachable from the open page. Links count whether visible or not: a phone layout may keep them in
 * a closed row. Without a matching link, the buttons named in `button` are pressed one by one; `reopen` brings the list back.
 */
export async function detailLinks(page: Page, detail: DetailRoute, app: {origin: string; basePath: string}, reopen: () => Promise<unknown>) {
  const hrefs = await page.evaluate(() => [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].map(a => a.href));
  const linked = matchDetailLinks(hrefs, detail, app);
  if (linked.length || !detail.button) return linked;
  const buttons = page.getByRole('button', {name: detail.button});
  const count = Math.min(await buttons.count(), detail.limit);
  const opened: string[] = [];
  for (let i = 0; i < count; i++) {
    if (i) await reopen();
    await buttons.nth(i).click({timeout: 5000});
    await page.waitForURL(u => matchDetailLinks([u.href], detail, app).length > 0, {timeout: 10_000, waitUntil: 'commit'}).then(() => opened.push(page.url()), () => {});
  }
  return matchDetailLinks(opened, detail, app);
}
