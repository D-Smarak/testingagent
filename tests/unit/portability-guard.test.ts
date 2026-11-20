import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../packages/worker/src/config.ts';

/**
 * Core packages must stay host- and app-agnostic: no laptop paths or Linux-only assumptions, and no target-app
 * names, domains, endpoints or package ids. App specifics belong in targets/<app>/ manifests and overlays.
 */
const SCANNED = ['apps/coordinator/src', 'apps/dashboard/src', 'packages/worker/src', 'packages/cli/src', 'packages/contracts/src', 'packages/integrations/src'];
/** Generic helper scripts that core engines execute directly. */
const SCANNED_FILES = ['scripts/phase-a/stage-flutter.py', 'scripts/phase-a/apk-environment.py'];
const ALLOWED: Record<string, string[]> = {
  // Linux-only branches guarded by a platform check, with macOS fallbacks.
  'packages/worker/src/platform/memory.ts': ['unguarded /proc read'],
  'packages/worker/src/platform/process.ts': ['unguarded /proc read'],
  // The owner-mandated exact Android allowlist (AGENTS.md) names the permitted and the forbidden packages: policy, not app logic.
  'packages/contracts/src/android.ts': ['app-specific literal'],
  // The SQL CHECK constraint mirrors that allowlist inside the database (migration text is immutable once applied).
  'apps/coordinator/src/db/migrations/0002_phase_a_foundation.sql': ['app-specific literal'],
};
const RULES: [string, RegExp][] = [
  ['hardcoded home path', /\/home\/[a-z][a-z0-9_-]*\/|\/Users\/[A-Za-z][A-Za-z0-9_-]*\//],
  ['unguarded /proc read', /['"`]\/proc\//],
  ['literal SELinux mount label', /:(?:ro|rw),[zZ]['"`]/],
  ['linux/x86_64-only artifact', /linux[-_]amd64|x86_64-unknown-linux/],
  ['fixed SDK path', /['"`]\/(?:opt|usr\/local|usr\/lib)\/(?:android|flutter)[^'"`]*['"`]/i],
  ['app-specific literal', /nepo[-_ ]?live|nepo_live/i],
];

function files(dir: string): string[] {
  return fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(e => {
    const rel = path.join(dir, e.name);
    return e.isDirectory() ? files(rel) : /\.(ts|tsx|mjs|sql)$/.test(e.name) ? [rel] : [];
  });
}

test('no host lock-ins or app-specific hardcodings in core packages', () => {
  const violations: string[] = [];
  for (const file of [...SCANNED.flatMap(files), ...SCANNED_FILES]) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [name, re] of RULES) if (re.test(text) && !(ALLOWED[file] ?? []).includes(name)) violations.push(`${file}: ${name}`);
  }
  assert.deepEqual(violations, []);
});

test('the guard detects planted violations', () => {
  const planted = "const sdk = '/home/dabs/.cache/android-sdk'; fs.readFileSync('/proc/meminfo');";
  assert.ok(RULES.filter(([, re]) => re.test(planted)).length >= 2);
  const hit = (text: string) => RULES.filter(([, re]) => re.test(text)).map(([name]) => name);
  assert.deepEqual(hit("const host = /(^|\\.)nepolive\\.com$/"), ['app-specific literal']);
  assert.deepEqual(hit("if (pkg === 'com.nepolive.nepo_live.dev')"), ['app-specific literal']);
  assert.deepEqual(hit("const dir = '/Users/someone/dev'"), ['hardcoded home path']);
  assert.deepEqual(hit("const flutter = '/opt/flutter/bin/flutter'"), ['fixed SDK path']);
  assert.deepEqual(hit("const login = target.auth.loginPath"), []);
});
