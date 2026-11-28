import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {workerConfig} from '../../packages/worker/src/config.ts';
import {captureCorrelatedLogs, logEngine, type LogRunner} from '../../packages/worker/src/shared/logs.ts';
import {collectCorrelatedApiTraffic} from '../../packages/worker/src/engines/flutter/explore-oracles.ts';

const RUN = '0b6f2c1e-8d3a-4b7f-9e21-5a4c3d2e1f00';
const env = (engine: string, containers = ['nepolive_ta_api', 'nepolive_ta_nginx']) => ({config: {logs: {kind: 'container', engine, containers}}});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ta-logs-'));

/** Fake runner: records calls; `respond(container)` returns a result or throws. */
function fake(respond: (container: string) => {code: number; stdout: string; stderr: string}) {
  const calls: {command: string; args: string[]}[] = [];
  const runner: LogRunner = async (command, args) => {
    calls.push({command, args});
    return respond(args.at(-1)!);
  };
  return {calls, runner};
}

function withEngine<T>(engine: 'podman' | 'docker', fn: () => Promise<T>) {
  const saved = workerConfig.containerEngine;
  workerConfig.containerEngine = engine;
  return fn().finally(() => { workerConfig.containerEngine = saved; });
}

test('engine selection: auto follows the worker configured engine in both readers; explicit engine is honoured', async () => {
  for (const configured of ['docker', 'podman'] as const) {
    await withEngine(configured, async () => {
      assert.equal(logEngine({engine: 'auto'}), configured);
      assert.equal(logEngine({}), configured);
      const a = fake(() => ({code: 0, stdout: '', stderr: ''}));
      await captureCorrelatedLogs(env('auto'), RUN, tmp(), {runner: a.runner});
      assert.deepEqual(a.calls.map(c => c.command), [configured, configured]);
      const b = fake(() => ({code: 0, stdout: '', stderr: ''}));
      const t = await collectCorrelatedApiTraffic({env: env('auto'), appRunId: RUN, sinceIso: '2026-11-28T00:00:00Z', liveOps: [], runner: b.runner});
      assert.deepEqual(b.calls.map(c => c.command), [configured, configured]);
      assert.equal(t.backendLogs.engine, configured);
    });
  }
  await withEngine('docker', async () => {
    assert.equal(logEngine({engine: 'podman'}), 'podman');
    const b = fake(() => ({code: 0, stdout: '', stderr: ''}));
    await collectCorrelatedApiTraffic({env: env('podman'), appRunId: RUN, sinceIso: 'x', liveOps: [], runner: b.runner});
    assert.deepEqual(b.calls.map(c => c.command), ['podman', 'podman']);
  });
});

test('same containers and windows as before: post-job 72h default / caller since, explore sinceIso; invalid names skipped', async () => {
  const a = fake(() => ({code: 0, stdout: '', stderr: ''}));
  await captureCorrelatedLogs(env('docker', ['nepolive_ta_api', 'bad name;rm', 'nepolive_ta_chat']), RUN, tmp(), {since: '6h', runner: a.runner});
  assert.deepEqual(a.calls.map(c => c.args), [['logs', '--since', '6h', 'nepolive_ta_api'], ['logs', '--since', '6h', 'nepolive_ta_chat']]);
  const d = fake(() => ({code: 0, stdout: '', stderr: ''}));
  await captureCorrelatedLogs(env('docker', ['nepolive_ta_api']), RUN, tmp(), {runner: d.runner});
  assert.deepEqual(d.calls[0].args, ['logs', '--since', '72h', 'nepolive_ta_api']);
  const b = fake(() => ({code: 0, stdout: '', stderr: ''}));
  await collectCorrelatedApiTraffic({env: env('docker', Array.from({length: 12}, (_, i) => `c${i}`)), appRunId: RUN, sinceIso: '2026-11-28T01:02:03Z', liveOps: [], runner: b.runner});
  assert.equal(b.calls.length, 10);
  assert.deepEqual(b.calls[0].args, ['logs', '--since', '2026-11-28T01:02:03Z', 'c0']);
});

