import {fetch as undiciFetch} from 'undici';
import {api, coordinatorAgent, credentials} from '../runtime.ts';
import {redactText} from './redact.ts';

/**
 * Job-scoped access to the coordinator's metered model gateway. The worker never holds a provider key: it gets a
 * one-hour token bound to this job, and every call is routed, priced and audited by the coordinator.
 */
export type ModelSession = {
  token: string;
  baseUrl: string;
  /** Set on a reused job session (jobModelSession): renew the token from this time on (ms since epoch). */
  renewAt?: number;
  /** Re-mint the token in place; chat()/decide() call it shortly before expiry and once on a 401. */
  renew?: () => Promise<void>;
};
export async function modelSession(job: any, deps: {api?: typeof api; server?: () => string | undefined} = {}): Promise<ModelSession> {
  const t = await (deps.api ?? api)(`/api/v1/jobs/${job.id}/model-token`, {}, job);
  // The gateway is on the coordinator this worker is paired with, the same origin every other model call site uses
  // (repair, Pi, web, Artemis). The response's `baseUrl` is built from the coordinator's PUBLIC_URL, which a second
  // machine may not reach; it is still accepted, but only as a fallback when the worker has no paired server.
  const server = (deps.server ?? (() => credentials().server))();
  return {token: t.token, baseUrl: server ? server + '/model/v1' : t.baseUrl};
}

/** Job model tokens live one hour (coordinator `scopedToken`); a reused session is renewed five minutes before that. */
export const MODEL_TOKEN_RENEW_MS = 55 * 60_000;
const jobSessions = new Map<string, {fence: unknown; session: ModelSession; ready: Promise<ModelSession>}>();

/**
 * One model session per job (like the Flutter explorer's `ensureGateway`), instead of a new token per step or locator
 * resolution. The session renews itself: before `renewAt` and on a 401 from the gateway. A failed mint is not cached.
 */
export async function jobModelSession(job: any, deps: {mint?: (job: any) => Promise<ModelSession>; now?: () => number} = {}): Promise<ModelSession> {
  const now = deps.now ?? Date.now;
  const cached = jobSessions.get(job.id);
  if (cached && cached.fence === job.fence) {
    const session = await cached.ready;
    await renewIfDue(session, now());
    return session;
  }
  // Forget sessions whose token has expired (finished or re-leased jobs) so the map stays small.
  for (const [id, e] of jobSessions) if (e.session.renewAt !== undefined && e.session.renewAt + 5 * 60_000 <= now()) jobSessions.delete(id);
  const mint = deps.mint ?? ((j: any) => modelSession(j));
  const session: ModelSession = {token: '', baseUrl: ''};
  let pending: Promise<void> | undefined;
  session.renew = () => (pending ??= (async () => {
    const started = now();
    const fresh = await mint(job);
    Object.assign(session, {token: fresh.token, baseUrl: fresh.baseUrl, renewAt: started + MODEL_TOKEN_RENEW_MS});
  })().finally(() => (pending = undefined)));
  const entry = {fence: job.fence, session, ready: session.renew().then(() => session)};
  jobSessions.set(job.id, entry);
  try {
    return await entry.ready;
  } catch (e) {
    if (jobSessions.get(job.id) === entry) jobSessions.delete(job.id);
    throw e;
  }
}

/** Early renewal is best effort: the current token stays valid for a few more minutes, and the next call retries. */
async function renewIfDue(session: ModelSession, now = Date.now()) {
  if (session.renew && session.renewAt !== undefined && now >= session.renewAt) await session.renew().catch(() => undefined);
}

export type ChatResult =
  | {ok: true; message: any; servedBy?: string; provider?: string; attempts?: unknown; structuredVerdict?: boolean; usage?: any}
  | {ok: false; status: number; unavailable: boolean; error: string};

export type GatewayFetch = (url: string, init: {method: string; headers: Record<string, string>; body: string; signal: AbortSignal}) => Promise<Response>;
export type GatewayCallOptions = {timeoutMs?: number; signal?: AbortSignal; /** Test seam only: replaces the transport. */ fetch?: GatewayFetch};

/** The gateway is on the coordinator: reuse the worker's keep-alive pool (runtime.ts) instead of a handshake per call. */
export const gatewayFetch: GatewayFetch = (url, init) => undiciFetch(url, {...init, dispatcher: coordinatorAgent}) as unknown as Promise<Response>;

