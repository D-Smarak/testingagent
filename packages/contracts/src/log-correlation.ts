/**
 * W11 cross-site log correlation (pure; no I/O).
 *
 * A device job runs where its device is (e.g. `mac-lab`), but an environment's container logs can only be read on its
 * `hostSite` (e.g. `contabo`). Such a job records `correlatedLogStatus: 'remote-host'`; the coordinator then queues one
 * `log-correlate` job, routed to the host site (`needsEnvironmentHost`), that reads the logs of the source job's time
 * window, redacts them, and labels each finding `frontend | backend | unknown` with the rules below. Its result is
 * merged back into the source job's result (`apps/coordinator/src/services/results.ts`).
 */
import {z} from 'zod';

/** Extra time around the source job's window: clocks differ between sites and a request can outlive its step. */
export const LOG_CORRELATION_MARGIN_MS = 60_000;
/** A window longer than this is clipped to its last part: a correlation never reads hours of a shared host's logs. */
export const LOG_CORRELATION_MAX_WINDOW_MS = 2 * 60 * 60_000;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const UUID = /^[a-f0-9-]{36}$/;

export const correlationFindingSchema = z.object({id: z.string().min(1).max(200), text: z.string().max(2000)});
export type CorrelationFinding = z.infer<typeof correlationFindingSchema>;

export const logCorrelationInputSchema = z.object({
  sourceJobId: z.string().regex(UUID),
  sinceIso: z.string().regex(ISO),
  untilIso: z.string().regex(ISO),
  /** Ids whose lines always count: the source job's id and, for an installed app, its build job's id. */
  runIds: z.array(z.string().regex(UUID)).min(1).max(4),
  /** Request paths the app called, when the run recorded them; lines naming one count as correlated. */
  paths: z.array(z.string().regex(/^\/[A-Za-z0-9_\-./{}:]{0,200}$/)).max(50).default([]),
  findings: z.array(correlationFindingSchema).max(100).default([]),
  automatic: z.boolean().optional(),
});
export type LogCorrelationInput = z.infer<typeof logCorrelationInputSchema>;

/** The capture window: the job's [start, end] widened by the margin, clipped to the maximum length. Undefined if invalid. */
export function correlationWindow(startIso: unknown, endIso: unknown, marginMs = LOG_CORRELATION_MARGIN_MS): {sinceIso: string; untilIso: string} | undefined {
  if (typeof startIso !== 'string' || typeof endIso !== 'string') return undefined;
  const start = Date.parse(startIso), end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  const until = end + marginMs;
  const since = Math.max(start - marginMs, until - LOG_CORRELATION_MAX_WINDOW_MS);
  return {sinceIso: new Date(since).toISOString(), untilIso: new Date(until).toISOString()};
}

/** Should a finished job's result queue a log-correlation follow-up? */
export function needsLogCorrelation(job: {engine?: string; environment_id?: string | null}, result: any): boolean {
  return job.engine !== 'log-correlate' && !!job.environment_id && result?.details?.correlatedLogStatus === 'remote-host' &&
    typeof result?.details?.correlatedLogHost === 'string';
}

/** The findings a source job's result carries: failed/blocked assertions, else a failed summary. */
export function correlationFindings(result: any): CorrelationFinding[] {
  const out: CorrelationFinding[] = [];
  for (const a of Array.isArray(result?.assertions) ? result.assertions : []) {
    if (a?.status !== 'failed' && a?.status !== 'blocked') continue;
    const id = String(a?.probe?.key ?? a?.probe?.id ?? a?.title ?? `assertion-${out.length}`).slice(0, 200);
    const text = [a?.title, a?.signature].filter(x => typeof x === 'string').join(' | ').slice(0, 2000);
    out.push({id, text});
    if (out.length >= 100) break;
  }
  if (!out.length && result?.status === 'failed' && typeof result?.summary === 'string') out.push({id: 'summary', text: result.summary.slice(0, 2000)});
  return out;
}

/** Request paths the run recorded (`details.requestPaths` / `details.network[].path`), deduplicated and validated. */
export function correlationPaths(result: any): string[] {
  const d = result?.details ?? {};
  const raw = [...(Array.isArray(d.requestPaths) ? d.requestPaths : []), ...(Array.isArray(d.network) ? d.network.map((n: any) => n?.path) : [])];
  const ok = raw.filter((p): p is string => typeof p === 'string' && /^\/[A-Za-z0-9_\-./{}:]{0,200}$/.test(p));
  return [...new Set(ok)].slice(0, 50);
}

// --- Deterministic classifier ---------------------------------------------------------------------------------------

export type FindingSide = 'frontend' | 'backend' | 'unknown';
export type FindingClassification = {findingId: string; side: FindingSide; reason: string; serverLines: number[]};

