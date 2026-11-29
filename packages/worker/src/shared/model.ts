import {fetch as undiciFetch} from 'undici';
import {api, coordinatorAgent, credentials} from '../runtime.ts';
import {redactText} from './redact.ts';

/**
 * Job-scoped access to the coordinator's metered model gateway. The worker never holds a provider key: it gets a
 * one-hour token bound to this job, and every call is routed, priced and audited by the coordinator.
 */
export type ModelSession = {token: string; baseUrl: string};
export async function modelSession(job: any, deps: {api?: typeof api; server?: () => string | undefined} = {}): Promise<ModelSession> {
  const t = await (deps.api ?? api)(`/api/v1/jobs/${job.id}/model-token`, {}, job);
  // The gateway is on the coordinator this worker is paired with, the same origin every other model call site uses
  // (repair, Pi, web, Artemis). The response's `baseUrl` is built from the coordinator's PUBLIC_URL, which a second
  // machine may not reach; it is still accepted, but only as a fallback when the worker has no paired server.
  const server = (deps.server ?? (() => credentials().server))();
  return {token: t.token, baseUrl: server ? server + '/model/v1' : t.baseUrl};
}

export type ChatResult =
  | {ok: true; message: any; servedBy?: string; provider?: string; attempts?: unknown; structuredVerdict?: boolean; usage?: any}
  | {ok: false; status: number; unavailable: boolean; error: string};

export type GatewayFetch = (url: string, init: {method: string; headers: Record<string, string>; body: string; signal: AbortSignal}) => Promise<Response>;
export type GatewayCallOptions = {timeoutMs?: number; signal?: AbortSignal; /** Test seam only: replaces the transport. */ fetch?: GatewayFetch};

/** The gateway is on the coordinator: reuse the worker's keep-alive pool (runtime.ts) instead of a handshake per call. */
export const gatewayFetch: GatewayFetch = (url, init) => undiciFetch(url, {...init, dispatcher: coordinatorAgent}) as unknown as Promise<Response>;

/** One gateway call. Rate limits, quota and "no candidate" answers are `unavailable` (inconclusive), never a verdict. */
export async function chat(session: ModelSession, body: any, opts: GatewayCallOptions = {}): Promise<ChatResult> {
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 180_000), ...(opts.signal ? [opts.signal] : [])];
  try {
    const r = await (opts.fetch ?? gatewayFetch)(session.baseUrl + '/chat/completions', {
      method: 'POST', headers: {authorization: 'Bearer ' + session.token, 'content-type': 'application/json'}, body: JSON.stringify(body), signal: AbortSignal.any(signals),
    });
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
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 60_000), ...(opts.signal ? [opts.signal] : [])];
  try {
    const r = await (opts.fetch ?? gatewayFetch)(session.baseUrl + '/systemone', {
      method: 'POST',
      headers: {authorization: 'Bearer ' + session.token, 'content-type': 'application/json'},
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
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
