import test from 'node:test';
import assert from 'node:assert/strict';
import {nameContainsText} from '../../packages/worker/src/engines/web/quality.ts';

test('an accessible name contains the visible text only as whole words in order', () => {
  assert.ok(nameContainsText('Notifications (3)', '3'));
  assert.ok(nameContainsText('Send  now, please', 'Send\nNow'));
  assert.ok(nameContainsText('नेपाली भाषा', 'नेपाली'));
  assert.ok(!nameContainsText('Notifications (13)', '3'));
  assert.ok(!nameContainsText('Add to personal cart', 'Add to cart'));
  assert.ok(!nameContainsText('Explore brand: Himalayan Pantry', 'Himalayan Pantry Gift Card'));
  assert.ok(!nameContainsText('Menu', '☰'), 'text without words is left to axe');
});
