import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ENGINE_TARGET_KINDS, affectedTestTypes, groupRunFindings, planTests, testRunRequestSchema, testRunResult, typeOutcome, unansweredRunTests, TEST_TYPES, targetKindOf, type FailedTest, type PlanProject, type RunFindingJob, type TestRunItem} from '../../packages/contracts/src/index.ts';
import {changedFiles, exitCodeOf, formatPlan, hasSelection, selectionOf, requirementsOf, waitSeconds} from '../../packages/cli/src/commands/test-runs.ts';

const project: PlanProject = {
  environments: [{name: 'local', kind: 'local'}, {name: 'local-api', kind: 'local'}, {name: 'staging', kind: 'staging'}],
  targets: [{kind: 'web', id: 'shop', environment: 'local'}, {kind: 'web', id: 'admin', environment: 'local'}, {kind: 'api', id: 'api', environment: 'local-api'}, {kind: 'web', id: 'live', environment: 'staging'}],
  repos: 1, notApplicable: {webhook: 'The app has no webhooks'},
};
const request = (select: unknown, more: object = {}) => testRunRequestSchema.parse({project: 'p', select, ...more});
const plan = (select: unknown, more: object = {}, failed: FailedTest[] = []) => planTests(project, request(select, more), failed);
const ran = (items: ReturnType<typeof plan>) => items.filter(i => i.action === 'run').map(i => `${i.testType}@${i.targetId}`);

test('one type by name, number or full name, on every fitting local target', () => {
  for (const ref of ['accessibility', '59', 'Accessibility testing']) assert.deepEqual(ran(plan({mode: 'types', types: [ref]})), ['accessibility@shop', 'accessibility@admin']);
  assert.deepEqual(ran(plan({mode: 'types', types: ['smoke']}, {target: 'admin'})), ['smoke@admin']);
  assert.deepEqual(ran(plan({mode: 'types', types: ['smoke']}, {environment: 'staging'})), ['smoke@live'], 'another environment only when named');
  assert.throws(() => plan({mode: 'types', types: ['nonsense']}), /Unknown test type/);
  assert.throws(() => plan({mode: 'types', types: ['smoke']}, {target: 'nobody'}), /Unknown target/);
  assert.throws(() => plan({mode: 'types', types: ['smoke']}, {environment: 'nowhere'}), /Unknown environment/);
});

test('every engine of a test type is planned for the kind of target it accepts', () => {
  // An API engine that counts as a whole-project one would run on old data, together with other jobs.
  for (const t of TEST_TYPES) if (t.runner) assert.ok(ENGINE_TARGET_KINDS[t.runner.engine]?.includes(targetKindOf(t.runner.engine)), t.key);
});

test('usability keeps to the pictures of the target that was asked for, in the environment of that target', () => {
  const [one] = plan({mode: 'types', types: ['usability']}, {target: 'admin'});
  assert.deepEqual([one.environment, one.targetId, one.input], ['local', null, {sourceTarget: 'admin'}], 'the job itself looks at stored pictures, so it has no target');
  assert.equal(plan({mode: 'types', types: ['usability']}, {target: 'live', environment: 'staging'})[0].environment, 'staging');
  assert.deepEqual(plan({mode: 'types', types: ['usability']})[0].input, {}, 'without a target every picture may be judged');
});

test('several types keep the order given, without repeats', () => {
  assert.deepEqual(ran(plan({mode: 'types', types: ['static-analysis', '59', 'smoke', 'accessibility']}, {target: 'shop'})), ['static-analysis@null', 'accessibility@shop', 'smoke@shop']);
});

test('a group and everything: smoke first, disturbing types late, performance last, nothing dropped silently', () => {
  assert.ok(plan({mode: 'group', groups: ['security']}).every(i => TEST_TYPES.find(t => t.key === i.testType)!.group === 'security'));
  const all = plan({mode: 'all'}), order = [...new Set(all.map(i => i.testType))];
  assert.equal(order.length, TEST_TYPES.length);
  assert.equal(order[0], 'smoke');
  assert.ok(order.indexOf('api-fuzz') > order.indexOf('accessibility') && order.indexOf('api-fuzz') < order.indexOf('page-performance'));
  assert.match(all.find(i => i.testType === 'webhook')!.reason, /Not applicable.*no webhooks/);
  const bare = planTests({...project, repos: 0, targets: []}, request({mode: 'all'}));
  assert.match(bare.find(i => i.testType === 'static-analysis')!.reason, /no repository/);
  assert.match(bare.find(i => i.testType === 'smoke')!.reason, /no web target/);
});

