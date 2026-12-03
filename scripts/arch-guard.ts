import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {archViolations} from './portability-guard.ts';

/**
 * M8 Phase 8A: Zero-dependency TypeScript Compiler API (AST) architecture & boundary guard.
 *
 * Enforces TestingAgent's deterministic codebase invariants with root-cause remediation messages:
 *  1. Layer import boundaries (`contracts`, `dashboard`, `coordinator`, `worker`, `cli`, `integrations`).
 *  2. Single-chokepoint subprocess & ADB execution (`DeviceBroker` / `process-runner`, zero `child_process` in coordinator/dashboard/contracts).
 *  3. Security footguns (`eval`, `new Function`, `dangerouslySetInnerHTML`, direct `.secrets`/`.env` file reads, cloud helper leaks).
 *  4. Anti-flakiness unit-test guard (no long `setTimeout` sleeps in `tests/unit/`).
 */

export type ArchViolation = {
  file: string;
  line: number;
  rule: string;
  message: string;
  remediation: string;
};

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'crypto', 'dgram', 'dns', 'events',
  'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks', 'process',
  'querystring', 'readline', 'stream', 'string_decoder', 'timers', 'tls', 'tty', 'url', 'util', 'v8', 'vm', 'worker_threads', 'zlib',
]);

const SCANNED_DIRS = [
  'apps/coordinator/src',
  'apps/dashboard/src',
  'packages/contracts/src',
  'packages/worker/src',
  'packages/cli/src',
  'packages/integrations/src',
];

const ALLOW_CHILD_PROCESS = new Set([
  'packages/cli/src/processes.ts',
  'packages/integrations/src/job-mcp.mjs',
  'packages/worker/src/runtime.ts',
  'packages/worker/src/platform/process.ts',
  // Bounded host capability probes initialize worker paths and lane gates before jobs are leased.
  'packages/worker/src/platform/container.ts',
  'packages/worker/src/platform/memory.ts',
  'packages/worker/src/platform/tools.ts',
  'packages/worker/src/android/adb.ts',
  'packages/worker/src/android/avd.ts',
  // C6: long-lived iOS app console (simctl/devicectl launch) and the system plist decoder for usbmux replies.
  'packages/worker/src/ios/xcrun.ts',
  'packages/worker/src/runners/process-runner.ts',
  'packages/worker/src/engines/flutter/build-artifact.ts',
  'packages/worker/src/engines/diagnose/mcp-client.ts',
  'packages/worker/src/repair/index.ts',
]);

const ALLOW_RAW_ADB_IMPORT = new Set([
  'packages/worker/src/android/adb.ts',
  'packages/worker/src/android/broker.ts',
  'packages/worker/src/android/avd.ts',
  'packages/worker/src/engines/maestro.ts',
]);

const ALLOW_ADB_SOCKET_IMPORT = new Set([
  'packages/worker/src/android/broker.ts',
  'packages/worker/src/android/adb.ts',
]);

const ALLOW_SECRETS_FILE_READ = new Set([
  'apps/coordinator/src/config.ts',
  'packages/worker/src/runtime.ts',
]);

const ALLOW_SHELL_EXEC = new Set([
  'packages/worker/src/engines/flutter/build-artifact.ts',
]);

const layerOf = (rel: string): string => {
  if (rel.startsWith('packages/contracts/')) return 'contracts';
  if (rel.startsWith('apps/dashboard/')) return 'dashboard';
  if (rel.startsWith('apps/coordinator/')) return 'coordinator';
  if (rel.startsWith('packages/worker/')) return 'worker';
  if (rel.startsWith('packages/cli/')) return 'cli';
  if (rel.startsWith('packages/integrations/')) return 'integrations';
  if (rel.startsWith('tests/unit/')) return 'unit-test';
  return 'other';
};

function resolveImportTarget(relFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  return path.posix.normalize(path.posix.join(path.posix.dirname(relFile), specifier));
}

