import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {chromium} from 'playwright';
import {runAxe} from '../../packages/worker/src/engines/web/quality.ts';
import {web} from '../../packages/worker/src/engines/web/index.ts';
import {WebDriver} from '../../packages/worker/src/sessions/manager.ts';
import {state} from '../../packages/worker/src/config.ts';
// @ts-ignore fixture is plain JS
import {start} from '../../fixtures/web-phase-a/server.mjs';

let fx: any;
const ids: string[] = [];
before(async () => (fx = await start()));
after(() => {
  fx.server.close();
  for (const id of ids) fs.rmSync(path.join(state, 'spool', id), {recursive: true, force: true});
});

const job = (input: any) => {
  const id = crypto.randomUUID();
  ids.push(id);
  return {
    id, project_id: crypto.randomUUID(), input,
    project: {targets: [{kind: 'web', id: 'fx', environment: 'local', basePath: '/app', viewports: ['web-desktop', 'web-mobile'], routeSeeds: ['/ok', '/broken', '/wide'],
      explorer: {enabled: true, maxSteps: 8, maxMinutes: 3, allowedPathPrefixes: ['/'], denyActionPattern: 'delete|remove|ban', allowedThirdPartyOrigins: []}}]},
    environment: {name: 'local', kind: 'local', safety: {}, config: {origin: `http://127.0.0.1:${fx.port}`, tls: {allowSelfSigned: false}}},
  };
};
const failed = (r: any, cls: string) => r.assertions.filter((a: any) => a.status === 'failed' && a.probe.defectClass === cls);

test('matrix run detects 5xx, console errors and overflow per viewport; correlation headers same-origin only; third-party blocked', async () => {
  const r: any = await web(job({}));
  assert.equal(r.status, 'failed', r.summary);
  assert.ok(failed(r, 'http-5xx').some((a: any) => a.probe.location === '/broken' && a.signature === 'GET /api/fail 500'));
  assert.ok(failed(r, 'console-error').some((a: any) => a.probe.location === '/broken'));
  assert.deepEqual(new Set(failed(r, 'horizontal-overflow').map((a: any) => a.probe.location)), new Set(['/wide']));
  assert.deepEqual(new Set(failed(r, 'horizontal-overflow').map((a: any) => a.probe.deviceProfile)), new Set(['web-desktop', 'web-mobile']), 'a phone zooms out, but the page is still too wide');
  assert.ok(r.assertions.some((a: any) => a.probe.location === '/ok' && a.probe.defectClass === 'http-5xx' && a.status === 'passed'));
  assert.ok(fx.seen.runHeader > 0, 'same-origin requests carry X-TestingAgent-Run');
  assert.ok(r.details.blockedThirdParty.some((b: any) => b.origin === 'http://127.0.0.2:9'));
  assert.equal(r.coverage.length, 6);
  assert.equal(failed(r, 'clipped-dialog').length, 0, 'off-canvas drawers are hidden, not clipped');
});

test('evidence (redacted HAR, outcome, screenshots) contains none of the canary secrets', async () => {
  const r: any = await web(job({routes: ['/ok'], viewports: ['web-desktop']}));
  const blob = r.evidence.map((e: any) => fs.readFileSync(e.path).toString('latin1')).join('\n');
  for (const canary of ['CANARY_COOKIE_7f3a91', 'canary.user@example.com', 'eyJhbGciOiJIUzI1NiJ9.eyJjYW5hcnkiOnRydWV9']) assert.ok(!blob.includes(canary), canary);
  assert.ok(!fs.readdirSync(path.dirname(r.evidence[0].path)).some(f => f.startsWith('raw-')), 'raw HAR deleted');
});

test('explorer without a model finds the dead button and never presses the denied Delete control', async () => {
  const r: any = await web(job({mode: 'explore', routes: ['/explore'], useModel: false}));
  assert.ok(failed(r, 'dead-control').some((a: any) => /Dead button/.test(a.signature)), JSON.stringify(r.assertions.filter((a: any) => a.status === 'failed')));
  assert.ok(!failed(r, 'dead-control').some((a: any) => /Open details/.test(a.signature)));
  assert.equal(fx.seen.deleteCalls, 0);
  assert.ok(r.details.explorer.steps <= 8);
  assert.equal(r.details.explorer.modelChoices, 0);
});

