import test from 'node:test';
import assert from 'node:assert/strict';
import {areaWords, compareVersions, environmentSchema, fileAreas, nextComparisonJobs, planTests, testRunRequestSchema, testRunResult, type Assertion, type ComparedJob} from '../../packages/contracts/src/index.ts';
import {prepareTestType} from '../../packages/worker/src/shared/fixture-reset.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const found = (location: string, signature = 'broken', status: Assertion['status'] = 'failed'): Assertion => ({probe: {surface: 'web', location, deviceProfile: 'any', defectClass: 'http-5xx'}, status, signature, title: `${signature} at ${location}`});
const job = (side: 'head' | 'base', round: number, assertions: Assertion[], more: Partial<ComparedJob> = {}): ComparedJob => ({pair: 1, testType: 'smoke', targetId: 'web', side, round, jobId: `${side}${round}`, ended: true, truncated: false, assertions, ...more});
const verdicts = (...jobs: ComparedJob[]) => Object.fromEntries(compareVersions(jobs).findings.map(f => [f.location, f.verdict]));
const need = (...jobs: ComparedJob[]) => nextComparisonJobs(jobs).map(n => `${n.pair}${n.side}${n.round}`);

test('only what fails is asked again: first on the version before, then both once more when something looks new', () => {
  assert.deepEqual(need(job('head', 1, [found('/', '', 'passed')])), []);
  assert.deepEqual(need(job('head', 1, [found('/a')])), ['1base1']);
  assert.deepEqual(need(job('head', 1, [found('/a')]), job('base', 1, [found('/a')])), [], 'an old finding needs no second try');
  assert.deepEqual(need(job('head', 1, [found('/a')]), job('base', 1, [])), ['1base2', '1head2']);
  assert.deepEqual(need(job('head', 1, [found('/a')]), job('base', 1, [], {ended: false})), [], 'no answer from the version before: a second try decides nothing');
  const two = (side: 'head' | 'base', round: number, assertions: Assertion[]) => job(side, round, assertions, {pair: 2});
  assert.deepEqual(need(job('head', 1, [found('/a')]), two('head', 1, [found('/b')]), job('base', 1, []), two('base', 1, [])), ['1base2', '2base2', '1head2', '2head2'], 'one version at a time');
});

test('what the jobs cannot decide is said, never called new', () => {
  const head = job('head', 1, [found('/a')]), again = job('head', 2, [found('/a')]);
  assert.deepEqual(verdicts(head), {'/a': 'unclear'});
  assert.deepEqual(verdicts(head, job('base', 1, [], {truncated: true}), job('base', 2, [], {ended: false}), again), {'/a': 'unclear'});
  assert.deepEqual(verdicts(head, job('base', 1, [found('/a', '', 'blocked')]), again), {'/a': 'unclear'}, 'this check was left open');
  assert.deepEqual(verdicts(head, job('base', 1, [found('/a', 'another message')]), job('base', 2, []), again), {'/a': 'unclear'});
  assert.deepEqual(verdicts(head, job('base', 1, []), job('base', 2, []), job('head', 2, [])), {'/a': 'unsteady'});
  assert.deepEqual(verdicts(head, job('base', 1, []), job('base', 2, []), job('head', 2, [], {ended: false})), {'/a': 'unclear'});
  const wandering = {testType: 'exploratory'};
  const walk = (...base: Assertion[]) => verdicts(...[head, job('base', 1, base), job('base', 2, base), again].map(j => ({...j, ...wandering})));
  assert.deepEqual(walk(), {'/a': 'unclear'}, 'not visited is not "was fine"');
  assert.deepEqual(walk(found('/a', '', 'passed')), {'/a': 'new'});
});

test('a second fault on a page that already had one is new; the same finding on two screens is one', () => {
  const old = found('/a', 'image without text'), extra = found('/a', 'button without name');
  const phone = (a: Assertion): Assertion => ({...a, probe: {...a.probe, deviceProfile: 'phone'}});
  const head = [old, phone(old), extra, phone(extra)], base = [old, phone(old)];
  const c = compareVersions([job('head', 1, head), job('base', 1, base), job('base', 2, base), job('head', 2, head)]);
  assert.deepEqual(c.findings.map(f => [f.verdict, f.title]), [['new', 'button without name at /a'], ['old', 'image without text at /a']]);
  assert.deepEqual([c.counts.new, c.counts.old], [1, 1]);
});

test('with a comparison only new findings fail the run', () => {
  const counts = (more: object) => ({findings: [], counts: {new: 0, old: 0, unclear: 0, unsteady: 0, ...more}});
  const items = [{status: 'failed' as const}, {status: 'passed' as const}];
  assert.equal(testRunResult('changed', items), 'failed');
  assert.equal(testRunResult('changed', items, counts({old: 3})), 'passed');
  assert.equal(testRunResult('changed', items, counts({old: 3, new: 1})), 'failed');
  assert.equal(testRunResult('changed', items, counts({unclear: 1})), 'incomplete');
  assert.equal(testRunResult('types', [...items, {status: 'skipped' as const}], counts({old: 3})), 'incomplete', 'a named test that could not run');
  assert.equal(testRunResult('changed', [...items, {status: 'blocked' as const}], counts({old: 1})), 'incomplete');
});

