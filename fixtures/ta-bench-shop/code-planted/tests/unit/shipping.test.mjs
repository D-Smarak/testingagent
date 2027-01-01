import assert from 'node:assert/strict';
import test from 'node:test';
import {shippingFee} from '../../src/shipping.mjs';

test('shipping is free for large orders', () => {
  assert.equal(shippingFee(100), 100);
  assert.equal(shippingFee(9000), 0);
});
