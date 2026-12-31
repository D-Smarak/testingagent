import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {accountsOf, followUntil, redactResult, waitForApp} from '../../packages/cli/src/commands/ci.ts';
import {ciFingerprint, judge, junitOfError, readBaseline, toJunit, toSarif, toSummary, type CiJob} from '../../packages/cli/src/ci-report.ts';
import {registerSecretValues, unregisterSecretValues} from '../../packages/worker/src/shared/redact.ts';
import type {Assertion, TestRunItem, TestRunView} from '../../packages/contracts/src/index.ts';

const finding = (severity: Assertion['severity'], location = '/cart', extra: Partial<Assertion> = {}): Assertion =>
  ({probe: {surface: 'web', location, deviceProfile: 'web-desktop', defectClass: 'a11y-violation'}, status: 'failed', signature: 'button-name', title: 'A button has no name', severity, ...extra});
const good: Assertion = {...finding(undefined, '/'), status: 'passed'};
const item = (status: TestRunItem['status'], extra: Partial<TestRunItem> = {}): TestRunItem =>
  ({position: 1, testType: 'accessibility', name: 'Accessibility testing', environment: 'local', targetId: 'web', status, reason: 'Asked for', estimateSeconds: 1, jobId: 'j1', note: null, findings: 0, side: null, round: 1, ...extra});
const run = (items: TestRunItem[], mode: TestRunView['mode'] = 'types'): TestRunView =>
  ({id: 'r', project: 'shop', mode, status: 'finished', result: null, createdBy: 'a', createdAt: '', finishedAt: null, items, comparison: null});
const job = (assertions: Assertion[], status = 'failed', truncated = false) => new Map<string, CiJob>([['j1', {status, summary: 'why', truncated, assertions}]]);
const exit = (...a: Parameters<typeof judge>) => { const r = judge(...a); return [r.outcome, r.exitCode]; };

test('the exit code says passed, bugs found, or no complete answer', () => {
  assert.deepEqual(exit(run([item('passed')]), new Map(), {failOn: 'P3'}), ['passed', 0]);
  assert.deepEqual(exit(run([item('failed')]), job([finding('P2'), good]), {failOn: 'P3'}), ['bugs', 1]);
  for (const status of ['blocked', 'interrupted', 'cancelled', 'pending'] as const)
    assert.deepEqual(exit(run([item('passed'), item(status, {position: 2, jobId: null})]), new Map(), {failOn: 'P3'}), ['incomplete', 2], status);
  assert.deepEqual(exit(run([item('passed')]), new Map(), {failOn: 'P3', stopped: 'Stopped at the time limit'}), ['incomplete', 2]);
  assert.deepEqual(exit(run([item('failed'), item('blocked', {position: 2, jobId: null})]), job([finding('P1'), good]), {failOn: 'P3'}), ['bugs', 1], 'a found bug wins over a missing answer');
});

test('a type that cannot run is missing only when it was asked for by name', () => {
  const items = [item('passed'), item('skipped', {position: 2, jobId: null})];
  assert.equal(judge(run(items), new Map(), {failOn: 'P3'}).exitCode, 2);
  assert.equal(judge(run(items, 'all'), new Map(), {failOn: 'P3'}).exitCode, 0);
  assert.equal(judge(run([items[1]], 'all'), new Map(), {failOn: 'P3'}).exitCode, 2, 'nothing was tested at all');
  for (const reason of ['Not permitted: safety.allowRace is off', 'No connected worker can run load'])
    assert.equal(judge(run([items[0], {...items[1], reason}], 'group'), new Map(), {failOn: 'P3'}).exitCode, 2, reason);
});

test('the gate tolerates less severe and known findings, but only of a test that was complete', () => {
  const tolerated = [finding('P3'), good];
  assert.equal(judge(run([item('failed')]), job(tolerated), {failOn: 'P2'}).exitCode, 0);
  assert.equal(judge(run([item('failed')]), job([finding(undefined), good]), {failOn: 'P2'}).exitCode, 1, 'no severity counts as P2');
  const baseline = readBaseline(toSarif(judge(run([item('failed')]), job([finding('P1'), good]), {failOn: 'P3'})));
  assert.equal(judge(run([item('failed')]), job([finding('P1'), good]), {failOn: 'P3', baseline}).exitCode, 0);
  assert.equal(judge(run([item('failed')]), job([finding('P1'), finding('P1', '/help'), good]), {failOn: 'P3', baseline}).exitCode, 1, 'a new place is a new finding');
  assert.equal(judge(run([item('failed')]), job([finding('P0'), good]), {failOn: 'P3', baseline}).exitCode, 1, 'a known finding that became worse');
  assert.equal(judge(run([item('failed')]), job(tolerated, 'interrupted'), {failOn: 'P2'}).exitCode, 2, 'the job was cut off');
  assert.equal(judge(run([item('failed')]), job(tolerated, 'failed', true), {failOn: 'P2'}).exitCode, 2, 'only a part was checked');
  assert.equal(judge(run([item('failed')]), job([finding('P3'), {...good, status: 'blocked'}]), {failOn: 'P2'}).exitCode, 2, 'a check gave no answer');
  assert.equal(judge(run([item('failed')]), job([good]), {failOn: 'P3'}).exitCode, 2, 'failed without a finding is no pass');
  assert.equal(judge(run([item('failed')]), new Map(), {failOn: 'P3'}).exitCode, 2, 'the job cannot be read');
});

