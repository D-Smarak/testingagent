import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join, resolve} from 'node:path';

// The coordinator drops all capabilities and mounts 0600 files. Under a rootful Docker daemon it must run as the owner.
const scripts = resolve(import.meta.dirname, '../../scripts');

function bindUser(engine: string, securityOptions: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ta-bind-user-'));
  try {
    writeFileSync(join(dir, 'docker'), `#!/bin/sh\necho '${securityOptions}'\n`);
    chmodSync(join(dir, 'docker'), 0o755);
    const r = spawnSync('python3', ['-B', '-c', 'import platform_utils as p; print(p.bind_mount_user())'], {
      cwd: scripts, encoding: 'utf8',
      env: {PATH: dir + delimiter + process.env.PATH, TESTINGAGENT_CONTAINER_ENGINE: engine},
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

test('rootful Docker on Linux runs the coordinator as the owner of its bind mounts', {skip: process.platform !== 'linux'}, () => {
  assert.equal(bindUser('docker', '["name=seccomp,profile=builtin","name=cgroupns"]'), `${process.getuid!()}:${process.getgid!()}`);
});
test('rootless engines keep container root, which already maps to the owner', () => {
  assert.equal(bindUser('docker', '["name=seccomp,profile=builtin","name=rootless"]'), 'None');
  assert.equal(bindUser('podman', '[]'), 'None');
});

test('a Docker daemon that does not answer is an error, not a root daemon', {skip: process.platform !== 'linux'}, () => {
  assert.throws(() => bindUser('docker', ''), /Docker did not answer/);
});

test('image builds use the host network only when a site asks for it', () => {
  const run = (value?: string) => spawnSync('python3', ['-B', '-c', 'import platform_utils as p; print(p.build_network())'], {
    cwd: scripts, encoding: 'utf8', env: {PATH: process.env.PATH, ...(value === undefined ? {} : {TESTINGAGENT_BUILD_NETWORK: value})},
  });
  assert.equal(run().stdout.trim(), 'None');
  assert.equal(run('host').stdout.trim(), 'host');
  assert.notEqual(run('container:other').status, 0);
});