test('only failed ones: the same target and input again, unless the target is gone', () => {
  const failed: FailedTest[] = [
    {testType: 'exploratory', environment: 'local', targetId: 'admin', status: 'failed', input: {useModel: false}},
    {testType: 'smoke', environment: 'local', targetId: 'gone', status: 'blocked', input: {}},
  ];
  const items = plan({mode: 'failed'}, {}, failed);
  assert.deepEqual(items.map(i => [i.testType, i.targetId, i.action]), [['smoke', null, 'skip'], ['exploratory', 'admin', 'run']]);
  assert.deepEqual([items[1].input, items[1].reason], [{useModel: false}, 'Last time: failed']);
  const [live] = plan({mode: 'failed'}, {}, [{testType: 'smoke', environment: 'staging', targetId: 'live', status: 'failed', input: {}}]);
  assert.deepEqual([live.action, /in staging, which this request leaves out/.test(live.reason)], ['skip', true]);
});

test('a change selects what it can affect, with the reason', () => {
  const types = (...files: string[]) => [...affectedTestTypes(files).keys()];
  assert.deepEqual(types('README.md', 'docs/guide/api.md'), []);
  assert.ok(types('src/components/Button.tsx').includes('accessibility') && !types('src/components/Button.tsx').includes('api-fuzz'));
  assert.ok(types('app/payments/refund.py').includes('payment-reconciliation') && !types('app/payments/refund.py').includes('accessibility'));
  assert.ok(types('backend/api/views.py').includes('api-contract'));
  assert.ok(types('shop/migrations/0004_price.py').includes('database-migration'));
  assert.ok(types('package-lock.json').includes('dependency-licence'));
  for (const file of ['app/domains/files/router.py', 'app/integrations/storage/metadata.py', 'src/media/service.ts', 'lib/avatar.rb', 'app/upload.py']) assert.ok(types(file).includes('file-upload'), file);
  for (const file of ['src/profile.ts', 'app/multimedia_news.py', 'public/media/logo.png', 'src/filesystem.ts']) assert.ok(!types(file).includes('file-upload'), file);
  assert.ok(types('src\\auth\\login.ts').includes('authentication-session'), 'Windows paths too');
  assert.deepEqual(types('tests/api/login.test.ts'), ['unit', 'component', 'integration', 'code-coverage'], 'a test file changes no behaviour');
  assert.deepEqual(types('data/thing.bin'), ['smoke', 'sanity'], 'an unknown file is never ignored');
  for (const code of ['backend/authors/views.py', 'src/license/validate.ts', 'src/docs/Page.tsx']) assert.ok(types(code).includes('static-analysis'), code);
  assert.deepEqual(types('LICENSE', 'docs/flow.png'), []);
  assert.ok(!types('src/author.ts', 'src/reorder.ts').includes('payment-reconciliation'));
  const items = plan({mode: 'changed', files: ['src/pages/Home.tsx', 'src/pages/Cart.tsx']}, {target: 'shop'});
  assert.equal(items[0].testType, 'smoke');
  assert.match(items.find(i => i.testType === 'responsive')!.reason, /web page files: src\/pages\/Home\.tsx and 1 more/);
});

test('extra input reaches its type and cannot change what the type fixes', () => {
  assert.deepEqual(plan({mode: 'types', types: ['exploratory']}, {input: {'23': {useModel: false}}})[0].input, {useModel: false});
  assert.throws(() => plan({mode: 'types', types: ['smoke']}, {input: {smoke: {mode: 'explore'}}}), /fixes the input "mode"/);
  assert.throws(() => request({mode: 'types', types: ['smoke'], engine: 'web'}));
});

