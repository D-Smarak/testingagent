import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {assertionSchema, classifyFindings, correlationFindings, serverExcerpt, serverLineTime} from '../../packages/contracts/src/index.ts';
import {readContainerLogs, type LogRunner} from '../../packages/worker/src/shared/logs.ts';
import {logCorrelate} from '../../packages/worker/src/engines/logs/correlate.ts';
import {finalizeEvidence} from '../../apps/coordinator/src/services/results.ts';
import {fingerprintFor, probeKeyFor} from '../../apps/coordinator/src/services/incidents.ts';

// W11 Y4.1. Every log line below is synthetic (documentation IPs, example.com, made-up ids).
const SRC = '11111111-1111-4111-8111-111111111111';
const BUILD = '22222222-2222-4222-8222-222222222222';
const T0 = Date.parse('2026-12-06T09:10:00.000Z');
const ts = (offsetMs: number) => new Date(T0 + offsetMs).toISOString().replace('Z', '123456Z');
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

test('server line time: docker --timestamps, plain ISO and nginx access-log times', () => {
  assert.equal(serverLineTime('[nepolive_api] 2026-12-06T09:10:00.123456789Z ERROR boom'), T0 + 123);
  assert.equal(serverLineTime('2026-12-06 09:10:00,5 INFO x'), T0);
  assert.equal(serverLineTime('203.0.113.9 - - [06/Dec/2026:09:10:00 +0000] "GET /api/feed HTTP/1.1" 200 12'), T0);
  assert.equal(serverLineTime('[06/Dec/2026:14:55:00 +0545] "GET /api/feed HTTP/1.1" 200'), T0);
  assert.equal(serverLineTime('no time here'), undefined);
});

