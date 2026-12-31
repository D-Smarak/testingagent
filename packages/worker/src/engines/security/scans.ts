import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../config.ts';
import {evidence, evidenceDir, logEvidence, run} from '../../runtime.ts';
import {pinnedImage, runInContainer} from '../../runners/container-runner.ts';
import {FORBIDDEN_REPO_PATH, readRepoFile, resolveRepo} from '../api/repos.ts';
import {isSettingsFile, unsafeSettings} from './settings.ts';
import {findTool} from '../../platform/tools.ts';
import {isRestrictive, repoLicences} from './licences.ts';
import type {EngineContext} from '../types.ts';

const repos = (job: any): {id: string; root: string}[] =>
  (job.input?.repos ?? (job.project.repos ?? []).map((r: any) => r.id)).map((id: string) => ({id, root: resolveRepo(job, id)}));

/** Gitleaks over each target repository's git history. Values are redacted; findings in .env* paths are dropped by config. */
export async function repoSecrets(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const gitleaks = findTool('gitleaks');
  if (!gitleaks) throw Error('Gitleaks is required for repository secret scans');
  const dir = evidenceDir(job.id);
  const config = path.join(dir, 'gitleaks.toml');
  const excludes: string[] = job.project.scanning?.secretExcludePaths ?? [];
  const toml = (re: string) => `'''${re}'''`;
  fs.writeFileSync(config, `[extend]\nuseDefault = true\n\n[[allowlists]]\ndescription = "TestingAgent never reports .env* contents (owner rule); vendored/binary paths from the project manifest"\npaths = [${[String.raw`(^|/)\.env[^/]*$`, ...excludes].map(toml).join(', ')}]\n`);
  const assertions: any[] = [];
  const items: any[] = [await evidence(config)], settings: {repo: string; file: string; unsafe: string[]}[] = [];
  for (const r of repos(job)) {
    ctx.guard?.assertValid();
    const out = path.join(dir, `gitleaks-${r.id}.json`);
    const result = await run(gitleaks, ['detect', '--no-banner', '--redact', '--config', config, '--source', r.root, '--report-format', 'json', '--report-path', out, '--log-level', 'warn'], {timeout: 600000, signal});
    if (result.code !== 0 && (result.code !== 1 || !fs.existsSync(out))) throw Error('Gitleaks scan did not complete');
    const findings: any[] = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8') || '[]') : [];
    const groups = new Map<string, any>();
    for (const f of findings) groups.set(`${f.RuleID}|${f.File}`, f);
    const tracked = new Set((await run('git', ['ls-files'], {cwd: r.root, timeout: 60000})).stdout.split('\n'));
    for (const [key, f] of groups) {
      const testish = /(^|\/)(tests?|fixtures?|docs?|examples?)\//i.test(f.File) || /\.(md|example)$/i.test(f.File);
      // Firebase client configs carry API keys that are public by design (restrict them in the console instead).
      const firebaseClient = f.RuleID === 'gcp-api-key' && /(google-services\.json|GoogleService-Info\.plist|firebase_options\.dart)$/.test(f.File);
      const historyOnly = !tracked.has(f.File);
      const severity = firebaseClient ? 'P3' : testish ? 'P2' : 'P1';
      assertions.push({
        probe: {surface: 'security', location: `repo:${r.id} ${f.File}`.slice(0, 300), deviceProfile: 'any', defectClass: 'secret-in-repo'},
        status: 'failed', severity, signature: key,
        title: `${f.RuleID} in ${r.id}/${f.File}${historyOnly ? ' (history only: removed from HEAD, still in git history — rotate)' : ''}${firebaseClient ? ' (Firebase client key, public by design)' : ''} (value redacted)`,
      });
    }
    if (!groups.size) assertions.push({probe: {surface: 'security', location: `repo:${r.id}`, deviceProfile: 'any', defectClass: 'secret-in-repo'}, status: 'passed'});
    for (const file of [...tracked].filter(f => f && isSettingsFile(f) && !FORBIDDEN_REPO_PATH.test(f) && !excludes.some(re => new RegExp(re).test(f))).slice(0, 300)) {
      const probe = {surface: 'security', location: `repo:${r.id} ${file}`.slice(0, 300), deviceProfile: 'any', defectClass: 'unsafe-setting'};
      const unsafe = unsafeSettings(file, readRepoFile(r.root, file));
      settings.push({repo: r.id, file, unsafe: unsafe.map(u => u.rule)});
      for (const u of unsafe) assertions.push({probe, status: 'failed', severity: u.severity, signature: u.rule, title: `${r.id}/${file}: ${u.text}`.slice(0, 240)});
      if (!unsafe.length) assertions.push({probe, status: 'passed'});
    }
    if (fs.existsSync(out)) items.push(await evidence(out));
  }
  const failed = assertions.filter(a => a.status === 'failed').length;
  return {status: failed ? ('failed' as const) : ('passed' as const), summary: `Secrets and settings: ${failed} finding(s), values redacted; ${settings.length} settings file(s) read`, evidence: items, assertions, details: {repos: repos(job).map(r => r.id), settings}};
}

