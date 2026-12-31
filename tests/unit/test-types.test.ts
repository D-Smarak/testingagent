import test from 'node:test';
import assert from 'node:assert/strict';
import {applyTestType, benchSchema, countsFor, ENGINES, ENGINES_WITHOUT_TEST_TYPE, findTestType, jobSchema, TEST_TYPES, testTypeStatus,
  type Assertion, type TestTypeJob} from '../../packages/contracts/src/index.ts';
import {formatTestTypes} from '../../packages/cli/src/commands/test-types.ts';

const finding = (status: 'passed' | 'failed', defectClass = 'a11y-violation', location = '/cart'): Assertion =>
  ({probe: {surface: 'web', location, deviceProfile: 'web-desktop', defectClass}, status});
const planted = benchSchema.parse({variant: 'planted', defects: [{id: 'P-59', testType: 'accessibility', defectClass: 'a11y-violation', location: '/cart'}]});
const clean = benchSchema.parse({variant: 'clean', twinOf: 'bench'});
const input = findTestType('accessibility')!.runner!.input!;
const job = (id: string, more: Partial<TestTypeJob>): TestTypeJob =>
  ({id, testType: 'accessibility', engine: 'web', input, status: 'passed', at: '2026-01-01T00:00:00.000Z', project: 'app', assertions: [finding('passed')], untriaged: 0, ...more});
const PLANTED = job('p', {project: 'bench', bench: planted, status: 'failed', assertions: [finding('failed')]});
const CLEAN = job('c', {project: 'bench-clean', bench: clean});
const TARGET = job('t', {status: 'failed', assertions: [finding('failed')]});
const LATER = '2026-01-02T00:00:00.000Z';
const status = (...jobs: TestTypeJob[]) => testTypeStatus(jobs).find(t => t.key === 'accessibility')!;

test('there are 64 types with the numbers, unique names and known engines', () => {
  assert.deepEqual(TEST_TYPES.map(t => t.id), Array.from({length: 64}, (_, i) => i + 1));
  assert.equal(new Set(TEST_TYPES.map(t => t.key)).size, 64);
  assert.equal(new Set(TEST_TYPES.map(t => t.name)).size, 64);
  // Spot checks against the owner's numbering, one per group boundary.
  for (const [id, key] of [[8, 'dependency-licence'], [9, 'api-response'], [17, 'smoke'], [31, 'product'], [39, 'authentication-session'], [47, 'page-performance'], [56, 'visual-regression'], [64, 'monitoring-logging']] as const)
    assert.equal(findTestType(String(id))?.key, key);
  for (const t of TEST_TYPES) assert.ok(t.runner || t.gap, `${t.key} has neither an engine nor a reason`);
});

test('the audit covers every engine exactly once: a type runs it, or there is a reason why none does', () => {
  const used = new Set(TEST_TYPES.flatMap(t => t.runner ? [t.runner.engine] : []));
  for (const e of ENGINES) assert.notEqual(used.has(e), e in ENGINES_WITHOUT_TEST_TYPE, e);
});

test('one check never counts for two types that run the same way', () => {
  const typed = TEST_TYPES.filter(t => t.runner);
  for (const a of typed) for (const b of typed) {
    if (a.id >= b.id || a.runner!.engine !== b.runner!.engine || a.runner!.input?.mode !== b.runner!.input?.mode) continue;
    for (const c of a.runner!.checks) assert.equal(countsFor(b.runner!, c.replace('*', 'x')), false, `${c}: ${a.key} and ${b.key}`);
    for (const c of b.runner!.checks) assert.equal(countsFor(a.runner!, c.replace('*', 'x')), false, `${c}: ${a.key} and ${b.key}`);
  }
});

test('without evidence no type is working', () => {
  for (const t of testTypeStatus([])) {
    assert.equal(t.state, t.engine ? 'partial' : 'missing', t.key);
    assert.deepEqual(t.evidence, []);
    assert.equal(t.lastRun, null);
  }
});

test('all three proofs make a type working, in the order planted, clean, target', () => {
  const s = status(TARGET, CLEAN, PLANTED);
  assert.equal(s.state, 'working');
  assert.deepEqual(s.evidence, ['p', 'c', 't']);
});