test('explorer: a submit blocked by native form validation is not a dead control; a real dead button still is', async () => {
  const r: any = await web(job({mode: 'explore', routes: ['/required-form'], useModel: false, maxSteps: 6}));
  assert.ok(!failed(r, 'dead-control').some((a: any) => /Place order/.test(a.signature)), JSON.stringify(r.assertions.filter((a: any) => a.status === 'failed')));
  assert.ok(failed(r, 'dead-control').some((a: any) => /Another dead button/.test(a.signature)));
  assert.ok(r.details.explorer.trace.some((t: any) => t.blockedByValidation));
});

test('explorer does not loop on a self-relabelling toggle when a live element changes the snapshot every step', async () => {
  const r: any = await web(job({mode: 'explore', routes: ['/toggle'], useModel: false, maxSteps: 6}));
  const trace = r.details.explorer.trace.filter((t: any) => t.route === '/toggle');
  const actions = trace.map((t: any) => t.action);
  assert.equal(new Set(actions).size, actions.length, 'each control is tried at most once per route: ' + JSON.stringify(actions));
  assert.ok(actions.includes('button "Help"') && actions.includes('button "FAQ"'), JSON.stringify(actions));
  assert.equal(failed(r, 'dead-control').length, 0);
});

test('a matrix cut short by the time budget is blocked (never passed) and reports completed/requested', async () => {
  // ~0.6 s budget: the first route finishes (settle alone is 1.5 s), everything after the deadline is skipped.
  const r: any = await web(job({routes: ['/clean', '/clean?second', '/clean?third'], viewports: ['web-desktop', 'web-mobile'], maxMinutes: 0.01, quality: {axe: 'off', vitals: false, headers: false}}));
  assert.equal(r.status, 'blocked', r.summary);
  assert.match(r.summary, /INCOMPLETE/);
  const m = r.details.matrix;
  assert.equal(m.requestedProbes, 6);
  assert.equal(m.requestedViewports, 2);
  assert.ok(m.completedProbes >= 1 && m.completedProbes < 6, JSON.stringify(m));
  assert.equal(m.truncated, true);
  assert.ok(!m.completedViewports.includes('web-mobile'));
  assert.match(r.summary, new RegExp(`${m.completedProbes}/6 route×viewport probes completed in ${m.completedViewports.length}/2 viewport`));
});

test('a complete matrix reports full completion', async () => {
  const r: any = await web(job({routes: ['/clean'], viewports: ['web-desktop'], quality: {axe: 'off', vitals: false, headers: false}}));
  assert.equal(r.status, 'passed', r.summary);
  assert.deepEqual([r.details.matrix.completedProbes, r.details.matrix.requestedProbes, r.details.matrix.truncated], [1, 1, false]);
});

test('a request to an environment-forbidden external host is an env-leak finding', async () => {
  const j: any = job({routes: ['/ok'], viewports: ['web-desktop']});
  j.environment.config.forbiddenExternalHosts = ['127.0.0.2'];
  const r: any = await web(j);
  assert.ok(failed(r, 'env-leak').some((a: any) => a.signature === 'http://127.0.0.2:9'), JSON.stringify(r.assertions.filter((a: any) => a.status === 'failed')));
  const plain: any = await web(job({routes: ['/ok'], viewports: ['web-desktop']}));
  assert.equal(failed(plain, 'env-leak').length, 0, 'blocked third parties are not leaks unless the environment forbids them');
});

