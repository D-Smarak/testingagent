import {api} from '../runtime.ts';
import {redactText} from './redact.ts';

/**
 * Job-scoped access to the coordinator's metered model gateway. The worker never holds a provider key: it gets a
 * one-hour token bound to this job, and every call is routed, priced and audited by the coordinator.
 */
export type ModelSession = {token: string; baseUrl: string};
export async function modelSession(job: any): Promise<ModelSession> {
  const t = await api(`/api/v1/jobs/${job.id}/model-token`, {}, job);
  return {token: t.token, baseUrl: t.baseUrl};
}

export type ChatResult =
  | {ok: true; message: any; servedBy?: string; provider?: string; attempts?: unknown; structuredVerdict?: boolean; usage?: any}
  | {ok: false; status: number; unavailable: boolean; error: string};

/** One gateway call. Rate limits, quota and "no candidate" answers are `unavailable` (inconclusive), never a verdict. */
export async function chat(session: ModelSession, body: any, opts: {timeoutMs?: number; signal?: AbortSignal} = {}): Promise<ChatResult> {
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 180_000), ...(opts.signal ? [opts.signal] : [])];
  try {
    const r = await fetch(session.baseUrl + '/chat/completions', {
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
