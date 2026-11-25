import test from 'node:test';
import assert from 'node:assert/strict';
import {archViolations, fileViolations, nativeLockViolations} from '../../scripts/portability-guard.ts';

test('no host lock-ins or app-specific hardcodings in core packages, scripts and targets', () => {
  assert.deepEqual(archViolations(), []);
});

test('the guard detects planted violations while allowing reviewed platform branches', () => {
  const worker = 'packages/worker/src/example.ts';
  const linux = ['', 'home', 'operator', 'sdk'].join('/');
  const mac = ['', 'Users', 'operator', 'dev'].join('/');
  assert.deepEqual(fileViolations('scripts/example.py', `SDK = '${linux}'`), ['hardcoded home path']);
  assert.deepEqual(fileViolations('targets/example/build.sh', `SDK=${mac}`), ['hardcoded home path']);
  assert.deepEqual(fileViolations(worker, "const host = /(^|\\.)nepolive\\.com$/"), ['app-specific literal']);
  assert.deepEqual(fileViolations(worker, "if (pkg === 'com.nepolive.nepo_live.dev')"), ['app-specific literal']);
  assert.deepEqual(fileViolations(worker, "const flutter = '/opt/flutter/bin/flutter'"), ['fixed SDK path']);
  assert.deepEqual(fileViolations(worker, "const login = target.auth.loginPath"), []);
  assert.deepEqual(fileViolations('scripts/example.py', "read('/proc/meminfo')"), ['unguarded Linux path']);
  assert.deepEqual(fileViolations('scripts/example.py', "if sys.platform == 'linux':\n    read('/proc/meminfo')"), []);
  assert.deepEqual(fileViolations('scripts/example.py', "if sys.platform == 'linux':\n    pass\nread('/proc/meminfo')"), ['unguarded Linux path']);
  assert.deepEqual(fileViolations('scripts/example.sh', 'export DOCKER_HOST="unix:///run/user/1000/socket"'), ['unguarded Linux path']);
  assert.deepEqual(fileViolations('targets/example/lock.json', '{"tool":"binary_linux_amd64"}'), ['linux/x86_64-only artifact']);
  assert.deepEqual(nativeLockViolations('{"tool":"binary_linux_amd64"}'), ['native tool lock must be keyed by platform']);
});