test('server excerpt: keeps the request and status, drops time, IPs, query, ids, tokens and emails', () => {
  const line = '[nepolive_nginx] 2026-12-06T09:10:00.123456789Z 203.0.113.9 - - [06/Dec/2026:09:10:00 +0000] "POST /api/v1/users/48213/wallet?token=abc123&u=x HTTP/1.1" 500 1532 "-" "Dart/3.5" Bearer abcdefghijkl tester@example.com 2001:db8:0:0:0:0:2:1 ' + SRC;
  const ex = serverExcerpt(line);
  assert.match(ex, /^\[nepolive_nginx\] /);
  assert.match(ex, /POST \/api\/v1\/users\/\{id\}\/wallet\?\[query\] HTTP\/1\.1" 500 1532/);
  for (const leaked of ['203.0.113.9', '48213', 'abc123', 'abcdefghijkl', 'tester@example.com', '2001:db8', SRC, '2026-12-06T09', '06/Dec/2026'])
    assert.ok(!ex.includes(leaked), `excerpt leaks ${leaked}: ${ex}`);
  assert.ok(ex.length <= 240);
  assert.equal(serverExcerpt('[api] ERROR access_token=eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3.c2lnbmF0dXJlMTIzNDU phone +977 9812345678').includes('9812345678'), false);
});

test('time join: each finding gets the server lines near its own time and endpoint, not the whole window', () => {
  const lines = [
    `[api] ${ts(-600_000)} ERROR Traceback (most recent call last): KeyError in /api/rooms worker`,
    `[nginx] ${ts(-3_000)} "POST /api/wallet/topup HTTP/1.1" 500 87 run=${BUILD}`,
    `[api] ${ts(-2_900)} ERROR Internal Server Error: /api/wallet/topup`,
    `[nginx] ${ts(118_000)} "GET /api/feed HTTP/1.1" 200 4031 run=${BUILD}`,
    `[nginx] ${ts(300_000)} "GET /api/profile/77 HTTP/1.1" 404 10`,
    `[celery] ${ts(420_500)} CRITICAL consumer crashed: ValueError`,
  ];
  const findings = [
    {id: 'wallet', text: 'Flutter runtime emitted 1 uncaught-exception error(s) on /wallet', at: at(0)},
    {id: 'feed', text: 'RenderFlex overflowed by 12 pixels on /feed', at: at(120_000)},
    {id: 'quiet', text: 'FlutterError: setState() called after dispose', at: at(200_000)},
    {id: 'profile', text: 'Profile screen shows raw error', at: at(301_000), paths: ['/api/profile/{id}']},
    {id: 'loose', text: 'App crash: process died', at: at(421_000)},
    {id: 'untimed', text: 'FATAL EXCEPTION: main'},
  ];
  const sides = classifyFindings(findings, lines, true, [BUILD]);
  const by = Object.fromEntries(sides.map(s => [s.findingId, s]));
  assert.equal(by.wallet.side, 'backend');
  assert.deepEqual(by.wallet.serverLines, [1, 2], 'only the two near lines, 5xx first; never the line 10 minutes earlier');
  assert.equal(by.wallet.serverStatus, 500);
  assert.match(by.wallet.serverExcerpt!, /POST \/api\/wallet\/topup HTTP\/1\.1" 500/);
  assert.equal(by.wallet.joinedBy, 'time+run');
  assert.equal(by.feed.side, 'frontend', 'the server answered 200 for the app call 2 s before the overflow');
  assert.deepEqual(by.feed.serverLines, [3]);
  assert.equal(by.quiet.side, 'frontend', 'no server error near it, although the window has errors');
  assert.deepEqual(by.quiet.serverLines, []);
  assert.equal(by.profile.side, 'backend', 'a 4xx on the finding\'s own endpoint (ids normalised) is a server answer');
  assert.equal(by.profile.serverStatus, 404);
  assert.equal(by.loose.side, 'unknown', 'an exception with no request on it is shown, not taken as proof');
  assert.deepEqual(by.loose.serverLines, [5]);
  assert.ok(by.loose.serverExcerpt?.includes('consumer crashed'));
  assert.equal(by.untimed.side, 'unknown');
  assert.deepEqual(by.untimed.serverLines, [], 'an untimed finding with no endpoint is not linked to unrelated window errors');
  assert.equal(by.untimed.serverExcerpt, undefined);
  // Incomplete logs never make a timed finding frontend by absence.
  assert.equal(classifyFindings([findings[2]], lines, false, [BUILD])[0].side, 'unknown');
});

test('findings carry their observed time and API endpoint into the join', () => {
  const a = assertionSchema.parse({probe: {surface: 'android', location: '/wallet', defectClass: 'uncaught-exception'}, status: 'failed', observedAt: at(0)});
  assert.equal(a.observedAt, at(0));
  const out = correlationFindings({assertions: [
    a,
    {probe: {surface: 'api', location: 'POST /api/wallet/topup', defectClass: 'server-error'}, status: 'failed', title: 'HTTP 500', observedAt: 'yesterday'},
  ], details: {findings: [{message: 'x', at: at(5), path: '/api/feed'}]}});
  assert.equal(out[0].at, at(0));
  assert.equal(out[1].at, undefined, 'an invalid time is dropped, not fatal');
  assert.deepEqual(out[1].paths, ['/api/wallet/topup']);
  assert.deepEqual([out[2].at, out[2].paths], [at(5), ['/api/feed']]);
});

test('reads: a container window that overflows the capture limit is read again in halves, in time order', async () => {
  const calls: [string, string][] = [];
  const runner: LogRunner = async (_c, args) => {
    const [since, until] = args.slice(-2);
    calls.push([since, until]);
    const big = Date.parse(until) - Date.parse(since) > 5 * 60_000;
    return {code: 0, stderr: '', stdout: big ? 'partial' : `line ${since}`, ...(big ? {truncated: true} : {})};
  };
  const seen: string[] = [];
  const source = {kind: 'container', containers: ['nepolive_nginx'], helper: 'ta-staging-logs'};
  const r = await readContainerLogs(source, '2026-12-06T09:00:00.000Z', (_n, text) => seen.push(text.trim()), {
    timeoutMs: 1000, until: '2026-12-06T09:16:00.000Z', runner, reportTruncation: true, split: {minMs: 60_000, maxCalls: 16}});
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.read, ['nepolive_nginx']);
  assert.deepEqual(seen, ['line 2026-12-06T09:00:00.000Z', 'line 2026-12-06T09:04:00.000Z', 'line 2026-12-06T09:08:00.000Z', 'line 2026-12-06T09:12:00.000Z']);
  assert.ok(!seen.includes('partial'), 'a cut-off read is not scanned; its lines are read again');
  // Bounded: when the slices run out, the cut-off is still reported (status `unavailable`).
  const always: LogRunner = async () => ({code: 0, stderr: '', stdout: 'x', truncated: true});
  const r2 = await readContainerLogs(source, '2026-12-06T09:00:00.000Z', () => {}, {timeoutMs: 1000, until: '2026-12-06T09:16:00.000Z', runner: always, split: {minMs: 60_000, maxCalls: 6}});
  assert.ok(r2.failures.some(f => f.reason === 'container output exceeded the capture limit'));
  assert.deepEqual(r2.read, []);
});

test('engine: more lines than the file keeps is still a complete read; each finding carries its own server line', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-y41-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const noise = Array.from({length: 2600}, (_, i) => `${ts(-500_000 + i * 100)} 198.51.100.${i % 250} "GET /api/feed HTTP/1.1" 401 0`);
  const stdout = [...noise, `${ts(-1_000)} "POST /api/wallet/topup HTTP/1.1" 502 0 run=${BUILD}`].sort().join('\n');
  const runner: LogRunner = async (_c, args) => ({code: 0, stderr: '', stdout: args.at(-3) === 'nepolive_nginx' ? stdout : ''});
  const input = {sourceJobId: SRC, sinceIso: '2026-12-06T09:00:00.000Z', untilIso: '2026-12-06T09:20:00.000Z', runIds: [SRC, BUILD],
    findings: [{id: 'assertions[0]', text: 'Flutter runtime emitted 1 uncaught-exception error(s)', at: at(0)},
      {id: 'assertions[1]', text: 'RenderFlex overflowed', at: at(600_000)}]};
  const env = {hostSite: 'contabo', logs: {kind: 'container', engine: 'docker', helper: 'ta-staging-logs', containers: ['nepolive_api', 'nepolive_nginx']}};
  const r: any = await logCorrelate({id: '33333333-3333-4333-8333-333333333333', engine: 'log-correlate', input, environment: {config: env}},
    undefined, undefined, {runner, dir, site: 'contabo'});
  assert.equal(r.details.correlatedLogStatus, 'matched', 'a full read is not `unavailable` because of the size of the saved file');
  assert.equal(r.details.correlatedLogTotalLines, 2601);
  assert.equal(r.details.correlatedLogLines, 2000);
  assert.deepEqual(r.details.correlatedLogContainersRead, ['nepolive_api', 'nepolive_nginx']);
  const [wallet, overflow] = r.details.findingSides;
  assert.equal(wallet.side, 'backend');
  assert.equal(wallet.serverStatus, 502);
  assert.match(wallet.serverExcerpt, /POST \/api\/wallet\/topup/);
  const saved = fs.readFileSync(r.evidence[0].path, 'utf8').split('\n');
  assert.match(saved[wallet.serverLines[0]], /wallet\/topup.*502/, 'pointers are renumbered to the saved file');
  assert.equal(overflow.side, 'frontend');
  assert.equal(r.details.findingsWithServerLine, 1);
  assert.ok(!saved.join('\n').includes('tester@'), 'saved lines are redacted');
});