/** An HTTP status in a finding or a log line (`HTTP 500`, `status 502`, `status=404`, `" 500 "` after a request line). */
const HTTP_STATUS = /\b(?:HTTP\/?[\d.]*|status(?:\s*code)?|code)\s*[:=]?\s*([45]\d\d)\b|"\s*(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s[^"]*"\s+([45]\d\d)\b/i;
/** A server-side error trace. */
const SERVER_TRACE = /Traceback \(most recent call last\)|\b(?:ERROR|CRITICAL|FATAL)\b|Internal Server Error|\bException\b|\bpanic:/;
/** App-side failure markers: crashes, Flutter errors and UI assertions. */
const APP_CRASH = /FATAL EXCEPTION|\bANR\b|app (?:crash|died)|process (?:crashed|died)|SIGSEGV|\bcrash(?:ed)?\b/i;
const FLUTTER_ERROR = /FlutterError|Unhandled Exception|RenderFlex overflowed|A RenderFlex|Null check operator|setState\(\) called after dispose|══╡ EXCEPTION/;
const UI_FAILURE = /\b(?:not visible|not found on screen|overflow|widget|locator|screen|layout|accessibility|tap target|contrast)\b/i;

function statusOf(text: string): number | undefined {
  const m = HTTP_STATUS.exec(text);
  const s = m?.[1] ?? m?.[2];
  return s ? Number(s) : undefined;
}

function pathsIn(text: string): string[] {
  return [...text.matchAll(/(?:^|[\s"'(])(\/(?:api|v\d|graphql|auth|ws)[A-Za-z0-9_\-./]*)/g)].map(m => m[1].replace(/[.,;:)]+$/, ''));
}

/**
 * Label one finding. Rules, in order:
 *  1. an HTTP 4xx/5xx in the finding AND a server error line in the window (same path when the finding names one,
 *     else any server error, or a server line with the same status) → backend;
 *  2. an HTTP 4xx/5xx with no matching server error → unknown (logs unavailable, or nothing in the window);
 *  3. an app crash or Flutter error with no server error in the window → frontend;
 *  4. a crash/Flutter error while server errors exist → unknown (both sides failed);
 *  5. a UI failure (visibility, layout, locator) with no server error → frontend;
 *  6. otherwise → unknown.
 * `logsAvailable=false` (the capture failed) never yields `frontend` from the absence of server errors.
 */
export function classifyFinding(finding: CorrelationFinding, serverLines: readonly string[], logsAvailable = true): FindingClassification {
  const text = finding.text;
  const status = statusOf(text);
  const findingPaths = pathsIn(text);
  const errorIdx = serverLines.flatMap((l, i) => (SERVER_TRACE.test(l) || (statusOf(l) ?? 0) >= 500 ? [i] : []));
  const out = (side: FindingSide, reason: string, idx: number[] = []): FindingClassification =>
    ({findingId: finding.id, side, reason: reason.slice(0, 300), serverLines: idx.slice(0, 10)});

  if (status) {
    const samePath = findingPaths.length ? serverLines.flatMap((l, i) => (findingPaths.some(p => l.includes(p)) ? [i] : [])) : [];
    const pathErrors = samePath.filter(i => errorIdx.includes(i) || statusOf(serverLines[i]) === status);
    if (pathErrors.length) return out('backend', `HTTP ${status} in the app run and a server error for ${findingPaths[0]} in the same window`, pathErrors);
    const sameStatus = serverLines.flatMap((l, i) => (statusOf(l) === status ? [i] : []));
    if (!findingPaths.length && (errorIdx.length || sameStatus.length)) {
      const idx = [...new Set([...sameStatus, ...errorIdx])].sort((a, b) => a - b);
      return out('backend', `HTTP ${status} in the app run and a server ${errorIdx.length ? 'error trace' : `HTTP ${status} line`} in the same window`, idx);
    }
    if (findingPaths.length && errorIdx.length && status >= 500)
      return out('backend', `HTTP ${status} in the app run and a server error trace in the same window (path not named in the trace)`, errorIdx);
    return out('unknown', logsAvailable ? `HTTP ${status} in the app run but no matching server trace in the window` : `HTTP ${status} in the app run; the server logs could not be read`);
  }
  const crash = APP_CRASH.test(text) ? 'an app crash' : FLUTTER_ERROR.test(text) ? 'a Flutter error' : undefined;
  if (crash) {
    if (!logsAvailable) return out('unknown', `${crash}; the server logs could not be read, so a server cause is not excluded`);
    if (errorIdx.length) return out('unknown', `${crash}, but the server also logged errors in the window`, errorIdx);
    return out('frontend', `${crash} with no server error in the window`);
  }
  if (UI_FAILURE.test(text)) {
    if (!logsAvailable) return out('unknown', 'a UI failure; the server logs could not be read');
    if (errorIdx.length) return out('unknown', 'a UI failure, but the server logged errors in the window', errorIdx);
    return out('frontend', 'a UI failure with no HTTP error and no server error in the window');
  }
  return out('unknown', 'no HTTP status, crash or UI marker in the finding');
}

export function classifyFindings(findings: readonly CorrelationFinding[], serverLines: readonly string[], logsAvailable = true): FindingClassification[] {
  return findings.map(f => classifyFinding(f, serverLines, logsAvailable));
}

/** Server lines worth keeping from the window: a correlated id, a recorded path, or an error/4xx/5xx line. */
export function isCorrelatedServerLine(line: string, runIds: readonly string[], paths: readonly string[]): boolean {
  if (runIds.some(id => line.includes(id))) return true;
  if (paths.some(p => p.length > 1 && line.includes(p))) return true;
  return SERVER_TRACE.test(line) || (statusOf(line) ?? 0) >= 400;
}
