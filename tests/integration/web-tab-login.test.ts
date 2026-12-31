import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {state} from '../../packages/worker/src/config.ts';
import {runNodeChild} from '../../packages/worker/src/runners/process-runner.ts';

/**
 * An app that keeps its session in the tab (sessionStorage). Saved browser state cannot carry such a
 * session, so every browser context must sign in itself, and a role that cannot sign in must not count as tested.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const child = path.resolve(here, '../../packages/worker/src/engines/web/matrix-child.ts');
const PASSWORD = 'fake-tab-pass-77';
const page = (body: string) => `<!doctype html><html lang="en"><title>Fixture</title><body>${body}</body></html>`;
const guarded = page(`<h1 id="h"></h1><a href="/one">One</a> <a href="/two">Two</a>
  <script>if (!sessionStorage.getItem('session')) location.replace('/login'); else document.title = document.getElementById('h').textContent = 'Signed in ' + location.pathname;</script>`);
const loginPage = page(`<h1>Sign in</h1><label>Password <input type="password"></label><button>Sign in</button>
  <script>document.querySelector('button').onclick = () => {
    if (document.querySelector('input').value !== '${PASSWORD}') return;
    sessionStorage.setItem('session', '1'); location.assign('/home');
  }</script>`);
let server: http.Server;
let logins = 0;
const dirs: string[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/login') logins++;
    res.writeHead(200, {'content-type': 'text/html'}).end(req.url === '/login' ? loginPage : guarded);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
});
after(() => {
  server.close();
  for (const dir of dirs) fs.rmSync(dir, {recursive: true, force: true});
});

async function run(password: string, extra: object = {}) {
  const id = crypto.randomUUID();
  const dir = path.join(state, 'spool', id);
  dirs.push(dir);
  fs.mkdirSync(dir, {recursive: true});
  const spec = {
    jobId: id, mode: 'matrix', origin: `http://127.0.0.1:${(server.address() as any).port}`, basePath: '/', routes: ['/one', '/two'], viewports: ['web-desktop', 'web-mobile'],
    ignoreHTTPSErrors: false, allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 2, settleMs: 100, storageTtlMinutes: 25, maxParallelViewports: 1,
    quality: {axe: 'off', vitals: false, headers: false},
    login: {scenario: path.resolve(here, '../fixtures/tab-login.mjs'), role: 'customer', perContext: true}, ...extra,
  };
  const specPath = path.join(dir, 'web-spec.json');
  fs.writeFileSync(specPath, JSON.stringify(spec));
  const r = await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 120_000, stdin: JSON.stringify({credentials: {email: 'a@example.com', password}}), nodeArgs: ['--import', 'tsx']});
  assert.ok(fs.existsSync(path.join(dir, 'outcome.json')), r.stderr);
  const files = fs.readdirSync(dir).filter(f => /\.(json|har)$/.test(f));
  assert.ok(!files.some(f => f.startsWith('raw-')), 'no unredacted recording stays behind');
  for (const f of files) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes(PASSWORD), f);
  return JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
}

test('a tab-scoped session: every width signs in itself and the pages stay signed in', async () => {
  logins = 0;
  const outcome = await run(PASSWORD);
  assert.equal(logins, 2);
  assert.deepEqual(outcome.assertions.filter((a: any) => a.status === 'failed'), []);
  assert.equal(outcome.assertions.filter((a: any) => a.probe.defectClass === 'login-failed').length, 2);
  assert.equal(outcome.matrix.truncated, false);
  assert.equal(outcome.matrix.completedProbes, 4);
});

test('the explorer keeps the tab-scoped session too', async () => {
  const outcome = await run(PASSWORD, {mode: 'explore', viewports: ['web-desktop'], routes: ['/one'], explorer: {maxSteps: 3, startRoutes: ['/one'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete'}});
  assert.deepEqual(outcome.explorer.routes.sort(), ['/one', '/two']);
});

test('a role that cannot sign in is reported once per width and never counts as tested', async () => {
  const outcome = await run('wrong');
  const failed = outcome.assertions.filter((a: any) => a.status === 'failed');
  assert.deepEqual(failed.map((a: any) => a.probe.defectClass), ['login-failed', 'login-failed']);
  assert.match(failed[0].title, /customer/);
  assert.equal(outcome.coverage.length, 0);
  assert.equal(outcome.matrix.truncated, true);
  assert.equal(outcome.matrix.completedProbes, 0);
});
