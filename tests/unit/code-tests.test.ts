import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {CODE_SUITES, codeSuiteClasses, countsFor, findTestType, repoTestsSchema} from '../../packages/contracts/src/index.ts';
import {isRestrictive, npmLicences, pythonLicences} from '../../packages/worker/src/engines/security/licences.ts';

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

test('licences: a free choice is fine, development tools do not count, Python metadata is read', () => {
  assert.deepEqual(['MIT', '(MIT OR GPL-3.0-only)', 'LGPL-3.0', 'MPL-2.0', ''].map(isRestrictive), [false, false, false, false, false]);
  assert.deepEqual(['AGPL-3.0-only', 'MIT AND GPL-2.0', 'SSPL-1.0'].map(isRestrictive), [true, true, true]);
  assert.deepEqual(npmLicences(JSON.stringify({packages: {'': {}, 'node_modules/@a/b': {version: '1', license: 'MIT'}, 'node_modules/x/node_modules/c': {version: '2', license: 'GPL-3.0'}, 'node_modules/d': {dev: true, license: 'GPL-3.0'}}})),
    [{name: '@a/b', version: '1', licence: 'MIT'}, {name: 'c', version: '2', licence: 'GPL-3.0'}]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-licences-'));
  const add = (name: string, text: string) => { fs.mkdirSync(path.join(dir, `${name}-1.dist-info`)); fs.writeFileSync(path.join(dir, `${name}-1.dist-info`, 'METADATA'), text); };
  add('a', 'Name: a\nVersion: 1\nLicense-Expression: BSD-3-Clause\n\nGPL is mentioned here');
  add('b', 'Name: b\nVersion: 1\nClassifier: License :: OSI Approved :: GNU Affero General Public License v3\n\n');
  add('c', 'Name: c\nVersion: 1\nClassifier: License :: OSI Approved :: GNU Lesser General Public License v3 (LGPLv3)\n\n');
  assert.deepEqual(pythonLicences(dir).map(p => p.licence), ['BSD-3-Clause', 'AGPL', 'LGPL']);
  fs.rmSync(dir, {recursive: true});
});
