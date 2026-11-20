import fs from 'node:fs';
import path from 'node:path';
import type {Assertion} from '../../../../contracts/src/index.ts';
import {workerConfig} from '../../config.ts';
import {evidenceDir, logEvidence, root, run} from '../../runtime.ts';
import {resolveRepo} from '../api/repos.ts';
import {flutterEnv} from '../flutter/matrix.ts';
import type {EngineContext} from '../types.ts';

/**
 * Stateless static checks (policy class `observe`): Semgrep OSS with a curated offline ruleset, plus
 * stack-native analyzers chosen by the Spec Sheet `stackTags` — `dart analyze` (Flutter/Dart), `ruff` and
 * `bandit` (Python/Django), `tsc --noEmit` (TypeScript). Every run works on a private export of the committed
 * files (secrets and env files excluded), so registered repositories are never written to. Findings are
 * aggregated per rule and repository; the full file:line list stays in the evidence report.
 */
type Tool = 'semgrep' | 'dart' | 'ruff' | 'bandit' | 'tsc';
type Finding = {tool: Tool; rule: string; severity: 'P1' | 'P2' | 'P3'; file: string; line: number; message: string};
type ToolRun = {tool: Tool; repo: string; status: 'ran' | 'unavailable' | 'error' | 'not-applicable'; detail?: string; findings: number; seconds?: number};

const TAG_TOOLS: Record<string, Tool[]> = {
  flutter: ['dart'], dart: ['dart'], python: ['ruff', 'bandit'], 'django-drf': ['ruff', 'bandit'], django: ['ruff', 'bandit'],
  typescript: ['tsc'], 'react-spa': ['tsc'], node: ['tsc'],
};
const MARKERS: Record<Tool, (dir: string) => boolean> = {
  dart: d => fs.existsSync(path.join(d, 'pubspec.yaml')),
  ruff: d => ['manage.py', 'pyproject.toml', 'setup.py', 'requirements.txt'].some(f => fs.existsSync(path.join(d, f))),
  bandit: d => ['manage.py', 'pyproject.toml', 'setup.py', 'requirements.txt'].some(f => fs.existsSync(path.join(d, f))),
  tsc: d => fs.existsSync(path.join(d, 'tsconfig.json')),
  semgrep: () => true,
};

/** A tool binary from the worker's configured tool dirs, the TestingAgent tool venv, or PATH. */
export function findTool(name: string, extraDirs: string[] = []) {
  const dirs = [...extraDirs, ...((workerConfig as any).toolDirs ?? []), path.join(root, '.tools/static-venv/bin'), path.join(root, '.tools/bin'), ...(process.env.PATH ?? '').split(path.delimiter)];
  for (const d of dirs) {
    const candidate = path.join(d, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
}

const rel = (base: string, file: string) => path.relative(base, path.isAbsolute(file) ? file : path.join(base, file)).replaceAll(path.sep, '/');

export function parseDartMachine(out: string, base: string): Finding[] {
  return out.split('\n').flatMap(line => {
    const p = line.split('|');
    if (p.length < 8 || !['ERROR', 'WARNING'].includes(p[0])) return [];
    return [{tool: 'dart' as const, rule: p[2].toLowerCase(), severity: p[0] === 'ERROR' ? 'P2' as const : 'P3' as const, file: rel(base, p[3]), line: Number(p[4]), message: p.slice(7).join('|').slice(0, 300)}];
  });
}
export function parseTsc(out: string, base: string): Finding[] {
  return [...out.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+): (.+)$/gm)].map(m => ({tool: 'tsc' as const, rule: m[3].toLowerCase(), severity: 'P2' as const, file: rel(base, m[1]), line: Number(m[2]), message: m[4].slice(0, 300)}));
}
export function parseRuff(out: string, base: string): Finding[] {
  try {
    return (JSON.parse(out || '[]') as any[]).map(f => ({tool: 'ruff' as const, rule: String(f.code ?? 'syntax').toLowerCase(), severity: /^(F821|F823|E999|syntax)/i.test(f.code ?? 'syntax') ? 'P2' as const : 'P3' as const, file: rel(base, f.filename), line: f.location?.row ?? 0, message: String(f.message).slice(0, 300)}));
  } catch {
    return [];
  }
}
export function parseBandit(out: string, base: string): Finding[] {
  try {
    return (JSON.parse(out).results as any[]).map(f => ({tool: 'bandit' as const, rule: String(f.test_id).toLowerCase(), severity: f.issue_severity === 'HIGH' && f.issue_confidence === 'HIGH' ? 'P2' as const : 'P3' as const, file: rel(base, f.filename), line: f.line_number, message: String(f.issue_text).slice(0, 300)}));
  } catch {
    return [];
  }
}
export function parseSemgrep(out: string, base: string): Finding[] {
  try {
    return (JSON.parse(out).results as any[]).map(f => ({tool: 'semgrep' as const, rule: String(f.check_id).split('.').pop()!.toLowerCase(), severity: f.extra?.severity === 'ERROR' ? 'P2' as const : 'P3' as const, file: rel(base, f.path), line: f.start?.line ?? 0, message: String(f.extra?.message ?? '').slice(0, 300)}));
  } catch {
    return [];
  }
}

