import {isTestAccountRef} from '../../../../contracts/src/index.ts';
import {evidenceDir, logEvidence} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import type {EngineContext} from '../types.ts';
import {Http, ORACLE_ROLES, accountsFromCredentials, secretsOf} from './oracles/client.ts';
import {toAssertions} from './oracles/matching.ts';
import {render} from './oracles/report.ts';
import {ORACLE_STAGES, runOracles, summarizeOutcomes} from './oracles/run.ts';

const block = (message: string) => Object.assign(Error(message), {policyBlocked: true});

/**
 * `api-oracles` (mutating class): the W11 Y2.2 oracles (authorization matrix, wallet conservation, session lifecycle,
 * chat WebSocket authorization) run as a coordinator job. Failed probes come back as assertions, so the coordinator
 * raises deduplicated incidents that show on the dashboard.
 *
 * Scope: a non-production environment with allowMutatingHttp, the six test accounts resolved from the environment's
 * account refs (user1, user2, host1, host2, seller1, seller2; on staging every ref must be a test/canary ref), at most 100
 * requests per minute, at most 5 in flight, and the request guard in `oracles/guard.ts` on every call. The overspend
 * probe is opt-in (`input.overspend`) because staging has no way to give exchanged Rupins back.
 */
export async function apiOracles(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const env = job.environment;
  if (!env?.config) throw Error('api-oracles requires a Phase A (schemaVersion 2) environment');
  if (env.kind === 'production') throw block('api-oracles never runs against production');
  if (env.safety?.allowMutatingHttp !== true) throw block('api-oracles requires allowMutatingHttp on the environment');
  const refs = ORACLE_ROLES.map(r => env.config.accounts?.[r]);
  if (refs.some(r => !r)) return blocked(`Environment declares no account ref for: ${ORACLE_ROLES.filter(r => !env.config.accounts?.[r]).join(', ')}`);
  if (env.kind === 'staging' && !refs.every(isTestAccountRef)) throw block('api-oracles on staging uses test accounts only');
  const only = new Set<string>(Array.isArray(job.input?.only) && job.input.only.length ? job.input.only.filter((s: unknown) => (ORACLE_STAGES as readonly string[]).includes(String(s))) : ORACLE_STAGES);

  const {found, missing} = await resolveAccounts(job, [...ORACLE_ROLES]);
  if (missing.length) return blocked(`Could not resolve accounts: ${missing.join(', ')}`);
  const accounts = accountsFromCredentials(found);
  const origin = new URL(env.config.origin);
  if (origin.username || origin.password) throw block('Origin must not embed credentials');
  const http = new Http(origin.origin, secretsOf(accounts), Number(env.safety?.maxRequestsPerMinute ?? 100), {signal, beforeCall: () => ctx.guard?.assertValid()});
  const started = new Date().toISOString();
  const run = await runOracles(http, accounts, {only, overspend: job.input?.overspend === true});
  const finished = new Date().toISOString();

  const result = {started, finished, base: origin.origin, requests: http.requests, errors: run.errors, findings: run.findings, notes: run.notes, refused: http.refused, outcomes: summarizeOutcomes(run.outcomes)};
  const dir = evidenceDir(job.id);
  const assertions = toAssertions(run.findings, run.outcomes);
  const failed = run.findings.length;
  const stopped = run.errors.length > 0 && assertions.every(a => a.status === 'blocked');
  return {
    status: failed ? 'failed' as const : stopped ? 'blocked' as const : 'passed' as const,
    summary: `API oracles: ${run.outcomes.length} probes, ${failed} finding(s), ${http.requests} requests${run.notes.length ? `; ${run.notes.length} item(s) need the owner (see report)` : ''}`,
    evidence: [await logEvidence(dir, 'api-oracles.md', render(result)), await logEvidence(dir, 'api-oracles.json', JSON.stringify(result, null, 2))],
    details: {requests: http.requests, findings: failed, refusedByGuard: http.refused.length, notes: run.notes, errors: run.errors},
    assertions,
  };
}

const blocked = (summary: string) => ({status: 'blocked' as const, summary, evidence: [], assertions: [], details: {}});