/** Trivy filesystem scan of each repository's dependency manifests (read-only mount, pinned image). */
export async function imageScan(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const dir = evidenceDir(job.id);
  const image = pinnedImage('trivy');
  if (!image) return {status: 'blocked' as const, summary: 'Pinned Trivy image missing', evidence: [], details: {}};
  const cache = path.join(root, '.state/trivy-cache');
  fs.mkdirSync(path.join(cache, 'tmp'), {recursive: true});
  const assertions: any[] = [];
  const items: any[] = [];
  for (const r of repos(job)) {
    ctx.guard?.assertValid();
    const res = await runInContainer({
      // No small tmpfs: the vulnerability DB (~600 MB) is downloaded via TMPDIR on the cache volume.
      image, network: 'default', memory: '1536m', workdir: '/', readOnly: false, tmpfsSize: '', hostUser: true, env: {TMPDIR: '/cache/tmp', TRIVY_CACHE_DIR: '/cache'}, timeoutMs: 900000, signal,
      mounts: [{host: r.root, target: '/src', mode: 'ro'}, {host: cache, target: '/cache', mode: 'rw'}, {host: dir, target: '/out', mode: 'rw'}],
      command: ['fs', '--quiet', '--scanners', 'vuln', '--severity', 'HIGH,CRITICAL', '--skip-dirs', '**/node_modules', '--skip-files', '**/.env*', '--format', 'json', '--output', `/out/trivy-${r.id}.json`, '/src'],
    });
    const file = path.join(dir, `trivy-${r.id}.json`);
    if (!fs.existsSync(file)) {
      assertions.push({probe: {surface: 'security', location: `repo:${r.id}`, deviceProfile: 'any', defectClass: 'vulnerable-dependency'}, status: 'blocked', title: 'Trivy produced no report: ' + res.stderr.slice(-200)});
      continue;
    }
    items.push(await evidence(file));
    const vulns = (JSON.parse(fs.readFileSync(file, 'utf8')).Results ?? []).flatMap((x: any) => x.Vulnerabilities ?? []);
    for (const sev of ['CRITICAL', 'HIGH']) {
      const list = vulns.filter((v: any) => v.Severity === sev);
      const probe = {surface: 'security', location: `repo:${r.id}`, deviceProfile: 'any', defectClass: 'vulnerable-dependency-' + sev.toLowerCase()};
      assertions.push(
        list.length
          ? {probe, status: 'failed', severity: sev === 'CRITICAL' ? 'P1' : 'P2', signature: sev.toLowerCase() + ' vulnerabilities present', title: `${list.length} ${sev} dependency vulnerabilities in ${r.id} (e.g. ${[...new Set(list.map((v: any) => v.PkgName))].slice(0, 4).join(', ')})`}
          : {probe, status: 'passed'},
      );
    }
  }
  const licences = repos(job).map(r => {
    const tests = (job.project.repos ?? []).find((x: any) => x.id === r.id)?.tests, reviewed: Record<string, string> = tests?.licences?.reviewed ?? {};
    const {packages, sources} = repoLicences(r.root, (tests?.dependencies ?? []).filter((d: any) => d.mount === '/deps').map((d: any) => d.path));
    const probe = {surface: 'security', location: `repo:${r.id}`, deviceProfile: 'any', defectClass: 'vulnerable-dependency-licence'};
    const bad = packages.filter(p => isRestrictive(p.licence) && !Object.hasOwn(reviewed, p.name));
    for (const p of bad) assertions.push({probe, status: 'failed', severity: 'P2', signature: `${p.name}: ${p.licence}`, title: `${p.name} ${p.version} in ${r.id} has the licence ${p.licence}, which can oblige you to publish your own code or forbids business use`.slice(0, 240)});
    if (sources.length && !bad.length) assertions.push({probe, status: 'passed'});
    return {repo: r.id, sources, packages: packages.length, unknown: packages.filter(p => !p.licence).map(p => p.name), restrictive: bad, reviewed};
  });
  items.push(await logEvidence(dir, 'licences.json', JSON.stringify(licences, null, 2)));
  const failed = assertions.filter(a => a.status === 'failed').length;
  return {status: failed ? ('failed' as const) : assertions.some(a => a.status === 'blocked') ? ('blocked' as const) : ('passed' as const), summary: `Trivy and licences: ${failed} finding group(s); ` + licences.map(l => l.sources.length ? `${l.repo}: licences of ${l.packages} package(s) read, ${l.unknown.length} unknown` : `${l.repo}: no licences could be read`).join('; '), evidence: items, assertions, details: {}};
}