const SURFACE: Record<Tool, Assertion['probe']['surface']> = {semgrep: 'security', bandit: 'security', ruff: 'api', tsc: 'web', dart: 'flutter'};

async function runTool(tool: Tool, dir: string, job: any, signal?: AbortSignal): Promise<{findings: Finding[]; status: ToolRun['status']; detail?: string}> {
  const timeout = 300_000;
  // The private export lives under TestingAgent's ignored state directory: analyzers must not apply that .gitignore.
  if (tool === 'semgrep') {
    const bin = findTool('semgrep');
    if (!bin) return {findings: [], status: 'unavailable', detail: 'semgrep not installed'};
    const r = await run(bin, ['scan', '--config', path.join(root, 'packages/worker/src/engines/static/semgrep-rules.yml'), '--metrics', 'off', '--disable-version-check', '--oss-only', '--no-git-ignore', '--json', '--quiet', '--timeout', '30', '.'], {cwd: dir, timeout, signal, env: {SEMGREP_SEND_METRICS: 'off', HOME: dir}});
    if (r.code !== 0 && r.code !== 1) return {findings: [], status: 'error', detail: `exit ${r.code}: ${r.stderr.slice(0, 200)}`};
    return {findings: parseSemgrep(r.stdout, dir), status: 'ran'};
  }
  if (tool === 'ruff') {
    const bin = findTool('ruff');
    if (!bin) return {findings: [], status: 'unavailable', detail: 'ruff not installed'};
    const r = await run(bin, ['check', '--output-format', 'json', '--no-cache', '--no-respect-gitignore', '--exit-zero', '--select', 'E9,F', '.'], {cwd: dir, timeout, signal});
    return r.code === 0 ? {findings: parseRuff(r.stdout, dir), status: 'ran'} : {findings: [], status: 'error', detail: r.stderr.slice(0, 200)};
  }
  if (tool === 'bandit') {
    const bin = findTool('bandit');
    if (!bin) return {findings: [], status: 'unavailable', detail: 'bandit not installed'};
    const r = await run(bin, ['-r', '.', '-f', 'json', '-q', '-x', './tests,./test,./venv,./.venv,./node_modules', '--severity-level', 'medium'], {cwd: dir, timeout, signal});
    if (r.code !== 0 && r.code !== 1) return {findings: [], status: 'error', detail: r.stderr.slice(0, 200)};
    return {findings: parseBandit(r.stdout, dir), status: 'ran'};
  }
  if (tool === 'tsc') {
    // Use the project's own compiler and types from its installed node_modules (read-only, via symlink).
    const source = job.__repoRoot as string;
    const modules = path.join(source, 'node_modules');
    if (!fs.existsSync(path.join(modules, '.bin/tsc'))) return {findings: [], status: 'unavailable', detail: 'repository has no installed node_modules/.bin/tsc'};
    fs.symlinkSync(modules, path.join(dir, 'node_modules'), 'dir');
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8').replace(/\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm, '$1'));
    const projects = Array.isArray(config.references) && Array.isArray(config.files) && !config.files.length ? config.references.map((r: any) => r.path) : ['tsconfig.json'];
    const findings: Finding[] = [];
    for (const p of projects) {
      const r = await run(path.join(dir, 'node_modules/.bin/tsc'), ['--noEmit', '--pretty', 'false', '--incremental', 'false', '-p', p], {cwd: dir, timeout, signal});
      findings.push(...parseTsc(r.stdout + '\n' + r.stderr, dir));
    }
    return {findings, status: 'ran'};
  }
  // dart analyze on a Flutter/Dart project after an offline, lockfile-enforced dependency resolution.
  const target = (job.project.targets ?? []).find((t: any) => t.kind === 'flutter' && t.repo === job.__repoId);
  const sdk = target?.sdkVersion ? workerConfig.flutterSdks[target.sdkVersion] : undefined;
  const flutter = sdk ? path.join(sdk, 'bin/flutter') : findTool('flutter');
  const dart = sdk ? path.join(sdk, 'bin/dart') : findTool('dart');
  if (!dart) return {findings: [], status: 'unavailable', detail: 'no Dart SDK configured'};
  if (flutter) {
    const deps = await run(flutter, ['pub', 'get', '--offline', '--enforce-lockfile'], {cwd: dir, timeout: 180_000, signal, env: flutterEnv});
    if (deps.code !== 0) return {findings: [], status: 'error', detail: 'offline dependency resolution failed'};
  }
  const r = await run(dart, ['analyze', '--format=machine', '--no-fatal-warnings', '.'], {cwd: dir, timeout, signal, env: flutterEnv});
  return {findings: parseDartMachine(r.stderr + '\n' + r.stdout, dir), status: 'ran'};
}

