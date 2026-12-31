import assert from 'node:assert/strict';
import test from 'node:test';
import {LOAD_CLASSES, TEST_TYPES, countsFor} from '../../packages/contracts/src/index.ts';

test('every class of a suite belongs to one test type', () => {
  for (const c of Object.values(LOAD_CLASSES).flat()) assert.equal(TEST_TYPES.filter(t => t.runner?.engine === 'load' && countsFor(t.runner, c)).length, 1, c);
});
