import assert from 'node:assert/strict';
import test from 'node:test';
import {SECURITY_CLASSES, TEST_TYPES, apiSecuritySchema, countsFor, decide, safetyPolicySchema} from '../../packages/contracts/src/index.ts';

test('every class of a suite belongs to one test type', () => {
  for (const c of Object.values(SECURITY_CLASSES).flat()) assert.equal(TEST_TYPES.filter(t => t.runner?.engine === 'api-security' && countsFor(t.runner, c)).length, 1, c);
});

test('the policy lets it run only in a local environment that allows both changes and hostile input', () => {
  const allowed = (kind: any, allowMutatingHttp: boolean, allowFuzz: boolean) => decide(kind, safetyPolicySchema.parse({allowMutatingHttp, allowFuzz}), {engine: 'api-security', testAccountsOnly: true} as any, {productionEnabled: false} as any).allowed;
  assert.deepEqual([allowed('local', true, true), allowed('local', true, false), allowed('local', false, true), allowed('staging', true, true), allowed('production', true, true)], [true, false, false, false, false]);
});

test('declarations are checked', () => {
  assert.equal(apiSecuritySchema.safeParse({}).success, true);
  assert.equal(apiSecuritySchema.safeParse({penetration: {pages: ['/search']}}).success, false);
  assert.equal(apiSecuritySchema.safeParse({uploads: [{name: 'x', role: 'userA', path: '/f'}]}).success, false);
});
