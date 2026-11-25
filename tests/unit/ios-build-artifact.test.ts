import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {root} from '../../packages/worker/src/config.ts';
import {IOS_ALLOWED_BUNDLE_IDS} from '../../packages/contracts/src/index.ts';
import {verifyIosBuildDir} from '../../scripts/ios-build-verify.ts';

function fixture(mutate?: (m: any, dir: string) => void) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-ios-'));
  const dir = path.join(base, '.state/ios-builds/build12345');
  fs.mkdirSync(dir, {recursive: true});
  const ipa = Buffer.from('synthetic ipa bytes for the M7 verifier test');
  fs.writeFileSync(path.join(dir, 'App-dev.ipa'), ipa);
  const m: any = {schemaVersion: 1, producer: 'local-mac', buildId: 'build12345', bundleId: 'org.example.app.dev', flavor: 'dev', status: 'finished',
    branch: null, sourceCommit: 'abcdef1', createdAt: '2026-11-24T12:00:00.000Z', files: [{name: 'App-dev.ipa', bytes: ipa.length, sha256: crypto.createHash('sha256').update(ipa).digest('hex')}]};
  mutate?.(m, dir);
  fs.writeFileSync(path.join(dir, 'build-artifact.json'), JSON.stringify(m));
  return {base, dir};
}

test('a valid producer-neutral manifest verifies; empty allowlist fails closed on the bundle id', () => {
  const {base, dir} = fixture();
  try {
    const allowed = verifyIosBuildDir(dir, {base, allowedBundleIds: ['org.example.app.dev']});
    assert.deepEqual(allowed.issues, []);
    assert.equal(allowed.ok, true);
    assert.deepEqual(IOS_ALLOWED_BUNDLE_IDS, [], 'no bundle id is allowlisted until the owner names one');
    const defaultList = verifyIosBuildDir(dir, {base});
    assert.equal(defaultList.integrityOk, true);
    assert.equal(defaultList.ok, false);
    assert.ok(defaultList.issues.includes('bundle-not-allowlisted:org.example.app.dev'));
  } finally {
    fs.rmSync(base, {recursive: true, force: true});
  }
});

test('the verifier rejects sha mismatch, absolute/traversing names, symlinks and dirs outside .state/ios-builds', () => {
  const cases: [string, (m: any, dir: string) => void, RegExp][] = [
    ['sha', m => (m.files[0].sha256 = '0'.repeat(64)), /sha256-mismatch/],
    ['abs', m => (m.files[0].name = '/etc/passwd.ipa'), /schema:files/],
    ['trav', m => (m.files[0].name = '../x.ipa'), /schema:files/],
    ['legacy-path', m => (m.files[0].path = '/abs/App-dev.ipa'), /schema:files/],
    ['symlink', (m, dir) => {
      fs.renameSync(path.join(dir, 'App-dev.ipa'), path.join(dir, '..', 'real.ipa'));
      fs.symlinkSync(path.join(dir, '..', 'real.ipa'), path.join(dir, 'App-dev.ipa'));
    }, /symlink:App-dev.ipa/],
  ];
  for (const [name, mutate, expected] of cases) {
    const {base, dir} = fixture(mutate);
    try {
      const r = verifyIosBuildDir(dir, {base, allowedBundleIds: ['org.example.app.dev']});
      assert.equal(r.ok, false, name);
      assert.match(r.issues.join(','), expected, name);
    } finally {
      fs.rmSync(base, {recursive: true, force: true});
    }
  }
  const {base} = fixture();
  try {
    const outside = path.join(base, 'elsewhere/build12345');
    fs.mkdirSync(outside, {recursive: true});
    assert.match(verifyIosBuildDir(outside, {base}).issues.join(','), /outside/);
  } finally {
    fs.rmSync(base, {recursive: true, force: true});
  }
});

test('retirement boundary: no core package references Codemagic', () => {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== 'dist') walk(rel);
      } else if (/\.(ts|tsx|mjs|js|sql)$/.test(e.name) && /codemagic/i.test(fs.readFileSync(path.join(root, rel), 'utf8'))) hits.push(rel);
    }
  };
  for (const d of ['apps', 'packages']) walk(d);
  assert.deepEqual(hits, []);
});
