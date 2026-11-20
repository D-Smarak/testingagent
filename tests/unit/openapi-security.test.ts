import test from 'node:test';
import assert from 'node:assert/strict';
import {operations} from '../../packages/worker/src/engines/api/openapi.ts';

const spec = (extra: any = {}) => ({openapi: '3.0.3', paths: {
  '/undeclared/': {get: {}},
  '/anon-allowed/': {get: {security: [{}]}},
  '/jwt/': {get: {security: [{jwtAuth: []}]}},
  '/explicit-none/': {get: {security: []}},
}, ...extra});
const pub = (ops: ReturnType<typeof operations>) => Object.fromEntries(ops.map(o => [o.path, [o.public, o.securityDeclared]]));

test('undeclared security follows OpenAPI semantics by default and can be treated as protected per target', () => {
  assert.deepEqual(pub(operations(spec())), {'/undeclared/': [true, false], '/anon-allowed/': [true, true], '/jwt/': [false, true], '/explicit-none/': [true, true]});
  assert.deepEqual(pub(operations(spec(), {undeclaredSecurity: 'protected'})), {'/undeclared/': [false, false], '/anon-allowed/': [true, true], '/jwt/': [false, true], '/explicit-none/': [true, true]});
  // A global security requirement is a declaration: the target setting does not override it.
  assert.deepEqual(pub(operations(spec({security: [{jwtAuth: []}]}), {undeclaredSecurity: 'public'}))['/undeclared/'], [false, true]);
});
