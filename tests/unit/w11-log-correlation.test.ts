import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyFinding, correlationFindings, correlationWindow, environmentSchema, jobEligibleForWorker, logCorrelationInputSchema,
  needsEnvironmentHost, needsLogCorrelation, readsEnvironmentLogs,
  resolveWorkerRequirements, LOG_CORRELATION_MAX_WINDOW_MS,
} from '../../packages/contracts/src/index.ts';
import {captureWindowLogs, readContainerLogs, type LogRunner} from '../../packages/worker/src/shared/logs.ts';
import {logCorrelate} from '../../packages/worker/src/engines/logs/correlate.ts';
import {completeJob, finalizeEvidence} from '../../apps/coordinator/src/services/results.ts';

// All log lines below are synthetic.
const SRC = '11111111-1111-4111-8111-111111111111';
const BUILD = '22222222-2222-4222-8222-222222222222';
const env = {hostSite: 'contabo', logs: {kind: 'container', engine: 'podman', containers: ['api']}};
const helperLogs = {...env.logs, helper: 'ta-staging-logs'};
const window = {sinceIso: '2026-12-05T00:59:00.000Z', untilIso: '2026-12-05T01:11:00.000Z'};

test('routing: device job stays on its device; log-correlate follow-up goes to the host site', () => {
  const device = resolveWorkerRequirements({engine: 'mobile-explore', deviceId: 'dev-1', environment: env});
  assert.equal(device.site, undefined);
  assert.equal(device.deviceId, 'dev-1');
  assert.equal(resolveWorkerRequirements({engine: 'log-correlate', environment: env}).site, 'contabo');
  const followUp = {engine: 'log-correlate', environment: env};
  assert.equal(jobEligibleForWorker({id: 'mac', site: 'mac-lab'}, followUp), false);
  assert.equal(jobEligibleForWorker({id: 'host', site: 'contabo'}, followUp), true);
  assert.equal(jobEligibleForWorker({id: 'mac', site: 'mac-lab'}, {...followUp, environment: {logs: env.logs}}), false);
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
  assert.equal(logCorrelationInputSchema.safeParse({
    sourceJobId: SRC, runIds: [SRC], sinceIso: w.untilIso, untilIso: w.sinceIso,
  }).success, false);
  assert.equal(logCorrelationInputSchema.safeParse({
    sourceJobId: SRC, runIds: [SRC], sinceIso: long.sinceIso, untilIso: w.untilIso,
  }).success, false);
});

test('capture: reads the window with --since/--until, keeps matching lines, redacts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-logcorr-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const calls: string[][] = [];
  const runner: LogRunner = async (command, args) => {
    calls.push([command, ...args]);
    return {code: 0, stderr: '', stdout: [
      `INFO GET /api/health 200 run=${SRC}`,
      'INFO unrelated line',
      'ERROR Traceback (most recent call last) token=Bearer eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3.c2lnbmF0dXJlMTIzNDU',
    ].join('\n')};
  };
  const r = (await captureWindowLogs({config: {logs: env.logs}}, {sinceIso: '2026-12-05T00:59:00.000Z', untilIso: '2026-12-05T01:11:00.000Z'}, dir,
    l => l.includes(SRC) || l.includes('ERROR'), {runner}))!;
  assert.deepEqual(calls, [['podman', 'logs', '--since', '2026-12-05T00:59:00.000Z', '--until', '2026-12-05T01:11:00.000Z', 'api']]);
  assert.equal(r.lines.length, 2);
  assert.equal(r.status, 'matched');
  const text = fs.readFileSync(r.file, 'utf8');
  assert.ok(!text.includes('eyJhbGciOiJIUzI1'), 'JWT redacted');
  assert.ok(!text.includes('unrelated'));
});

test('container-log config only accepts the approved helper', () => {
  const config = {name: 'synthetic', kind: 'qa', origin: 'http://localhost:8080'};
  const {logs} = environmentSchema.parse({...config, logs: helperLogs});
  assert.equal(logs.kind, 'container');
  assert.equal(logs.helper, 'ta-staging-logs');
  assert.equal(environmentSchema.safeParse({...config, logs: {...helperLogs, helper: '/usr/local/sbin/other-helper'}}).success, false);
});

test('capture: calls the fixed helper with the exact window and redacts its output', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-logcorr-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const calls: string[][] = [];
  const runner: LogRunner = async (command, args) => {
    calls.push([command, ...args]);
    return {code: 0, stdout: 'ERROR contact tester@example.com', stderr: ''};
  };
  const logs = await captureWindowLogs({config: {logs: helperLogs}}, window, dir, line => line.startsWith('ERROR'), {runner});
  assert.deepEqual(calls, [['sudo', '-n', '/usr/local/sbin/ta-staging-logs', 'api', window.sinceIso, window.untilIso]]);
  assert.equal(logs?.status, 'matched');
  assert.equal(fs.readFileSync(logs.file, 'utf8'), '[api] ERROR contact [REDACTED-EMAIL]');
});

