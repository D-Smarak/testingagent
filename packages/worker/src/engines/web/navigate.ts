import type {Frame, Page, Request, Response} from 'playwright';
import {pathTemplate} from '../../shared/correlation.ts';

const QUIET_MS = 500;

/**
 * Open a page and wait until it has gone quiet. Playwright's "networkidle" never comes on an app that keeps a live event
 * stream open, so such streams do not count here. Any other request that stays unanswered is still an error.
 */
export async function openPage(page: Page, url: string, timeoutMs = 25_000): Promise<Response | null> {
  const deadline = Date.now() + timeoutMs;
  const pending = new Set<Request>();
  let last = Date.now();
  const started = (r: Request) => (pending.add(r), (last = Date.now()));
  const ended = (r: Request) => pending.delete(r) && (last = Date.now());
  const answered = (r: Response) => /^text\/event-stream\b/i.test(r.headers()['content-type'] ?? '') && ended(r.request());
  // Requests of the page being left are dropped with it, and the browser does not always report their end.
  let arrived = false;
  const committed = (f: Frame) => {
    if (arrived || f !== page.mainFrame()) return;
    arrived = true;
    pending.clear();
  };
  page.on('framenavigated', committed);
  page.on('request', started).on('requestfinished', ended).on('requestfailed', ended).on('response', answered);
  try {
    const response = await page.goto(url, {waitUntil: 'load', timeout: timeoutMs});
    while (pending.size || Date.now() - last < QUIET_MS) {
      if (Date.now() > deadline) {
        const open = [...pending].map(r => `${r.method()} ${pathTemplate(new URL(r.url()).pathname)}`).sort().slice(0, 3).join(', ');
        throw Error(open ? `The page was still waiting for ${open} after ${timeoutMs / 1000} s` : `The page never stopped sending requests in ${timeoutMs / 1000} s`);
      }
      await page.waitForTimeout(100);
    }
    return response;
  } finally {
    page.off('framenavigated', committed);
    page.off('request', started).off('requestfinished', ended).off('requestfailed', ended).off('response', answered);
  }
}
