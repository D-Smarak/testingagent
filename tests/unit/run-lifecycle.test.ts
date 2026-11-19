import test from 'node:test';
import assert from 'node:assert/strict';
import {run} from '../../packages/worker/src/runtime.ts';

test('run() resolves even when a leaked descendant keeps the output pipes open', async () => {
  const started = Date.now();
  const r = await run('bash', ['-c', 'sleep 30 & echo started'], {timeout: 60000});
  const elapsed = (Date.now() - started) / 1000;
  assert.equal(r.code, 0);
  assert.match(r.stdout, /started/);
  assert.ok(elapsed < 10, `run() took ${elapsed}s`);
});

test('abort terminates the whole job process group promptly', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1000);
  const started = Date.now();
  await run('bash', ['-c', 'trap "" TERM; sleep 60'], {timeout: 60000, signal: controller.signal});
  assert.ok((Date.now() - started) / 1000 < 12);
});
