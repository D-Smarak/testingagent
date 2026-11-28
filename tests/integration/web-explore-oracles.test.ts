import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {state} from '../../packages/worker/src/config.ts';
import {runNodeChild} from '../../packages/worker/src/runners/process-runner.ts';
import {web} from '../../packages/worker/src/engines/web/index.ts';
// @ts-ignore fixture is plain JS
import {start} from '../../fixtures/web-phase-a/server.mjs';

/** Page oracles, invalid test credentials and start-signed-out, against the fixture's signin-bug and menu-ok pages. */
const here = path.dirname(fileURLToPath(import.meta.url));
const child = path.resolve(here, '../../packages/worker/src/engines/web/matrix-child.ts');
let fx: any;
let gateway: http.Server;
let gatewayUrl = '';
const prompts: string[] = [];
const ids: string[] = [];
const script = [{match: /^textbox:Email:/, text: '{{invalid:email}}'}, {match: /^textbox:Password:/, text: '{{invalid:password}}'}, {match: /^button:Sign in:/}];
let step = 0;

before(async () => {
  fx = await start();
  gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d)).on('end', () => {
      prompts.push(body);
      const enumIds: string[] = JSON.parse(body).tools[0].function.parameters.properties.actionId.enum;
      const wanted: any = script[Math.min(step++, script.length - 1)];
      const id = enumIds.find(i => wanted.match.test(i)) ?? enumIds[0];
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({choices: [{message: {tool_calls: [{function: {name: 'choose_action', arguments: JSON.stringify({actionId: id, reason: 'test', text: wanted.text})}}]}}]}));
    });
  });
  await new Promise<void>(r => gateway.listen(0, '127.0.0.1', r));
  gatewayUrl = `http://127.0.0.1:${(gateway.address() as any).port}`;
});
after(() => {
  fx.server.close();
  gateway.close();
  for (const id of ids) fs.rmSync(path.join(state, 'spool', id), {recursive: true, force: true});
});

test('explorer reports the config leak and the covering overlay, types invalid credentials without leaking them, and ignores menus and sticky headers', async () => {
  const id = crypto.randomUUID();
  ids.push(id);
  const dir = path.join(state, 'spool', id);
  fs.mkdirSync(dir, {recursive: true});
  const routes = ['/signin-bug', '/menu-ok'];
  const spec = {
    jobId: id, mode: 'explore', origin: `http://127.0.0.1:${fx.port}`, basePath: '/app', routes, viewports: ['web-desktop', 'web-mobile'], ignoreHTTPSErrors: false,
    allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 3, settleMs: 300, storageTtlMinutes: 25, maxParallelViewports: 1,
    quality: {axe: 'off', vitals: false, headers: false},
    explorer: {maxSteps: 6, startRoutes: routes, allowedPathPrefixes: ['/'], denyActionPattern: 'delete|remove|ban', model: 'test-model', goal: 'Test the sign-in page with a wrong password'},
  };
  const specPath = path.join(dir, 'web-spec.json');
  fs.writeFileSync(specPath, JSON.stringify(spec));
  await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 150_000, stdin: JSON.stringify({modelToken: 'fake-token', gatewayUrl}), nodeArgs: ['--import', 'tsx']});
  const outcomeText = fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8');
  const outcome = JSON.parse(outcomeText);
  const failed = (cls: string) => outcome.assertions.filter((a: any) => a.status === 'failed' && a.probe.defectClass === cls);

  const leaks = failed('technical-error-shown');
  assert.ok(leaks.length >= 1 && leaks.every((a: any) => a.probe.location === '/signin-bug'), 'config leak reported on the sign-in page only');
  assert.match(leaks[0].signature, /VITE_API_URL/);
  const overlays = failed('overlay-covers-heading');
  assert.equal(overlays.length, 1, 'one overlay finding (phone width only)');
  assert.equal(overlays[0].probe.deviceProfile, 'web-mobile');
  assert.match(overlays[0].signature, /Connection Status.*Sign in/);
  assert.equal(outcome.assertions.filter((a: any) => a.status === 'failed' && a.probe.location === '/menu-ok' && /technical|overlay/.test(a.probe.defectClass)).length, 0, 'role=menu, sticky header and "environment" copy are not flagged');

  assert.ok(outcome.coverage.some((c: any) => c.location === '/menu-ok' && c.deviceProfile === 'web-mobile'), 'the negative page was actually probed');
  const trace: any[] = outcome.explorer.trace;
  assert.ok(trace.some(t => t.typed === '[invalid password]') && trace.some(t => t.typed === '[invalid email]'));
  assert.ok(prompts.some(p => p.includes('{{invalid:password}}')), 'the model is told about the placeholder');
  assert.ok(!trace.some(t => t.typed === '[refused]'));
  const typedValues = fx.seen.loginBad;
  assert.ok(typedValues >= 1, 'the wrong password reached the page');
  assert.ok(!/TA-invalid-[0-9a-z]{12}/.test(outcomeText), 'no generated value in the outcome');
  for (const p of prompts) assert.ok(!/TA-invalid-[0-9a-z]{12}/.test(p), 'no generated value in a model prompt');
  for (const f of fs.readdirSync(dir).filter(f => /\.(json|txt|log)$/.test(f))) assert.ok(!/TA-invalid-[0-9a-z]{12}/.test(fs.readFileSync(path.join(dir, f), 'utf8')), f);
});

test('web(): signedOut skips the target login entirely', async () => {
  const id = crypto.randomUUID();
  ids.push(id);
  const job: any = {
    id, project_id: crypto.randomUUID(), fence: 'f',
    input: {mode: 'explore', routes: ['/ok'], useModel: false, maxSteps: 2, signedOut: true, goal: 'check the layout at phone width'},
    project: {targets: [{kind: 'web', id: 'fx', environment: 'local', basePath: '/app', viewports: ['web-desktop', 'web-laptop', 'web-mobile'], routeSeeds: ['/ok'], auth: {role: 'admin', loginScenario: 'scenarios/does-not-exist.ts'},
      explorer: {enabled: true, maxSteps: 8, maxMinutes: 3, allowedPathPrefixes: ['/'], denyActionPattern: 'delete|remove|ban', allowedThirdPartyOrigins: []}}]},
    environment: {name: 'local', kind: 'local', safety: {}, config: {origin: `http://127.0.0.1:${fx.port}`, tls: {allowSelfSigned: false}}},
  };
  const r: any = await web(job);
  assert.equal(r.details.signedOut, true);
  assert.deepEqual(r.details.viewports, ['web-desktop', 'web-mobile'], 'phone viewport added from the goal');
  assert.ok(!r.assertions.some((a: any) => a.probe.defectClass === 'login-failed'));
  await assert.rejects(web({...job, input: {...job.input, signedOut: false}}), /Login scenario|ENOENT/);
});
