import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyFinding, correlationFindings, correlationWindow, needsEnvironmentHost, needsLogCorrelation, readsEnvironmentLogs,
  resolveWorkerRequirements, LOG_CORRELATION_MAX_WINDOW_MS,
} from '../../packages/contracts/src/index.ts';
import {captureWindowLogs} from '../../packages/worker/src/shared/logs.ts';
import {logCorrelate} from '../../packages/worker/src/engines/logs/correlate.ts';
import {queueLogCorrelation, recordLogCorrelation} from '../../apps/coordinator/src/services/results.ts';

// All log lines below are synthetic.
const SRC = '11111111-1111-4111-8111-111111111111';
const BUILD = '22222222-2222-4222-8222-222222222222';
const env = {hostSite: 'contabo', logs: {kind: 'container', engine: 'podman', containers: ['api']}};

test('routing: device job stays on its device; log-correlate follow-up goes to the host site', () => {
  const device = resolveWorkerRequirements({engine: 'mobile-explore', deviceId: 'dev-1', environment: env});
  assert.equal(device.site, undefined);
  assert.equal(device.deviceId, 'dev-1');
  assert.equal(resolveWorkerRequirements({engine: 'log-correlate', environment: env}).site, 'contabo');
  assert.equal(needsEnvironmentHost({engine: 'log-correlate', environment: {hostSite: 'contabo', logs: {kind: 'file'}}}), false);
  // The follow-up does not capture its own job-id logs at the end of the run.
  assert.equal(readsEnvironmentLogs('log-correlate'), false);
});

test('window: margin, clipping and invalid input', () => {
  const w = correlationWindow('2026-12-05T01:00:00.000Z', '2026-12-05T01:10:00.000Z')!;
  assert.deepEqual(w, {sinceIso: '2026-12-05T00:59:00.000Z', untilIso: '2026-12-05T01:11:00.000Z'});
  const long = correlationWindow('2026-12-04T00:00:00.000Z', '2026-12-05T00:00:00.000Z')!;
  assert.equal(Date.parse(long.untilIso) - Date.parse(long.sinceIso), LOG_CORRELATION_MAX_WINDOW_MS);
  assert.equal(correlationWindow('2026-12-05T02:00:00.000Z', '2026-12-05T01:00:00.000Z'), undefined);
  assert.equal(correlationWindow(undefined, 'x'), undefined);
});

test('capture: reads the window with --since/--until, keeps matching lines, redacts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-logcorr-'));
  const calls: string[][] = [];
  const runner = async (_c: string, args: string[]) => {
    calls.push(args);
    return {code: 0, stderr: '', stdout: [
      `INFO GET /api/health 200 run=${SRC}`,
      'INFO unrelated line',
      'ERROR Traceback (most recent call last) token=Bearer eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3.c2lnbmF0dXJlMTIzNDU',
    ].join('\n')};
  };
  const r = (await captureWindowLogs({config: {logs: env.logs}}, {sinceIso: '2026-12-05T00:59:00.000Z', untilIso: '2026-12-05T01:11:00.000Z'}, dir,
    l => l.includes(SRC) || l.includes('ERROR'), {runner}))!;
  assert.deepEqual(calls[0], ['logs', '--since', '2026-12-05T00:59:00.000Z', '--until', '2026-12-05T01:11:00.000Z', 'api']);
  assert.equal(r.lines.length, 2);
  assert.equal(r.status, 'matched');
  const text = fs.readFileSync(r.file, 'utf8');
  assert.ok(!text.includes('eyJhbGciOiJIUzI1'), 'JWT redacted');
  assert.ok(!text.includes('unrelated'));
});

test('classifier: backend, frontend and unknown with evidence pointers', () => {
  const server = ['[api] INFO GET /api/feed 200', '[api] ERROR POST /api/wallet/topup 500 Internal Server Error', '[api] Traceback (most recent call last):'];
  const backend = classifyFinding({id: 'a', text: 'POST /api/wallet/topup returned HTTP 500'}, server);
  assert.equal(backend.side, 'backend');
  assert.deepEqual(backend.serverLines, [1]);
  assert.equal(classifyFinding({id: 'b', text: 'status 500 on submit'}, server).side, 'backend');
  assert.equal(classifyFinding({id: 'c', text: 'HTTP 502 on /api/feed'}, ['[api] INFO GET /api/feed 200']).side, 'unknown');
  assert.equal(classifyFinding({id: 'd', text: 'FlutterError: RenderFlex overflowed by 12 pixels'}, ['[api] INFO GET /api/feed 200']).side, 'frontend');
  assert.equal(classifyFinding({id: 'e', text: 'FATAL EXCEPTION: main'}, []).side, 'frontend');
  assert.equal(classifyFinding({id: 'f', text: 'FATAL EXCEPTION: main'}, server).side, 'unknown');
  assert.equal(classifyFinding({id: 'g', text: 'FATAL EXCEPTION: main'}, [], false).side, 'unknown', 'no logs never proves frontend');
  assert.equal(classifyFinding({id: 'h', text: 'Login button not visible'}, []).side, 'frontend');
  assert.equal(classifyFinding({id: 'i', text: 'something odd'}, []).side, 'unknown');
  assert.ok(backend.reason.length > 0);
});