test('a failing read is unavailable (secret-free reason), never an empty success', async () => {
  const secret = 'Error: password=hunter2 token sk-or-v1-abcdefghijklmnop no such container';
  const a = fake(c => (c === 'nepolive_ta_api' ? {code: 125, stdout: '', stderr: secret} : {code: 0, stdout: '', stderr: ''}));
  const dir = tmp();
  const logs = await captureCorrelatedLogs(env('docker'), RUN, dir, {runner: a.runner});
  assert.equal(logs?.status, 'unavailable');
  assert.deepEqual(logs?.failures, [{container: 'nepolive_ta_api', reason: 'exit code 125'}]);
  assert.equal(logs?.lines, 0);

  const thrower: LogRunner = async () => { throw Object.assign(Error('spawn docker ENOENT ' + secret), {code: 'ENOENT'}); };
  const t = await collectCorrelatedApiTraffic({env: env('docker'), appRunId: RUN, sinceIso: 'x', liveOps: [], runner: thrower});
  assert.equal(t.backendLogs.status, 'unavailable');
  assert.deepEqual(t.backendLogs.failures, [{container: 'nepolive_ta_api', reason: 'spawn failed (ENOENT)'}, {container: 'nepolive_ta_nginx', reason: 'spawn failed (ENOENT)'}]);
  assert.equal(t.serverErrors.length, 0);
  assert.doesNotMatch(JSON.stringify([logs, t.backendLogs]), /hunter2|sk-or|no such container/);

  const e = fake(() => ({code: 1, stdout: '', stderr: secret}));
  const t2 = await collectCorrelatedApiTraffic({env: env('docker'), appRunId: RUN, sinceIso: 'x', liveOps: [], runner: e.runner});
  assert.equal(t2.backendLogs.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(t2), /hunter2|sk-or|no such container/);
});

test('a successful empty read is no-matching-lines; no log source is not-configured', async () => {
  const a = fake(() => ({code: 0, stdout: 'unrelated line\nother run 11111111-2222-3333-4444-555555555555', stderr: ''}));
  const logs = await captureCorrelatedLogs(env('docker'), RUN, tmp(), {runner: a.runner});
  assert.equal(logs?.status, 'no-matching-lines');
  assert.deepEqual(logs?.failures, []);
  const t = await collectCorrelatedApiTraffic({env: env('docker'), appRunId: RUN, sinceIso: 'x', liveOps: [], runner: a.runner});
  assert.deepEqual(t.backendLogs, {status: 'no-matching-lines', engine: 'docker'});
  const none = fake(() => ({code: 0, stdout: '', stderr: ''}));
  const t3 = await collectCorrelatedApiTraffic({env: {config: {logs: {kind: 'none'}}}, appRunId: RUN, sinceIso: 'x', liveOps: [], runner: none.runner});
  assert.deepEqual(t3.backendLogs, {status: 'not-configured'});
  assert.equal(none.calls.length, 0);
});

test('success path unchanged: matching lines redacted, truncated and attributed per container', async () => {
  const access = `2026-11-28T01:00:00Z testingagent request method=POST path=/api/v1/orders status=500 duration_ms=42 testingagent_run=${RUN}`;
  const a = fake(c => (c === 'nepolive_ta_api'
    ? {code: 0, stdout: `noise\n${access}\nmail person@example.com run=${RUN} ${'x'.repeat(3000)}`, stderr: `stderr ${RUN}`}
    : {code: 0, stdout: '', stderr: ''}));
  const dir = tmp();
  const logs = await captureCorrelatedLogs(env('docker'), RUN, dir, {runner: a.runner});
  assert.equal(logs?.status, 'matched');
  assert.equal(logs?.lines, 3);
  const written = fs.readFileSync(path.join(dir, 'correlated-logs.txt'), 'utf8').split('\n');
  assert.equal(written.length, 3);
  assert.ok(written.every(l => l.startsWith('[nepolive_ta_api] ')));
  assert.match(written[1], /\[REDACTED-EMAIL\]/);
  assert.equal(written[1].length, '[nepolive_ta_api] '.length + 2000);

  const t = await collectCorrelatedApiTraffic({env: env('docker'), appRunId: RUN, sinceIso: 'x', liveOps: [{method: 'POST', path: '/api/v1/orders'}], runner: a.runner});
  assert.equal(t.backendLogs.status, 'matched');
  assert.equal(t.serverErrors.length, 1);
  assert.equal(t.serverErrors[0].status, 500);
  assert.equal(t.serverErrors[0].container, 'nepolive_ta_api');
  assert.equal(t.sampleLines.length, 1);
});
