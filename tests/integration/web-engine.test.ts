import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {web} from '../../packages/worker/src/engines/web/index.ts';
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