test('helper refuses missing or invalid UTC bounds without invoking the runner', async () => {
  const calls: string[] = [];
  const runner: LogRunner = async command => {
    calls.push(command);
    return {code: 0, stdout: '', stderr: ''};
  };
  const invalidWindows = [
    [window.sinceIso, undefined],
    ['72h', window.untilIso],
    ['2026-12-05T06:44:00.000+05:45', window.untilIso],
    [window.untilIso, window.sinceIso],
  ] as const;
  for (const [since, until] of invalidWindows) {
    const result = await readContainerLogs(helperLogs, since, () => {}, {timeoutMs: 1000, until, runner});
    assert.deepEqual(result.read, []);
    assert.deepEqual(result.failures, [{container: 'api', reason: 'helper requires a valid UTC log window'}]);
  }
  assert.deepEqual(calls, []);
});

test('helper refusal and spawn errors are recorded as log read failures', async () => {
  const calls: string[] = [];
  const denied: LogRunner = async command => {
    calls.push(command);
    return {code: 1, stdout: '', stderr: 'sudo: a password is required'};
  };
  const missing: LogRunner = async command => {
    calls.push(command);
    throw Object.assign(Error('spawn failed'), {code: 'ENOENT'});
  };
  for (const [runner, reason] of [[denied, 'exit code 1'], [missing, 'spawn failed (ENOENT)']] as const) {
    const result = await readContainerLogs(helperLogs, window.sinceIso, () => {}, {timeoutMs: 1000, until: window.untilIso, runner});
    assert.deepEqual(result.read, []);
    assert.deepEqual(result.failures, [{container: 'api', reason}]);
  }
  assert.deepEqual(calls, ['sudo', 'sudo']);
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
  assert.equal(classifyFinding({id: 'j', text: 'HTTP 500 on /api/feed'}, [
    '[api] ERROR POST /api/feed-other HTTP 500',
  ]).side, 'unknown', 'an error for a different endpoint cannot corroborate the finding');
  assert.equal(classifyFinding({id: 'k', text: 'HTTP 403 on /api/feed'}, [
    '[api] INFO testingagent request method=GET path=/api/feed status=403 duration_ms=2',
  ]).side, 'unknown', 'a normal denial does not establish a backend defect');
  assert.equal(classifyFinding({id: 'l', text: 'Flutter runtime emitted 1 disposed-state error(s)'}, []).side, 'frontend');
  assert.equal(classifyFinding({id: 'm', text: 'FATAL EXCEPTION: main'}, [
    '[api] INFO testingagent request method=GET path=/api/feed status=403 duration_ms=2',
  ]).side, 'unknown', 'an HTTP error makes a frontend-only classification inconclusive');
  const reported = correlationFindings({
    assertions: [{status: 'failed', probe: {defectClass: 'uncaught-exception'}}],
    details: {findings: [{message: 'GET /api/feed got HTTP 502'}]},
  });
  assert.deepEqual(reported.map(finding => finding.id), ['assertions[0]', 'details.findings[0]']);
  assert.equal(classifyFinding(reported[0], []).side, 'frontend');
});

test('engine: log-correlate passes with sides and status; a failed read is unavailable, not frontend', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-logcorr-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const input = {sourceJobId: SRC, sinceIso: '2026-12-05T00:59:00.000Z', untilIso: '2026-12-05T01:11:00.000Z', runIds: [SRC, BUILD],
    findings: [{id: 'p1', text: 'GET /api/profile returned HTTP 500'}, {id: 'p2', text: 'Unhandled Exception: Null check operator'}]};
  const job = {id: '33333333-3333-4333-8333-333333333333', engine: 'log-correlate', input, environment: {config: env}};
  const ok = async () => ({code: 0, stderr: '', stdout: `ERROR GET /api/profile 500 build=${BUILD}\nTraceback (most recent call last):`});
  await assert.rejects(logCorrelate(job, undefined, undefined, {runner: ok, dir, site: 'mac-lab'}), /requires the container host/);
  const r: any = await logCorrelate(job, undefined, undefined, {runner: ok, dir, site: 'contabo'});
  assert.equal(r.status, 'passed');
  assert.equal(r.details.correlatedLogStatus, 'matched');
  assert.deepEqual(r.details.findingSides.map((s: any) => s.side), ['backend', 'unknown']);
  assert.equal(r.evidence[0]?.name, 'correlated-logs.txt');
  assert.equal(fs.readFileSync(r.evidence[0].path, 'utf8').split('\n')[r.details.findingSides[0].serverLines[0]], '[api] ERROR GET /api/profile 500 build=' + BUILD);
  const bad = async () => ({code: 125, stderr: 'no such container', stdout: ''});
  const r2: any = await logCorrelate(job, undefined, undefined, {runner: bad, dir, site: 'contabo'});
  assert.equal(r2.details.correlatedLogStatus, 'unavailable');
  assert.ok(r2.details.findingSides.every((s: any) => s.side !== 'frontend'));
  const truncated = async () => ({code: 0, stderr: '', stdout: 'INFO', truncated: true});
  const r3: any = await logCorrelate(job, undefined, undefined, {runner: truncated, dir, site: 'contabo'});
  assert.equal(r3.details.correlatedLogStatus, 'unavailable');
  assert.equal(r3.details.findingSides[1].side, 'unknown');
});

