import assert from 'node:assert/strict';
import test from 'node:test';
import {cartBadge} from '../../src/cart-badge.mjs';

test('the badge shows the number of pieces', () => {
  assert.match(cartBadge([{qty: 2}, {qty: 1}]), />3<\/span>$/);
  assert.equal(cartBadge([]), '');
});
