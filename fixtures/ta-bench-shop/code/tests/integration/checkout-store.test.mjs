import assert from 'node:assert/strict';
import test from 'node:test';
import {placeOrder} from '../../src/checkout.mjs';
import {OrderStore} from '../../src/order-store.mjs';

test('checkout works with the real order store', () => {
  assert.equal(placeOrder(new OrderStore(), 'o1', [{productId: 1, qty: 2, price: 300}]), 600);
});
