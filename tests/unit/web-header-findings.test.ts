import assert from 'node:assert/strict';
import {test} from 'node:test';
import {headerFindings} from '../../packages/worker/src/engines/web/quality.ts';

const nosniff = (value?: string) => headerFindings(value === undefined ? {} : {'X-Content-Type-Options': value}, false).findings.some(f => f.defectClass === 'missing-nosniff');

test('nosniff sent by both the app and its proxy counts as present, as in browsers', () => {
  for (const value of ['nosniff', 'NoSniff', 'nosniff, nosniff', 'nosniff\nnosniff']) assert.equal(nosniff(value), false, JSON.stringify(value));
});

test('a missing or wrong nosniff value is still reported', () => {
  for (const value of [undefined, '', 'sniff', 'none, nosniff', 'nosniff-ish']) assert.equal(nosniff(value), true, JSON.stringify(value));
});
