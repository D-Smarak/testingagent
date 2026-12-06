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
import {ENGINE_POLICY} from './engines.ts';

/** Extra time around the source job's window: clocks differ between sites and a request can outlive its step. */
export const LOG_CORRELATION_MARGIN_MS = 60_000;
/** A window longer than this is clipped to its last part: a correlation never reads hours of a shared host's logs. */
export const LOG_CORRELATION_MAX_WINDOW_MS = 2 * 60 * 60_000;

const iso = z.iso.datetime();
const requestPath = z.string().regex(/^\/[A-Za-z0-9_\-./{}:]{0,200}$/);
export const CORRELATED_LOG_NAME = 'correlated-logs.txt';

export const correlationFindingSchema = z.object({id: z.string().min(1).max(200), text: z.string().max(2000)});
export type CorrelationFinding = z.infer<typeof correlationFindingSchema>;

export const logCorrelationInputSchema = z.object({
  sourceJobId: z.uuid(),
  sinceIso: iso,
  untilIso: iso,
  /** Ids whose lines always count: the source job's id and, for an installed app, its build job's id. */
  runIds: z.array(z.uuid()).min(1).max(4),
  /** Request paths the app called, when the run recorded them; lines naming one count as correlated. */
  paths: z.array(requestPath).max(50).default([]),
  findings: z.array(correlationFindingSchema).max(5000).default([]),
}).refine(({sinceIso, untilIso}) => {
  const length = Date.parse(untilIso) - Date.parse(sinceIso);
  return length > 0 && length <= LOG_CORRELATION_MAX_WINDOW_MS;
}, {message: 'Expected a positive log window of at most two hours'});
export type LogCorrelationInput = z.infer<typeof logCorrelationInputSchema>;

/** The capture window: the job's [start, end] widened by the margin, clipped to the maximum length. Undefined if invalid. */
export function correlationWindow(startIso: unknown, endIso: unknown): {sinceIso: string; untilIso: string} | undefined {
  if (typeof startIso !== 'string' || typeof endIso !== 'string' || !iso.safeParse(startIso).success || !iso.safeParse(endIso).success) return undefined;
  const start = Date.parse(startIso), end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  const until = end + LOG_CORRELATION_MARGIN_MS;
  const since = Math.max(start - LOG_CORRELATION_MARGIN_MS, until - LOG_CORRELATION_MAX_WINDOW_MS);
  return {sinceIso: new Date(since).toISOString(), untilIso: new Date(until).toISOString()};
}

/** Should a finished job's result queue a log-correlation follow-up? */
export function needsLogCorrelation(job: {engine: string; environment_id?: string | null; device_id?: string | null}, result: any): boolean {
  return (ENGINE_POLICY as Record<string, string>)[job.engine] === 'device' && !!job.device_id && !!job.environment_id &&
    result?.details?.correlatedLogStatus === 'remote-host' &&
    typeof result?.details?.correlatedLogHost === 'string';
}

/** Keep pointers to reported findings, with the summary as a fallback for a legacy failure. */
export function correlationFindings(result: any): CorrelationFinding[] {
  const out: CorrelationFinding[] = [];
  for (const [index, a] of (Array.isArray(result?.assertions) ? result.assertions : []).entries()) {
    if (a?.status !== 'failed' && a?.status !== 'blocked') continue;
    const text = [a?.title, a?.signature, a?.probe?.defectClass].filter(x => typeof x === 'string').join(' | ').slice(0, 2000);
    out.push({id: `assertions[${index}]`, text});
  }
  const reported = result?.details?.findings;
  for (const [index, finding] of (Array.isArray(reported) ? reported : []).entries()) {
    const text = [finding?.message, finding?.title].filter(x => typeof x === 'string').join(' | ').slice(0, 2000);
    if (text && out.length < 5000) out.push({id: `details.findings[${index}]`, text});
  }
  if (!out.length && result?.status === 'failed' && typeof result?.summary === 'string') out.push({id: 'summary', text: result.summary.slice(0, 2000)});
  return out;
}

/** Request paths the run recorded (`details.requestPaths` / `details.network[].path`), deduplicated and validated. */
export function correlationPaths(result: any): string[] {
  const d = result?.details ?? {};
  const raw = [...(Array.isArray(d.requestPaths) ? d.requestPaths : []), ...(Array.isArray(d.network) ? d.network.map((n: any) => n?.path) : [])];
  const ok = raw.filter((p): p is string => requestPath.safeParse(p).success);
  return [...new Set(ok)].slice(0, 50);
}

export type FindingSide = 'frontend' | 'backend' | 'unknown';
/** findingId points to the source result. serverLines are zero-based indices in correlated-logs.txt. */
export type FindingClassification = {findingId: string; side: FindingSide; reason: string; serverLines: number[]};

