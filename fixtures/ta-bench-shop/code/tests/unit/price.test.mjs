import assert from 'node:assert/strict';
import test from 'node:test';
import {discounted} from '../../src/price.mjs';

test('a discount lowers the price', () => {
  assert.equal(discounted(400, 0.25), 300);
  assert.equal(discounted(99, 0.5), 50);
});
