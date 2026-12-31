import test from 'node:test';
import assert from 'node:assert/strict';
import {mobileExploreInputSchema, sessionSecretCreateSchema, sessionSecretIdsSchema, sessionSecretRefSchema, isSecretCapableJob} from '../../packages/contracts/src/index.ts';
import {hasSecretPlaceholder, onlySecretPlaceholders, secretsPromptBlock, substituteSecretPlaceholders, type SecretEntry} from '../../packages/worker/src/shared/secret-placeholders.ts';
import {redactSecretValues, redactSecretValuesDeep, redactText, registerSecretValues, unregisterSecretValues} from '../../packages/worker/src/shared/redact.ts';
import {buildSessionSecretSet, loadSessionSecrets, sessionSecretResolver} from '../../packages/worker/src/shared/session-secrets.ts';
import {resolvePlaceholders} from '../../packages/worker/src/engines/flutter/explore-ai.ts';
import {sessionSecretPath} from '../../apps/coordinator/src/services/session-secrets.ts';
import {assertTargetPath} from '../../apps/coordinator/src/secrets/bao.ts';

const entries: SecretEntry[] = [{name: 'Login password', kind: 'password', value: 'fake-pass-123'}, {name: 'API key', kind: 'api-key', value: 'fake-key-abc'}];
const byName = new Map(entries.map(e => [e.name.toLowerCase(), e]));

test('placeholder substitution is local, case-insensitive on names, and reports unknown names', () => {
  const r = substituteSecretPlaceholders('{{secret:Login password}}', byName);
  assert.deepEqual([r.text, r.used, r.kinds, r.unknown], ['fake-pass-123', ['Login password'], ['password'], []]);
  assert.equal(substituteSecretPlaceholders('{{secret:login PASSWORD}}', byName).text, 'fake-pass-123');
  const u = substituteSecretPlaceholders('x {{secret:Nope}} y', byName);
  assert.deepEqual([u.text, u.unknown], ['x  y', ['Nope']]);
  assert.equal(substituteSecretPlaceholders('plain text', byName).text, 'plain text');
  assert.ok(hasSecretPlaceholder('a {{secret:API key}}') && !hasSecretPlaceholder('{{password}}'));
  assert.ok(onlySecretPlaceholders(' {{secret:API key}} ') && !onlySecretPlaceholders('pre {{secret:API key}}') && !onlySecretPlaceholders('literal'));
  assert.match(secretsPromptBlock([{name: 'API key', kind: 'api-key'}]), /\{\{secret:API key\}\} \(api-key\)/);
  assert.equal(secretsPromptBlock([]), '');
});

test('redactor replaces values of length >= 4 with [SECRET:NAME], longest first, and ignores short values', () => {
  const set = buildSessionSecretSet('t1', [...entries, {id: 'x', name: 'Pin', kind: 'otp', value: '123'}].map((e, i) => ({id: String(i), ...e})));
  try {
    assert.equal(set.redact('pw=fake-pass-123 key=fake-key-abc pin=123'), 'pw=[SECRET:Login password] key=[SECRET:API key] pin=123');
    // process-wide registry: redactText, step events and nested results are scrubbed too, including JSON-escaped and URL-encoded forms
    assert.equal(redactText('typed fake-pass-123'), 'typed [SECRET:Login password]');
    assert.equal(redactSecretValues('a%20b'), 'a%20b');
    assert.deepEqual(redactSecretValuesDeep({a: ['fake-key-abc'], b: {c: 'ok fake-pass-123'}, n: 5}), {a: ['[SECRET:API key]'], b: {c: 'ok [SECRET:Login password]'}, n: 5});
    assert.deepEqual(set.describe(), [{name: 'Login password', kind: 'password'}, {name: 'API key', kind: 'api-key'}, {name: 'Pin', kind: 'otp'}]);
    assert.ok(!JSON.stringify(set.describe()).includes('fake-'));
  } finally {
    set.dispose();
  }
  assert.equal(redactText('typed fake-pass-123'), 'typed fake-pass-123', 'disposed: nothing registered');
  registerSecretValues('t2', [{name: 'Quote', value: 'pa"ss\\word'}]);
  assert.equal(redactSecretValues(JSON.stringify({v: 'pa"ss\\word'})), '{"v":"[SECRET:Quote]"}');
  unregisterSecretValues('t2');
});

test('loadSessionSecrets resolves each listed id through the broker seam and reports unresolvable ones by name only', async () => {
  const original = sessionSecretResolver.resolve;
  sessionSecretResolver.resolve = async (_job, id) => {
    if (id === 'bad') throw Error('denied');
    return {name: 'Login password', kind: 'password', value: 'fake-pass-123'};
  };
  try {
    const set = await loadSessionSecrets({id: 'job-1', input: {sessionSecrets: [{id: 'ok', name: 'Login password'}, {id: 'bad', name: 'Missing one'}]}});
    assert.equal(set.byName.get('login password')?.value, 'fake-pass-123');
    assert.deepEqual(set.missing, ['Missing one']);
    set.dispose();
  } finally {
    sessionSecretResolver.resolve = original;
  }
});