export async function staticAnalysis(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const dir = evidenceDir(job.id);
  const tags: string[] = job.project.stackTags ?? [];
  const wanted = new Set<Tool>(['semgrep', ...tags.flatMap(t => TAG_TOOLS[t] ?? [])]);
  const repos: string[] = job.input?.repos ?? (job.project.repos ?? []).map((r: any) => r.id);
  const only: Tool[] | undefined = job.input?.tools;
  const runs: ToolRun[] = [];
  const findings: (Finding & {repo: string})[] = [];
  for (const repoId of repos) {
    const source = resolveRepo(job, repoId);
    const work = fs.mkdtempSync(path.join(dir, 'export-'));
    try {
      const staged = await run('python3', [path.join(root, 'scripts/phase-a/stage-repo.py'), source, work], {timeout: 120_000, signal});
      if (staged.code !== 0) {
        runs.push({tool: 'semgrep', repo: repoId, status: 'error', detail: 'export failed', findings: 0});
        continue;
      }
      for (const tool of [...wanted].filter(t => !only || only.includes(t))) {
        if (!MARKERS[tool](work)) continue;
        ctx.guard?.assertValid();
        const started = Date.now();
        const result = await runTool(tool, work, {...job, __repoRoot: source, __repoId: repoId}, signal);
        runs.push({tool, repo: repoId, status: result.status, detail: result.detail, findings: result.findings.length, seconds: Math.round((Date.now() - started) / 100) / 10});
        findings.push(...result.findings.map(f => ({...f, repo: repoId})));
      }
    } finally {
      fs.rmSync(work, {recursive: true, force: true});
    }
  }
  // One assertion per (tool, rule, repo): bounded noise; counts and first locations in the title.
  const groups = new Map<string, (Finding & {repo: string})[]>();
  for (const f of findings) groups.set(`${f.tool}|${f.rule}|${f.repo}`, [...(groups.get(`${f.tool}|${f.rule}|${f.repo}`) ?? []), f]);
  const assertions: Assertion[] = [];
  for (const [key, list] of groups) {
    const [tool, rule, repo] = key.split('|') as [Tool, string, string];
    const worst = list.some(f => f.severity === 'P1') ? 'P1' : list.some(f => f.severity === 'P2') ? 'P2' : 'P3';
    assertions.push({
      probe: {surface: SURFACE[tool], location: `${repo}:${tool}`, deviceProfile: 'static', defectClass: `${tool}-${rule}`.replace(/[^a-z0-9-]/g, '-').slice(0, 61)},
      status: 'failed', severity: worst, signature: `${tool}:${rule}`,
      title: `${tool} ${rule}: ${list.length} finding(s) in ${repo}, e.g. ${list[0].file}:${list[0].line} — ${list[0].message}`.slice(0, 240),
    });
  }
  // Tools that ran cleanly assert a pass so earlier findings of that tool can resolve.
  for (const r of runs.filter(r => r.status === 'ran' && r.findings === 0))
    assertions.push({probe: {surface: SURFACE[r.tool], location: `${r.repo}:${r.tool}`, deviceProfile: 'static', defectClass: `${r.tool}-clean`}, status: 'passed'});
  const report = {stackTags: tags, runs, findings: findings.slice(0, 5000)};
  const evidence = [await logEvidence(dir, 'static-report.json', JSON.stringify(report, null, 2))];
  const ran = runs.filter(r => r.status === 'ran').length;
  const unavailable = runs.filter(r => r.status === 'unavailable').map(r => `${r.tool}@${r.repo}`);
  const failed = assertions.filter(a => a.status === 'failed').length;
  return {
    status: !ran ? 'blocked' as const : failed ? 'failed' as const : 'passed' as const,
    summary: !ran ? 'No static analyzer could run: ' + (unavailable.join(', ') || 'no applicable repositories') : `Static analysis: ${ran} tool run(s), ${findings.length} finding(s) in ${failed} rule group(s)${unavailable.length ? '; unavailable: ' + unavailable.join(', ') : ''}`,
    evidence, assertions, details: {runs},
  };
}
