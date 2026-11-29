import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {root, state, workerConfig} from '../../config.ts';
import {isSubscriptionModel} from '../../../../contracts/src/models.ts';
import {api, credentials, evidence, evidenceDir, logEvidence} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {loadSessionSecrets, type SessionSecretSet} from '../../shared/session-secrets.ts';
import {redactSecretValuesDeep} from '../../shared/redact.ts';
import {runNodeChild, scriptTrust} from '../../runners/process-runner.ts';
import {goalViewports} from '../../../../contracts/src/web-goal.ts';
import type {EngineContext} from '../types.ts';
import type {WebOutcome, WebSpec} from './types.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Parallel viewports inside one web job. The matrix child runs two Chromium contexts only when it measures 5 GiB
 * available; that per-process check cannot see other web jobs, so a worker configured for several concurrent light
 * jobs runs one viewport per job (the concurrency is across jobs, each admitted by the worker's lane memory check).
 */
export function webParallelViewports(input: any, lightJobs = workerConfig.lightJobs): 1 | 2 {
  return input?.maxParallelViewports === 1 || lightJobs > 1 ? 1 : 2;
}

/** Web matrix / exploration for a Phase A web target. */
export async function web(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const sessionSecrets = job.input?.mode === 'explore' && Array.isArray(job.input?.sessionSecrets) && job.input.sessionSecrets.length ? await loadSessionSecrets(job) : undefined;
  try {
    const result = await runWeb(job, signal, ctx, sessionSecrets);
    // Every string leaving this process for the job (summary, notes, trace, assertions) is scrubbed of secret values.
    return sessionSecrets ? redactSecretValuesDeep(result) : result;
  } finally {
    sessionSecrets?.dispose();
  }
}

async function runWeb(job: any, signal: AbortSignal | undefined, ctx: EngineContext, sessionSecrets?: SessionSecretSet & {missing: string[]}) {
  const env = job.environment;
  if (!env?.config) throw Error('The web engine requires a Phase A (schemaVersion 2) environment');
  const target = (job.project.targets ?? []).find((t: any) => t.kind === 'web' && (job.target_id ? t.id === job.target_id : t.environment === env.name));
  if (!target) throw Error('No web target for this job');
  const dir = evidenceDir(job.id);
  const mode: 'matrix' | 'explore' = job.input?.mode === 'explore' ? 'explore' : 'matrix';
  const routes: string[] = job.input?.routes ?? target.routeSeeds;
  const viewports: string[] = [...new Set<string>(job.input?.viewports ?? (mode === 'explore' ? goalViewports(typeof job.input?.goal === 'string' ? job.input.goal : undefined, target.viewports) : target.viewports))];
  const secrets: Record<string, unknown> = {};
  let login: WebSpec['login'];
  let storageStatePath: string | undefined;
  // signedOut: the job starts on the public (signed-out) experience, e.g. to test the sign-in page itself.
  const signedOut = job.input?.signedOut === true;
  if (target.auth && !signedOut) {
    const scenario = path.resolve(root, target.auth.loginScenario);
    if (scriptTrust(scenario) !== 'trusted') throw Error('Login scenario must live in reviewed TestingAgent paths');
    const {found, missing} = await resolveAccounts(job, [target.auth.role]);
    if (missing.length) return {status: 'blocked' as const, summary: `Account ${target.auth.role} is not configured in OpenBao for ${env.name}`, evidence: [await logEvidence(dir, 'blocked.txt', 'Missing credential for role ' + target.auth.role)], details: {missingAccounts: missing}};
    secrets.credentials = found[target.auth.role];
    login = {scenario};
    storageStatePath = path.join(state, 'secure/auth', job.project_id, env.name, target.auth.role + '.json');
  }
  if (mode === 'explore' && job.input?.useModel !== false) {
    // No model (or gateway unavailable) → deterministic breadth-first exploration; never a failed job.
    try {
      const token = await api(`/api/v1/jobs/${job.id}/model-token`, {}, job);
      Object.assign(secrets, {modelToken: token.token, gatewayUrl: credentials().server + '/model/v1'});
    } catch {}
  }
  if (sessionSecrets?.secrets.length) secrets.sessionSecrets = sessionSecrets.secrets.map(({name, kind, value}) => ({name, kind, value}));
  const spec: WebSpec = {
    jobId: job.id, mode, origin: env.config.origin, basePath: target.basePath, routes, viewports,
    ignoreHTTPSErrors: isLoopbackKind(env.kind) && env.config.tls?.allowSelfSigned === true,
    allowedThirdParty: target.explorer?.allowedThirdPartyOrigins ?? [], forbiddenExternalHosts: env.config.forbiddenExternalHosts ?? [], outDir: dir,
    maxMinutes: Number(job.input?.maxMinutes ?? (mode === 'explore' ? target.explorer.maxMinutes : 25)), settleMs: 1500,
    login, storageStatePath, storageTtlMinutes: 25, maxParallelViewports: webParallelViewports(job.input),
    quality: {...(target.quality ?? {}), ...(job.input?.quality ?? {})},
    explorer: mode === 'explore' ? {maxSteps: Math.min(Number(job.input?.maxSteps ?? target.explorer.maxSteps), 25), startRoutes: routes, allowedPathPrefixes: target.explorer.allowedPathPrefixes, denyActionPattern: target.explorer.denyActionPattern, model: gatewayExplorerModel(job.modelRoles),
      // Operator goal from the dashboard "Describe what to test" box (admin-authored, capped); it steers, never grades.
      ...(typeof job.input?.goal === 'string' && job.input.goal.trim() ? {goal: job.input.goal.trim().slice(0, 300)} : {}),
      ...(sessionSecrets?.secrets.length ? {secrets: sessionSecrets.describe()} : {}),
      ...(typeof job.input?.teamKnowledge === 'string' && job.input.teamKnowledge ? {teamKnowledge: job.input.teamKnowledge.slice(0, 2000)} : {})} : undefined,
  };
  const specPath = path.join(dir, 'web-spec.json');
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));
  ctx.guard?.assertValid();
  const r = await runNodeChild(path.join(here, 'matrix-child.ts'), [specPath], {jobDir: dir, timeoutMs: (spec.maxMinutes + 3) * 60_000, signal, stdin: JSON.stringify(secrets), nodeArgs: ['--import', 'tsx']});
  const outcomeFile = path.join(dir, 'outcome.json');
  if (!fs.existsSync(outcomeFile)) return {status: 'blocked' as const, summary: 'Web runner did not finish', evidence: [await logEvidence(dir, 'runner.log', r.stdout + '\n' + r.stderr)], details: {exitCode: r.code}};
  const outcome: WebOutcome = JSON.parse(fs.readFileSync(outcomeFile, 'utf8'));
  for (const leak of outcome.blockedThirdParty.filter(b => b.forbidden))
    outcome.assertions.push({probe: {surface: 'web', location: '*', deviceProfile: 'any', defectClass: 'env-leak'}, status: 'failed', severity: 'P1', signature: leak.origin, title: `${env.name} build tried to call forbidden external host ${leak.origin}`});
  const items = [await evidence(outcomeFile), await evidence(specPath), ...(await Promise.all(outcome.files.filter(f => fs.existsSync(f)).map(f => evidence(f))))];
  if (r.stderr.trim()) items.push(await logEvidence(dir, 'runner.log', r.stderr));
  const failed = outcome.assertions.filter(a => a.status === 'failed');
  const m = matrixCompletion(outcome);
  // An incomplete matrix is never a pass: unprobed routes/viewports prove nothing. Real failures still fail the job.
  const status = outcome.fatal ? ('blocked' as const) : failed.length ? ('failed' as const) : m.truncated ? ('blocked' as const) : ('passed' as const);
  const coverage = m.requestedProbes ? `; ${m.completedProbes}/${m.requestedProbes} route×viewport probes completed in ${m.completedViewports.length}/${m.requestedViewports} viewport(s)` : '';
  return {
    status,
    summary: outcome.fatal ? 'Web runner error: ' + outcome.notes.join('; ').slice(0, 300)
      : `${mode}${m.truncated ? ' INCOMPLETE (time budget)' : ''}: ${outcome.assertions.length} probes, ${failed.length} failed${coverage}`,
    evidence: items,
    assertions: outcome.assertions,
    coverage: outcome.coverage,
    details: {engine: 'web', mode, target: target.id, environment: env.name, viewports, routes: routes.length, matrix: m, metrics: (outcome.metrics ?? []).slice(0, 400), notes: outcome.notes, explorer: outcome.explorer, signedOut, blockedThirdParty: outcome.blockedThirdParty.slice(0, 50)},
  };
}

/** Completion as reported by the child; a missing record (older child) is treated as truncated, never complete. */
export function matrixCompletion(outcome: Pick<WebOutcome, 'matrix'>) {
  return outcome.matrix ?? {requestedViewports: 0, requestedProbes: 1, completedViewports: [], completedProbes: 0, truncated: true, skipped: []};
}

/** The web explorer runs in an isolated child through the metered gateway; a subscription-CLI explorer role (used by
 * mobile exploration on the worker) falls back to the gateway escalation model instead of silently losing the model. */
export function gatewayExplorerModel(roles: Record<string, string> | undefined) {
  return [roles?.explorer, roles?.escalation].find(model => typeof model === 'string' && model.length > 0 && !isSubscriptionModel(model));
}
