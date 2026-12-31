import assert from 'node:assert/strict';
import test from 'node:test';
import {refund} from '../../src/refund.mjs';

test('refund before shipping', () => {
  assert.equal(refund(1000), 1000);
});
