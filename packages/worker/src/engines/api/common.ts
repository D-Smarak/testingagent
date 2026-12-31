import fs from 'node:fs';
import path from 'node:path';
import {evidence, evidenceDir} from '../../runtime.ts';
import {PolicyRefusal, TargetClient} from '../../shared/http-client.ts';
import {LeaseExpiredError} from '../../lease.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {signIn} from './auth.ts';
import {operations, parseSpec} from './openapi.ts';
import {markErrorClass, upstreamUnavailable} from '../../shared/error-class.ts';
import type {EngineContext} from '../types.ts';

export type ApiAssertion = {probe: {surface: 'api' | 'websocket' | 'security' | 'infra'; location: string; deviceProfile: string; defectClass: string}; status: 'passed' | 'failed' | 'blocked' | 'skipped'; signature?: string; severity?: 'P0' | 'P1' | 'P2' | 'P3'; title?: string};

export function apiSetup(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const env = job.environment;
  if (!env?.config) throw Error('API engines require a Phase A (schemaVersion 2) environment');
  const target = (job.project.targets ?? []).find((t: any) => t.kind === 'api' && (job.target_id ? t.id === job.target_id : t.environment === env.name));
  if (!target) throw Error('No api target for this job');
  const client = new TargetClient(env.config.origin, job, {guard: ctx.guard, signal});
  const dir = evidenceDir(job.id);
  const assertions: ApiAssertion[] = [];
  const pass = (probe: ApiAssertion['probe']) => assertions.push({probe, status: 'passed'});
  // One title over the limit of the contract would make the coordinator refuse the whole result.
  const fail = (probe: ApiAssertion['probe'], severity: ApiAssertion['severity'], signature: string, title: string) => assertions.push({probe, status: 'failed', severity, signature, title: title.slice(0, 240)});
  const block = (probe: ApiAssertion['probe'], title: string) => assertions.push({probe, status: 'blocked', title: title.slice(0, 240)});
  return {env, target, client, dir, assertions, pass, fail, block};
}

/**
 * An HTTP status that proves an authorization decision. Server errors, rate limits and transport
 * failures (status 0) say nothing about access control, so probes that see them are inconclusive.
 */
export const conclusive = (status: number) => status > 0 && status < 500 && status !== 429;

/** A request whose transport failure becomes status 0 instead of aborting the whole engine. Policy refusals and aborts still throw. */
export async function tryRequest(client: TargetClient, method: string, path: string, opts: Parameters<TargetClient['request']>[2] = {}) {
  try {
    return await client.request(method, path, opts);
  } catch (e: any) {
    if (e instanceof PolicyRefusal || e instanceof LeaseExpiredError || e?.message === 'Job aborted' || e?.name === 'AbortError') throw e;
    return {status: 0, ms: 0, stream: false, headers: {} as Record<string, string>, cookies: [] as string[], text: '', json: undefined as any, error: String(e?.cause?.code || e?.message || e).slice(0, 120)};
  }
}

export async function liveOperations(client: TargetClient, schemaPath: string, opts: {undeclaredSecurity?: 'public' | 'protected'} = {}) {
  const r = await client.request('GET', schemaPath + (schemaPath.includes('?') ? '&' : '?') + 'format=json', {timeoutMs: 60000});
  if (r.status !== 200) throw Object.assign(Error(`Live schema unavailable (HTTP ${r.status})`), {httpStatus: r.status});
  const spec = parseSpec(r.text);
  return {spec, ops: operations(spec, opts)};
}

/**
 * `liveOperations` for an engine's FIRST target request, before any check has run. A 502/503 or a refused connection
 * here means the target is not there (no verdict), so it is marked `upstream-unavailable` and the job is reported
 * blocked. Every other failure (HTTP 500, 504, a timeout, an unparsable schema) is rethrown unchanged and stays `failed`.
 */
export async function initialLiveOperations(client: TargetClient, schemaPath: string, opts: {undeclaredSecurity?: 'public' | 'protected'} = {}) {
  try {
    return await liveOperations(client, schemaPath, opts);
  } catch (e: any) {
    if (upstreamUnavailable({status: e?.httpStatus, error: e})) throw markErrorClass(e, 'upstream-unavailable');
    throw e;
  }
}

/** Tokens for requested roles; missing accounts are reported, never guessed. */
export async function tokens(job: any, client: TargetClient, roles: string[]) {
  const target = (job.project.targets ?? []).find((t: any) => t.kind === 'api' && (job.target_id ? t.id === job.target_id : t.environment === job.environment?.name));
  const recipe = target?.auth;
  const out: Record<string, string> = {};
  if (!recipe) return {tokens: out, missing: roles.map(role => role + ' (no auth recipe on the api target)')};
  const {found, missing} = await resolveAccounts(job, roles);
  for (const [role, account] of Object.entries(found)) {
    try {
      const credential = await signIn(client, recipe, account, role);
      if (credential.token) out[role] = credential.token;
      else {
        client.credentialHeaders.set(role, credential.headers ?? {});
        out[role] = 'identity:' + role;
      }
    } catch (e) {
      missing.push(role + ' (sign-in failed: ' + String((e as Error).message).slice(0, 80) + ')');
    }
  }
  return {tokens: out, missing};
}

export async function finish(dir: string, name: string, report: unknown, client: TargetClient, assertions: ApiAssertion[], summary: string, details: Record<string, unknown> = {}, blocked?: string) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  const ex = path.join(dir, 'http-exchanges.json');
  fs.writeFileSync(ex, JSON.stringify(client.exchanges.slice(-3000), null, 2));
  await client.close();
  const failed = assertions.filter(a => a.status === 'failed').length;
  return {
    status: blocked ? ('blocked' as const) : failed ? ('failed' as const) : ('passed' as const),
    summary: blocked ?? `${summary}: ${assertions.length} probes, ${failed} failed`,
    evidence: [await evidence(file), await evidence(ex)],
    assertions,
    details: {...details, requests: client.exchanges.length},
  };
}