const HTTP_STATUS = /\b(?:HTTP(?:\/\d+(?:\.\d+)?)?|status(?:[_ ]?code)?)["']?\s*[:=]?\s*["']?([45]\d\d)\b|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*?(?:\s+HTTP\/\d+(?:\.\d+)?)?["']?\s+([45]\d\d)\b/i;
const SERVER_TRACE = /Traceback \(most recent call last\)|\b(?:ERROR|CRITICAL|FATAL)\b|Internal Server Error|\b\w*Exception\b|\bpanic:/;
const APP_CRASH = /FATAL EXCEPTION|\bANR\b|app (?:crash|died)|process (?:crashed|died)|SIGSEGV|\bcrash(?:ed)?\b/i;
const FLUTTER_ERROR = /FlutterError|Flutter runtime emitted|Flutter logged \d+|Unhandled Exception|RenderFlex overflowed|RenderBox was not laid out|Null check operator|setState\(\) called after dispose|══╡ EXCEPTION|\b(?:uncaught-exception|framework-exception|disposed-state|layout-error)\b/i;
const UI_FAILURE = /\b(?:not visible|not found on screen|overflow|accessibility|tap target|contrast)\b/i;

function statusOf(text: string): number {
  const match = HTTP_STATUS.exec(text);
  return Number(match?.[1] ?? match?.[2] ?? 0);
}

function pathsIn(text: string): string[] {
  return [...text.matchAll(/(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+|\bpath["']?\s*[:=]\s*["']?)(\/[\w./{}-]*)|(?:^|[\s"'(])(\/(?:api|v\d+|graphql|auth|ws)(?:\/[\w./{}-]*)?)(?=$|[^\w/-])/gi)]
    .map(m => (m[1] ?? m[2]).replace(/[./]+$/, '') || '/');
}

function serverSignals(lines: readonly string[]) {
  return lines.map((line, index) => ({index, status: statusOf(line), trace: SERVER_TRACE.test(line), paths: pathsIn(line)}))
    .filter(line => line.trace || line.status >= 400);
}

/** Classify from app evidence and the saved server lines. Incomplete logs cannot establish a frontend cause. */
function classify(finding: CorrelationFinding, signals: ReturnType<typeof serverSignals>, logsAvailable: boolean): FindingClassification {
  const {id, text} = finding;
  const status = statusOf(text);
  const findingPaths = pathsIn(text);
  const result = (side: FindingSide, reason: string, evidence: typeof signals = []): FindingClassification =>
    ({findingId: id, side, reason, serverLines: evidence.slice(0, 10).map(line => line.index)});

  if (status) {
    const errors = signals.filter(line => line.trace || (status >= 500 && line.status === status));
    const matching = errors.filter(line => findingPaths.length
      ? line.paths.some(path => findingPaths.includes(path))
      : line.status === status || line.trace);
    if (matching.length) return result('backend', `HTTP ${status} in the app and corroborating server evidence in the window`, matching);
    const traces = errors.filter(line => !line.paths.length && line.trace);
    if (status >= 500 && traces.length) return result('backend', `HTTP ${status} in the app and an unattributed server error in the window`, traces);
    return result('unknown', logsAvailable ? `HTTP ${status} in the app with no matching server error in the window` : `HTTP ${status} in the app with incomplete server logs`);
  }

  const symptom = APP_CRASH.test(text) ? 'App crash' : FLUTTER_ERROR.test(text) ? 'Flutter error' : UI_FAILURE.test(text) ? 'UI failure' : undefined;
  if (!symptom) return result('unknown', 'Finding contains no recognized HTTP, Flutter, crash or UI signal');
  if (signals.length) return result('unknown', `${symptom} alongside server errors in the window`, signals);
  if (!logsAvailable) return result('unknown', `${symptom} with incomplete server logs`);
  return result('frontend', `${symptom} with no server error in the window`);
}

export function classifyFinding(finding: CorrelationFinding, serverLines: readonly string[], logsAvailable = true): FindingClassification {
  return classify(finding, serverSignals(serverLines), logsAvailable);
}

export function classifyFindings(findings: readonly CorrelationFinding[], serverLines: readonly string[], logsAvailable = true): FindingClassification[] {
  const signals = serverSignals(serverLines);
  return findings.map(finding => classify(finding, signals, logsAvailable));
}

/** Server lines worth keeping from the window: a correlated id, a recorded path, or an error/4xx/5xx line. */
export function isCorrelatedServerLine(line: string, runIds: readonly string[], paths: readonly string[]): boolean {
  return runIds.some(id => line.toLowerCase().includes(id)) || SERVER_TRACE.test(line) || statusOf(line) >= 400 ||
    (paths.length > 0 && pathsIn(line).some(path => paths.includes(path)));
}