const assertion = (defectClass: string, status: 'passed' | 'failed') => ({probe: {surface: 'web', location: '/', deviceProfile: 'web-desktop', defectClass}, status, signature: 'x'}) as any;
test('a job answers only for its own type, shows every finding, and passes only when complete', () => {
  const o = (status: string, assertions: any[], truncated = false) => typeOutcome('responsive', {status, assertions, summary: 's', truncated});
  const [bad, good, other] = [assertion('horizontal-overflow', 'failed'), assertion('horizontal-overflow', 'passed'), assertion('page-error', 'failed')];
  assert.equal(o('failed', [bad]).status, 'failed');
  assert.deepEqual([o('failed', [good, other]).status, /1 finding\(s\) of other types/.test(o('failed', [good, other]).note!)], ['passed', true]);
  assert.equal(o('passed', [assertion('page-error', 'passed')]).status, 'blocked', 'no check of the type is no pass');
  assert.equal(o('failed', [good, other], true).status, 'blocked', 'pages that were not reached are no pass');
  assert.equal(o('failed', [good, other, {...good, status: 'blocked'}]).status, 'blocked');
  assert.equal(o('passed', [good, {...good, status: 'blocked'}]).status, 'blocked', 'no finding, but a check of the type has no answer');
  assert.equal(o('passed', [good, {...other, status: 'blocked'}]).status, 'passed', 'the open check belongs to another type');
  assert.deepEqual([o('blocked', [bad]).status, o('blocked', [bad]).findings], ['failed', 1], 'a blocked job does not hide its findings');
  assert.equal(o('interrupted', []).status, 'interrupted');
});
test('checks without an answer are counted with their most common reason, also beside findings', () => {
  const open = (title: string) => ({...assertion('idor-read', 'passed'), status: 'blocked', title}) as any;
  const limited = ['/a/{id}', '/b/{id}', '/c'].map(p => open(`Inconclusive: owner baseline GET ${p} answered 429`));
  const o = (assertions: any[]) => typeOutcome('authorization', {status: 'failed', assertions, summary: 's'});
  assert.deepEqual(o([assertion('idor-read', 'passed'), ...limited, open('no object')]), {status: 'blocked', findings: 0,
    note: 'Only a part of the checks gave an answer. 4 of 5 checks gave no answer, 3 of them because: owner baseline GET … answered 429. s'});
  assert.deepEqual(o([assertion('idor-read', 'failed'), ...limited]), {status: 'failed', findings: 1, note: '3 of 4 checks gave no answer, because: owner baseline GET … answered 429. s'});
  assert.equal(o([assertion('idor-read', 'failed')]).note, 's');
});
test('result and exit code: findings, then missing answers, then passed', () => {
  const r = (mode: any, ...status: any[]) => testRunResult(mode, status.map(s => ({status: s})));
  assert.equal(r('all', 'passed', 'failed', 'blocked'), 'failed');
  assert.equal(r('all', 'passed', 'interrupted'), 'incomplete');
  assert.equal(r('all', 'passed', 'skipped'), 'passed');
  assert.equal(r('types', 'passed', 'skipped'), 'incomplete', 'a type asked for by name did not run');
  assert.deepEqual((['passed', 'failed', 'incomplete', null] as const).map(result => exitCodeOf({result})), [0, 1, 2, 2]);
  assert.equal(exitCodeOf({result: null}, true), 5);
  assert.equal(waitSeconds('30'), 30);
  for (const bad of ['0', '-2', '1.5', 'NaN']) assert.throws(() => waitSeconds(bad), /positive whole number/);
});

test('findings group only counted failures and report incomplete checks alongside them', () => {
  const overflow = {...assertion('horizontal-overflow', 'failed'), title: 'Too wide', expected: 0, actual: 24};
  const unrelated = assertion('page-error', 'failed');
  const open = {...overflow, status: 'blocked', title: 'Inconclusive: viewport unavailable'};
  const jobs: RunFindingJob[] = [
    {id: 'j1', testType: 'responsive', targetId: 'main', status: 'failed', summary: null, truncated: false, assertions: [overflow, unrelated, open]},
    {id: 'j2', testType: 'responsive', targetId: 'other', status: 'blocked', summary: 'Stopped early', truncated: true,
      assertions: [{...overflow, severity: 'P1'}, {...overflow, probe: {...overflow.probe, location: '/other'}}]},
  ];
  const incident = {id: 'i1', status: 'detected', seenBeforeRun: true};
  const report = groupRunFindings(jobs, (_, a) => a.probe.location, new Map([['/', incident]]));
  assert.equal(report.occurrences, jobs.reduce((n, j) => n + typeOutcome(j.testType, j).findings, 0));
  assert.equal(report.findings.length, 2);
  assert.deepEqual(report.findings[0], {title: 'Too wide', severity: 'P1', defectClass: 'horizontal-overflow', location: '/',
    expected: 0, actual: 24, testTypes: ['responsive'], targets: ['main', 'other'], jobIds: ['j1', 'j2'], incident, occurrences: 2});
  assert.equal(report.findings[1].incident, null);
  const items: TestRunItem[] = jobs.map((j, i) => ({position: i + 1, testType: j.testType, name: j.testType,
    targetId: j.targetId, environment: 'local', status: 'failed', reason: 'Asked for', estimateSeconds: 0,
    jobId: j.id, note: null, findings: 1, side: null, round: 1}));
  const unanswered = unansweredRunTests(items, jobs);
  assert.match(unanswered[0].reason, /viewport unavailable/);
  assert.match(unanswered[1].reason, /truncated checks.*Stopped early/);
});