test('any proof that is absent or does not hold keeps a type from working', () => {
  const cases: [string, TestTypeJob[]][] = [
    ['no planted job', [CLEAN, TARGET]],
    ['no clean job', [PLANTED, TARGET]],
    ['no target job', [PLANTED, CLEAN]],
    ['planted defect missed', [{...PLANTED, assertions: [finding('passed')]}, CLEAN, TARGET]],
    ['a finding elsewhere is not the planted one', [{...PLANTED, assertions: [finding('failed', 'a11y-violation', '/other')]}, CLEAN, TARGET]],
    ['another violation on the same page is not the planted one', [{...PLANTED, bench: benchSchema.parse({variant: 'planted', defects: [{id: 'P-59', testType: 'accessibility', defectClass: 'a11y-violation', location: '/cart', signature: 'button-name'}]}), assertions: [{...finding('failed'), signature: 'color-contrast'}]}, CLEAN, TARGET]],
    ['false alarm on the clean version', [PLANTED, {...CLEAN, status: 'failed', assertions: [finding('failed')]}, TARGET]],
    ['clean run without a check of this type', [PLANTED, {...CLEAN, assertions: []}, TARGET]],
    ['clean version of another bench', [PLANTED, {...CLEAN, bench: benchSchema.parse({variant: 'clean', twinOf: 'other'})}, TARGET]],
    ['target findings not triaged', [PLANTED, CLEAN, {...TARGET, untriaged: 1}]],
    ['target run without a check of this type', [PLANTED, CLEAN, {...TARGET, assertions: [finding('failed', 'broken-image')]}]],
    ['blocked target job', [PLANTED, CLEAN, {...TARGET, status: 'blocked'}]],
    ['job ran with other input than the type has now', [PLANTED, CLEAN, {...TARGET, input: {...input, quality: {axe: 'off', vitals: false, headers: false}}}]],
    ['job on another engine', [PLANTED, CLEAN, {...TARGET, engine: 'playwright'}]],
  ];
  for (const [name, jobs] of cases) {
    const s = status(...jobs);
    assert.equal(s.state, 'partial', name);
    // Without a planted job there is no bench whose clean version could count.
    assert.equal(s.evidence.length, name === 'no planted job' ? 1 : 2, name);
  }
});

test('a newer run that misses the defect takes the state away; an unfinished one does not', () => {
  assert.equal(status(PLANTED, CLEAN, TARGET, {...PLANTED, id: 'p2', at: LATER, assertions: [finding('passed')]}).state, 'partial');
  const running = status(PLANTED, CLEAN, TARGET, {...TARGET, id: 't2', at: LATER, status: 'running', assertions: []});
  assert.equal(running.state, 'working');
  assert.equal(running.lastRun!.jobId, 't2');
});

test('a run of chosen requirements is no proof of the whole type', () => {
  const only = {...input, only: ['PAY-ONCE']};
  assert.equal(status(PLANTED, CLEAN, {...TARGET, input: only}).proofs.target.jobId, null);
  assert.deepEqual(status(PLANTED, CLEAN, TARGET, {...TARGET, id: 't2', at: LATER, input: only}).evidence, ['p', 'c', 't']);
});

test('jobs cannot make a type without an engine work, and a project can rule a type out with a reason', () => {
  // Every real type has an engine now, so this one is made up.
  const bare = {...TEST_TYPES[0], id: 65, key: 'made-up', runner: undefined, gap: 'No engine'};
  const jobs = [PLANTED, CLEAN, TARGET].map(j => ({...j, testType: 'made-up'}));
  assert.deepEqual(testTypeStatus(jobs, {}, [bare]).map(t => [t.state, t.engine, t.evidence, t.gap]), [['missing', null, [], 'No engine']]);
  assert.deepEqual(TEST_TYPES.filter(t => !t.runner).map(t => t.key), []);
  const s = testTypeStatus([], {'installation-deployment': 'The app has no visual baseline'}).find(t => t.key === 'installation-deployment')!;
  assert.deepEqual([s.state, s.gap], ['not-applicable', 'The app has no visual baseline']);
});

test('evidence survives the key order Postgres gives back', () => {
  const quality = Object.fromEntries(Object.entries(input.quality as object).reverse());
  assert.equal(status(PLANTED, CLEAN, {...TARGET, input: {quality, mode: 'matrix', extra: 1}}).state, 'working');
});

test('a bench gives each type its own planted defect', () => {
  const defect = {id: 'A', testType: 'ui-functional', defectClass: 'page-error', location: '/'};
  const parse = (defects: object[]) => benchSchema.safeParse({variant: 'planted', defects}).success;
  assert.equal(parse([defect]), true);
  assert.equal(parse([defect, {...defect, id: 'B', testType: 'exploratory'}]), false, 'one defect for two types');
  assert.equal(parse([defect, defect]), false, 'same id twice');
  assert.equal(parse([{...defect, defectClass: 'http-4xx'}]), false, 'a check that does not belong to the type');
  assert.equal(parse([{...defect, testType: 'nonsense'}]), false);
});

test('starting by name fixes the engine and its input', () => {
  const projectId = '7d8f8f0e-3c7e-4f7e-9c56-0e2b6a1c9a11';
  for (const testType of ['accessibility', '59', 'Accessibility testing']) {
    const j = jobSchema.parse(applyTestType({projectId, testType, input: {routes: ['/']}}));
    assert.deepEqual([j.testType, j.engine, j.input], ['accessibility', 'web', {routes: ['/'], ...input}]);
  }
  assert.throws(() => applyTestType({testType: 'nonsense'}), /Unknown test type/);
  assert.throws(() => applyTestType({testType: 'accessibility', engine: 'api-fuzz'}), /runs on web/);
  assert.throws(() => applyTestType({testType: 'accessibility', input: {mode: 'explore'}}), /fixes the input "mode"/);
  assert.deepEqual(applyTestType({engine: 'web'}), {engine: 'web'}, 'other jobs are untouched');
});

test('the CLI table shows the counts and what is missing', () => {
  const out = formatTestTypes(testTypeStatus([PLANTED, CLEAN]));
  assert.match(out, /working 0, partial \d+, missing \d+, not applicable 0/);
  assert.match(out, / 59 {2}partial +accessibility +Accessibility testing \(web\)\n +planted: yes; clean: yes; target: No finished job/);
});
