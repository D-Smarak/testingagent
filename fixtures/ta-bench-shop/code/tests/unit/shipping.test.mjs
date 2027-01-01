import assert from 'node:assert/strict';
import test from 'node:test';
import {shippingFee} from '../../src/shipping.mjs';

test('shipping is free from Rs. 2000', () => {
  assert.equal(shippingFee(1999), 100);
  assert.equal(shippingFee(2000), 0);
});