test('the command line makes the same request for every mode', async () => {
  assert.deepEqual(await selectionOf(['smoke,59', 'load'], {}), {mode: 'types', types: ['smoke', '59', 'load']});
  assert.deepEqual(await selectionOf([], {group: 'api,security'}), {mode: 'group', groups: ['api', 'security']});
  assert.deepEqual(await selectionOf([], {all: true}), {mode: 'all'});
  assert.deepEqual(await selectionOf([], {failed: true}), {mode: 'failed'});
  assert.deepEqual(await selectionOf([], {files: 'a.ts, b.ts'}), {mode: 'changed', files: ['a.ts', 'b.ts']});
  assert.ok(hasSelection([], {base: 'main'}) && !hasSelection([], {env: 'local', wait: true}));
  await assert.rejects(selectionOf(['smoke'], {all: true}), /Choose one/);
  await assert.rejects(selectionOf([], {}), /Choose one/);
  const text = formatPlan({project: 'p', mode: 'types', totals: {run: 1, skip: 1, seconds: 200, costUsd: 0, costUnknown: 1}, items: [
    {testType: 'usability', name: 'Usability testing', engine: 'ux-review', environment: 'local', targetId: null, input: {}, action: 'run', reason: 'Asked for', seconds: 200, secondsFrom: 'default', costUsd: null},
    {testType: 'load', name: 'Load testing', engine: null, environment: null, targetId: null, input: {}, action: 'skip', reason: 'Cannot run yet', seconds: 0, secondsFrom: 'default', costUsd: 0}]});
  assert.match(text, /1 test\(s\).*about 3 min.*unknown cost for 1/);
  assert.match(text, /Usability testing: 3 min \(guess, never ran\), cost unknown/);
  assert.match(text, /Not run \(1\):\n.*Load testing: Cannot run yet/);
});

test('changed files come from Git: since a base, uncommitted and new ones', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-changed-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {stdio: 'pipe'});
  try {
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'old.ts'), '1');
    git('add', '.'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'topic');
    fs.writeFileSync(path.join(dir, 'committed.ts'), '1');
    git('add', '.'); git('commit', '-qm', 'two');
    fs.writeFileSync(path.join(dir, 'old.ts'), '2');
    fs.writeFileSync(path.join(dir, 'new file.ts'), '1');
    assert.deepEqual((await changedFiles(dir)).sort(), ['new file.ts', 'old.ts']);
    assert.deepEqual((await changedFiles(dir, 'main')).sort(), ['committed.ts', 'new file.ts', 'old.ts']);
    await assert.rejects(changedFiles(dir, '--output=x'), /must be a commit/);
    await assert.rejects(changedFiles(dir, 'nowhere'), /git merge-base failed/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('requirements chosen by id become their test types, each kept to them', () => {
  const targets = [{id: 'web'}, {id: 'api', scenarios: [{id: 'A', suite: 'webhook'}, {id: 'B', suite: 'webhook'}, {id: 'A', suite: 'concurrency'}, {id: 'C', suite: 'product'}]}];
  assert.deepEqual(requirementsOf(targets, ['A', 'B']), {types: ['webhook', 'concurrency'], input: {webhook: {only: ['A', 'B']}, concurrency: {only: ['A']}}});
  assert.throws(() => requirementsOf(targets, ['A', 'X']), /no requirement X/);
});
