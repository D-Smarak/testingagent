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
import {sessionSecretResolver} from '../../packages/worker/src/shared/session-secrets.ts';
// @ts-ignore fixture is plain JS
import {start} from '../../fixtures/web-phase-a/server.mjs';

/**
 * The web explorer types a session secret into a login form through a scripted fake model gateway. The fake value must
 * never appear in the model prompts, the outcome, the trace, the notes, the spec or any text evidence file.
 */
const VALUE = 'fake-pass-123';
const here = path.dirname(fileURLToPath(import.meta.url));
const child = path.resolve(here, '../../packages/worker/src/engines/web/matrix-child.ts');
let fx: any;
let gateway: http.Server;
let gatewayUrl = '';
const prompts: string[] = [];
const ids: string[] = [];

// Scripted model: first tries a literal password into the password field (must be refused), then types for real, then signs in.
const script = [
  {match: /^textbox:Login password:/, text: 'hunter2-literal'},
  {match: /^textbox:Email:/, text: 'qa@example.com'},
  {match: /^textbox:Login password:/, text: '{{secret:Login password}}'},
  {match: /^button:Sign in:/},
];
let step = 0;

before(async () => {
  fx = await start();
  gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d)).on('end', () => {
      prompts.push(body);
      const parsed = JSON.parse(body);
      const enumIds: string[] = parsed.tools[0].function.parameters.properties.actionId.enum;
      const wanted = script[Math.min(step, script.length - 1)];
      const id = enumIds.find(i => wanted.match.test(i)) ?? enumIds[0];
      step++;
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({choices: [{message: {tool_calls: [{function: {name: 'choose_action', arguments: JSON.stringify({actionId: id, reason: 'test', text: (wanted as any).text, suspicion: 'The form looks odd'})}}]}}]}));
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

const textFiles = (dir: string): string[] => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory() ? (e.name === 'runner-home' ? [] : textFiles(path.join(dir, e.name))) : /\.(json|txt|log|har)$/.test(e.name) ? [path.join(dir, e.name)] : []);

test('explorer logs in with {{secret:NAME}}: the value reaches only the page and never any prompt, outcome, trace or file', async () => {
  const id = crypto.randomUUID();
  ids.push(id);
  const dir = path.join(state, 'spool', id);
  fs.mkdirSync(dir, {recursive: true});
  const spec = {
    jobId: id, mode: 'explore', origin: `http://127.0.0.1:${fx.port}`, basePath: '/app', routes: ['/login'], viewports: ['web-desktop'], ignoreHTTPSErrors: false,
    allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 2, settleMs: 300, storageTtlMinutes: 25, maxParallelViewports: 1,
    quality: {axe: 'off', vitals: false, headers: false},
    explorer: {maxSteps: 8, startRoutes: ['/login'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete|remove|ban', model: 'test-model', goal: 'Sign in', secrets: [{name: 'Login password', kind: 'password'}]},
  };
  const specPath = path.join(dir, 'web-spec.json');
  fs.writeFileSync(specPath, JSON.stringify(spec));
  const stdin = JSON.stringify({modelToken: 'fake-token', gatewayUrl, sessionSecrets: [{name: 'Login password', kind: 'password', value: VALUE}]});
  await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 120_000, stdin, nodeArgs: ['--import', 'tsx']});
  const outcomeText = fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8');
  const outcome = JSON.parse(outcomeText);
  const trace: any[] = outcome.explorer.trace;

  assert.equal(fx.seen.loginOk, 1, 'the real value reached the page and signed in');
  assert.equal(fx.seen.loginBad, 0, 'the literal password was never typed');
  assert.ok(trace.some(t => t.typed === '[refused]'), 'a literal into a password field is refused');
  assert.ok(trace.some(t => t.typed === '{{secret:Login password}}'), 'the trace keeps the placeholder');
  assert.ok(prompts.length >= 3 && prompts.some(p => p.includes('{{secret:Login password}}')), 'the prompt lists the secret by name');
  for (const p of prompts) assert.ok(!p.includes(VALUE), 'no prompt carries the value (page echoes it in the DOM)');
  assert.ok(prompts.some(p => p.includes('[SECRET:Login password]')), 'the page echo reached the prompt only in scrubbed form');
  assert.ok(!outcomeText.includes(VALUE));
  assert.equal(outcome.explorer.suspicions[0].screenshot, undefined);
  assert.deepEqual(outcome.files.filter((f: string) => /suspicion|goal-reached/.test(f)), [], 'no picture of a page that may show a secret');
  for (const file of textFiles(dir)) assert.ok(!fs.readFileSync(file, 'utf8').includes(VALUE), `${path.relative(dir, file)} is free of the value`);
  assert.ok(!trace.some(t => /dead|"Sign in"/.test(String(t.typed))), 'typing is never a dead control');
  assert.equal(outcome.assertions.filter((a: any) => a.probe.defectClass === 'dead-control' && /textbox/.test(a.signature ?? '')).length, 0);
});

test('web(): attached secrets are resolved through the broker seam, scrubbed from the result and released afterwards', async () => {
  const id = crypto.randomUUID();
  ids.push(id);
  const original = sessionSecretResolver.resolve;
  let resolved = 0;
  sessionSecretResolver.resolve = async () => (resolved++, {name: 'Login password', kind: 'password', value: VALUE});
  try {
    const job: any = {
      id, project_id: crypto.randomUUID(), fence: 'f',
      input: {mode: 'explore', routes: ['/login'], useModel: false, maxSteps: 3, sessionSecrets: [{id: crypto.randomUUID(), name: 'Login password', kind: 'password'}]},
      project: {targets: [{kind: 'web', id: 'fx', environment: 'local', basePath: '/app', viewports: ['web-desktop'], routeSeeds: ['/login'],
        explorer: {enabled: true, maxSteps: 8, maxMinutes: 3, allowedPathPrefixes: ['/'], denyActionPattern: 'delete|remove|ban', allowedThirdPartyOrigins: []}}]},
      environment: {name: 'local', kind: 'local', safety: {}, config: {origin: `http://127.0.0.1:${fx.port}`, tls: {allowSelfSigned: false}}},
    };
    const r: any = await web(job);
    assert.equal(resolved, 1);
    assert.ok(!JSON.stringify(r).includes(VALUE));
    const spec = fs.readFileSync(path.join(state, 'spool', id, 'web-spec.json'), 'utf8');
    assert.ok(!spec.includes(VALUE), 'the spec file carries names only');
    assert.match(spec, /Login password/);
  } finally {
    sessionSecretResolver.resolve = original;
  }
});
