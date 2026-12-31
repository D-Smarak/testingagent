import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {root} from '../../config.ts';
import {approvedSchema, COMPARE_SUITES, type Approved, type CompareSuite, type OtherBrowser, type WebCompare} from '../../../../contracts/src/web-compare.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';
import {evidence, evidenceDir, logEvidence} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {runNodeChild, scriptTrust} from '../../runners/process-runner.ts';
import type {EngineContext} from '../types.ts';
import {allowedOrigins} from './egress.ts';
import {matrixCompletion} from './index.ts';
import type {WebOutcome} from './types.ts';

export type CompareSpec = {
  jobId: string; suite: CompareSuite; origin: string; basePath: string; allowed: string[]; ignoreHTTPSErrors: boolean; outDir: string; maxMinutes: number; settleMs: number;
  viewports: string[]; pages: string[]; login?: string;
  visual?: NonNullable<WebCompare['visual']>; baselineDir?: string; approved?: Approved; also: OtherBrowser[]; without: {browser: OtherBrowser; text: string; reason: string}[]; languages?: NonNullable<WebCompare['languages']>;
};

/** Compares pages of a web target with their approved pictures, with other browsers, or with what a language needs. */
export async function webCompare(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const suite = job.input?.suite as CompareSuite, env = job.environment;
  if (!COMPARE_SUITES.includes(suite)) throw Error('web-compare needs input.suite: ' + COMPARE_SUITES.join(', '));
  if (!env?.config) throw Error('The web-compare engine requires a Phase A (schemaVersion 2) environment');
  const target = (job.project.targets ?? []).find((t: any) => t.kind === 'web' && (job.target_id ? t.id === job.target_id : t.environment === env.name));
  if (!target) throw Error('No web target for this job');
  const dir = evidenceDir(job.id), compare: WebCompare = target.compare ?? {};
  const blocked = async (summary: string) => ({status: 'blocked' as const, summary, evidence: [await logEvidence(dir, 'blocked.txt', summary)], details: {suite, target: target.id}});
  if (suite === 'visual-regression' && !compare.visual) return blocked('The web target names no pages for visual regression testing (compare.visual)');
  if (suite === 'localization' && !compare.languages) return blocked('The web target names no languages for localization testing (compare.languages)');
  let login: string | undefined, secrets = {};
  if (target.auth) {
    login = path.resolve(root, target.auth.loginScenario);
    if (scriptTrust(login) !== 'trusted') throw Error('Login scenario must live in reviewed TestingAgent paths');
    const {found, missing} = await resolveAccounts(job, [target.auth.role]);
    if (missing.length) return blocked(`Account ${target.auth.role} is not configured in OpenBao for ${env.name}`);
    secrets = {credentials: found[target.auth.role]};
  }
  const only: string[] | undefined = Array.isArray(job.input?.routes) ? job.input.routes : undefined;
  const pages = only ?? (suite === 'cross-browser' ? compare.browsers?.pages : undefined) ?? target.routeSeeds;
  const baselineDir = compare.visual && path.join(root, compare.visual.baselines), list = baselineDir && path.join(baselineDir, 'approved.json');
  const spec: CompareSpec = {
    jobId: job.id, suite, origin: env.config.origin, basePath: target.basePath, allowed: allowedOrigins(target, env.config.forbiddenExternalHosts ?? []),
    ignoreHTTPSErrors: isLoopbackKind(env.kind) && env.config.tls?.allowSelfSigned === true, outDir: dir, maxMinutes: Number(job.input?.maxMinutes ?? 25), settleMs: 1000,
    viewports: job.input?.viewports ?? target.viewports, pages, login, also: compare.browsers?.also ?? ['firefox', 'webkit'], without: compare.browsers?.without ?? [],
    languages: only ? compare.languages?.map(l => ({...l, pages: only})) : compare.languages,
    visual: compare.visual && {...compare.visual, pages: only ?? compare.visual.pages}, baselineDir,
    approved: list && fs.existsSync(list) ? approvedSchema.parse(JSON.parse(fs.readFileSync(list, 'utf8'))) : undefined,
  };
  const specFile = path.join(dir, 'compare-spec.json');
  fs.writeFileSync(specFile, JSON.stringify(spec, null, 2));
  ctx.guard?.assertValid();
  const r = await runNodeChild(path.join(path.dirname(fileURLToPath(import.meta.url)), 'compare-child.ts'), [specFile], {jobDir: dir, timeoutMs: (spec.maxMinutes + 3) * 60_000, signal, stdin: JSON.stringify(secrets), nodeArgs: ['--import', 'tsx']});
  const file = path.join(dir, 'outcome.json');
  if (!fs.existsSync(file)) return {status: 'blocked' as const, summary: 'The comparison did not finish', evidence: [await logEvidence(dir, 'runner.log', r.stdout + '\n' + r.stderr)], details: {exitCode: r.code}};
  const outcome: WebOutcome & {browser?: string} = JSON.parse(fs.readFileSync(file, 'utf8')), m = matrixCompletion(outcome);
  const items = [await evidence(file), await evidence(specFile)];
  for (const f of outcome.files) if (fs.existsSync(f)) items.push(await evidence(f, 'image/png'));
  if (r.stderr.trim()) items.push(await logEvidence(dir, 'runner.log', r.stderr));
  const count = (s: string) => outcome.assertions.filter(a => a.status === s).length, failed = count('failed'), open = outcome.assertions.filter(a => a.status === 'blocked');
  return {
    // What was not compared is never a pass.
    status: outcome.fatal ? 'blocked' as const : failed ? 'failed' as const : m.truncated || open.length || !count('passed') ? 'blocked' as const : 'passed' as const,
    summary: outcome.fatal ? 'Web comparison error: ' + outcome.notes.join('; ').slice(0, 400)
      : `${suite}: ${m.completedProbes} of ${m.requestedProbes} pages compared (${m.completedViewports.join(', ')}), ${failed} finding(s)${open.length ? `; ${open.length} without a verdict: ${open[0].title}` : ''}`.slice(0, 500),
    evidence: items, assertions: outcome.assertions, coverage: outcome.coverage,
    details: {engine: 'web-compare', suite, target: target.id, environment: env.name, matrix: m, notes: outcome.notes, browser: outcome.browser},
  };
}
