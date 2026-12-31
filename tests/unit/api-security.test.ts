import assert from 'node:assert/strict';
import test from 'node:test';
import {SECURITY_CLASSES, TEST_TYPES, apiSecuritySchema, countsFor, decide, safetyPolicySchema} from '../../packages/contracts/src/index.ts';

const PLANTED: [suite: string, flaw: string, classes: string[]][] = [
  ['authentication-session', 'open', ['forged-token-accepted', 'refresh-token-as-access', 'session-not-required', 'session-survives-sign-out', 'session-survives-sign-out-everywhere', 'token-in-address-accepted']],
  ['authentication-session', 'unsigned', ['forged-token-accepted']],
  ['authentication-session', 'no-signature-check', ['forged-token-accepted']],
  ['authentication-session', 'address-token', ['token-in-address-accepted']],
  ['authentication-session', 'loose-cookie', ['session-cookie-readable']],
  ['authentication-session', 'any-token', ['refresh-token-as-access']],
  ['authentication-session', 'refresh-twice', ['refresh-token-reusable']],
  ['authentication-session', 'refresh-lives', ['refresh-token-survives-sign-out']],
  ['authentication-session', 'access-lives', ['session-survives-sign-out']],
  ['authentication-session', 'others-live', ['session-survives-sign-out-everywhere']],
  ['penetration', 'sql-error', ['sql-injection']], ['penetration', 'sql-silent', ['sql-injection']], ['penetration', 'sql-body', ['sql-injection']],
  ['penetration', 'template', ['template-injection']], ['penetration', 'reflect', ['reflected-script']], ['penetration', 'files', ['path-traversal']], ['penetration', 'redirect', ['open-redirect']],
  ['penetration', 'cookie-acts', ['forged-request-accepted']],
  ['sensitive-data', 'hash', ['secret-in-answer']], ['sensitive-data', 'public-phone', ['personal-data-exposed']], ['sensitive-data', 'friend-email', ['personal-data-exposed']], ['sensitive-data', 'shared-cache', ['private-answer-cacheable']],
  ['rate-limit-abuse', 'guess-login', ['no-login-rate-limit']], ['rate-limit-abuse', 'tells-accounts', ['user-enumeration']], ['rate-limit-abuse', 'guess-codes', ['no-rate-limit']], ['rate-limit-abuse', 'trusts-header', ['rate-limit-bypass']],
  ['file-upload', 'any-type', ['dangerous-file-accepted', 'file-content-not-checked', 'photo-details-kept']], ['file-upload', 'any-content', ['file-content-not-checked', 'photo-details-kept']], ['file-upload', 'any-size', ['oversized-file-accepted']],
  ['file-upload', 'open-files', ['private-file-exposed']], ['file-upload', 'keeps-details', ['photo-details-kept']],
];

test('every class of a suite but the browser one has a planted weakness, and belongs to one test type', () => {
  const seen = new Set(PLANTED.flatMap(p => p[2]));
  assert.deepEqual(Object.values(SECURITY_CLASSES).flat().filter(c => !c.endsWith('*') && !seen.has(c)), ['stored-script']);
  for (const cls of seen) assert.equal(TEST_TYPES.filter(t => t.runner?.engine === 'api-security' && countsFor(t.runner, cls)).length, 1, cls);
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
