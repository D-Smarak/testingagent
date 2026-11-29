import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {runNodeChild, scriptTrust} from '../../packages/worker/src/runners/process-runner.ts';
import {runInContainer} from '../../packages/worker/src/runners/container-runner.ts';
import {browser} from '../../packages/worker/src/engines/playwright.ts';
import {root, state} from '../../packages/worker/src/config.ts';
import {baseEnv} from '../../packages/worker/src/runtime.ts';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/hostile-child.mjs');

test('process runner child does not inherit worker environment and gets a private HOME', async () => {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-runner-'));
  process.env.TA_FAKE_SECRET = 'canary-' + crypto.randomUUID();
  process.env.OPENROUTER_API_KEY = 'sk-or-v1-fake-canary-value-0000';
  try {
    const r = await runNodeChild(fixture, [root], {jobDir, timeoutMs: 20000});
    const seen = JSON.parse(r.stdout);
    assert.equal(seen.sawSecret, null);
    assert.ok(!seen.keys.includes('OPENROUTER_API_KEY'));
    assert.ok(seen.home.startsWith(jobDir));
  } finally {
    delete process.env.TA_FAKE_SECRET;
    delete process.env.OPENROUTER_API_KEY;
    fs.rmSync(jobDir, {recursive: true, force: true});
  }
});

test('subprocess env allowlist drops arbitrary caller variables', () => {
  const filtered = baseEnv({PATH: '/bin', HOME: '/h', AWS_SECRET_ACCESS_KEY: 'x', OPENROUTER_API_KEY: 'y', TESTINGAGENT_SERVER: 'http://127.0.0.1:18401', LC_ALL: 'C'});
  assert.deepEqual(Object.keys(filtered).sort(), ['HOME', 'LC_ALL', 'PATH', 'TESTINGAGENT_SERVER']);
});

test('subprocess env allowlist keeps the coordinator origins that compose reads at up time', () => {
  const origins = {TA_PUBLIC_URL: 'https://ta.example.ts.net', TA_ALLOWED_ORIGINS: 'https://ta.example.ts.net,http://127.0.0.1:18401'};
  const filtered = baseEnv({...origins, TA_DATABASE_PASSWORD: 'x', TA_ADMIN_TOKEN: 'y'});
  assert.deepEqual(filtered, origins);
});

test('scripts outside reviewed TestingAgent paths are untrusted and refused by the process runner', async () => {
  assert.equal(scriptTrust(path.join(root, 'fixtures/web/check.mjs')), 'trusted');
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-untrusted-')), 'check.mjs');
  fs.writeFileSync(outside, 'export async function check(){ throw Error("must never run") }');
  assert.equal(scriptTrust(outside), 'untrusted');
  const id = crypto.randomUUID();
  try {
    const result = await browser({id, project: {baseUrl: 'http://127.0.0.1:9', browserTest: outside}, input: {}});
    assert.equal(result.status, 'blocked');
    assert.equal((result.details as any).runner, 'refused');
  } finally {
    fs.rmSync(path.join(state, 'spool', id), {recursive: true, force: true});
    fs.rmSync(path.dirname(outside), {recursive: true, force: true});
  }
});

test('container runner refuses to mount secret directories', async () => {
  await assert.rejects(() => runInContainer({image: 'unused', command: ['true'], workdir: '/', mounts: [{host: path.join(root, '.secrets'), target: '/s', mode: 'ro'}]}), /Secret directories/);
});
