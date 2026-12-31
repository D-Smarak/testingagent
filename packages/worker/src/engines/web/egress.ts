import type {Page} from 'playwright';
import {isLoopbackHost, matchHostRule} from '../../../../contracts/src/environment.ts';

/** Origins the browser may call besides the target itself; a forbidden host always wins over an allowed one. */
export function allowedOrigins(target: any, forbidden: string[]): string[] {
  return [...new Set<string>([...(target.firstPartyOrigins ?? []), ...(target.explorer?.allowedThirdPartyOrigins ?? [])].map(o => new URL(o).origin))]
    .filter(o => !matchHostRule(o, forbidden));
}

/**
 * Chromium arguments that make a loopback target's allowlist hold at the network layer. `context.route` never sees a
 * redirect hop or a WebSocket, so without this a redirect could reach another service on this host or the internet.
 * The first matching rule wins: only the exact host:port pairs resolve, everything else fails with a name error.
 */
export function egressArgs(origin: string, allowed: string[]): string[] {
  if (!isLoopbackHost(new URL(origin).hostname)) return [];
  const pairs = [...new Set([origin, ...allowed].map(o => {
    const u = new URL(o);
    return `${u.hostname}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  }))];
  return ['--host-resolver-rules=' + [...pairs.map(p => `MAP ${p} ${p}`), 'MAP * ~NOTFOUND'].join(', ')];
}

/** http(s) origin of a request or WebSocket URL (ws:// counts as http://). */
export const httpOrigin = (url: string) => new URL(url.replace(/^ws/i, 'http')).origin;

/**
 * True for the browser's own message about a request that TestingAgent blocked: it says nothing about the product.
 * `blocked` holds the URLs this run refused. Everything the page itself logs, and every other network error, stays a finding.
 */
export function isSelfBlockedMessage(text: string, sourceUrl: string, blocked: ReadonlySet<string>): boolean {
  if (/^Failed to load resource: net::ERR_(BLOCKED_BY_CLIENT|NAME_NOT_RESOLVED)\b/.test(text)) return blocked.has(sourceUrl);
  const socket = /^WebSocket connection to '([^']+)' failed: .*net::ERR_NAME_NOT_RESOLVED\b/.exec(text);
  return !!socket && blocked.has(socket[1]);
}

/**
 * Reports the next URL of every redirect a page's requests follow. `context.route` never sees these hops, and for a hop
 * that cannot connect Playwright sometimes drops its own redirect events (about 1 in 6 here), so the raw ones are used.
 */
export async function onRedirect(page: Page, seen: (next: URL) => void) {
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Network.requestWillBeSent', e => {
    if (e.redirectResponse && URL.canParse(e.request.url)) seen(new URL(e.request.url));
  });
  await cdp.send('Network.enable');
}

/**
 * The same for Firefox and WebKit, which have no resolver rules: everything except the exact addresses of a loopback
 * target goes to a proxy that does not exist. Firefox forgets the port in a bypass list, so it gets a proxy script.
 * Other targets are held by `context.route` only.
 */
export function otherBrowserEgress(name: 'firefox' | 'webkit', origin: string, allowed: string[]) {
  if (!isLoopbackHost(new URL(origin).hostname)) return {};
  const hosts = [...new Set([origin, ...allowed].map(o => new URL(o).host))];
  if (name === 'webkit') return {proxy: {server: 'http://127.0.0.1:9', bypass: hosts.join(',')}};
  const script = `function FindProxyForURL(url) { var m = /^[a-z]+:\\/\\/([^\\/?#]+)/.exec(url); return m && ${JSON.stringify(hosts)}.indexOf(m[1]) >= 0 ? "DIRECT" : "PROXY 127.0.0.1:9"; }`;
  return {firefoxUserPrefs: {'network.proxy.type': 2, 'network.proxy.autoconfig_url': 'data:application/x-ns-proxy-autoconfig,' + encodeURIComponent(script), 'network.proxy.allow_hijacking_localhost': true, 'network.proxy.failover_direct': false}};
}
