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

export const correlationFindingSchema = z.object({
  id: z.string().min(1).max(200),
  text: z.string().max(2000),
  /** Y4.1: when the run saw the finding (UTC ISO). With it, only server lines near that time are joined. */
  at: iso.optional(),
  /** Y4.1: request paths the finding itself names (an API probe's location); joined by endpoint. */
  paths: z.array(requestPath).max(10).optional(),
});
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

/** Optional join keys of a finding: a valid UTC time and valid request paths only (an invalid value is dropped, not fatal). */
function joinKeys(at: unknown, paths: unknown[]): {at?: string; paths?: string[]} {
  const ok = paths.filter((p): p is string => requestPath.safeParse(p).success).slice(0, 10);
  return {...(typeof at === 'string' && iso.safeParse(at).success ? {at} : {}), ...(ok.length ? {paths: ok} : {})};
}

/** Keep pointers to reported findings, with the summary as a fallback for a legacy failure. */
export function correlationFindings(result: any): CorrelationFinding[] {
  const out: CorrelationFinding[] = [];
  for (const [index, a] of (Array.isArray(result?.assertions) ? result.assertions : []).entries()) {
    if (a?.status !== 'failed' && a?.status !== 'blocked') continue;
    const text = [a?.title, a?.signature, a?.probe?.defectClass].filter(x => typeof x === 'string').join(' | ').slice(0, 2000);
    const apiPath = a?.probe?.surface === 'api' && typeof a?.probe?.location === 'string' ? a.probe.location.replace(/^[A-Z]+\s+/, '').split('?')[0] : undefined;
    out.push({id: `assertions[${index}]`, text, ...joinKeys(a?.observedAt, apiPath ? [apiPath] : [])});
  }
  const reported = result?.details?.findings;
  for (const [index, finding] of (Array.isArray(reported) ? reported : []).entries()) {
    const text = [finding?.message, finding?.title].filter(x => typeof x === 'string').join(' | ').slice(0, 2000);
    if (text && out.length < 5000) out.push({id: `details.findings[${index}]`, text, ...joinKeys(finding?.observedAt ?? finding?.at, typeof finding?.path === 'string' ? [finding.path] : [])});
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
/** How a finding was joined to server lines: by time and endpoint/run id, by time only, by endpoint only, or not at all. */
export type FindingJoin = 'time+path' | 'time+run' | 'time' | 'path' | 'window' | 'none';
/**
 * findingId points to the source result. serverLines are zero-based indices in correlated-logs.txt. `serverExcerpt` is
 * one short, redacted server line (no IPs, query strings, ids, tokens, emails or phone numbers) for the dashboard.
 */
export type FindingClassification = {findingId: string; side: FindingSide; reason: string; serverLines: number[];
  serverExcerpt?: string; serverStatus?: number; joinedBy?: FindingJoin};

/** Y4.1: a server line joins a finding when it falls in [finding − before, finding + after] (the call precedes the symptom). */
export const FINDING_JOIN_BEFORE_MS = 10_000;
export const FINDING_JOIN_AFTER_MS = 5_000;

const HTTP_STATUS = /\b(?:HTTP(?:\/\d+(?:\.\d+)?)?|status(?:[_ ]?code)?)["']?\s*[:=]?\s*["']?([45]\d\d)\b|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*?(?:\s+HTTP\/\d+(?:\.\d+)?)?["']?\s+([45]\d\d)\b/i;
/** Any status (2xx–5xx) of a request line, for the "server answered 2xx" side of the join. */
const ANY_STATUS = /\b(?:HTTP(?:\/\d+(?:\.\d+)?)?|status(?:[_ ]?code)?)["']?\s*[:=]?\s*["']?([1-5]\d\d)\b|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*?(?:\s+HTTP\/\d+(?:\.\d+)?)?["']?\s+([1-5]\d\d)\b/i;
const SERVER_TRACE = /Traceback \(most recent call last\)|\b(?:ERROR|CRITICAL|FATAL)\b|Internal Server Error|\b\w*Exception\b|\bpanic:/;
const APP_CRASH = /FATAL EXCEPTION|\bANR\b|app (?:crash|died)|process (?:crashed|died)|SIGSEGV|\bcrash(?:ed)?\b/i;
const FLUTTER_ERROR = /FlutterError|Flutter runtime emitted|Flutter logged \d+|Unhandled Exception|RenderFlex overflowed|RenderBox was not laid out|Null check operator|setState\(\) called after dispose|══╡ EXCEPTION|\b(?:uncaught-exception|framework-exception|disposed-state|layout-error)\b/i;
const UI_FAILURE = /\b(?:not visible|not found on screen|overflow|accessibility|tap target|contrast)\b/i;

function statusOf(text: string): number {
  const match = HTTP_STATUS.exec(text);
  return Number(match?.[1] ?? match?.[2] ?? 0);
}

function anyStatusOf(text: string): number {
  const match = ANY_STATUS.exec(text);
  return Number(match?.[1] ?? match?.[2] ?? 0);
}

function pathsIn(text: string): string[] {
  return [...text.matchAll(/(?:\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+|\bpath["']?\s*[:=]\s*["']?)(\/[\w./{}-]*)|(?:^|[\s"'(])(\/(?:api|v\d+|graphql|auth|ws)(?:\/[\w./{}-]*)?)(?=$|[^\w/-])/gi)]
    .map(m => (m[1] ?? m[2]).replace(/[./]+$/, '') || '/');
}

/** `/api/users/123/` and `/api/users/{id}` name the same endpoint: numeric and uuid segments become `{}`. */
function endpointShape(path: string): string {
  return path.toLowerCase().split('/').map(seg => /^\d+$|^[0-9a-f]{8}-[0-9a-f-]{27}$|^\{[^}]*\}$/.test(seg) ? '{}' : seg).join('/').replace(/\/+$/, '') || '/';
}

const MONTHS: Record<string, string> = {Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12'};
/**
 * Epoch ms of a server line: the first RFC 3339 / ISO time (as `docker logs --timestamps` writes it; no zone = UTC) or an
 * nginx `[06/Dec/2026:09:05:01 +0000]` time. Undefined when the line has none.
 */
export function serverLineTime(line: string): number | undefined {
  const isoMatch = /(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/.exec(line);
  if (isoMatch) {
    const zone = !isoMatch[4] || isoMatch[4] === 'Z' ? 'Z' : isoMatch[4].length === 5 ? `${isoMatch[4].slice(0, 3)}:${isoMatch[4].slice(3)}` : isoMatch[4];
    const t = Date.parse(`${isoMatch[1]}T${isoMatch[2]}${(isoMatch[3] ?? '').slice(0, 4)}${zone}`);
    if (Number.isFinite(t)) return t;
  }
  const clf = /\[(\d{2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})\]/.exec(line);
  if (clf && MONTHS[clf[2]]) {
    const t = Date.parse(`${clf[3]}-${MONTHS[clf[2]]}-${clf[1]}T${clf[4]}${clf[5]}:${clf[6]}`);
    if (Number.isFinite(t)) return t;
  }
  return undefined;
}

/**
 * One server line made safe to show next to a finding: the container name and the request/exception kept; the leading
 * log time, IP addresses, query strings, ids in paths, uuids, tokens, emails and phone-like numbers removed. ≤ 240 chars.
 */
export function serverExcerpt(line: string): string {
  return line
    .replace(/^(\[[\w.-]+\]\s+)?(?:\[build-run\]\s+)?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s*/, '$1')
    .replace(/\[\d{2}\/[A-Z][a-z]{2}\/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4}\]\s*/g, '')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[jwt]')
    .replace(/((?:Bearer|Token|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]')
    .replace(/\b((?:access|refresh|api)?_?(?:token|key|secret|password|session|cookie)["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi, '$1[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[ip]')
    .replace(/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b|\b[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?\b/gi, '[ip]')
    .replace(/\?[^\s"']*/g, '?[query]')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '{uuid}')
    .replace(/\/\d+(?=[/\s"'?]|$)/g, '/{id}')
    .replace(/\+\d[\d -]{7,}\d|\b\d{9,}\b/g, '[number]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

type Signal = {index: number; status: number; anyStatus: number; trace: boolean; paths: string[]; at?: number; run: boolean};

function serverLinesInfo(lines: readonly string[], runIds: readonly string[]): Signal[] {
  const ids = runIds.map(id => id.toLowerCase());
  return lines.map((line, index) => ({index, status: statusOf(line), anyStatus: anyStatusOf(line), trace: SERVER_TRACE.test(line),
    paths: pathsIn(line).map(endpointShape), at: serverLineTime(line), run: ids.some(id => line.toLowerCase().includes(id))}));
}
const isError = (s: Signal) => s.trace || s.status >= 400;
/** Most telling first: a 5xx, then an exception, then a 4xx; nearer the finding first. */
function bySeverity(at?: number) {
  const rank = (s: Signal) => s.status >= 500 ? 0 : s.trace ? 1 : s.status >= 400 ? 2 : 3;
  return (a: Signal, b: Signal) => rank(a) - rank(b) || (at === undefined ? 0 : Math.abs((a.at ?? at) - at) - Math.abs((b.at ?? at) - at)) || a.index - b.index;
}

type Ctx = {lines: readonly string[]; info: Signal[]; logsAvailable: boolean};

/** Classify from app evidence and the saved server lines. Incomplete logs cannot establish a frontend cause. */
function classify(finding: CorrelationFinding, ctx: Ctx): FindingClassification {
  const {id, text} = finding;
  const status = statusOf(text);
  const findingPaths = [...new Set([...(finding.paths ?? []), ...pathsIn(text)].map(endpointShape))];
  const symptom = APP_CRASH.test(text) ? 'App crash' : FLUTTER_ERROR.test(text) ? 'Flutter error' : UI_FAILURE.test(text) ? 'UI failure' : undefined;
  const at = finding.at ? Date.parse(finding.at) : undefined;
  const result = (side: FindingSide, reason: string, joinedBy: FindingJoin, evidence: Signal[] = []): FindingClassification => {
    const top = evidence[0];
    return {findingId: id, side, reason, serverLines: evidence.slice(0, 10).map(line => line.index), joinedBy,
      ...(top ? {serverExcerpt: serverExcerpt(ctx.lines[top.index] ?? ''), ...(top.anyStatus ? {serverStatus: top.anyStatus} : {})} : {})};
  };
  const pathMatch = (s: Signal) => findingPaths.length > 0 && s.paths.some(p => findingPaths.includes(p));
  const secs = (s: Signal) => at === undefined || s.at === undefined ? '' : ` ${Math.round(Math.abs(s.at - at) / 1000)} s ${s.at <= at ? 'before' : 'after'} the finding`;
  const describe = (s: Signal) => `${s.status ? `HTTP ${s.status}` : 'a server exception'}${s.paths[0] ? ` on ${s.paths[0]}` : ''}${secs(s)}`;

  // Y4.1: a timed finding is joined only to the server lines near its own time (and its endpoint or run id).
  if (at !== undefined && ctx.info.some(s => s.at !== undefined)) {
    const near = ctx.info.filter(s => s.at !== undefined && s.at >= at - FINDING_JOIN_BEFORE_MS && s.at <= at + FINDING_JOIN_AFTER_MS);
    // The app's own calls: lines with its run id, the finding's endpoint, or an endpoint the app called right then.
    const calledPaths = new Set(near.filter(s => s.run).flatMap(s => s.paths));
    const ours = near.filter(s => s.run || pathMatch(s) || s.paths.some(p => calledPaths.has(p)));
    const oursErrors = ours.filter(isError).sort(bySeverity(at));
    if (oursErrors.length) {
      const top = oursErrors[0];
      return result('backend', `Server answered ${describe(top)}`, oursErrors.some(pathMatch) ? 'time+path' : 'time+run', oursErrors);
    }
    // An exception with no request on it (a worker or consumer) right at the finding's time: shown, but not proof.
    const loose = near.filter(s => (s.trace || s.status >= 500) && !s.paths.length && !s.run).sort(bySeverity(at));
    if (loose.length) return result('unknown', `Server error near the finding, not tied to its request: ${describe(loose[0])}`, 'time', loose);
    const answered = ours.filter(s => s.anyStatus >= 200 && s.anyStatus < 400);
    if (answered.length) return result('frontend', `Server answered ${answered[0].anyStatus} for the app's calls around the finding`, answered.some(pathMatch) ? 'time+path' : 'time+run', answered);
    if (!symptom && !status) return result('unknown', 'Finding contains no recognized HTTP, Flutter, crash or UI signal', 'none');
    if (status) return result('unknown', ctx.logsAvailable ? `HTTP ${status} in the app with no server line for it near the finding` : `HTTP ${status} in the app with incomplete server logs`, 'none');
    if (!ctx.logsAvailable) return result('unknown', `${symptom} with incomplete server logs`, 'none');
    return result('frontend', `${symptom} with no server error within ${FINDING_JOIN_BEFORE_MS / 1000} s before or ${FINDING_JOIN_AFTER_MS / 1000} s after it`, 'time');
  }

  const signals = ctx.info.filter(isError);
  if (status) {
    const errors = signals.filter(line => line.trace || (status >= 500 && line.status === status));
    const matching = errors.filter(line => findingPaths.length
      ? line.paths.some(path => findingPaths.includes(path))
      : line.status === status || line.trace).sort(bySeverity());
    if (matching.length) return result('backend', `HTTP ${status} in the app and corroborating server evidence in the window`, findingPaths.length ? 'path' : 'window', matching);
    const traces = errors.filter(line => !line.paths.length && line.trace);
    if (status >= 500 && traces.length) return result('backend', `HTTP ${status} in the app and an unattributed server error in the window`, 'window', traces);
    return result('unknown', ctx.logsAvailable ? `HTTP ${status} in the app with no matching server error in the window` : `HTTP ${status} in the app with incomplete server logs`, 'none');
  }

  if (!symptom) return result('unknown', 'Finding contains no recognized HTTP, Flutter, crash or UI signal', 'none');
  const onPath = signals.filter(pathMatch).sort(bySeverity());
  if (onPath.length) return result('backend', `${symptom} and ${describe(onPath[0])} on the finding's endpoint in the window`, 'path', onPath);
  // Untimed and no endpoint: server errors elsewhere in the window cannot be tied to this finding, so none are linked.
  if (signals.length) return result('unknown', `${symptom} alongside ${signals.length} server error line(s) in the window; the finding has no time or endpoint to join`, 'none');
  if (!ctx.logsAvailable) return result('unknown', `${symptom} with incomplete server logs`, 'none');
  return result('frontend', `${symptom} with no server error in the window`, 'window');
}

export function classifyFinding(finding: CorrelationFinding, serverLines: readonly string[], logsAvailable = true, runIds: readonly string[] = []): FindingClassification {
  return classify(finding, {lines: serverLines, info: serverLinesInfo(serverLines, runIds), logsAvailable});
}

export function classifyFindings(findings: readonly CorrelationFinding[], serverLines: readonly string[], logsAvailable = true, runIds: readonly string[] = []): FindingClassification[] {
  const ctx = {lines: serverLines, info: serverLinesInfo(serverLines, runIds), logsAvailable};
  return findings.map(finding => classify(finding, ctx));
}

/** Server lines worth keeping from the window: a correlated id, a recorded path, or an error/4xx/5xx line. */
export function isCorrelatedServerLine(line: string, runIds: readonly string[], paths: readonly string[]): boolean {
  return runIds.some(id => line.toLowerCase().includes(id)) || SERVER_TRACE.test(line) || statusOf(line) >= 400 ||
    (paths.length > 0 && pathsIn(line).some(path => paths.includes(path)));
}
