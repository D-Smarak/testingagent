import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const checkout = fileURLToPath(new URL('../', import.meta.url));
const core = ['apps/coordinator/src', 'apps/dashboard/src', 'packages/worker/src', 'packages/cli/src', 'packages/contracts/src', 'packages/integrations/src'];
const inspected = [...core, 'scripts', 'targets'];
const extensions = /\.(ts|tsx|mjs|sql|py|sh|json|ya?ml|toml)$/;
const linuxPaths = /(?<![\w])\/(?:proc\/|run\/user\/)/;
const x64Artifact = /linux[-_.]amd64|x86_64-unknown-linux/;
const appSpecific = /nepo[-_ ]?live|nepo_live/i;
const enforcedAppPolicy = new Set([
  'packages/contracts/src/android.ts',
  'apps/coordinator/src/db/migrations/0002_phase_a_foundation.sql',
  // D-42: the grants CHECK gains the D-28 iOS bundle (mirrors `D28_IOS_BUNDLE_ID` in android.ts).
  'apps/coordinator/src/db/migrations/0021_ios_explore_grants.sql',
]);

function files(root: string, dir: string): string[] {
  return fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(entry => {
    if (entry.name.startsWith('.') || entry.name === '__pycache__') return [];
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return files(root, file);
    return entry.isFile() && (extensions.test(entry.name) || file === 'scripts/bootstrap') ? [file] : [];
  });
}

function inLinuxBranch(lines: string[], index: number): boolean {
  const indentation = (line: string) => line.match(/^\s*/)?.[0].length ?? 0;
  let level = indentation(lines[index]);
  for (let line = index - 1; line >= 0 && level > 0; line--) {
    const text = lines[line];
    if (!text.trim() || indentation(text) >= level) continue;
    level = indentation(text);
    if (/^\s*if\s+(?:sys\.platform|platform)\s*==\s*['"]linux['"]\s*:/.test(text) ||
        /^\s*if\s*\(\s*(?:process\.platform|platform)\s*===\s*['"]linux['"]\s*\)\s*\{/.test(text)) return true;
    // A lower-indented closing brace means the surrounding block already ended.
    if (/^\s*}/.test(text)) return false;
  }
  return false;
}

/**
 * A shell script that refuses to run anywhere but Linux, at top level and before the line in question:
 *   [[ "$(uname -s)" == Linux ]] || { echo '...' >&2; exit 2; }
 * Everything after such a line only ever runs on Linux, so Linux paths there are guarded.
 */
const shellLinuxOnly = /^\[\[? "?\$\(uname -s\)"? ==? "?Linux"? \]\]? \|\| \{ [^}]*\bexit [1-9]\d*; \}\s*$/;

function afterShellLinuxGuard(file: string, lines: string[], index: number): boolean {
  return file.endsWith('.sh') && lines.slice(0, index).some(line => shellLinuxOnly.test(line));
}

/** A quoted command that is a direct argument of a Python call `docker(` runs inside a Linux container, not on the host. */
function inContainerCommand(file: string, lines: string[], index: number): boolean {
  if (!file.endsWith('.py') || !/^\s+"[^"]*",?\s*$/.test(lines[index])) return false;
  const opener = lines.slice(0, index).findLast(line => line.trim() && line.search(/\S/) < lines[index].search(/\S/));
  return /(?<![\w.])docker\($/.test(opener ?? '');
}
/** Task and bug lists of a run are prose that nothing executes. */
const runRecord = /^targets\/[^/]+\/run\/(?:tasks|bugs)\.json$/;

export function fileViolations(file: string, value: string): string[] {
  const violations = [];
  if (/\/(?:home|Users)\/[a-zA-Z0-9._-]+(?=\/|['"`\s]|$)/.test(value)) violations.push('hardcoded home path');
  if (/:(?:ro|rw),[zZ]['"`]/.test(value)) violations.push('literal SELinux mount label');
  if (/['"`]\/(?:opt|usr\/local|usr\/lib)\/(?:android|flutter)[^'"`]*['"`]/i.test(value)) violations.push('fixed SDK path');
  if (core.some(dir => file.startsWith(dir + '/')) && !enforcedAppPolicy.has(file) && appSpecific.test(value)) violations.push('app-specific literal');
  if (x64Artifact.test(value)) violations.push('linux/x86_64-only artifact');
  const lines = value.split('\n');
  if (!runRecord.test(file) && lines.some((line, index) => linuxPaths.test(line) && !inLinuxBranch(lines, index) && !inContainerCommand(file, lines, index) && !afterShellLinuxGuard(file, lines, index))) violations.push('unguarded Linux path');
  return violations;
}

export function nativeLockViolations(value: string): string[] {
  const keys = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
  try {
    const lock = JSON.parse(value);
    if (Object.keys(lock).length !== keys.length || keys.some(key => !lock[key] || !Object.keys(lock[key]).length)) return ['native tool lock must be keyed by platform'];
    return keys.filter(key => key !== 'linux-x64' && x64Artifact.test(JSON.stringify(lock[key])))
      .map(key => `x64 Linux artifact in ${key} lock`);
  } catch {
    return ['invalid native tool lock'];
  }
}

export function archViolations(root = checkout) {
  const violations: string[] = [];
  for (const file of inspected.flatMap(dir => files(root, dir)).filter(file => file !== 'scripts/portability-guard.ts')) {
    for (const violation of fileViolations(file, fs.readFileSync(path.join(root, file), 'utf8'))) violations.push(`${file}: ${violation}`);
  }
  const lock = 'infra/native-tools.lock.json';
  for (const violation of nativeLockViolations(fs.readFileSync(path.join(root, lock), 'utf8'))) violations.push(`${lock}: ${violation}`);
  return violations;
}
