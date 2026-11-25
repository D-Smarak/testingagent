import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../config.ts';
import {evidence, evidenceDir, run} from '../../runtime.ts';
import {pinnedImage, runInContainer} from '../../runners/container-runner.ts';
import {resolveRepo} from '../api/repos.ts';
import {findTool} from '../../platform/tools.ts';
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
  const items: any[] = [await evidence(config)];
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
    if (fs.existsSync(out)) items.push(await evidence(out));
  }
  const failed = assertions.filter(a => a.status === 'failed').length;
  return {status: failed ? ('failed' as const) : ('passed' as const), summary: `Gitleaks: ${failed} redacted finding group(s)`, evidence: items, assertions, details: {repos: repos(job).map(r => r.id)}};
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
      image, network: 'default', memory: '1536m', workdir: '/', readOnly: false, tmpfsSize: '', env: {TMPDIR: '/root/.cache/trivy/tmp'}, timeoutMs: 900000, signal,
      mounts: [{host: r.root, target: '/src', mode: 'ro'}, {host: cache, target: '/root/.cache/trivy', mode: 'rw'}, {host: dir, target: '/out', mode: 'rw'}],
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
  const failed = assertions.filter(a => a.status === 'failed').length;
  return {status: failed ? ('failed' as const) : assertions.some(a => a.status === 'blocked') ? ('blocked' as const) : ('passed' as const), summary: `Trivy: ${failed} failing severity group(s)`, evidence: items, assertions, details: {}};
}
