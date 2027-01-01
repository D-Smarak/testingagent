import assert from 'node:assert/strict';
import test from 'node:test';
import {placeOrder} from '../../src/checkout.mjs';

test('the total is quantity times price', () => {
  const store = {save(o) { this.o = o; }, load() { return this.o; }}; // A stand-in: the real store has its own tests.
  assert.equal(placeOrder(store, 'o1', [{productId: 1, qty: 2, price: 300}]), 600);
});