const targets = [{kind: 'web', id: 'web-vendor', environment: 'local', routeSeeds: ['/vendor/cards', '/vendor/finance']}, {kind: 'web', id: 'web-admin', environment: 'local', routeSeeds: ['/admin', '/admin/cards']},
  {kind: 'api', id: 'api', environment: 'local'}];
const project = {environments: [{name: 'local', kind: 'local' as const}, {name: 'before', kind: 'local' as const}, {name: 'live', kind: 'production' as const}], targets, repos: 1, notApplicable: {}};
const plan = (body: object, p: any = project) => planTests(p, testRunRequestSchema.parse({project: 'p', ...body}));

test('a change goes to the part of the app it belongs to; shared code goes to all', () => {
  assert.deepEqual(areaWords('src/features/vendor/OrderItems.tsx'), ['vendor', 'order', 'item']);
  assert.deepEqual(areaWords('src/pages/stores.mjs'), ['store'], 'a shop has stores');
  assert.deepEqual(fileAreas(['src/pages/vendor/Cards.tsx', 'src/lib/http.ts'], targets).map(f => f.targets), [['web-vendor'], []]);
  const on = (type: string, files: string[], more = {}) => plan({select: {mode: 'changed', files}, ...more}).filter(i => i.testType === type).map(i => i.targetId);
  assert.deepEqual(on('accessibility', ['src/pages/vendor/Cards.tsx']), ['web-vendor']);
  assert.deepEqual(on('accessibility', ['src/pages/Cards.tsx']), ['web-vendor', 'web-admin']);
  assert.deepEqual(on('accessibility', ['src/pages/vendor/Cards.tsx', 'src/styles/base.css']), ['web-vendor', 'web-admin']);
  assert.deepEqual(on('accessibility', ['src/pages/vendor/Cards.tsx'], {target: 'web-admin'}), ['web-admin'], 'a target asked for by name wins');
});

test('a comparison needs a second local version and leaves out what does not use the running app', () => {
  const select = {mode: 'types', types: ['smoke', 'static-analysis']};
  const items = plan({select, compare: {environment: 'before'}});
  assert.deepEqual(items.map(i => `${i.testType} ${i.environment} ${i.action}`), ['smoke local run', 'smoke local run', 'static-analysis null skip']);
  assert.throws(() => plan({select, compare: {environment: 'live'}}), /must run in a local environment/);
  assert.throws(() => plan({select, environment: 'before', compare: {environment: 'before'}}), /cannot be the same/);
  const commits = {select: {mode: 'types', types: ['smoke']}, compare: {base: A, head: B}};
  assert.match(plan(commits)[0].reason, /declares no fixtures.version/);
  const switching = {...project, environments: [{name: 'local', kind: 'local', fixtures: {version: {script: 'targets/x/version.py'}}}]};
  assert.ok(plan(commits, switching).every(i => i.action === 'run'));
  assert.throws(() => plan({...commits, compare: {base: 'main', head: B}}));
  const environment = (fixtures: object) => environmentSchema.safeParse({name: 'local', kind: 'local', origin: 'http://127.0.0.1:1', fixtures}).success;
  assert.equal(environment({version: {script: 'targets/x/version.py'}}), false);
  assert.equal(environment({version: {script: 'targets/x/version.py'}, restore: {script: 'targets/x/state.py', snapshot: 'fresh', beforeTestTypes: true}}), true);
});

test('the worker switches the version only for a job that has the app alone, and others need the normal one', async () => {
  const calls: string[] = [];
  let code = 0;
  const exec = (async (_: string, args: string[]) => { calls.push(args.slice(2).join(' ')); return {code, stdout: '', stderr: 'other version'}; }) as any;
  const fixtures = {version: {script: 'targets/x/version.py'}, restore: {script: 'targets/x/state.py', snapshot: 'fresh', beforeTestTypes: true}};
  const lease = [{name: 'fixture:p:local', mode: 'exclusive'}];
  const make = (input: object, more: object = {}) => ({engine: 'web', test_type: 'smoke', environment: {name: 'local', kind: 'local', config: {fixtures}}, input, ...more});
  const go = (j: any) => prepareTestType(j, undefined, exec);
  assert.equal(await go(make({appVersion: A, resourceLeases: lease})), undefined);
  assert.deepEqual(calls.splice(0), [`use ${A}`, 'restore fresh']);
  await go(make({resourceLeases: lease}));
  assert.deepEqual(calls.splice(0), ['use default', 'restore fresh'], 'the next normal job brings the normal version back');
  await go(make({}, {test_type: null}));
  assert.deepEqual(calls.splice(0), ['check']);
  assert.match((await go(make({appVersion: A})))!, /does not hold the environment alone/);
  assert.match((await go(make({appVersion: '--help', resourceLeases: lease})))!, /full commit id/);
  assert.match((await go(make({appVersion: A, resourceLeases: lease}, {environment: {name: 'local', kind: 'local', config: {fixtures: {}}}})))!, /declares no fixtures.version/);
  assert.match((await go(make({appVersion: A, resourceLeases: lease}, {environment: {name: 'local', kind: 'staging', config: {fixtures}}})))!, /only allowed in local/);
  assert.deepEqual(calls, []);
  code = 1;
  assert.match((await go(make({}, {test_type: null})))!, /does not run its normal version: other version/);
});