test('engine: log-correlate passes with sides and status; a failed read is unavailable, not frontend', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-logcorr-'));
  const input = {sourceJobId: SRC, sinceIso: '2026-12-05T00:59:00.000Z', untilIso: '2026-12-05T01:11:00.000Z', runIds: [SRC, BUILD],
    findings: [{id: 'p1', text: 'GET /api/profile returned HTTP 500'}, {id: 'p2', text: 'Unhandled Exception: Null check operator'}]};
  const job = {id: '33333333-3333-4333-8333-333333333333', engine: 'log-correlate', input, environment: {config: env}};
  const ok = async () => ({code: 0, stderr: '', stdout: `ERROR GET /api/profile 500 build=${BUILD}\nTraceback (most recent call last):`});
  const r: any = await logCorrelate(job, undefined, undefined, {runner: ok, dir});
  assert.equal(r.status, 'passed');
  assert.equal(r.details.correlatedLogStatus, 'matched');
  assert.deepEqual(r.details.findingSides.map((s: any) => s.side), ['backend', 'unknown']);
  const bad = async () => ({code: 125, stderr: 'no such container', stdout: ''});
  const r2: any = await logCorrelate(job, undefined, undefined, {runner: bad, dir});
  assert.equal(r2.details.correlatedLogStatus, 'unavailable');
  assert.ok(r2.details.findingSides.every((s: any) => s.side !== 'frontend'));
});

test('coordinator: remote-host result queues one host-routed follow-up; its result merges back', async () => {
  const queries: {sql: string; params: any[]}[] = [];
  const c: any = {query: async (sql: string, params: any[]) => (queries.push({sql, params}), {rows: [], rowCount: 1})};
  const job = {id: SRC, project_id: 'p', engine: 'mobile-explore', environment_id: 'e', data_class: 1, input: {buildJobId: BUILD}, created_at: new Date().toISOString()};
  const clean = {status: 'failed', summary: 'x', assertions: [{probe: {key: 'k1'}, status: 'failed', title: 'GET /api/feed HTTP 500'}],
    details: {correlatedLogStatus: 'remote-host', correlatedLogHost: 'contabo', correlatedLogWindow: {startIso: '2026-12-05T01:00:00.000Z', endIso: '2026-12-05T01:10:00.000Z'}}};
  assert.equal(needsLogCorrelation(job, clean), true);
  assert.equal(needsLogCorrelation({...job, engine: 'log-correlate'}, clean), false);
  assert.deepEqual(correlationFindings(clean), [{id: 'k1', text: 'GET /api/feed HTTP 500'}]);
  await queueLogCorrelation(c, job, clean);
  const ins = queries.find(q => q.sql.includes("'log-correlate'"))!;
  const input = ins.params[2];
  assert.equal(input.sourceJobId, SRC);
  assert.deepEqual(input.runIds, [SRC, BUILD]);
  assert.equal(input.sinceIso, '2026-12-05T00:59:00.000Z');
  assert.equal(ins.params[3], 'e');
  assert.equal(ins.params[4], 1, 'inherits the data class');
  queries.length = 0;
  await recordLogCorrelation(c, {id: 'f', project_id: 'p', input: {sourceJobId: SRC}},
    {status: 'passed', details: {correlatedLogStatus: 'matched', correlatedLogLines: 3, findingSides: [{findingId: 'k1', side: 'backend'}]}});
  const upd = queries.find(q => q.sql.startsWith('UPDATE jobs'))!;
  assert.equal(upd.params[0], SRC);
  assert.equal(upd.params[2], 'p');
  const patch = JSON.parse(upd.params[1]);
  assert.equal(patch.correlatedLogStatus, 'matched');
  assert.equal(patch.findingSides[0].side, 'backend');
});
