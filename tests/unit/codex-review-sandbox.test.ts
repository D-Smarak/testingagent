import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {checkAnswer, cliSandboxArgs, nativeCodex, sandboxArgs, subscriptionAdmitted} from '../../packages/worker/src/repair/codex-review.ts';
import {isSubscriptionModel, SUBSCRIPTION_ROLES} from '../../packages/contracts/src/models.ts';
import {root, state} from '../../packages/worker/src/config.ts';
import {seatbeltBinary, seatbeltEnv, seatbeltProfile} from '../../packages/worker/src/platform/sandbox.ts';
import {reclaimableDarwinBytes} from '../../packages/worker/src/platform/memory.ts';

const bwrap = ['/usr/bin/bwrap', '/bin/bwrap'].find(p => fs.existsSync(p));

test('subscription model ids are narrow and limited to the owner-approved verification and explorer roles', () => {
  assert.ok(isSubscriptionModel('codex:gpt-6-luna'));
  assert.ok(isSubscriptionModel('claude:claude-sonnet-5-5'));
  for (const bad of ['codex:', 'codex:../x', 'codex:a b', "codex:x';rm -rf /", 'openai/gpt-6-luna', 'codex:GPT', 'claude:', "claude:x'$(id)", 'gemini:gemini-3.5-flash', 'gemini:a/b', 'cursor:gpt-6', 'CLAUDE:opus']) assert.equal(isSubscriptionModel(bad), false, bad);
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

test('Claude needs a recent passing live probe; owner-approved Codex does not', () => {
  const now = Date.parse('2026-11-22T12:00:00Z');
  const recent = new Date(now - 86_400_000).toISOString(), stale = new Date(now - 15 * 86_400_000).toISOString();
  assert.equal(subscriptionAdmitted('codex:gpt-6-luna', now, {}), true);
  assert.equal(subscriptionAdmitted('claude:claude-sonnet-5-5', now, {}), false);
  assert.equal(subscriptionAdmitted('claude:claude-sonnet-5-5', now, {'claude:claude-sonnet-5-5': {model: 'claude:claude-sonnet-5-5', at: recent, pass: true}}), true);
  assert.equal(subscriptionAdmitted('claude:claude-sonnet-5-5', now, {'claude:claude-sonnet-5-5': {model: 'claude:claude-sonnet-5-5', at: stale, pass: true}}), false);
  assert.equal(subscriptionAdmitted('claude:claude-sonnet-5-5', now, {'claude:claude-sonnet-5-5': {model: 'claude:claude-sonnet-5-5', at: recent, pass: false}}), false);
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

test('Seatbelt profiles deny by default and restrict writes, network and protected paths', () => {
  const profile = seatbeltProfile({
    work: '/private/var/tmp/cli/work', cliHome: '/private/var/tmp/cli/cli-home',
    readOnly: ['/opt/bin/tool', '/private/var/tmp/cli/schema.json'],
    denied: ['/private/var/tmp/protected', '/Volumes/workspace'],
  });
  assert.match(profile, /\(deny default\)/);
  assert.ok(profile.includes('(allow network-outbound (remote ip "*:*"))'));
  assert.doesNotMatch(profile, /allow network-inbound/);
  const writes = profile.split('\n').find(line => line.startsWith('(allow file-write*'));
  assert.equal(writes, '(allow file-write* (subpath "/private/var/tmp/cli/work") (subpath "/private/var/tmp/cli/cli-home") (literal "/dev/null"))');
  assert.match(profile, /\(deny file-read\* file-write\* process-exec \(subpath "\/Volumes\/workspace"\)\)/);
  assert.throws(() => seatbeltProfile({work: '/Volumes/workspace/work', cliHome: '/tmp/cli-home', readOnly: [], denied: ['/Volumes/workspace']}));
  assert.throws(() => seatbeltProfile({work: '/tmp/work', cliHome: '/tmp/cli-home', readOnly: [], denied: ['/tmp/hello\nworld']}));
});

test('macOS sandbox-exec enforces the profile on paths, symlinks and environment', {skip: process.platform !== 'darwin'}, () => {
  const scratch = fs.mkdtempSync('/private/var/tmp/ta-seatbelt-test-');
  try {
    const [work, cliHome, forbidden] = ['work', 'cli-home', 'forbidden'].map(dir => path.join(scratch, dir));
    for (const dir of [work, cliHome, forbidden]) fs.mkdirSync(dir);
    const canary = path.join(forbidden, 'canary');
    fs.writeFileSync(canary, 'SEATBELT_CANARY');
    fs.symlinkSync(canary, path.join(work, 'symlink'));
    const profile = path.join(scratch, 'sandbox.sb');
    fs.writeFileSync(profile, seatbeltProfile({work, cliHome, readOnly: [], denied: [forbidden, os.homedir(), root, state]}));
    const env = seatbeltEnv(work);
    const result = spawnSync(seatbeltBinary, ['-f', profile, '/bin/bash', '-c', [
      'test -z "${OPENAI_API_KEY:-}${ANTHROPIC_API_KEY:-}" || exit 20',
      'if cat "$1" symlink 2>/dev/null; then exit 21; fi',
      'if (echo escape > "$1") 2>/dev/null; then exit 22; fi',
      'echo ok > result && echo ok > "$2/result"',
    ].join('; '), 'probe', canary, cliHome], {env, cwd: work, encoding: 'utf8', timeout: 30_000});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(fs.readFileSync(canary, 'utf8'), 'SEATBELT_CANARY');
    for (const dir of [work, cliHome]) assert.equal(fs.readFileSync(path.join(dir, 'result'), 'utf8'), 'ok\n');
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});

test('Darwin memory uses the kernel page size and all four reclaimable counters', () => {
  const counts = 'Pages free: 10.\nPages inactive: 20.\nPages speculative: 30.\nPages purgeable: 40.\nPages wired down: 500.';
  assert.equal(reclaimableDarwinBytes('Mach Virtual Memory Statistics: (page size of 16384 bytes)\n' + counts), 100 * 16384);
  assert.equal(reclaimableDarwinBytes(counts, 4096), 100 * 4096);
  assert.equal(reclaimableDarwinBytes('Pages free: 10.\n', 4096), 0);
});

test('an npm-installed Codex resolves to its native program, nested or hoisted; other files are kept', () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-codex-npm-')));
  try {
    for (const [layout, base] of [['nested', 'codex/node_modules/@openai/codex-linux-x64'], ['hoisted', 'codex-linux-x64']]) {
      const scope = path.join(scratch, layout, '@openai');
      const launcher = path.join(scope, 'codex/bin/codex.js');
      const native = path.join(scope, base, 'vendor/x86_64-unknown-linux-musl/bin/codex');
      for (const file of [launcher, native]) {
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, '');
      }
      assert.equal(nativeCodex(launcher, 'linux', 'x64'), native, layout);
      assert.equal(nativeCodex(launcher, 'linux', 'arm64'), launcher, 'no program for this platform: unchanged');
    }
    assert.equal(nativeCodex('/usr/bin/true'), '/usr/bin/true');
    assert.equal(nativeCodex(undefined), undefined);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
});