test('coordinator: the server side and excerpt are copied onto the finding\'s incident', async () => {
  const probe = {surface: 'android' as const, location: '/wallet', deviceProfile: 'pixel', defectClass: 'uncaught-exception'};
  const assertions = [{probe, status: 'failed', signature: 'sig-1', title: 'Crash on wallet'}, {probe, status: 'passed'}];
  const queries: {sql: string; params: any[]}[] = [];
  const artifact = {id: '44444444-4444-4444-8444-444444444444', name: 'correlated-logs.txt', sha256: 'b'.repeat(64), mime: 'text/plain', size: '9'};
  const c: any = {query: async (sql: string, params: any[]) => {
    queries.push({sql, params});
    if (sql.startsWith("UPDATE jobs SET status='passed'")) return {rowCount: 1, rows: []};
    if (sql.includes('FOR UPDATE')) return {rowCount: 1, rows: []};
    if (sql.startsWith('UPDATE artifacts')) return {rowCount: 1, rows: [artifact]};
    if (sql.includes("result->'assertions'")) return {rowCount: 1, rows: [{assertions}]};
    return {rows: [], rowCount: 1};
  }};
  const input = {sourceJobId: SRC, sinceIso: '2026-12-06T09:00:00.000Z', untilIso: '2026-12-06T09:20:00.000Z', runIds: [SRC], paths: [], findings: []};
  const job = {id: '55555555-5555-4555-8555-555555555555', project_id: 'p', environment_id: 'e', data_class: 1, engine: 'log-correlate', parent_job_id: SRC, input};
  await finalizeEvidence(c, job, {status: 'passed', summary: 's', evidence: [{...artifact, status: 'available'}], details: {correlatedLogStatus: 'matched', correlatedLogLines: 1,
    findingSides: [{findingId: 'assertions[0]', side: 'backend', reason: 'Server answered HTTP 500', serverLines: [0], serverExcerpt: '[nginx] "POST /api/wallet/topup HTTP/1.1" 500', serverStatus: 500, joinedBy: 'time+path'},
      {findingId: 'assertions[1]', side: 'frontend', reason: 'x', serverLines: []}]}});
  const updates = queries.filter(q => q.sql.startsWith('UPDATE incidents'));
  assert.equal(updates.length, 1, 'only failed assertions map to incidents');
  assert.equal(updates[0].params[1], fingerprintFor(probeKeyFor('p', 'e', probe), probe, 'sig-1'));
  const side = JSON.parse(updates[0].params[2]);
  assert.deepEqual([side.side, side.status, side.joinedBy, side.sourceJobId], ['backend', 500, 'time+path', SRC]);
  assert.match(side.excerpt, /wallet\/topup/);
});