test('coordinator: fenced completion queues one host-routed follow-up and recovers its evidence onto the source', async () => {
  const queries: {sql: string; params: any[]}[] = [];
  const artifact = {id: '44444444-4444-4444-8444-444444444444', name: 'correlated-logs.txt', sha256: 'a'.repeat(64), mime: 'text/plain', size: '123'};
  let lockedSource = true;
  let running = true;
  const c: any = {query: async (sql: string, params: any[]) => {
    queries.push({sql, params});
    if (sql.startsWith('SELECT') && sql.includes('FOR UPDATE')) return {rowCount: Number(lockedSource), rows: []};
    if (sql.startsWith('UPDATE artifacts')) return {rowCount: 1, rows: [artifact]};
    if (sql.includes("AND status='running' RETURNING")) {
      const rowCount = Number(running);
      running = false;
      return {rowCount, rows: []};
    }
    return {rows: [], rowCount: 1};
  }};
  const job = {id: SRC, project_id: 'p', engine: 'mobile-explore', device_id: 'dev-1', environment_id: 'e', data_class: 1, input: {buildJobId: BUILD}};
  const clean = {status: 'passed', summary: 'x', evidence: [],
    details: {correlatedLogStatus: 'remote-host', correlatedLogHost: 'contabo', correlatedLogWindow: {startIso: '2026-12-05T01:00:00.000Z', endIso: '2026-12-05T01:10:00.000Z'}}};
  assert.equal(needsLogCorrelation(job, clean), true);
  assert.equal(needsLogCorrelation({...job, device_id: null}, clean), false);
  assert.equal(needsLogCorrelation({...job, engine: 'log-correlate'}, clean), false);
  assert.deepEqual(correlationFindings({assertions: [
    {status: 'passed'}, {status: 'failed', title: 'GET /api/feed HTTP 500'},
  ]}), [{id: 'assertions[1]', text: 'GET /api/feed HTTP 500'}]);
  await completeJob(c, job, clean, 'fence');
  await assert.rejects(completeJob(c, job, clean, 'fence'), /already completed/);
  const inserts = queries.filter(q => q.sql.includes("VALUES($1,$2,'log-correlate'"));
  assert.equal(inserts.length, 1);
  const [ins] = inserts;
  const input = ins.params[2];
  assert.equal(input.sourceJobId, SRC);
  assert.deepEqual(input.runIds, [SRC, BUILD]);
  assert.equal(input.sinceIso, '2026-12-05T00:59:00.000Z');
  assert.equal(ins.params[3], 'e');
  assert.equal(ins.params[4], 1, 'inherits the data class');
  assert.equal(ins.params[5], SRC, 'links to the originating job');
  const followUp = {id: ins.params[0], project_id: 'p', environment_id: 'e', data_class: 1,
    engine: 'log-correlate', parent_job_id: SRC, input};
  const result = {status: 'passed', summary: 'correlated', evidence: [
    {id: artifact.id, name: artifact.name, sha256: artifact.sha256, status: 'available', path: '/worker/local/file'},
  ], details: {correlatedLogStatus: 'matched', correlatedLogLines: 3, findingSides: [
    {findingId: 'assertions[1]', side: 'backend', reason: 'HTTP 500 with a server error', serverLines: [1]},
  ]}};
  queries.length = 0;
  running = true;
  await completeJob(c, followUp, {...result, status: 'blocked', details: {...result.details, evidencePending: true}}, 'fence');
  assert.equal(queries.some(q => q.sql.startsWith('UPDATE artifacts') || q.sql.includes("'log_correlation_recorded'")), false);

  queries.length = 0;
  await finalizeEvidence(c, followUp, result);
  const attachment = queries.find(q => q.sql.startsWith('UPDATE artifacts'))!;
  assert.deepEqual(attachment.params, [artifact.id, followUp.id, SRC, artifact.sha256]);
  const upd = queries.find(q => q.sql.includes('result=jsonb_set'))!;
  assert.equal(upd.params[0], SRC);
  const patch = JSON.parse(upd.params[1]);
  assert.equal(patch.correlatedLogStatus, 'matched');
  assert.equal(patch.correlatedLogArtifactId, artifact.id);
  assert.equal(patch.findingSides[0].side, 'backend');
  const [attached] = JSON.parse(upd.params[2]);
  assert.equal(attached.id, artifact.id);
  assert.equal(attached.path, undefined);
  assert.equal(queries.some(q => q.sql.includes("'log_correlation_recorded'")), true);

  queries.length = 0;
  lockedSource = false;
  await finalizeEvidence(c, followUp, result);
  assert.equal(queries.some(q => q.sql.startsWith('UPDATE artifacts') || q.sql.includes("'log_correlation_recorded'")), false);
});
