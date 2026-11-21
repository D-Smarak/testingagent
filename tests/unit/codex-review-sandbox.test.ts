import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {sandboxArgs} from '../../packages/worker/src/repair/codex-review.ts';
import {isSubscriptionModel, SUBSCRIPTION_ROLES} from '../../packages/contracts/src/models.ts';
import {root, state} from '../../packages/worker/src/config.ts';

const bwrap = ['/usr/bin/bwrap', '/bin/bwrap'].find(p => fs.existsSync(p));

test('subscription model ids are narrow and limited to the verification role', () => {
  assert.ok(isSubscriptionModel('codex:gpt-6-luna'));
  for (const bad of ['codex:', 'codex:../x', 'codex:a b', "codex:x';rm -rf /", 'openai/gpt-6-luna', 'codex:GPT']) assert.equal(isSubscriptionModel(bad), false, bad);
  assert.deepEqual([...SUBSCRIPTION_ROLES], ['verification']);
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
