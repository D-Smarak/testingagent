import test from 'node:test';
import assert from 'node:assert/strict';
import {webTargetSchema} from '../../packages/contracts/src/project.ts';

test('the manifest refuses a detail address without an id part', () => {
  const target = (pattern: string) => webTargetSchema.safeParse({kind: 'web', id: 'w', environment: 'local', detailRoutes: [{from: '/orders', pattern}]});
  assert.equal(target('/orders/:id').success, true);
  assert.equal(target('/orders').success, false);
});
