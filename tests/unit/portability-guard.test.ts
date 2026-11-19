import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../packages/worker/src/config.ts';

/** Modules created or rewritten in Phase A must not reintroduce host lock-ins. */
const SCANNED = ['apps/coordinator/src', 'packages/worker/src', 'packages/cli/src', 'packages/contracts/src'];
const ALLOWED: Record<string, string[]> = {
  // Linux-only branches guarded by a platform check, with macOS fallbacks.
  'packages/worker/src/platform/memory.ts': ['unguarded /proc read'],
  'packages/worker/src/platform/process.ts': ['unguarded /proc read'],
};
const RULES: [string, RegExp][] = [
  ['hardcoded home path', /\/home\/dabs/],
  ['unguarded /proc read', /['"`]\/proc\//],
  ['literal SELinux mount label', /:(?:ro|rw),[zZ]['"`]/],
  ['linux/x86_64-only artifact', /linux[-_]amd64|x86_64-unknown-linux/],
];

function files(dir: string): string[] {
  return fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(e => {
    const rel = path.join(dir, e.name);
    return e.isDirectory() ? files(rel) : /\.(ts|tsx|mjs)$/.test(e.name) ? [rel] : [];
  });
}

test('no new host lock-ins in Phase A modules', () => {
  const violations: string[] = [];
  for (const file of SCANNED.flatMap(files)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [name, re] of RULES) if (re.test(text) && !(ALLOWED[file] ?? []).includes(name)) violations.push(`${file}: ${name}`);
  }
  assert.deepEqual(violations, []);
});

test('the guard detects a planted violation', () => {
  const planted = "const sdk = '/home/dabs/.cache/android-sdk'; fs.readFileSync('/proc/meminfo');";
  assert.ok(RULES.filter(([, re]) => re.test(planted)).length >= 2);
});
