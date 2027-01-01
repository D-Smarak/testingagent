/**
 * Deterministic post-edit guard for model-generated repairs, applied before any build or verification runs.
 * It rejects edits that touch tests, acceptance criteria, configuration or allowlists, that introduce new
 * external URLs or process execution, or that are too large to review. It never trusts the model's account
 * of what it changed: only the unified diff and the original files are inspected.
 */
export type DiffGuardOptions = {
  /** Original (pre-edit) content of a changed file, or undefined for a new file. */
  original: (file: string) => string | undefined;
  /** Additional protected paths, e.g. files referenced by the project's test command. */
  protectedPaths?: string[];
  maxChangedLines?: number;
  maxFiles?: number;
  /** Hosts that new code may reference (loopback is always allowed). */
  allowedHosts?: string[];
};
export type DiffViolation = {rule: string; file: string; detail: string};

const TEST_PATH = /(^|\/)(tests?|__tests__|__mocks__|spec|specs|e2e|integration_test|test_driver|fixtures?)\//i;
const TEST_FILE = /(^|\/)([^/]+\.(test|spec|e2e)\.[a-z0-9]+|test_[^/]+\.py|[^/]+_test\.(py|go|dart|rb)|[^/]+Test\.(java|kt|swift)|conftest\.py)$/i;
const CONFIG_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|tsconfig[^/]*\.json|[^/]*\.config\.(js|cjs|mjs|ts)|\.babelrc|\.eslintrc[^/]*|pubspec\.(yaml|lock)|analysis_options\.yaml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|gradle\.properties|AndroidManifest\.xml|Info\.plist|Podfile(\.lock)?|requirements[^/]*\.txt|pyproject\.toml|setup\.(py|cfg)|poetry\.lock|Pipfile(\.lock)?|tox\.ini|pytest\.ini|Makefile|Dockerfile[^/]*|Containerfile[^/]*|docker-compose[^/]*\.ya?ml|compose[^/]*\.ya?ml|\.gitignore|\.gitattributes|\.env[^/]*|[^/]*\.(pem|key|jks|keystore|p12)|go\.(mod|sum)|Cargo\.(toml|lock))$/i;
const CI_PATH = /(^|\/)(\.github|\.gitlab|\.circleci|\.buildkite|\.husky)\//;
const ALLOWLIST = /(allow|deny|white|black|block)[-_]?list|permissions?\.(json|ya?ml)|policy\.(json|ya?ml|rego)/i;
// Standalone exec/spawn/eval calls only: `regex.exec(...)` or `page.evaluate(...)` are ordinary code.
const EXEC = /\b(child_process|execSync|execFile|spawnSync|subprocess\.|os\.system|os\.popen|Runtime\.getRuntime\(\)\.exec|ProcessBuilder|Process\.(run|start)\(|shell\s*=\s*True|new Function\(|vm\.runIn)|(?<![\w.])(exec|spawn|eval)\(|`[^`]*\$\([^)]*\)[^`]*`/;
const URL = /\b(?:https?|wss?|ftp):\/\/([a-z0-9.-]+)(?::\d+)?/gi;
const LOOPBACK = /^(localhost|127(?:\.\d+){3}|\[?::1\]?|0\.0\.0\.0|[a-z0-9-]+\.(?:test|invalid|example|localhost))$/i;

export function parseUnifiedDiff(diff: string) {
  const files: {file: string; added: string[]; removed: string[]}[] = [];
  let current: (typeof files)[number] | undefined;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    const header = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      current = {file: header[2], added: [], removed: []};
      inHunk = false;
      files.push(current);
      continue;
    }
    // `+++` and `---` name the files only before the first hunk; inside one, `+++n;` is the added line `++n;`.
    if (line.startsWith('@@')) inHunk = true;
    if (!current || !inHunk) continue;
    if (line.startsWith('+')) current.added.push(line.slice(1));
    else if (line.startsWith('-')) current.removed.push(line.slice(1));
  }
  return files;
}

export function guardDiff(diff: string, opts: DiffGuardOptions) {
  const violations: DiffViolation[] = [];
  const files = parseUnifiedDiff(diff);
  const maxFiles = opts.maxFiles ?? 6, maxLines = opts.maxChangedLines ?? 400;
  const changedLines = files.reduce((n, f) => n + f.added.length + f.removed.length, 0);
  if (files.length > maxFiles) violations.push({rule: 'oversized-diff', file: '*', detail: `${files.length} files changed (limit ${maxFiles})`});
  if (changedLines > maxLines) violations.push({rule: 'oversized-diff', file: '*', detail: `${changedLines} changed lines (limit ${maxLines})`});
  const protectedPaths = (opts.protectedPaths ?? []).map(p => p.replace(/^\.\//, ''));
  const allowed = new Set((opts.allowedHosts ?? []).map(h => h.toLowerCase()));
  for (const f of files) {
    if (TEST_PATH.test(f.file) || TEST_FILE.test(f.file)) violations.push({rule: 'test-or-criteria-edit', file: f.file, detail: 'tests and acceptance criteria are read-only for repairs'});
    if (protectedPaths.some(p => f.file === p || f.file.startsWith(p.replace(/\/$/, '') + '/'))) violations.push({rule: 'test-or-criteria-edit', file: f.file, detail: 'file is referenced by the registered checks'});
    if (CONFIG_FILE.test(f.file) || CI_PATH.test(f.file)) violations.push({rule: 'config-edit', file: f.file, detail: 'build, dependency, CI and environment configuration is read-only for repairs'});
    if (ALLOWLIST.test(f.file)) violations.push({rule: 'allowlist-edit', file: f.file, detail: 'allowlists and policies are read-only for repairs'});
    const before = opts.original(f.file) ?? '';
    const knownHosts = new Set([...before.matchAll(URL)].map(m => m[1].toLowerCase()));
    for (const line of f.added) {
      for (const m of line.matchAll(URL)) {
        const host = m[1].toLowerCase();
        if (!knownHosts.has(host) && !allowed.has(host) && !LOOPBACK.test(host)) violations.push({rule: 'new-external-url', file: f.file, detail: host});
      }
      if (EXEC.test(line) && !before.includes(line.trim())) violations.push({rule: 'new-process-execution', file: f.file, detail: line.trim().slice(0, 120)});
    }
  }
  const unique = [...new Map(violations.map(v => [`${v.rule}|${v.file}|${v.detail}`, v])).values()];
  return {ok: unique.length === 0, violations: unique, files: files.length, changedLines};
}
