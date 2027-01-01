import assert from 'node:assert/strict';
import test from 'node:test';
import {refund} from '../../src/refund.mjs';

test('refunds before and after shipping', () => {
  assert.equal(refund(1000), 1000);
  assert.equal(refund(1001, 7), 500);
  assert.equal(refund(1000, 8), 0);
});
