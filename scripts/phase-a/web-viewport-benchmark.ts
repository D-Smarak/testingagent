import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {runNodeChild} from '../../packages/worker/src/runners/process-runner.ts';
import {availableMemoryBytes} from '../../packages/worker/src/platform/memory.ts';
import type {WebOutcome, WebSpec} from '../../packages/worker/src/engines/web/types.ts';

const out = path.resolve('.state/reports/phase-a/overnight', 'web-viewport-' + new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(out, {recursive: true, mode: 0o700});
let logins = 0;
const router = createServer((request, response) => {
  if (request.method === 'POST' && request.url === '/fixture/login') {
    logins++;
    response.setHeader('set-cookie', 'fixture_session=granted; HttpOnly; SameSite=Lax; Path=/');
    response.writeHead(204).end();
  } else if (request.headers.cookie?.includes('fixture_session=granted')) {
    response.setHeader('content-type', 'text/html');
    response.end('<html lang="en"><head><title>Fixture</title></head><body><main><h1>Signed in</h1></main></body></html>');
  } else {
    response.writeHead(302, {location: '/fixture/login'}).end();
  }
});
router.listen(0, '127.0.0.1');
await once(router, 'listening');
const address = router.address();
assert.ok(address && typeof address !== 'string');
const rows: {
  label: string; elapsedMs: number; availableMiB: number; logins: number;
  matrix: WebOutcome['matrix']; failures: number;
}[] = [];
const summary = {limits: {parallelMinimumMiB: 5120}, rows};
try {
  for (const [label, concurrency, cache] of [['serial', 1, 'serial'], ['parallel', 2, 'parallel'], ['parallel-warm-auth', 2, 'parallel']] as const) {
    const dir = path.join(out, label);
    fs.mkdirSync(dir, {mode: 0o700});
    const spec: WebSpec = {
      jobId: randomUUID(), mode: 'matrix', origin: `http://127.0.0.1:${address.port}`, basePath: '/fixture',
      routes: ['/a', '/b', '/c'], viewports: ['web-desktop', 'web-laptop', 'web-tablet', 'web-mobile'],
      ignoreHTTPSErrors: false, allowedThirdParty: [], forbiddenExternalHosts: [], maxMinutes: 2, settleMs: 1000,
      storageStatePath: path.join(out, 'private-' + cache + '.json'), storageTtlMinutes: 25, maxParallelViewports: concurrency,
      login: {scenario: path.resolve('fixtures/web-phase-a/benchmark-login.mjs')}, quality: {axe: 'off', headers: false, vitals: false}, outDir: dir,
    };
    const specPath = path.join(dir, 'benchmark-input.json');
    fs.writeFileSync(specPath, JSON.stringify(spec));
    const before = logins;
    const start = performance.now();
    const availableMiB = Math.floor(availableMemoryBytes() / (1024 * 1024));
    const run = await runNodeChild(path.resolve('packages/worker/src/engines/web/matrix-child.ts'), [specPath], {
      jobDir: dir, nodeArgs: ['--import', 'tsx'], timeoutMs: 120_000, stdin: JSON.stringify({credentials: {role: 'fixture'}}),
    });
    assert.equal(run.code, 0, run.stderr);
    const ended = performance.now();
    const outcome: WebOutcome = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
    const result = {label, elapsedMs: Math.round(ended - start), availableMiB, logins: logins - before, matrix: outcome.matrix,
      failures: outcome.assertions.filter(a => a.status === 'failed').length};
    rows.push(result);
    assert.equal(result.logins, label === 'parallel-warm-auth' ? 0 : 1);
    assert.equal(outcome.matrix?.completedProbes, 12);
    assert.equal(result.failures, 0);
    console.log(JSON.stringify(result));
  }
} finally {
  for (const id of ['serial', 'parallel']) fs.rmSync(path.join(out, 'private-' + id + '.json'), {force: true});
  await new Promise<void>(resolve => router.close(() => resolve()));
  fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2));
}
console.log(path.relative(process.cwd(), path.join(out, 'summary.json')));