test('in-page quality: axe violations, poor CLS/long tasks, broken same-origin image, passive header and cookie flags', async () => {
  const r: any = await web(job({routes: ['/ok', '/quality', '/hardened'], viewports: ['web-desktop', 'web-mobile']}));
  const at = (cls: string, loc: string, profile?: string) => r.assertions.filter((a: any) => a.probe.defectClass === cls && a.probe.location === loc && (!profile || a.probe.deviceProfile === profile));
  const rules = at('a11y-violation', '/quality').filter((a: any) => a.status === 'failed').map((a: any) => a.signature);
  assert.ok(rules.includes('image-alt') && rules.includes('label'), rules.join(','));
  assert.equal(at('a11y-violation', '/quality', 'web-mobile').length, 0, 'axe runs on the first viewport only by default');
  assert.equal(at('cwv-cls-poor', '/quality', 'web-desktop')[0].status, 'failed');
  assert.equal(at('long-tasks', '/quality', 'web-desktop')[0].status, 'failed');
  assert.equal(at('broken-image', '/quality', 'web-desktop')[0].signature, '/img/broken.png');
  assert.equal(at('broken-image', '/ok', 'web-desktop')[0].status, 'passed', 'a blocked third-party image is not a broken image');
  assert.equal(at('missing-csp', '/quality', 'any')[0].status, 'failed');
  assert.deepEqual(['missing-csp', 'missing-nosniff', 'missing-frame-protection'].map(c => at(c, '/hardened', 'any')[0].status), ['passed', 'passed', 'passed']);
  assert.equal(at('a11y-violation', '/hardened', 'web-desktop')[0].status, 'passed');
  const cookie = at('cookie-not-httponly', '*', 'any');
  assert.ok(cookie.some((a: any) => a.status === 'failed' && a.signature === 'session'), JSON.stringify(cookie));
  assert.ok(!JSON.stringify(r.assertions).includes('CANARY_COOKIE_7f3a91'), 'cookie values never recorded');
  const sample = r.details.metrics.find((m: any) => m.location === '/quality' && m.viewport === 'web-desktop');
  assert.ok(sample.cls > 0.25 && sample.totalBlockingMs > 600 && sample.a11yViolations >= 2, JSON.stringify(sample));
});

/** An app whose API is on a second port, and a third port no request may reach; the page tries a redirect and a WebSocket to it. */
async function appWithApiAndForbiddenPort() {
  const listen = (handler: http.RequestListener) => new Promise<{server: http.Server; port: number}>(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({server, port: (server.address() as any).port}));
  });
  const hits = {live: 0, hop: 0};
  const live = await listen((_req, res) => (hits.live++, res.end('live')));
  live.server.on('connection', () => hits.live++);
  const apiSeen: string[] = [];
  const api = await listen((req, res) => (apiSeen.push(String(req.headers['x-testingagent-run'])), res.writeHead(500, {'access-control-allow-origin': '*', 'content-type': 'application/json'}).end('{}')));
  const app = await listen((req, res) => {
    if (req.url === '/hop') return (hits.hop++, res.writeHead(302, {location: `http://127.0.0.1:${live.port}/from-redirect`}).end());
    res.writeHead(200, {'content-type': 'text/html'}).end(`<title>x</title><h1>x</h1><script>fetch('/hop').catch(()=>{});new WebSocket('ws://127.0.0.1:${live.port}/ws');fetch('http://127.0.0.1:${api.port}/v1/items')</script>`);
  });
  const target = (j: any) => {
    Object.assign(j.project.targets[0], {basePath: '/', firstPartyOrigins: [`http://127.0.0.1:${api.port}`]});
    Object.assign(j.environment.config, {origin: `http://127.0.0.1:${app.port}`, forbiddenExternalHosts: [`127.0.0.1:${live.port}`]});
    return j;
  };
  const close = () => [live, api, app].forEach(s => (s.server.closeAllConnections(), s.server.close()));
  return {hits, apiSeen, target, close};
}

test('redirects and WebSockets cannot leave a loopback target; first-party API errors are findings', async () => {
  const {hits, apiSeen, target, close} = await appWithApiAndForbiddenPort();
  try {
    const r: any = await web(target(job({routes: ['/'], viewports: ['web-desktop'], quality: {axe: 'off', vitals: false, headers: false}})));
    assert.equal(hits.live, 0, 'no connection reached the forbidden port');
    assert.deepEqual(new Set(r.details.blockedThirdParty.map((b: any) => b.path)), new Set(['/from-redirect', '/ws']));
    assert.ok(failed(r, 'env-leak').length > 0);
    assert.ok(failed(r, 'http-5xx').some((a: any) => a.signature === 'GET /v1/items 500'), JSON.stringify(r.assertions));
    assert.deepEqual([...new Set(apiSeen)], ['undefined'], 'no correlation header on another origin');
  } finally {
    close();
  }
});