test('findings of another test type in the same job do not count, and equal ones count once with the worst severity', () => {
  const other = finding('P0', '/cart', {probe: {surface: 'web', location: '/cart', deviceProfile: 'web-desktop', defectClass: 'http-5xx'}});
  const [t] = judge(run([item('failed')]), job([finding('P3'), finding('P1'), finding('P2'), other, good]), {failOn: 'P3'}).tests;
  assert.deepEqual(t.findings.map(f => [f.severity, f.rule]), [['P1', 'accessibility/a11y-violation']]);
  assert.equal(ciFingerprint(finding('P1', '/x', {signature: 'order 123456 failed'})), ciFingerprint(finding('P3', '/x', {signature: 'order 654321 failed'})));
});

test('JUnit counts match its cases, and hostile text stays valid XML', () => {
  const bad = finding('P1', '/a?b=<c>&"d"', {title: 'Broken \u0000\u001b[31m ]]> <script> \ud800 \u{1F600}'});
  const text = toJunit(judge(run([item('failed'), item('passed', {position: 2}), item('blocked', {position: 3, jobId: null, note: 'No answer'}), item('skipped', {position: 4, jobId: null})], 'all'), job([bad, good]), {failOn: 'P3'}));
  assert.match(text, /<testsuite name="TestingAgent shop" tests="4" failures="1" errors="1" skipped="1">/);
  const parsed = spawnSync('python3', ['-I', '-c', 'import sys, xml.etree.ElementTree as E; r = E.fromstring(sys.stdin.buffer.read()); print(len(r.findall(".//testcase")), len(r.findall(".//failure")), len(r.findall(".//error")), len(r.findall(".//skipped")))'], {input: text, encoding: 'utf8'});
  assert.equal(parsed.stdout.trim(), '4 1 1 1', parsed.stderr);
  const cut = toJunit(judge(run([item('passed')]), new Map(), {failOn: 'P3', stopped: 'Stopped at the time limit'}));
  assert.match(cut, /tests="2" failures="0" errors="1"/);
  assert.match(junitOfError('shop', 'no <database>'), /errors="1".*\n.*no &lt;database&gt;/s);
});

test('SARIF names each rule once, points to a file when there is one, and never says a cut-off run went well', () => {
  const code = finding('P0', 'code:tests/unit/price.test.mjs');
  const result = judge(run([item('failed')]), job([finding('P2'), code, good]), {failOn: 'P3', stopped: 'Stopped at the time limit'});
  const [r] = JSON.parse(toSarif(result, {anchor: 'qa/shop.json'})).runs;
  assert.deepEqual(r.tool.driver.rules.map((x: any) => x.id), ['accessibility/a11y-violation']);
  assert.deepEqual(r.results.map((x: any) => [x.level, x.locations[0].physicalLocation.artifactLocation.uri]), [['warning', 'qa/shop.json'], ['error', 'tests/unit/price.test.mjs']]);
  assert.equal(r.invocations[0].executionSuccessful, false);
  assert.equal(JSON.parse(toSarif(result)).runs[0].results[0].locations[0].physicalLocation, undefined);
  assert.throws(() => readBaseline('{}'), /not a SARIF/);
  assert.throws(() => readBaseline('{"runs":[{"results":[{"ruleId":"x"}]}]}'), /did not write/);
  const many = toSummary(judge(run([item('failed')]), job([finding('P2', '/a'), finding('P2', '/b'), finding('P2', '/c'), finding('P1', '/d'), good]), {failOn: 'P3'}), 'P3');
  assert.match(many, /worse fail this check: 4\./);
  assert.deepEqual(many.split('\n').filter(l => /^\| P/.test(l)), ['| P1 | A button has no name | /d, /a, /b and 1 more | accessibility |'], 'one cause on many pages is one row');
  assert.match(toSummary(result, 'P3'), /Bugs found[\s\S]*Stopped at the time limit/);
});