test('mobile resolvePlaceholders: {{secret:NAME}} follows the password rule and unknown names resolve to nothing', () => {
  const secrets = new Map(entries.map(e => [e.name.toLowerCase(), e]));
  const creds = {email: 'a@b.co', password: 'acct-pass', secrets};
  const ok = resolvePlaceholders('{{secret:Login password}}', creds, {allowPassword: true});
  assert.deepEqual([ok.text, ok.isSecret, ok.blockedPassword], ['fake-pass-123', true, undefined]);
  const blocked = resolvePlaceholders('{{secret:Login password}}', creds, {allowPassword: false});
  assert.deepEqual([blocked.text, blocked.blockedPassword], ['', true]);
  assert.equal(resolvePlaceholders('{{secret:API key}}', creds, {allowPassword: false}).text, 'fake-key-abc', 'non-password kinds may go into plain fields');
  assert.equal(resolvePlaceholders('{{secret:Nope}}', creds).text, '');
  // existing behaviour is unchanged
  assert.deepEqual(resolvePlaceholders('{{email}}', {email: 'a@b.co'}), {text: 'a@b.co', isSecret: true});
  assert.equal(resolvePlaceholders('{{password}}', {password: 'p'}, {allowPassword: false}).blockedPassword, true);
});

test('input validation: create body, id list and names-only refs', () => {
  const good = {name: 'Login password', kind: 'password', value: 'x', scope: 'session'};
  assert.ok(sessionSecretCreateSchema.safeParse(good).success);
  for (const bad of [{name: ''}, {name: 'a'.repeat(61)}, {name: 'bad/name'}, {name: 'bad{{x}}'}, {kind: 'cookie'}, {value: ''}, {value: 'v'.repeat(4097)}, {scope: 'global'}])
    assert.ok(!sessionSecretCreateSchema.safeParse({...good, ...bad}).success, JSON.stringify(bad));
  assert.ok(sessionSecretCreateSchema.safeParse({...good, name: 'A-b_c.d 9', value: 'v'.repeat(4096)}).success);
  const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  assert.ok(sessionSecretIdsSchema.safeParse([id]).success);
  assert.ok(!sessionSecretIdsSchema.safeParse(Array(11).fill(id)).success);
  assert.ok(!sessionSecretIdsSchema.safeParse(['not-a-uuid']).success);
  assert.ok(sessionSecretRefSchema.safeParse({id, name: 'n', kind: 'token'}).success);
  assert.ok(isSecretCapableJob('web', {mode: 'explore'}) && isSecretCapableJob('mobile-explore', {}) && !isSecretCapableJob('web', {mode: 'matrix'}) && !isSecretCapableJob('api-authz', {mode: 'explore'}));
});

test('mobile-explore input keeps sessionSecrets (names only) and bounds them', () => {
  const base = {buildJobId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', buildSha256: 'a'.repeat(64)};
  const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3302';
  const parsed = mobileExploreInputSchema.parse({...base, sessionSecrets: [{id, name: 'Login password', kind: 'password'}]});
  assert.deepEqual(parsed.sessionSecrets, [{id, name: 'Login password', kind: 'password'}]);
  assert.ok(!mobileExploreInputSchema.safeParse({...base, sessionSecrets: Array(11).fill({id, name: 'n', kind: 'other'})}).success);
});

test('OpenBao paths for session secrets always pass the target-path guard', () => {
  const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  for (const name of ['nepolive', 'My Project!', 'Ünï.code', '--weird--', 'A'.repeat(200)]) assert.doesNotThrow(() => assertTargetPath(sessionSecretPath(name, id)), name);
  assert.equal(sessionSecretPath('nepolive', id), `testingagent/targets/nepolive/session-secrets/${id}`);
});

test('test contact data: placeholders become harmless values, the trace shows only their names, and a target may set its own number', async () => {
  const {substituteTestPlaceholders, describeTestPlaceholders} = await import('../../packages/worker/src/shared/secret-placeholders.ts');
  assert.equal(substituteTestPlaceholders('{{test:email}} {{TEST:phone}}'), 'qa.tester@example.com +12025550123');
  assert.equal(substituteTestPlaceholders('{{test:phone}}', '+4915550100$&'), '+4915550100$&', 'the number is taken literally');
  assert.equal(describeTestPlaceholders('{{test:email}} {{test:phone}}'), '[test email] [test phone]');
});

test('an action id goes to the model as it is, unless the privacy filter would change it', async () => {
  const {modelActionId} = await import('../../packages/worker/src/engines/web/explorer.ts');
  const id = (name: string) => modelActionId({id: `button:${name}:7`, name, index: 7});
  assert.equal(id('Buy now'), 'button:Buy now:7');
  for (const name of ['Write to help@shop.example', 'Call 9812345678 today', '9812345678', '+977 9812345678', 'Basic plan']) assert.equal(id(name), 'action:7', name);
});
