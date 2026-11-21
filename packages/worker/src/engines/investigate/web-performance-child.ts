import fs from 'node:fs';
import {chromium} from 'playwright';
import {WEB_VIEWPORTS} from '../../../../contracts/src/index.ts';
import {correlationHeaders, pathTemplate} from '../../shared/correlation.ts';
import {installVitals, readVitals} from '../web/quality.ts';

const {origin, route, viewport, tls, runId} = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const profile = WEB_VIEWPORTS.find(v => v.id === viewport);
if (!profile) throw Error('Unknown viewport');
const browser = await chromium.launch({headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
try {
  const context = await browser.newContext({
    viewport: {width: profile.w, height: profile.h}, isMobile: profile.mobile, hasTouch: profile.mobile,
    ignoreHTTPSErrors: tls === true, serviceWorkers: 'block',
  });
  let blockedRequests = 0;
  await context.routeWebSocket('**/*', route => route.close());
  await context.route('**/*', async intercepted => {
    const request = intercepted.request();
    const url = new URL(request.url());
    if (url.origin !== origin || !['GET', 'HEAD'].includes(request.method())) {
      blockedRequests++;
      await intercepted.abort('blockedbyclient');
      return;
    }
    // Stop redirect chains before Chromium can follow one outside the target.
    const response = await intercepted.fetch({headers: {...request.headers(), ...correlationHeaders(runId)}, maxRedirects: 0, maxRetries: 0, timeout: 8000});
    if (response.status() >= 300 && response.status() < 400) {
      const headers = response.headers();
      delete headers.location;
      await intercepted.fulfill({status: response.status(), headers, body: ''});
    } else await intercepted.fulfill({response});
  });
  await installVitals(context);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  type Waterfall = {path: string; type: string; start: number; headers: number | null; end: number | null; status?: number; transferredBytes?: number};
  const entries = new Map<string, Waterfall>();
  cdp.on('Network.requestWillBeSent', event => {
    const url = new URL(event.request.url);
    if (url.origin === origin && entries.size < 300)
      entries.set(event.requestId, {path: pathTemplate(url.pathname), type: event.type ?? 'Other', start: event.timestamp, headers: null, end: null});
  });
  cdp.on('Network.responseReceived', event => {
    const entry = entries.get(event.requestId);
    if (entry) Object.assign(entry, {headers: event.timestamp, status: event.response.status});
  });
  cdp.on('Network.loadingFinished', event => {
    const entry = entries.get(event.requestId);
    if (entry) Object.assign(entry, {end: event.timestamp, transferredBytes: event.encodedDataLength});
  });
  const response = await page.goto(new URL(route, origin).href, {timeout: 12000, waitUntil: 'load'});
  await page.waitForTimeout(500);
  const raw = [...entries.values()];
  const baseline = raw[0]?.start ?? 0;
  const waterfall = raw.map(({start, headers, end, ...entry}) => ({...entry,
    startMs: Math.round((start - baseline) * 1000), headersMs: headers === null ? null : Math.round((headers - start) * 1000),
    endMs: end === null ? null : Math.round((end - start) * 1000)}));
  console.log(JSON.stringify({status: response?.status() ?? 0, blockedRequests, vitals: await readVitals(page), waterfall}));
} finally {
  await browser.close();
}
