import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {appBuildCorrelation, captureCorrelatedLogs} from '../../packages/worker/src/shared/logs.ts';

const JOB = '11111111-1111-4111-8111-111111111111';
const BUILD = '22222222-2222-4222-8222-222222222222';
const OTHER_BUILD = '33333333-3333-4333-8333-333333333333';
const env = {config: {logs: {kind: 'container', engine: 'podman', containers: ['api']}}};
const T0 = Date.parse('2026-11-28T10:00:00.000Z');
const T1 = Date.parse('2026-11-28T10:10:00.000Z');

/** Canned timestamped backend lines; the fake runner honours --since/--until like `podman logs` does. */
const CANNED: [string, string][] = [
  ['2026-11-28T09:50:00.000Z', `testingagent request GET /api/v1/feed/ 200 testingagent_run=${BUILD} earlier-job-same-build`],
  ['2026-11-28T10:01:00.000Z', `testingagent request GET /api/v1/feed/ 200 testingagent_run=${BUILD} in-window`],
  ['2026-11-28T10:02:00.000Z', `testingagent request GET /api/v1/me/ 200 testingagent_run=${OTHER_BUILD} other-build`],
  ['2026-11-28T10:03:00.000Z', `testingagent request GET /api/v1/health/ 200 testingagent_run=${JOB} worker-oracle`],
  ['2026-11-28T10:20:00.000Z', `testingagent request GET /api/v1/feed/ 200 testingagent_run=${BUILD} later-job-same-build`],
];

function fakeRunner(calls: string[][]) {
  return async (_cmd: string, args: string[]) => {
    calls.push(args);
    const flag = (f: string) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : undefined);
    const since = flag('--since'), until = flag('--until');
    const sinceMs = since && /T/.test(since) ? Date.parse(since) : -Infinity;
    const untilMs = until ? Date.parse(until) : Infinity;
    const stdout = CANNED.filter(([ts]) => Date.parse(ts) >= sinceMs && Date.parse(ts) <= untilMs).map(([, l]) => l).join('\n');
    return {code: 0, stdout, stderr: ''};
  };
}
const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-corr-'));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true});
});

test('appBuildCorrelation: only app-launching mobile engines with a distinct build id get a build window', () => {
  assert.deepEqual(appBuildCorrelation({id: JOB, engine: 'mobile-explore', input: {buildJobId: BUILD}}, T0, T1),
    {runId: BUILD, sinceIso: '2026-11-28T10:00:00.000Z', untilIso: '2026-11-28T10:10:00.000Z'});
  assert.equal(appBuildCorrelation({id: JOB, engine: 'mobile-flow', input: {buildJobId: BUILD}}, T0, T1)?.runId, BUILD);
  assert.equal(appBuildCorrelation({id: JOB, engine: 'web', input: {buildJobId: BUILD}}, T0, T1), undefined);
  assert.equal(appBuildCorrelation({id: JOB, engine: 'apk-audit', input: {buildJobId: BUILD}}, T0, T1), undefined);
  assert.equal(appBuildCorrelation({id: JOB, engine: 'mobile-explore', input: {}}, T0, T1), undefined);
  assert.equal(appBuildCorrelation({id: JOB, engine: 'mobile-explore', input: {buildJobId: 'not-a-uuid'}}, T0, T1), undefined);
  assert.equal(appBuildCorrelation({id: BUILD, engine: 'mobile-explore', input: {buildJobId: BUILD}}, T0, T1), undefined);
  assert.equal(appBuildCorrelation({id: JOB, engine: 'mobile-explore', input: {buildJobId: BUILD}}, T1, T0), undefined);
});

test('mobile job: build-id lines inside its window are attributed as matchedBy build; outside window / other build are not', async () => {
  const dir = tmp(), calls: string[][] = [];
  const build = appBuildCorrelation({id: JOB, engine: 'mobile-explore', input: {buildJobId: BUILD}}, T0, T1);
  const r = await captureCorrelatedLogs(env, JOB, dir, {since: '6h', build, runner: fakeRunner(calls)});
  assert.deepEqual(calls, [['logs', '--since', '2026-11-28T10:00:00.000Z', '--until', '2026-11-28T10:10:00.000Z', 'api']]);
  assert.equal(r?.matchedBy, 'job+build');
  assert.equal(r?.jobLines, 1);
  assert.equal(r?.buildLines, 1);
  assert.equal(r?.lines, 2);
  assert.equal(r?.buildRunId, BUILD);
  const text = fs.readFileSync(r!.file, 'utf8');
  assert.match(text, /\[api\] \[build-run\] .*in-window/);
  assert.match(text, /\[api\] testingagent request .*worker-oracle/);
  assert.doesNotMatch(text, /earlier-job-same-build|later-job-same-build|other-build/);
});

test('mobile job whose only backend traffic is the app: matchedBy build', async () => {
  const dir = tmp();
  const build = {runId: BUILD, sinceIso: '2026-11-28T10:00:30.000Z', untilIso: '2026-11-28T10:02:30.000Z'};
  const r = await captureCorrelatedLogs(env, JOB, dir, {build, runner: fakeRunner([])});
  assert.equal(r?.matchedBy, 'build');
  assert.equal(r?.jobLines, 0);
  assert.equal(r?.buildLines, 1);
});

test('web/API job: unchanged job-id search (same --since, no build lines, matchedBy job)', async () => {
  const dir = tmp(), calls: string[][] = [];
  const r = await captureCorrelatedLogs(env, JOB, dir, {since: '6h', runner: fakeRunner(calls)});
  assert.deepEqual(calls, [['logs', '--since', '6h', 'api']]);
  assert.equal(r?.matchedBy, 'job');
  assert.equal(r?.lines, 1);
  assert.equal(r?.buildRunId, undefined);
  assert.equal(fs.readFileSync(r!.file, 'utf8'), `[api] testingagent request GET /api/v1/health/ 200 testingagent_run=${JOB} worker-oracle`);
});

test('malformed build window falls back to the plain job-id search', async () => {
  const calls: string[][] = [];
  const r = await captureCorrelatedLogs(env, JOB, tmp(), {since: '6h', build: {runId: BUILD, sinceIso: '6h', untilIso: 'now'}, runner: fakeRunner(calls)});
  assert.deepEqual(calls, [['logs', '--since', '6h', 'api']]);
  assert.equal(r?.matchedBy, 'job');
  assert.equal(r?.buildLines, 0);
});

test('build window goes through the shared reader: status/failures still reported alongside matchedBy', async () => {
  const build = appBuildCorrelation({id: JOB, engine: 'mobile-flow', input: {buildJobId: BUILD}}, T0, T1);
  const ok = await captureCorrelatedLogs(env, JOB, tmp(), {build, runner: fakeRunner([])});
  assert.equal(ok?.status, 'matched');
  assert.deepEqual(ok?.failures, []);
  const failing = async () => ({code: 125, stdout: `testingagent request GET /api/v1/feed/ 200 testingagent_run=${BUILD} partial`, stderr: ''});
  const r = await captureCorrelatedLogs(env, JOB, tmp(), {build, runner: failing});
  assert.equal(r?.status, 'unavailable');
  assert.deepEqual(r?.failures, [{container: 'api', reason: 'exit code 125'}]);
  assert.equal(r?.matchedBy, 'build');
  assert.equal(r?.buildLines, 1);
});