/** POST to the gateway with the session's current token; a renewable session is refreshed when due and once on a 401. */
async function gatewayPost(session: ModelSession, route: string, body: unknown, opts: GatewayCallOptions, defaultTimeoutMs: number) {
  const signal = AbortSignal.any([AbortSignal.timeout(opts.timeoutMs ?? defaultTimeoutMs), ...(opts.signal ? [opts.signal] : [])]);
  await renewIfDue(session);
  const send = () => (opts.fetch ?? gatewayFetch)(session.baseUrl + route, {
    method: 'POST', headers: {authorization: 'Bearer ' + session.token, 'content-type': 'application/json'}, body: JSON.stringify(body), signal,
  });
  let r = await send();
  if (r.status === 401 && session.renew && (await session.renew().then(() => true, () => false))) {
    await r.text().catch(() => undefined);
    r = await send();
  }
  return r;
}

/** One gateway call. Rate limits, quota and "no candidate" answers are `unavailable` (inconclusive), never a verdict. */
export async function chat(session: ModelSession, body: any, opts: GatewayCallOptions = {}): Promise<ChatResult> {
  try {
    const r = await gatewayPost(session, '/chat/completions', body, opts, 180_000);
    const json: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      const error = redactText(String(json?.error ?? json?.message ?? 'HTTP ' + r.status)).slice(0, 300);
      return {ok: false, status: r.status, unavailable: r.status === 429 || r.status === 503 || /quota|No free model candidate|rate.?limit/i.test(error), error};
    }
    return {ok: true, message: json.choices?.[0]?.message ?? {}, servedBy: json.testingagent?.servedBy, provider: json.testingagent?.provider, attempts: json.testingagent?.attempts,
      structuredVerdict: json.testingagent?.structuredVerdict, usage: json.usage};
  } catch (e: any) {
    if (opts.signal?.aborted) throw e;
    return {ok: false, status: 0, unavailable: true, error: redactText(String(e?.message ?? e)).slice(0, 200)};
  }
}

export type SystemOneQuestion =
  | {type: 'noul'; instructions?: string; criteria?: Record<string, string>}
  | {type: 'choice'; instructions?: string; criteria: Record<string, string>}
  | {type: 'score'; instructions?: string; criteria: string[]};

export type DecisionResult =
  | {ok: true; answers: Record<string, any>; servedBy?: string; usage?: any; latencyMs?: number}
  | {ok: false; status: number; unavailable: boolean; error: string};

/** One System One decision call (`/model/v1/systemone`, e.g. `explabs/clef`): 0 output tokens, calibrated probabilities. */
export async function decide(
  session: ModelSession,
  body: {model?: string; state: unknown; questions: Record<string, SystemOneQuestion>},
  opts: GatewayCallOptions = {},
): Promise<DecisionResult> {
  try {
    const r = await gatewayPost(session, '/systemone', body, opts, 60_000);
    const json: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      const error = redactText(String(json?.error ?? json?.message ?? 'HTTP ' + r.status)).slice(0, 300);
      return {ok: false, status: r.status, unavailable: r.status === 429 || r.status === 503 || /quota|rate.?limit/i.test(error), error};
    }
    return {ok: true, answers: json.answers ?? {}, servedBy: json.testingagent?.servedBy, usage: json.usage, latencyMs: json.testingagent?.latencyMs};
  } catch (e: any) {
    if (opts.signal?.aborted) throw e;
    return {ok: false, status: 0, unavailable: true, error: redactText(String(e?.message ?? e)).slice(0, 200)};
  }
}

/** The arguments of the first call to `name`, parsed; undefined when missing or not JSON. */
export function toolArgs(message: any, name: string): any {
  const call = (message?.tool_calls ?? []).find((t: any) => t?.function?.name === name);
  if (!call) return undefined;
  try {
    return JSON.parse(call.function.arguments || '{}');
  } catch {
    return undefined;
  }
}

/** Remove provider-private metadata (e.g. Gemini thought signatures) before anything is written to evidence. */
export function stripPrivate(message: any) {
  if (!message || typeof message !== 'object') return message;
  const {reasoning, reasoning_details, extra_content, ...rest} = message;
  return {...rest, ...(Array.isArray(rest.tool_calls) ? {tool_calls: rest.tool_calls.map(({extra_content: _x, ...c}: any) => c)} : {})};
}