function isNodeBuiltin(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true;
  const bare = specifier.split('/')[0];
  return NODE_BUILTINS.has(bare);
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function stringLiteralText(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return undefined;
}

/** Check one TypeScript/TSX/MJS file's AST against all architecture and boundary rules. */
export function checkSourceAst(relFile: string, text: string): ArchViolation[] {
  const normFile = relFile.replace(/\\/g, '/');
  const layer = layerOf(normFile);
  const kind = normFile.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(normFile, text, ts.ScriptTarget.Latest, true, kind);
  const violations: ArchViolation[] = [];
  const cpNamedBindings = new Map<string, string>(); // localName -> importedName from child_process
  const cpNamespaces = new Set<string>();

  const push = (node: ts.Node, rule: string, message: string, remediation: string) => {
    violations.push({file: normFile, line: lineOf(sf, node), rule, message, remediation});
  };

  const checkImport = (specifier: string, node: ts.Node, importClause?: ts.ImportClause) => {
    const resolved = resolveImportTarget(normFile, specifier);

    if (specifier === 'node:child_process' || specifier === 'child_process') {
      if (importClause?.name) cpNamespaces.add(importClause.name.text);
      const nb = importClause?.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) cpNamespaces.add(nb.name.text);
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          cpNamedBindings.set(el.name.text, (el.propertyName ?? el.name).text);
        }
      }
    }

    // 1. Temporary cloud helpers stay strictly outside apps/ and packages/.
    if (/(?:^|\/)ios-codemagic(?:\.[a-z]+)?$/i.test(specifier) || (resolved && resolved.includes('scripts/ios-codemagic'))) {
      push(
        node,
        'no-cloud-helper-import',
        `Importing temporary cloud helper "${specifier}" from core code is forbidden.`,
        'Keep temporary cloud scripts isolated under scripts/ and communicate through packages/contracts/src/ios-build.ts.',
      );
    }

    // 2. Layer boundary rules.
    if (layer === 'contracts') {
      if (resolved && /^(?:apps\/|packages\/(?!contracts\/)|scripts\/)/.test(resolved)) {
        push(
          node,
          'layer-contracts-pure',
          `packages/contracts must remain a pure zero-side-effect leaf layer; cannot import "${specifier}" (${resolved}).`,
          'Move shared types/schemas into packages/contracts/src/ instead of importing from worker, coordinator, cli, or dashboard.',
        );
      }
      if (specifier === 'node:child_process' || specifier === 'child_process') {
        push(
          node,
          'no-child-process-in-layer',
          `packages/contracts cannot import "${specifier}".`,
          'Keep contracts pure and side-effect free; execute subprocesses in packages/worker/src/runners/process-runner.ts.',
        );
      }
    }

    if (layer === 'dashboard') {
      if (isNodeBuiltin(specifier)) {
        push(
          node,
          'layer-dashboard-browser-only',
          `apps/dashboard is a browser React SPA and cannot import Node built-in "${specifier}".`,
          'Move server/filesystem logic behind an admin API route in apps/coordinator/src/routes/ and fetch it via api().',
        );
      }
      if (resolved && /^(?:apps\/coordinator\/|packages\/(?:worker|cli|integrations)\/|scripts\/)/.test(resolved)) {
        push(
          node,
          'layer-dashboard-boundary',
          `apps/dashboard cannot import backend/worker module "${specifier}" (${resolved}).`,
          'Share pure schemas/helpers through packages/contracts/src/ or call coordinator HTTP endpoints.',
        );
      }
    }

    if (layer === 'coordinator') {
      if (resolved && /^(?:packages\/worker\/|apps\/dashboard\/)/.test(resolved)) {
        push(
          node,
          'layer-coordinator-boundary',
          `apps/coordinator cannot import "${specifier}" (${resolved}).`,
          'Share contracts via packages/contracts/src/ instead of coupling coordinator directly to worker or dashboard code.',
        );
      }
      if (specifier === 'node:child_process' || specifier === 'child_process') {
        push(
          node,
          'no-child-process-in-layer',
          'apps/coordinator must not spawn subprocesses directly.',
          'Enqueue a durable worker job so execution is policy-gated, fenced, and memory-guarded on the worker lane.',
        );
      }
    }

    // M9: the outbound developer MCP talks to the coordinator only through its injected client: no listeners/sockets,
    // no processes, no worker/coordinator/cli modules (so no adb, no DeviceBroker bypass, no secrets via config).
    if (normFile === 'packages/integrations/src/dev-mcp.ts') {
      const forbiddenBuiltin = /^(?:node:)?(?:net|http|https|http2|dgram|tls|child_process|worker_threads|cluster|vm)$/.test(specifier);
      const forbiddenLayer = resolved && /^(?:apps\/|packages\/(?:worker|cli)\/|scripts\/)/.test(resolved);
      if (forbiddenBuiltin || forbiddenLayer) {
        push(
          node,
          'dev-mcp-boundary',
          `packages/integrations/src/dev-mcp.ts may not import "${specifier}" (network listener, process, or backend module).`,
          'Keep the developer MCP a pure stdio server over the injected coordinator client; add capabilities as coordinator routes (policy-gated jobs).',
        );
      }
    }
    // C1: the standalone developer MCP client runs on machines without coordinator config: only the developer MCP,
    // commander and Node built-ins (no coordinator/worker modules, no CLI config/api modules that know `.secrets`).
    if (normFile === 'packages/cli/src/mcp-client.ts') {
      const allowed = resolved === 'packages/integrations/src/dev-mcp.ts' || specifier === 'commander' ||
        (!resolved && /^(?:node:)?(?:fs|path|url)$/.test(specifier));
      if (!allowed) {
        push(
          node,
          'mcp-client-boundary',
          `packages/cli/src/mcp-client.ts may not import "${specifier}" (it must run without coordinator config).`,
          'Keep the standalone client on dev-mcp.ts + Node built-ins; anything else belongs behind a developer-allowlisted coordinator route.',
        );
      }
    }
    // M9: the ADB smart-socket transport is a second way to reach the device; only DeviceBroker (and adb.ts) may use it.
    // Unit tests may import it to test the wire protocol against an in-process fake ADB server (no device is reachable).
    if (resolved === 'packages/worker/src/android/adb-socket.ts' && !ALLOW_ADB_SOCKET_IMPORT.has(normFile) && layer !== 'unit-test') {
      push(
        node,
        'adb-socket-chokepoint',
        `Direct import of the ADB smart-socket transport in ${normFile} bypasses DeviceBroker allowlists and foreground checks.`,
        'Call DeviceBroker.adb() (packages/worker/src/android/broker.ts); select the transport with DeviceBroker options, never by importing adb-socket.ts.',
      );
    }

    if (layer === 'worker') {
      if (resolved && /^(?:apps\/coordinator\/|apps\/dashboard\/)/.test(resolved)) {
        push(
          node,
          'layer-worker-boundary',
          `packages/worker cannot import "${specifier}" (${resolved}).`,
          'Communicate with the coordinator strictly over HTTP using shared schemas in packages/contracts/src/.',
        );
      }
      if ((specifier === 'node:child_process' || specifier === 'child_process') && !ALLOW_CHILD_PROCESS.has(normFile)) {
        push(
          node,
          'single-process-runner',
          `Direct "${specifier}" import outside approved process runners.`,
          'Use run() / runNodeChild() from packages/worker/src/runners/process-runner.ts so env allowlists, lease cancellation, and oom_score_adj=1000 apply.',
        );
      }
      if (resolved === 'packages/worker/src/runtime.ts' && !ALLOW_RAW_ADB_IMPORT.has(normFile)) {
        const nb = importClause?.namedBindings;
        const importsRawAdb = nb && ts.isNamedImports(nb) && nb.elements.some(el => (el.propertyName ?? el.name).text === 'adb');
        if (importsRawAdb) {
          push(
            node,
            'single-adb-chokepoint',
            `Direct import of raw \`adb\` executable from runtime.ts in ${normFile} bypasses DeviceBroker allowlists.`,
            'Route all Android device side effects through an allowlisted primitive on DeviceBroker (packages/worker/src/android/broker.ts).',
          );
        }
      }
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkImport(node.moduleSpecifier.text, node, node.importClause);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkImport(node.moduleSpecifier.text, node);
    } else if (ts.isCallExpression(node)) {
      // Dynamic import('...')
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const spec = stringLiteralText(node.arguments[0]);
        if (spec) checkImport(spec, node);
      }

      // Bare eval(...)
      if (ts.isIdentifier(node.expression) && node.expression.text === 'eval') {
        push(
          node,
          'no-eval',
          'Dynamic eval() execution is forbidden.',
          'Parse structured data with JSON.parse + Zod schemas in packages/contracts/src/ instead of evaluating code strings.',
        );
      }

      // Direct child_process / adb execution outside approved files
      if (layer !== 'unit-test') {
        let cpCallee: string | undefined;
        if (ts.isIdentifier(node.expression) && cpNamedBindings.has(node.expression.text)) {
          cpCallee = cpNamedBindings.get(node.expression.text);
        } else if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          cpNamespaces.has(node.expression.expression.text)
        ) {
          cpCallee = node.expression.name.text;
        }

        if (cpCallee && ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync'].includes(cpCallee)) {
          const arg0 = stringLiteralText(node.arguments[0]);
          if (arg0 && /(?:^|\/)adb(?:\.exe)?$/i.test(arg0) && normFile !== 'packages/worker/src/android/adb.ts' && normFile !== 'packages/cli/src/commands/lifecycle.ts') {
            push(
              node,
              'single-adb-chokepoint',
              `Direct "${cpCallee}('${arg0}', ...)" bypasses DeviceBroker safety checks.`,
              'Add a package-scoped, foreground-verified method on DeviceBroker (packages/worker/src/android/broker.ts) instead.',
            );
          }
          if ((cpCallee === 'exec' || cpCallee === 'execSync') && !ALLOW_SHELL_EXEC.has(normFile)) {
            push(
              node,
              'no-shell-exec',
              `Shell-interpolating ${cpCallee}() from child_process is forbidden in core code.`,
              'Use argv-array execution through packages/worker/src/runners/process-runner.ts to prevent command injection.',
            );
          }
        }

        // Direct filesystem reads of .secrets/ or .env* files
        const callee = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : '';
        if (['readFileSync', 'readFile', 'createReadStream'].includes(callee) && !ALLOW_SECRETS_FILE_READ.has(normFile)) {
          const arg0Text = node.arguments[0]?.getText(sf) ?? '';
          if (/['"`][^'"`]*(?:\.secrets\/|\/\.env(?:\.|$|['"`])|^\.env(?:\.|$|['"`]))/.test(arg0Text)) {
            push(
              node,
              'no-direct-secret-read',
              `Direct read of secret/dotenv path (${arg0Text.slice(0, 80)}) is forbidden.`,
              'Retrieve credentials strictly through OpenBao / the job-scoped credential broker (apps/coordinator/src/routes/credentials.ts).',
            );
          }
        }
      }

      // Long sleep workarounds in unit tests (>= 250ms inside new Promise(...setTimeout...))
      if (layer === 'unit-test' && ts.isIdentifier(node.expression) && node.expression.text === 'setTimeout') {
        const msArg = node.arguments[1];
        if (msArg && ts.isNumericLiteral(msArg) && Number(msArg.text) >= 250) {
          // Flag only Promise sleep patterns (`new Promise(r => setTimeout(r, N))`), not AbortController safety timers.
          let p: ts.Node | undefined = node.parent;
          while (p && !ts.isNewExpression(p) && !ts.isFunctionDeclaration(p)) p = p.parent;
          if (p && ts.isNewExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === 'Promise') {
            push(
              node,
              'no-unit-test-sleep',
              `Unit test uses a ${msArg.text} ms Promise sleep.`,
              'Inject a fake clock, explicit deferred promise, or synchronous event instead of wall-clock sleeps in tests/unit/.',
            );
          }
        }
      }
    } else if (ts.isNewExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
        push(
          node,
          'no-new-function',
          'Dynamic new Function() code construction is forbidden.',
          'Replace dynamic function construction with typed TypeScript functions or declarative Zod rule evaluators.',
        );
      }
    } else if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'dangerouslySetInnerHTML') {
      push(
        node,
        'no-dangerous-html',
        'dangerouslySetInnerHTML is forbidden in the Dashboard SPA (XSS risk on untrusted target evidence).',
        'Render evidence through escaped React JSX elements or sandboxed static artifact downloads.',
      );
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

function collectFiles(baseDir: string, relDir: string): string[] {
  const abs = path.join(baseDir, relDir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(abs, {withFileTypes: true})) {
    const rel = path.posix.join(relDir, ent.name);
    if (ent.isDirectory()) out.push(...collectFiles(baseDir, rel));
    else if (/\.(?:ts|tsx|mjs)$/.test(ent.name)) out.push(rel);
  }
  return out;
}

/** Audit every core source file + unit test in the repository. */
export function auditWorkspaceArchitecture(baseDir: string): {filesChecked: number; violations: ArchViolation[]} {
  const files = [
    ...SCANNED_DIRS.flatMap(d => collectFiles(baseDir, d)),
    ...collectFiles(baseDir, 'tests/unit'),
  ].sort();
  const violations: ArchViolation[] = [];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(baseDir, rel), 'utf8');
    violations.push(...checkSourceAst(rel, text));
  }
  for (const issue of archViolations(baseDir)) {
    const [file, message] = issue.split(': ', 2);
    violations.push({file, line: 1, rule: 'portable-host', message, remediation: 'Resolve host dependencies at runtime or use a platform-keyed lock.'});
  }
  return {filesChecked: files.length, violations};
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const res = auditWorkspaceArchitecture(repoRoot);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.violations.length === 0) {
    console.log(`arch-guard OK: ${res.filesChecked} files checked, 0 violations.`);
  } else {
    console.error(`arch-guard FAILED: ${res.violations.length} violation(s) across ${res.filesChecked} files:\n`);
    for (const v of res.violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
      console.error(`    Fix: ${v.remediation}`);
    }
  }
  process.exit(res.violations.length === 0 ? 0 : 1);
}
