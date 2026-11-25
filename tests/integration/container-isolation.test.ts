import {containerEngine} from '../../packages/worker/src/platform/container.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {pinnedImage, runInContainer} from '../../packages/worker/src/runners/container-runner.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures');

test('a hostile script in the restricted container cannot read worker secrets or the network', async () => {
  const image = pinnedImage('job') || pinnedImage('node');
  assert.ok(image, 'pinned job image required');
  const r = await runInContainer({image: image!, workdir: '/f', mounts: [{host: fixtures, target: '/f', mode: 'ro'}], command: ['node', '/f/hostile-child.mjs', '/app'], timeoutMs: 60000});
  assert.equal(r.code, 0, r.stderr);
  const seen = JSON.parse(r.stdout);
  assert.equal(seen.secretReadable, false);
  assert.equal(seen.sawSecret, null);
  const net = await runInContainer({image: image!, workdir: '/', mounts: [], command: ['node', '-e', "fetch('http://1.1.1.1').then(()=>console.log('online'),()=>console.log('offline'))"], timeoutMs: 60000});
  assert.match(net.stdout, /offline/);
});

test('an aborted container job is removed even when its PID-1 workload ignores SIGTERM', async () => {
  const {run} = await import('../../packages/worker/src/runtime.ts');
  const image = pinnedImage('job') || pinnedImage('node');
  const marker = 'ta-abort-probe-' + Math.random().toString(16).slice(2, 10);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 3000);
  const started = Date.now();
  await runInContainer({image: image!, workdir: '/', mounts: [], signal: controller.signal, timeoutMs: 120000, command: ['node', '-e', `/* ${marker} */ process.on('SIGTERM',()=>{}); setTimeout(()=>{},120000)`]});
  const elapsed = (Date.now() - started) / 1000;
  const ps = await run(containerEngine(), ['ps', '-a', '--no-trunc', '--format', '{{.Command}}'], {timeout: 10000});
  assert.ok(!ps.stdout.includes(marker), 'container must be gone');
  assert.ok(elapsed < 20, `aborted job returned after ${elapsed}s`);
});
