import {Agent, fetch as undiciFetch} from 'undici';
import {TokenBudget} from '../../../../contracts/src/team.ts';
import {verifyClaims} from '../../verify-claims.ts';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {root, state} from '../../config.ts';
import {isSubscriptionModel} from '../../../../contracts/src/models.ts';
import {api, credentials, evidence, evidenceDir, logEvidence} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {loadSessionSecrets, type SessionSecretSet} from '../../shared/session-secrets.ts';
import {redactSecretValuesDeep} from '../../shared/redact.ts';
import {runNodeChild, scriptTrust} from '../../runners/process-runner.ts';
import {goalViewports} from '../../../../contracts/src/web-goal.ts';
import {allowedOrigins} from './egress.ts';
import type {EngineContext} from '../types.ts';
import {jobModelAccess, subscriptionUsable} from '../../repair/codex-review.ts';
import {startSubscriptionRelay} from './subscription-relay.ts';
import type {WebAssertion, WebOutcome, WebSpec} from './types.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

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
  const routes: string[] = job.input?.routes ?? [...new Set([...target.routeSeeds, ...(mode === 'matrix' ? target.missingRoutes ?? [] : [])])];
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
    const perContext = target.auth.session === 'tab';
    login = {scenario, role: target.auth.role, perContext};
    if (!perContext) storageStatePath = path.join(state, 'secure/auth', job.project_id, env.name, target.auth.role + '.json');
  }
  // The explorer role on a subscription CLI is served by this process, not the gateway (subscription-relay.ts).
  const useModel = mode === 'explore' && job.input?.useModel !== false;
  const subscription = useModel ? subscriptionExplorerModel(job) : undefined;
  if (useModel && !subscription) {
    // No model (or gateway unavailable) → deterministic breadth-first exploration; never a failed job.
    try {
      const token = await api(`/api/v1/jobs/${job.id}/model-token`, {}, job);
      Object.assign(secrets, {modelToken: token.token, gatewayUrl: credentials().server + '/model/v1'});
    } catch {}
  }
  if (sessionSecrets?.secrets.length) secrets.sessionSecrets = sessionSecrets.secrets.map(({name, kind, value}) => ({name, kind, value}));
  const spec: WebSpec = {
    jobId: job.id, mode, origin: env.config.origin, basePath: target.basePath, routes, missingRoutes: target.missingRoutes ?? [],
    detailRoutes: mode === 'matrix' ? (target.detailRoutes ?? []).filter((d: any) => routes.includes(d.from))
      .map((d: any) => ({...d, except: [...target.routeSeeds, ...(target.missingRoutes ?? [])].map((r: string) => r.split('?')[0])})) : [], viewports,
    ignoreHTTPSErrors: isLoopbackKind(env.kind) && env.config.tls?.allowSelfSigned === true,
    allowedThirdParty: allowedOrigins(target, env.config.forbiddenExternalHosts ?? []), firstPartyOrigins: (target.firstPartyOrigins ?? []).map((o: string) => new URL(o).origin),
    forbiddenExternalHosts: env.config.forbiddenExternalHosts ?? [], outDir: dir,
    maxMinutes: Number(job.input?.maxMinutes ?? (mode === 'explore' ? target.explorer.maxMinutes : 25)), settleMs: 1500,
    login, storageStatePath, storageTtlMinutes: 25, maxParallelViewports: job.input?.maxParallelViewports === 1 ? 1 : 2,
    quality: {...(target.quality ?? {}), ...(job.input?.quality ?? {})},
    explorer: mode === 'explore' ? {maxSteps: Math.min(Number(job.input?.maxSteps ?? target.explorer.maxSteps), 25), startRoutes: routes, allowedPathPrefixes: target.explorer.allowedPathPrefixes, denyActionPattern: target.explorer.denyActionPattern, testPhone: target.explorer.testPhone, model: subscription ?? gatewayExplorerModel(job.modelRoles),
      // Operator goal from the dashboard "Describe what to test" box (admin-authored, capped); it steers, never grades.
      ...(typeof job.input?.goal === 'string' && job.input.goal.trim() ? {goal: job.input.goal.trim().slice(0, 300)} : {}),
      ...(sessionSecrets?.secrets.length ? {secrets: sessionSecrets.describe()} : {}),
      ...(typeof job.input?.teamKnowledge === 'string' && job.input.teamKnowledge ? {teamKnowledge: job.input.teamKnowledge.slice(0, 2000)} : {})} : undefined,
  };
  const specPath = path.join(dir, 'web-spec.json');
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2));
  ctx.guard?.assertValid();
  // A limit of 0 allows nothing; only a missing one means no limit.
  const budget = new TokenBudget(job.input?.maxTokens === undefined ? undefined : Number(job.input.maxTokens) || 0);
  const relay = subscription ? await startSubscriptionRelay({model: subscription, access: jobModelAccess(job), signal, budget}) : undefined;
  if (relay) Object.assign(secrets, {modelToken: relay.token, gatewayUrl: relay.gatewayUrl});
  const r = await runNodeChild(path.join(here, 'matrix-child.ts'), [specPath], {jobDir: dir, timeoutMs: (spec.maxMinutes + 3) * 60_000, signal, stdin: JSON.stringify(secrets), nodeArgs: ['--import', 'tsx']})
    .finally(() => relay?.close());
  const outcomeFile = path.join(dir, 'outcome.json');
  if (!fs.existsSync(outcomeFile)) return {status: 'blocked' as const, summary: 'Web runner did not finish', evidence: [await logEvidence(dir, 'runner.log', r.stdout + '\n' + r.stderr)], details: {exitCode: r.code}};
  const outcome: WebOutcome = JSON.parse(fs.readFileSync(outcomeFile, 'utf8'));
  for (const leak of outcome.blockedThirdParty.filter(b => b.forbidden))
    outcome.assertions.push({probe: {surface: 'web', location: '*', deviceProfile: 'any', defectClass: 'env-leak'}, status: 'failed', severity: 'P1', signature: leak.origin, title: `${env.name} build tried to call forbidden external host ${leak.origin}`});
  if (job.input?.health === true) outcome.assertions.push(...await healthChecks(env.config.origin, target.health ?? [], signal, spec.ignoreHTTPSErrors));
  const leads: any[] = outcome.explorer?.suspicions ?? [];
  // A second look by a model that does not know the run. Pictures of a job with attached secrets could show them, so those stay here.
  if (subscription && leads.length && !sessionSecrets && !outcome.fatal && job.input?.verifyLeads !== false) {
    const verdicts = await verifyClaims(leads.map((l, i) => ({id: 'L' + (i + 1), text: l.text, where: l.route, before: l.before, page: l.page, picture: l.screenshot})),
      {model: subscription, access: jobModelAccess(job), budget, rules: spec.explorer?.teamKnowledge, signal, picture: name => path.join(dir, path.basename(name))});
    leads.forEach((l, i) => { const {id: _id, ...check} = verdicts[i]!; l.check = check; });
  }
  const checked = (v: string) => leads.filter(l => l.check?.verdict === v).length;
  const items = [await evidence(outcomeFile), await evidence(specPath), ...(await Promise.all(outcome.files.filter(f => fs.existsSync(f)).map(f => evidence(f))))];
  if (r.stderr.trim()) items.push(await logEvidence(dir, 'runner.log', r.stderr));
  const failed = outcome.assertions.filter(a => a.status === 'failed');
  const m = matrixCompletion(outcome);
  // An incomplete matrix is never a pass: unprobed routes/viewports prove nothing. Real failures still fail the job.
  const status = outcome.fatal ? ('blocked' as const) : failed.length ? ('failed' as const) : m.truncated ? ('blocked' as const) : ('passed' as const);
  const coverage = m.requestedProbes ? `; ${m.completedProbes}/${m.requestedProbes} route×viewport probes completed in ${m.completedViewports.length}/${m.requestedViewports} viewport(s)` : '';
  const unreached = new Set((m.detailsNotReached ?? []).map(d => `${d.pattern} from ${d.from}`));
  const notReached = unreached.size ? `; not tested, no link found: ${[...unreached].slice(0, 5).join(', ')}${unreached.size > 5 ? ` and ${unreached.size - 5} more` : ''}` : '';
  return {
    status,
    summary: outcome.fatal ? 'Web runner error: ' + outcome.notes.join('; ').slice(0, 300)
      : `${mode}${m.truncated ? ' INCOMPLETE (time budget)' : ''}: ${outcome.assertions.length} probes, ${failed.length} failed${coverage}${notReached}${relay && !relay.stats.answered && relay.stats.failed ? `; ${relay.stats.model} was unavailable, so no step was chosen by a model` : ''}${outcome.explorer?.goalReached ? '; the model says the goal was reached' : ''}${outcome.explorer?.suspicions?.length ? `; ${leads.length} thing(s) looked wrong to the model (leads, ${leads.some(l => l.check) ? `second look: ${checked('real')} real, ${checked('wrong')} disproved, ${checked('unsure')} undecided` : 'not checked'})` : ''}`,
    evidence: items,
    assertions: outcome.assertions,
    coverage: outcome.coverage,
    details: {engine: 'web', mode, target: target.id, environment: env.name, viewports, routes: routes.length, matrix: m, metrics: (outcome.metrics ?? []).slice(0, 400), notes: outcome.notes, explorer: outcome.explorer, ...(relay ? {subscriptionModel: relay.stats, modelUse: {calls: budget.calls, tokens: budget.spent, usd: budget.usd}} : {}), signedOut, blockedThirdParty: outcome.blockedThirdParty.slice(0, 50)},
  };
}