test("requests TestingAgent blocked itself are not the page's console errors; the page's own errors still are", async () => {
  const r: any = await web(job({routes: ['/blocked-noise', '/ok'], viewports: ['web-desktop'], quality: {axe: 'off', vitals: false, headers: false}}));
  const messages = failed(r, 'console-error').map((a: any) => `${a.probe.location} ${a.signature}`).sort();
  assert.equal(messages.length, 2, JSON.stringify(messages));
  assert.match(messages[0], /^\/blocked-noise Failed to load resource: .*404/);
  assert.equal(messages[1], '/blocked-noise Map failed: net::ERR_BLOCKED_BY_CLIENT');
  assert.ok(r.details.blockedThirdParty.some((b: any) => b.origin === 'http://127.0.0.2:9'), 'the blocked calls stay on record');
});

test('a report-only policy is not counted as protection, and the finding says so', async () => {
  const r: any = await web(job({routes: ['/report-only'], viewports: ['web-desktop'], quality: {axe: 'off', vitals: false, headers: true}}));
  assert.equal(failed(r, 'missing-csp')[0].signature, 'content-security-policy report-only');
  assert.match(failed(r, 'missing-frame-protection')[0].title, /report-only/);
  assert.equal(failed(r, 'missing-nosniff').length, 0);
});

test('interactive sessions leave out the same self-made messages and keep the page errors', async () => {
  const j: any = {...job({}), target_id: 'fx'};
  const dir = path.join(state, 'spool', j.id);
  fs.mkdirSync(dir, {recursive: true});
  const stop = new AbortController();
  const driver = await WebDriver.start(j, dir, stop.signal);
  try {
    const mark: any = await driver.act({action: 'goto', route: '/blocked-noise'} as any);
    await driver.settle(3000);
    const errors: string[] = (await driver.since(mark)).errors.map((e: string) => e.replace('console: ', '')).sort();
    assert.equal(errors.length, 2, JSON.stringify(errors));
    assert.match(errors[0], /404/);
    assert.equal(errors[1], 'Map failed: net::ERR_BLOCKED_BY_CLIENT');
  } finally {
    stop.abort();
  }
});

test('a session page cannot reach another loopback port by redirect or WebSocket, and its API errors on a second port count', async () => {
  const {hits, apiSeen, target, close} = await appWithApiAndForbiddenPort();
  const j: any = {...target(job({})), target_id: 'fx'};
  const dir = path.join(state, 'spool', j.id);
  fs.mkdirSync(dir, {recursive: true});
  const stop = new AbortController();
  try {
    const driver = await WebDriver.start(j, dir, stop.signal);
    const mark: any = await driver.act({action: 'goto', route: '/'} as any);
    await driver.settle(3000);
    const seen: any = await driver.since(mark);
    assert.ok(hits.hop > 0, 'the page did ask for the redirect');
    assert.ok(seen.http.some((h: any) => h.path === '/v1/items' && h.status === 500), JSON.stringify(seen.http));
    assert.equal(hits.live, 0, 'no connection reached the forbidden port');
    assert.deepEqual([...new Set(apiSeen)], ['undefined'], 'no correlation header on another origin');
  } finally {
    stop.abort();
    close();
  }
});

test('a badge number repeated in brackets in the name is not a label mismatch; a name without the visible text still is', async () => {
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext()).newPage();
    const scan = async (buttons: string) => {
      await page.setContent(`<!doctype html><html lang="en"><title>Labels</title><main><h1>Labels</h1>${buttons}</main></html>`);
      return (await runAxe(page)).filter(v => v.id === 'label-content-name-mismatch').map(v => [v.nodes, v.first]);
    };
    const badge = '<button aria-label="Notifications (96)"><span>96</span></button>', wrong = '<button id="cart" aria-label="Add to personal cart">Add to cart</button>';
    assert.deepEqual(await scan(badge), []);
    assert.deepEqual(await scan(badge + wrong), [[1, '#cart']]);
  } finally { await browser.close(); }
});
