import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {CODE_SUITES, codeSuiteClasses, countsFor, findTestType, repoTestsSchema} from '../../packages/contracts/src/index.ts';

test('each code suite is a test type of its own, with its own finding classes', () => {
  const seen = new Set<string>();
  for (const suite of CODE_SUITES) {
    const runner = findTestType(suite)?.runner;
    assert.deepEqual([runner?.engine, runner?.input], ['code-tests', {suite}]);
    for (const c of codeSuiteClasses(suite)) { assert.ok(!seen.has(c)); seen.add(c); assert.ok(countsFor(runner!, c.replace('*', 'x'))); }
  }
});

test('a manifest cannot point outside the repository or at an unpinned image', () => {
  const ok = {runner: 'node', suites: {unit: {include: ['tests/*.mjs']}}};
  assert.ok(repoTestsSchema.safeParse(ok).success);
  for (const bad of [{...ok, image: 'node:24'}, {...ok, suites: {unit: {include: ['../x']}}}, {...ok, suites: {unit: {include: ['--import=x']}}}, {...ok, runner: 'pytest'}, {...ok, overlay: 'targets/../.secrets'},
    {...ok, dependencies: [{path: 'deps', mount: '/etc'}]}, {...ok, coverage: {suites: ['integration'], include: ['src/*']}}, {...ok, runner: 'vitest', coverage: {suites: ['unit'], include: ['src/*']}}])
    assert.ok(!repoTestsSchema.safeParse(bad).success, JSON.stringify(bad));
});
