import assert from 'node:assert/strict';
import test from 'node:test';
import {findTestType, scoreBench, type Assertion, type BenchJob} from '../../packages/contracts/src/index.ts';
import {compareWithBaseline, summarize} from '../../scripts/ta-bench/types-score.ts';

const type = findTestType('accessibility')!;
const defects = [{id: 'D1', testType: 'accessibility', defectClass: 'a11y-violation', location: '/', signature: 'button-name'}, {id: 'D2', testType: 'smoke', defectClass: 'http-5xx', location: '/offers'}];
const finding = (location: string, signature: string, status: 'failed' | 'passed' = 'failed') =>
  ({probe: {surface: 'web', location, deviceProfile: 'web-desktop', defectClass: 'a11y-violation'}, status, signature}) as Assertion;
const job = (status: string, ...assertions: Assertion[]): BenchJob => ({id: 'j', status, summary: 'why', assertions});
const clean = job('passed', finding('/', '', 'passed'));

test('a type passes only when it finds its own defect and the clean version is silent', () => {
  const row = scoreBench(type, defects, {planted: job('failed', finding('/', 'button-name')), clean});
  assert.deepEqual([row.result, row.found, row.missed, row.falseAlarms], ['pass', ['D1'], [], []]);
  assert.deepEqual(scoreBench(type, defects, {planted: job('failed', finding('/', 'image-alt')), clean}).missed, ['D1']);
  const noisy = scoreBench(type, defects, {planted: job('failed', finding('/', 'button-name')), clean: job('failed', finding('/x', 'image-alt'))});
  assert.deepEqual([noisy.result, noisy.falseAlarms.length], ['incomplete', 1]);
});

test('a job that did not finish finds nothing and proves no silence', () => {
  const row = scoreBench(type, defects, {planted: job('blocked', finding('/', 'button-name')), clean: job('passed')});
  assert.deepEqual([row.result, row.missed], ['incomplete', ['D1']]);
  assert.deepEqual(row.notes, ['planted: job blocked, why', 'clean: no check of this type reported a result']);
  assert.equal(scoreBench(type, defects, {planted: job('failed', finding('/', 'button-name'))}).result, 'incomplete');
});

test('a type without an engine is reported as such, with its defects missed', () => {
  const row = scoreBench({...findTestType('file-upload')!, runner: undefined}, [{id: 'W', testType: 'file-upload', defectClass: 'x', location: 'y'}], {});
  assert.deepEqual([row.result, row.missed], ['cannot-run', ['W']]);
  assert.deepEqual(summarize([row]), {pass: 0, incomplete: 0, cannotRun: 1, planted: 1, found: 0, missed: 1, falseAlarms: 0});
});

test('the baseline comparison names what got worse and ignores types that were not run', () => {
  const good = scoreBench(type, defects, {planted: job('failed', finding('/', 'button-name')), clean});
  assert.deepEqual(compareWithBaseline([good], [good, {...good, key: 'smoke'}]), []);
  const lost = scoreBench(type, defects, {planted: job('passed'), clean});
  assert.deepEqual(compareWithBaseline([lost], [good]), ['accessibility: no longer finds D1']);
  assert.deepEqual(compareWithBaseline([good], [lost]), []);
});