/** Asks the health addresses a web target names: a page can look fine while the service behind it cannot work. */
export async function healthChecks(origin: string, addresses: string[], signal?: AbortSignal, allowSelfSigned = false): Promise<WebAssertion[]> {
  const dispatcher = new Agent({connect: {rejectUnauthorized: !allowSelfSigned}});
  return Promise.all(addresses.map(async address => {
    const u = new URL(address, origin), location = u.origin === new URL(origin).origin ? u.pathname : u.origin + u.pathname;
    const probe = {surface: 'web' as const, location, deviceProfile: 'any', defectClass: 'api-not-ready'};
    const answer = await undiciFetch(u, {dispatcher, redirect: 'manual', signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])])})
      .then(async r => (await r.body?.cancel(), r.status), () => { signal?.throwIfAborted(); return 0; });
    return answer >= 200 && answer < 300 ? {probe, status: 'passed' as const}
      : {probe, status: 'failed' as const, severity: 'P0' as const, signature: answer ? `HTTP ${answer}` : 'no answer', title: `${location} says the service is not ready: ${answer ? `HTTP ${answer}` : 'no answer'}`};
  }));
}

/** Completion as reported by the child; a missing record (older child) is treated as truncated, never complete. */
export function matrixCompletion(outcome: Pick<WebOutcome, 'matrix'>) {
  return outcome.matrix ?? {requestedViewports: 0, requestedProbes: 1, completedViewports: [], completedProbes: 0, truncated: true, skipped: []};
}

/** The explorer role when it is a subscription CLI this job may use now (admitted, and allowed for its data class). */
export function subscriptionExplorerModel(job: any, usable: typeof subscriptionUsable = subscriptionUsable) {
  const model = job.modelRoles?.explorer;
  return isSubscriptionModel(model) && usable(model, jobModelAccess(job)) ? (model as string) : undefined;
}

/** The gateway model for the web explorer. A subscription-CLI explorer role that this job may not use falls back to the
 * gateway escalation model instead of silently losing the model. */
export function gatewayExplorerModel(roles: Record<string, string> | undefined) {
  return [roles?.explorer, roles?.escalation].find(model => typeof model === 'string' && model.length > 0 && !isSubscriptionModel(model));
}
