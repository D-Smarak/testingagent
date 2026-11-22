import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {checkAnswer, cliSandboxArgs, sandboxArgs, subscriptionAdmitted} from '../../packages/worker/src/repair/codex-review.ts';
import {isSubscriptionModel, SUBSCRIPTION_ROLES} from '../../packages/contracts/src/models.ts';
import {root, state} from '../../packages/worker/src/config.ts';

const bwrap = ['/usr/bin/bwrap', '/bin/bwrap'].find(p => fs.existsSync(p));

test('subscription model ids are narrow and limited to the owner-approved verification and explorer roles', () => {
  assert.ok(isSubscriptionModel('codex:gpt-6-luna'));
  assert.ok(isSubscriptionModel('claude:claude-sonnet-5-5'));
  assert.ok(isSubscriptionModel('gemini:gemini-3.5-flash'));
  for (const bad of ['codex:', 'codex:../x', 'codex:a b', "codex:x';rm -rf /", 'openai/gpt-6-luna', 'codex:GPT', 'claude:', "claude:x'$(id)", 'gemini:a/b', 'cursor:gpt-6', 'CLAUDE:opus']) assert.equal(isSubscriptionModel(bad), false, bad);
  assert.deepEqual([...SUBSCRIPTION_ROLES], ['verification', 'explorer']);
  for (const role of ['coding', 'escalation', 'triage', 'vision']) assert.ok(!SUBSCRIPTION_ROLES.includes(role), role);
});

test('the Codex sandbox sees no home, repository, state or host /tmp files and cannot write outside its work dir', {skip: !bwrap || process.platform !== 'linux'}, () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-codex-sbx-'));
  const stateCanary = path.join(state, 'codex-sandbox-canary-' + process.pid);
  const canaries = [path.join(scratch, 'canary.txt'), stateCanary];
  try {
    for (const c of canaries) fs.writeFileSync(c, 'SANDBOX_CANARY_5d1e');
    const home = path.join(scratch, 'home'), work = path.join(scratch, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    const auth = path.join(scratch, 'auth.json');
    fs.writeFileSync(auth, '{}');
    fs.writeFileSync(path.join(home, 'auth.json'), '');
    const schema = path.join(scratch, 'schema.json');
    fs.writeFileSync(schema, '{}');
    const probes = [...canaries, path.join(root, 'AGENTS.md'), path.join(root, '.secrets'), os.homedir()];
    const command = probes.map(p => `cat '${p}' 2>/dev/null; ls '${p}' 2>/dev/null;`).join(' ') + ' echo escape > /usr/escape 2>/dev/null; echo inside > /work/ok; ls /';
    const r = spawnSync(bwrap!, sandboxArgs({codex: '/usr/bin/true', auth, home, work, schema, model: 'gpt-6-luna', command}), {encoding: 'utf8', timeout: 30_000});
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes('SANDBOX_CANARY'), r.stdout);
    assert.ok(!/AGENTS|testingagent|\.secrets/.test(r.stdout), r.stdout);
    assert.deepEqual(r.stdout.trim().split('\n').sort(), ['bin', 'codex-home', 'dev', 'etc', 'lib', 'lib64', 'opt', 'proc', 'sbin', 'tmp', 'usr', 'work']);
    assert.equal(fs.readFileSync(path.join(work, 'ok'), 'utf8'), 'inside\n');
    assert.ok(!fs.existsSync('/usr/escape'));
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
    fs.rmSync(stateCanary, {force: true});
  }
});

test('Claude and Gemini need a recent passing live probe; owner-approved Codex does not', () => {
  const now = Date.parse('2026-11-22T12:00:00Z');
  const recent = new Date(now - 86_400_000).toISOString(), stale = new Date(now - 15 * 86_400_000).toISOString();
  assert.equal(subscriptionAdmitted('codex:gpt-6-luna', now, {}), true);
  assert.equal(subscriptionAdmitted('claude:claude-sonnet-5-5', now, {}), false);
  assert.equal(subscriptionAdmitted('claude:claude-sonnet-5-5', now, {'claude:claude-sonnet-5-5': {model: 'claude:claude-sonnet-5-5', at: recent, pass: true}}), true);
  assert.equal(subscriptionAdmitted('claude:claude-sonnet-5-5', now, {'claude:claude-sonnet-5-5': {model: 'claude:claude-sonnet-5-5', at: stale, pass: true}}), false);
  assert.equal(subscriptionAdmitted('gemini:gemini-3.5-flash', now, {'gemini:gemini-3.5-flash': {model: 'gemini:gemini-3.5-flash', at: recent, pass: false}}), false);
  // A probe of one model never admits another model of the same CLI.
  assert.equal(subscriptionAdmitted('claude:claude-opus-5-5', now, {'claude:claude-sonnet-5-5': {model: 'claude:claude-sonnet-5-5', at: recent, pass: true}}), false);
});

test('structured CLI answers are schema-checked: required keys, types, enums and no extra keys', () => {
  const schema = {type: 'object' as const, properties: {accept: {type: 'boolean'}, reason: {type: 'string'}, n: {type: 'integer'}, kind: {type: 'string', enum: ['a', 'b']}}, required: ['accept', 'reason'], additionalProperties: false as const};
  assert.deepEqual(checkAnswer(schema, {accept: true, reason: 'ok', n: 3, kind: 'a'}), {accept: true, reason: 'ok', n: 3, kind: 'a'});
  const union = {type: 'object' as const, properties: {note: {type: ['string', 'null']}}, required: ['note'], additionalProperties: false as const};
  assert.deepEqual(checkAnswer(union, {note: null}), {note: null});
  assert.throws(() => checkAnswer(union, {note: 3}));
  for (const bad of [null, [], 'x', {accept: true}, {accept: 'yes', reason: 'r'}, {accept: true, reason: 'r', n: 1.5}, {accept: true, reason: 'r', kind: 'c'}, {accept: true, reason: 'r', extra: 1}]) {
    assert.throws(() => checkAnswer(schema, bad), JSON.stringify(bad));
  }
});

test('every subscription CLI sandbox clears the environment and mounts only its own binds', {skip: !bwrap || process.platform !== 'linux'}, () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-cli-sbx-'));
  try {
    const home = path.join(scratch, 'home'), work = path.join(scratch, 'work');
    fs.mkdirSync(home);
    fs.mkdirSync(work);
    const token = path.join(scratch, 'token');
    fs.writeFileSync(token, 'TOKEN_CANARY_77');
    const args = cliSandboxArgs({binds: [{from: home, to: '/claude-home', writable: true}, {from: token, to: '/opt/claude-token'}, {from: work, to: '/work', writable: true}],
      env: {HOME: '/work'}, command: 'env | cut -d= -f1 | sort | tr "\\n" " "; echo; ls /; echo x > /opt/claude-token 2>/dev/null || echo token-readonly'});
    const r = spawnSync(bwrap!, args, {encoding: 'utf8', timeout: 30_000, env: {...process.env, ANTHROPIC_API_KEY: 'sk-ant-should-not-leak', GEMINI_API_KEY: 'AIza-should-not-leak'}});
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!/ANTHROPIC_API_KEY|GEMINI_API_KEY|should-not-leak/.test(r.stdout), r.stdout);
    assert.ok(r.stdout.includes('token-readonly'), r.stdout);
    assert.ok(!r.stdout.includes('codex-home'), r.stdout);
    assert.equal(fs.readFileSync(token, 'utf8'), 'TOKEN_CANARY_77');
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});