test('the time limit and a stop request end the run and keep its answers; a run that ended just then counts in full', async () => {
  const calls: string[] = [], common = {limitText: 'limit', say: () => {}, everyMs: 1};
  const api = (after: TestRunView['status'], stopFails = false) => (async (url: string) => {
    calls.push(url);
    if (url.endsWith('/stop')) { if (stopFails) throw Error('not active'); return {...run([]), status: 'stopped'}; }
    return {...run([]), status: after};
  }) as any;
  assert.equal((await followUntil('r', {...common, until: 0, interrupted: () => null, api: api('running')})).stopped, 'limit');
  assert.deepEqual(calls, ['/test-runs/r/stop']);
  assert.equal((await followUntil('r', {...common, until: Infinity, interrupted: () => 'Stopped by SIGTERM', api: api('running')})).stopped, 'Stopped by SIGTERM');
  assert.equal((await followUntil('r', {...common, until: 0, interrupted: () => null, api: api('finished', true)})).stopped, null);
  assert.equal((await followUntil('r', {...common, until: Infinity, interrupted: () => null, api: api('finished')})).stopped, null);
});

test('an app that is down is named before any test starts', async t => {
  const app = net.createServer().listen(0, '127.0.0.1');
  await new Promise(r => app.once('listening', r));
  const origin = `http://127.0.0.1:${(app.address() as net.AddressInfo).port}`;
  t.after(() => app.close());
  await waitForApp(origin, 0);
  await new Promise(r => app.close(r));
  await assert.rejects(waitForApp(origin, 0), /does not answer at http:\/\/127/);
});

test('a wrong accounts variable is refused without repeating it', () => {
  assert.deepEqual(accountsOf('{"bao:a/b":{"email":"e"}}'), [['a/b', {email: 'e'}]]);
  assert.deepEqual(accountsOf(undefined), []);
  assert.throws(() => accountsOf('{"a": hunter2}'), (e: Error) => !e.message.includes('hunter2'));
  assert.throws(() => accountsOf('{"a":"hunter2"}'), (e: Error) => !e.message.includes('hunter2'));
});

test('the command: 4 for wrong use, 2 when TestingAgent does not answer, each with a result file', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-ci-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  // Nothing listens on port 9 of this machine.
  const ci = (n: number, args: string[]) => new Promise<number | null>((resolve, reject) => spawn(process.execPath, ['--import', 'tsx', 'packages/cli/src/index.ts', 'ci', ...args], {stdio: 'ignore',
    env: {...process.env, TESTINGAGENT_CWD: path.join(dir, String(n)), TESTINGAGENT_SERVER: 'http://127.0.0.1:9', TESTINGAGENT_ADMIN_TOKEN: 'x'}}).once('error', reject).once('close', resolve));
  const cases: [number, string[]][] = [[2, ['shop', 'smoke']], [4, ['shop', '--no-such-option']], [4, ['shop']], [4, ['shop', 'smoke', '--fail-on', 'high']], [4, ['shop', 'no-such-type']], [0, ['--help']]];
  assert.deepEqual(await Promise.all(cases.map(([, args], n) => ci(n, args))), cases.map(([code]) => code));
  for (const n of [0, 2, 3, 4]) assert.match(fs.readFileSync(path.join(dir, String(n), 'testingagent-results/junit.xml'), 'utf8'), /errors="1"/);
});

test('redaction hides a password in a title and keeps the files readable', () => {
  registerSecretValues('test', [{name: 'password', value: 'canary-pw-7431'}]);
  try {
    const raw = judge(run([item('failed')]), job([finding('P1', '/', {title: 'Shown:\na@example.test canary-pw-7431'}), good]), {failOn: 'P3'}), r = redactResult(raw);
    for (const text of [toJunit(r), toSarif(r), toSummary(r, 'P3'), JSON.stringify(r)]) assert.doesNotMatch(text, /canary-pw|a@example/);
    assert.equal(readBaseline(toSarif(r)).get(raw.tests[0].findings[0].fingerprint), 'P1');
  } finally { unregisterSecretValues('test'); }
});

test('the container refuses an empty project name instead of printing its help', () => {
  assert.equal(spawnSync('bash', ['scripts/ci-entrypoint.sh', ''], {encoding: 'utf8'}).status, 4);
});
