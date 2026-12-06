import crypto from 'node:crypto';
import {
  ownerDecisionCardSchema,
  type Assertion,
  type MobileOracleSpec,
  type OwnerDecisionCard,
} from '../../../../contracts/src/index.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {TargetClient} from '../../shared/http-client.ts';
import {Mailpit} from '../../shared/mailpit.ts';
import {redactText} from '../../shared/redact.ts';
import {logReadStatus, readContainerLogs, type LogReadFailure, type LogReadStatus, type LogRunner} from '../../shared/logs.ts';
import {signIn} from '../api/auth.ts';
import {liveOperations} from '../api/common.ts';
import {normalizeRoute, routePatternMatches, type ExploreStepRecord} from './explore-graph.ts';
import {endpointShape} from './finding-text.ts';
import type {BridgeUiHealth} from '../../android/flutter-bridge.ts';

export type CorrelatedRequest = {
  container: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  timestampMs?: number;
  matchedOp?: string;
};

export type ApiOpTemplate = {method: string; path: string};

export type PollingStormFinding = {method: 'GET'; path: string; matchedOp: string; count: number; avgDurationMs: number; peakIn60s?: number; firstTimestampMs?: number};
export type SlowEndpointFinding = {method: string; path: string; matchedOp: string; status: number; maxDurationMs: number; avgDurationMs: number; count: number; firstTimestampMs?: number};
export type DuplicateBurstFinding = {method: string; path: string; matchedOp: string; burstCount: number; windowMs: number; totalCount: number; kind: 'same-mutation' | 'tracking-burst'; firstTimestampMs?: number};

export type CorrelatedTrafficReport = {
  runId: string;
  totalKnownApiOps: number;
  observedRequests: number;
  uniqueApiOps: string[];
  serverErrors: CorrelatedRequest[];
  retryStorms: {method: string; path: string; status: number; count: number}[];
  pollingStorms: PollingStormFinding[];
  slowEndpoints: SlowEndpointFinding[];
  duplicateBursts: DuplicateBurstFinding[];
  clientErrors: CorrelatedRequest[];
  requestTimestampsMs: number[];
  sampleLines: string[];
  /**
   * Whether the backend logs were actually read. `unavailable` means at least one declared container could not be
   * read (reason: exit code or error class only): an empty finding list is then NOT an all-clear.
   */
  backendLogs: {status: LogReadStatus; engine?: 'podman' | 'docker'; failures?: LogReadFailure[]};
};

export type AttributedFlutterException = {
  defectClass: 'overflow' | 'layout-error' | 'disposed-state' | 'uncaught-exception' | 'framework-exception';
  route: string;
  rootCause: string;
  signature: string;
  count: number;
  firstTimestamp: number;
};

export type OracleFinding = {
  oracleId: string;
  defectClass: string;
  severity: 'P0' | 'P1' | 'P2' | 'P3';
  location: string;
  signature: string;
  title: string;
  detail: Record<string, unknown>;
};

export type OracleOutcome = {
  id: string;
  kind: MobileOracleSpec['kind'];
  status: 'passed' | 'failed' | 'skipped' | 'decision-needed' | 'blocked';
  summary: string;
  detail?: Record<string, unknown>;
};

const ACCESS_RE = /testingagent request method=([A-Z]+)\s+path=(\S+)\s+status=(\d{3})\s+duration_ms=(\d+)/;
const LOG_TS_RE = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)/;

function parseLogTimestampMs(line: string): number | undefined {
  const m = LOG_TS_RE.exec(line);
  if (!m) return undefined;
  const iso = m[1].replace(' ', 'T').replace(',', '.');
  const parsed = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : iso + 'Z');
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse correlated access lines (`testingagent request ... testingagent_run=<uuid>`) for one exact run id. */
export function parseCorrelatedAccessLines(logText: string, runId: string, container: string): {requests: CorrelatedRequest[]; matchedLines: string[]} {
  const requests: CorrelatedRequest[] = [];
  const matchedLines: string[] = [];
  if (!/^[a-f0-9-]{36}$/i.test(runId)) return {requests, matchedLines};
  const tag = `testingagent_run=${runId.toLowerCase()}`;
  for (const rawLine of logText.split('\n')) {
    if (!rawLine.toLowerCase().includes(tag)) continue;
    const clean = redactText(rawLine).slice(0, 1200);
    matchedLines.push(`[${container}] ${clean}`);
    const m = ACCESS_RE.exec(rawLine);
    if (!m) continue;
    const rawTarget = m[2];
    const [pathOnly, rawQuery] = rawTarget.split('?', 2);
    const keyPath = rawQuery ? `${pathOnly}?${redactText(rawQuery)}` : pathOnly;
    requests.push({
      container,
      method: m[1].toUpperCase(),
      path: pathOnly,
      ...(rawQuery ? {queryPath: keyPath} : {}),
      status: Number(m[3]),
      durationMs: Number(m[4]),
      timestampMs: parseLogTimestampMs(rawLine),
    } as CorrelatedRequest & {queryPath?: string});
  }
  return {requests, matchedLines};
}

/** Match a concrete runtime HTTP path (e.g. `/api/v1/items/42/`) to a live OpenAPI template (`GET /api/v1/items/{id}/`). */
export function matchConcretePathToOp(method: string, concretePath: string, ops: ApiOpTemplate[]): string | undefined {
  const clean = concretePath.split('?', 1)[0].replace(/\/+/g, '/').replace(/\/$/, '') || '/';
  const segs = clean.split('/');
  const upper = method.toUpperCase();
  // Exact static match first, then parameterized template match with fewest wildcard segments.
  let best: {op: string; wildcards: number} | undefined;
  for (const op of ops) {
    if (op.method.toUpperCase() !== upper) continue;
    const tpl = op.path.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    if (tpl === clean) return `${upper} ${op.path}`;
    const tSegs = tpl.split('/');
    if (tSegs.length !== segs.length) continue;
    let wildcards = 0;
    let ok = true;
    for (let i = 0; i < segs.length; i++) {
      if (tSegs[i] === segs[i]) continue;
      if (/^\{[^}]+\}$/.test(tSegs[i]) && segs[i].length > 0) { wildcards++; continue; }
      ok = false;
      break;
    }
    if (ok && (!best || wildcards < best.wildcards)) best = {op: `${upper} ${op.path}`, wildcards};
  }
  return best?.op;
}

/** Fallback canonicalization when an observed endpoint isn't matched in live OpenAPI schemas. */
export function fallbackOpKey(method: string, concretePath: string): string {
  const normalized = concretePath
    .split('?', 1)[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '{uuid}')
    .replace(/\/\d+(?=\/|$)/g, '/{id}');
  // D-42: handles, tokens and user-named segments are masked too (`/users/ram_99/` → `/users/{param}/`).
  return `${method.toUpperCase()} ${endpointShape(normalized).replace(/\/:(id|param|token)(?=\/|$)/g, '/{$1}')}`;
}

/** Fetch live OpenAPI operation templates (primary + serviceSchemas) read-only for API coverage matching. */
export async function loadLiveApiCatalog(job: any, apiTargetId?: string, signal?: AbortSignal): Promise<{ops: ApiOpTemplate[]; apiTarget?: any}> {
  const targets = (job.project?.targets ?? []).filter((t: any) => t.kind === 'api' && t.environment === job.environment?.name);
  const apiTarget = apiTargetId ? targets.find((t: any) => t.id === apiTargetId) : targets[0];
  if (!apiTarget || !job.environment?.config?.origin) return {ops: [], apiTarget};
  const client = new TargetClient(job.environment.config.origin, job, {signal});
  const ops: ApiOpTemplate[] = [];
  const seen = new Set<string>();
  const add = (list: {method: string; path: string}[], prefix = '') => {
    for (const o of list) {
      const fullPath = prefix + o.path;
      const key = `${o.method.toUpperCase()} ${fullPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ops.push({method: o.method.toUpperCase(), path: fullPath});
    }
  };
  try {
    const primary = await liveOperations(client, apiTarget.schemaPath);
    add(primary.ops);
  } catch {}
  for (const svc of apiTarget.serviceSchemas ?? []) {
    try {
      const s = await liveOperations(client, svc.schemaPath);
      add(s.ops, svc.prefix);
    } catch {}
  }
  return {ops, apiTarget};
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const TRACKING_PATH_RE = /\/(?:view|views|track|tracking|event|events|impression|impressions|ping|heartbeat|analytics|metrics|telemetry|watch|watched)(?:\/|$)/i;

/**
 * Pure traffic anomaly analyzer: matches concrete requests to live OpenAPI ops and detects 5xx,
 * retry storms (>=5 failing repeats), 2xx GET polling storms (>=10 repeats), slow endpoints (>=1000 ms),
 * and duplicate mutation / POST tracking bursts (<=2s window or consecutive duplicates).
 */
export function analyzeCorrelatedRequests(
  requests: CorrelatedRequest[],
  liveOps: ApiOpTemplate[],
  opts: {pollingCutoffMs?: number} = {},
): Omit<CorrelatedTrafficReport, 'runId' | 'sampleLines' | 'backendLogs'> {
  const uniqueOps = new Set<string>();
  const serverErrors: CorrelatedRequest[] = [];
  const clientErrors: CorrelatedRequest[] = [];
  const failCounts = new Map<string, {method: string; path: string; status: number; count: number}>();
  const get2xxEntries = new Map<string, {path: string; matchedOp: string; count: number; totalDurationMs: number; timestamps: number[]}>();
  const slowMap = new Map<string, {method: string; path: string; matchedOp: string; status: number; maxDurationMs: number; totalDurationMs: number; count: number; firstTimestampMs?: number}>();
  const mutationsByKey = new Map<string, CorrelatedRequest[]>();
  const trackingPosts: CorrelatedRequest[] = [];

  for (const req of requests) {
    const matched = matchConcretePathToOp(req.method, req.path, liveOps);
    const op = matched ?? fallbackOpKey(req.method, req.path);
    req.matchedOp = op;
    if (matched) uniqueOps.add(matched);
    const beforeSweepCutoff = opts.pollingCutoffMs === undefined || req.timestampMs === undefined || req.timestampMs < opts.pollingCutoffMs;
    if (req.status >= 500) serverErrors.push(req);
    else if (req.status >= 400 && req.status !== 401 && beforeSweepCutoff) clientErrors.push(req);

    const reqKeyPath = (req as CorrelatedRequest & {queryPath?: string}).queryPath ?? req.path;
    if (req.status >= 400 && beforeSweepCutoff) {
      const k = `${req.method} ${reqKeyPath} ${req.status}`;
      const cur = failCounts.get(k) ?? {method: req.method, path: reqKeyPath, status: req.status, count: 0};
      cur.count++;
      failCounts.set(k, cur);
    }

    if (req.method === 'GET' && req.status >= 200 && req.status < 300 && beforeSweepCutoff) {
      const cur = get2xxEntries.get(reqKeyPath) ?? {path: reqKeyPath, matchedOp: op, count: 0, totalDurationMs: 0, timestamps: []};
      cur.count++;
      cur.totalDurationMs += req.durationMs;
      if (req.timestampMs !== undefined) cur.timestamps.push(req.timestampMs);
      get2xxEntries.set(reqKeyPath, cur);
    }

    if (req.durationMs >= 1000 && beforeSweepCutoff) {
      const k = `${req.method} ${reqKeyPath}`;
      const cur = slowMap.get(k) ?? {method: req.method, path: reqKeyPath, matchedOp: op, status: req.status, maxDurationMs: req.durationMs, totalDurationMs: 0, count: 0, firstTimestampMs: req.timestampMs};
      cur.count++;
      cur.totalDurationMs += req.durationMs;
      if (req.durationMs >= cur.maxDurationMs) {
        cur.maxDurationMs = req.durationMs;
        cur.status = req.status;
        if (req.timestampMs !== undefined) cur.firstTimestampMs = req.timestampMs;
      }
      slowMap.set(k, cur);
    }

    if (MUTATING_METHODS.has(req.method) && beforeSweepCutoff) {
      const k = `${req.method} ${reqKeyPath}`;
      const list = mutationsByKey.get(k) ?? [];
      list.push(req);
      mutationsByKey.set(k, list);
      if (req.method === 'POST' && TRACKING_PATH_RE.test(req.path)) {
        trackingPosts.push(req);
      }
    }
  }

  const retryStorms = [...failCounts.values()].filter(x => x.count >= 5);
  // True polling storms fire >= 10 identical 2xx GET calls within a 60-second sliding window
  // (preventing false positives from once-a-minute refreshes over long runs or synthetic sweeps).
  const pollingStorms: PollingStormFinding[] = [...get2xxEntries.values()]
    .map(x => {
      if (x.timestamps.length >= 10) {
        const sorted = [...x.timestamps].sort((a, b) => a - b);
        let peak = 1;
        let peakStartMs = sorted[0];
        let left = 0;
        for (let right = 0; right < sorted.length; right++) {
          while (sorted[right] - sorted[left] > 60_000) left++;
          const span = right - left + 1;
          if (span > peak) {
            peak = span;
            peakStartMs = sorted[left];
          }
        }
        return {...x, peakIn60s: peak, firstTimestampMs: peakStartMs, isStorm: peak >= 10};
      }
      return {...x, peakIn60s: x.timestamps.length ? x.timestamps.length : x.count, firstTimestampMs: x.timestamps[0], isStorm: x.timestamps.length === 0 && x.count >= 10};
    })
    .filter(x => x.isStorm)
    .map(x => ({
      method: 'GET' as const,
      path: x.path,
      matchedOp: x.matchedOp,
      count: x.count,
      avgDurationMs: Math.round(x.totalDurationMs / x.count),
      peakIn60s: x.peakIn60s,
      firstTimestampMs: x.firstTimestampMs,
    }))
    .sort((a, b) => b.count - a.count);

  const slowEndpoints: SlowEndpointFinding[] = [...slowMap.values()]
    .map(x => ({
      method: x.method,
      path: x.path,
      matchedOp: x.matchedOp,
      status: x.status,
      maxDurationMs: x.maxDurationMs,
      avgDurationMs: Math.round(x.totalDurationMs / x.count),
      count: x.count,
      firstTimestampMs: x.firstTimestampMs,
    }))
    .sort((a, b) => b.maxDurationMs - a.maxDurationMs);

  const duplicateBursts: DuplicateBurstFinding[] = [];
  const seenBurstKeys = new Set<string>();

  // 1) Duplicate identical mutating requests within 2000 ms (or consecutive duplicates if timestamps are absent).
  for (const [key, list] of mutationsByKey.entries()) {
    if (list.length < 2) continue;
    const withTs = list.filter(r => r.timestampMs !== undefined).sort((a, b) => a.timestampMs! - b.timestampMs!);
    if (withTs.length >= 2) {
      let maxBurst = 1;
      let minWindow = 2000;
      for (let i = 0; i < withTs.length; i++) {
        let j = i;
        while (j + 1 < withTs.length && withTs[j + 1].timestampMs! - withTs[i].timestampMs! <= 2000) j++;
        const span = j - i + 1;
        if (span > maxBurst) {
          maxBurst = span;
          minWindow = withTs[j].timestampMs! - withTs[i].timestampMs!;
        }
      }
      if (maxBurst >= 2) {
        seenBurstKeys.add(key);
        duplicateBursts.push({
          method: list[0].method,
          path: list[0].path,
          matchedOp: list[0].matchedOp ?? fallbackOpKey(list[0].method, list[0].path),
          burstCount: maxBurst,
          windowMs: minWindow,
          totalCount: list.length,
          kind: 'same-mutation',
          firstTimestampMs: withTs[0].timestampMs,
        });
      }
    } else {
      // Without timestamps, detect consecutive identical mutating requests in the same container stream.
      let maxRun = 1;
      let curRun = 0;
      for (const req of requests) {
        const reqKeyPath = (req as CorrelatedRequest & {queryPath?: string}).queryPath ?? req.path;
        if (`${req.method} ${reqKeyPath}` === key) {
          curRun++;
          if (curRun > maxRun) maxRun = curRun;
        } else {
          curRun = 0;
        }
      }
      if (maxRun >= 2) {
        seenBurstKeys.add(key);
        duplicateBursts.push({
          method: list[0].method,
          path: list[0].path,
          matchedOp: list[0].matchedOp ?? fallbackOpKey(list[0].method, list[0].path),
          burstCount: maxRun,
          windowMs: 0,
          totalCount: list.length,
          kind: 'same-mutation',
        });
      }
    }
  }

  // 2) >1 distinct POST tracking/view calls within 2000 ms.
  const trackedWithTs = trackingPosts.filter(r => r.timestampMs !== undefined).sort((a, b) => a.timestampMs! - b.timestampMs!);
  if (trackedWithTs.length >= 2) {
    for (let i = 0; i < trackedWithTs.length; i++) {
      const distinctPaths = new Set<string>([trackedWithTs[i].path]);
      let j = i;
      while (j + 1 < trackedWithTs.length && trackedWithTs[j + 1].timestampMs! - trackedWithTs[i].timestampMs! <= 2000) {
        j++;
        distinctPaths.add(trackedWithTs[j].path);
      }
      if (distinctPaths.size > 1 && !seenBurstKeys.has('tracking-burst')) {
        seenBurstKeys.add('tracking-burst');
        duplicateBursts.push({
          method: 'POST',
          path: [...distinctPaths].slice(0, 3).join(', '),
          matchedOp: 'POST [multiple tracking/view endpoints]',
          burstCount: j - i + 1,
          windowMs: trackedWithTs[j].timestampMs! - trackedWithTs[i].timestampMs!,
          totalCount: trackedWithTs.length,
          kind: 'tracking-burst',
          firstTimestampMs: trackedWithTs[i].timestampMs,
        });
        break;
      }
    }
  }

  return {
    totalKnownApiOps: liveOps.length,
    observedRequests: requests.length,
    uniqueApiOps: [...uniqueOps].sort(),
    serverErrors,
    retryStorms,
    pollingStorms,
    slowEndpoints,
    duplicateBursts,
    clientErrors,
    requestTimestampsMs: requests.map(r => r.timestampMs).filter((t): t is number => t !== undefined),
  };
}

/**
 * Read correlated backend container logs since `sinceIso` for ONLY `appRunId` (the mobile APK's compiled
 * `TA_RUN_ID`) so worker oracle requests (`job.id`) never inflate the mobile app's API coverage.
 */
export async function collectCorrelatedApiTraffic(opts: {
  env: any;
  appRunId: string;
  sinceIso: string;
  liveOps: ApiOpTemplate[];
  pollingCutoffMs?: number;
  signal?: AbortSignal;
  runner?: LogRunner;
}): Promise<CorrelatedTrafficReport> {
  const source = opts.env?.config?.logs;
  const requests: CorrelatedRequest[] = [];
  const sampleLines: string[] = [];
  let backendLogs: CorrelatedTrafficReport['backendLogs'] = {status: 'not-configured'};
  if (source?.kind === 'container' && /^[a-f0-9-]{36}$/i.test(opts.appRunId)) {
    const {engine, failures} = await readContainerLogs(source, opts.sinceIso, (name, text) => {
      const parsed = parseCorrelatedAccessLines(text, opts.appRunId, name);
      requests.push(...parsed.requests);
      sampleLines.push(...parsed.matchedLines);
    }, {timeoutMs: 20_000, signal: opts.signal, runner: opts.runner});
    backendLogs = {status: logReadStatus(failures, sampleLines.length), engine, ...(failures.length ? {failures} : {})};
  }

  const analysis = analyzeCorrelatedRequests(requests, opts.liveOps, {pollingCutoffMs: opts.pollingCutoffMs});
  return {
    runId: opts.appRunId,
    ...analysis,
    sampleLines: sampleLines.slice(-400),
    backendLogs,
  };
}

const FLUTTER_EXC_PATTERNS: [AttributedFlutterException['defectClass'], RegExp][] = [
  ['overflow', /RenderFlex overflowed/i],
  ['layout-error', /RenderBox was not laid out/i],
  ['disposed-state', /setState\(\) called after dispose/i],
  ['uncaught-exception', /Unhandled Exception|FATAL EXCEPTION|PlatformDispatcher.*error/i],
  ['framework-exception', /TA_FLUTTER_ERROR |EXCEPTION CAUGHT BY (?!RENDERING LIBRARY)[A-Z ]+LIBRARY|Another exception was thrown: (?!A RenderFlex overflowed|RenderBox was not laid out)/],
];

const ROOT_CAUSE_RE = /The following .+ was thrown|ProviderException|No Firebase App|RenderFlex overflowed|RenderBox was not laid out|setState\(\) called after dispose|Null check operator|type '.*' is not a subtype|RangeError|StateError|AssertionError|FormatException|Unhandled Exception|FATAL EXCEPTION|SocketException|DioException|GoException/i;

const stripLogPrefix = (line: string) =>
  line.replace(/^\s*\d+(?:\.\d+)?\s+\d+\s+\d+\s+[A-Z]\s+\S+\s*:\s*/, '').trim();

const canonicalRootSignature = (raw: string) =>
  raw
    .replace(/#[0-9a-f]{4,8}\b/gi, '#<hash>')
    .replace(/\b\d+(?:\.\d+)?\s*pixels?\b/gi, '<N>px')
    .replace(/\b0x[0-9a-f]+\b/gi, '0x<hex>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);

/**
 * Correlate `TA_ROUTE <pattern>` timestamps in pid-scoped `-v epoch` logcat against Flutter exception
 * timestamps so every distinct exception root cause is attributed to the exact route where it occurred
 * and deduplicated by `(defectClass, route, canonicalRootSignature)`.
 */
export function attributeFlutterExceptions(appLog: string, sinceSec: number): AttributedFlutterException[] {
  const entries = appLog.split('\n').flatMap((raw, idx) => {
    const ts = Number(raw.trim().split(/\s+/, 1)[0]);
    if (!Number.isFinite(ts) || ts < sinceSec) return [];
    return [{ts, idx, raw, body: stripLogPrefix(raw)}];
  });
  entries.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx));

  let activeRoute = '/unknown';
  let lastTaFlutterErrorTs = -Infinity;
  let lastTaFlutterErrorRoute = '';
  const grouped = new Map<string, AttributedFlutterException>();

  for (let i = 0; i < entries.length; i++) {
    const cur = entries[i];
    const routeMatch = /\bTA_ROUTE (\S{1,200})/.exec(cur.raw);
    if (routeMatch) {
      activeRoute = normalizeRoute(routeMatch[1]);
      continue;
    }

    const isTaBridgeError = /\bTA_FLUTTER_ERROR\b/.test(cur.body);
    let matchedClass: AttributedFlutterException['defectClass'] | undefined;
    for (const [kind, re] of FLUTTER_EXC_PATTERNS) {
      if (re.test(cur.raw)) {
        matchedClass = kind;
        break;
      }
    }
    if (!matchedClass) continue;

    // Our bridge prints `TA_FLUTTER_ERROR <msg>` and then chains `prevOnError`, which emits the paired
    // Flutter framework banner (`EXCEPTION CAUGHT BY...` / `Another exception was thrown:` / overflow)
    // within milliseconds; skip the duplicate immediately-following paired log line on the same route.
    if (!isTaBridgeError && activeRoute === lastTaFlutterErrorRoute && cur.ts - lastTaFlutterErrorTs <= 0.5) {
      continue;
    }
    if (isTaBridgeError) {
      lastTaFlutterErrorTs = cur.ts;
      lastTaFlutterErrorRoute = activeRoute;
    }

    // Look ahead up to 5 lines within 2s for the concrete root cause message when line is a banner.
    let rootCause = isTaBridgeError ? cur.body.replace(/^TA_FLUTTER_ERROR\s+/, '').trim() : cur.body;
    if (/EXCEPTION CAUGHT BY|Another exception was thrown:/i.test(cur.body)) {
      const candidates: string[] = [];
      for (let j = i + 1; j < Math.min(entries.length, i + 6); j++) {
        if (entries[j].ts - cur.ts > 2.0) break;
        if (/\bTA_ROUTE /.test(entries[j].raw)) break;
        const b = entries[j].body;
        if (!b || /^═+$/.test(b) || /^The relevant error-causing widget/i.test(b)) continue;
        if (ROOT_CAUSE_RE.test(b)) {
          candidates.push(b);
          // If the line is "The following ProviderException was thrown ...", prefer the immediate next descriptive line if it holds the underlying error (e.g. No Firebase App).
          const next = entries[j + 1];
          if (/^The following /i.test(b) && next && next.ts - cur.ts <= 2.0 && next.body && !/^When the exception was thrown/i.test(next.body) && !/^═+$/.test(next.body)) {
            candidates.push(`${b} ${next.body}`);
          }
          break;
        }
      }
      if (candidates.length) rootCause = candidates.at(-1)!;
    }

    const cleanRoot = redactText(rootCause).slice(0, 180);
    const sigCore = canonicalRootSignature(cleanRoot) || matchedClass;
    const signature = `${matchedClass}:${sigCore}`;
    const key = `${matchedClass}|${activeRoute}|${signature}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.count++;
    } else {
      grouped.set(key, {
        defectClass: matchedClass,
        route: activeRoute,
        rootCause: cleanRoot,
        signature,
        count: 1,
        firstTimestamp: cur.ts,
      });
    }
  }

  return [...grouped.values()];
}

/**
 * Extract a redacted, bounded `flutter-errors.log` (default max 64 KiB UTF-8) containing all Flutter
 * exception blocks and their surrounding `TA_ROUTE` markers since `sinceSec`.
 */
export function extractBoundedFlutterErrorLog(appLog: string, sinceSec: number, maxBytes = 65_536): string {
  const entries = appLog.split('\n').flatMap((raw, idx) => {
    const ts = Number(raw.trim().split(/\s+/, 1)[0]);
    if (!Number.isFinite(ts) || ts < sinceSec) return [];
    return [{ts, idx, raw}];
  });
  entries.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx));

  const out: string[] = [];
  let lastRouteLine = '';
  let emittedRouteLine = '';
  let captureRemaining = 0;

  for (const entry of entries) {
    if (/\bTA_FRAME_(?:TIMING|PHASES)_US\b/.test(entry.raw)) continue;
    if (/\bTA_ROUTE /.test(entry.raw)) {
      lastRouteLine = entry.raw;
      continue;
    }
    const isErrStart = FLUTTER_EXC_PATTERNS.some(([, re]) => re.test(entry.raw)) || /No Firebase App|ProviderException/i.test(entry.raw);
    if (isErrStart) {
      if (lastRouteLine && lastRouteLine !== emittedRouteLine) {
        out.push(redactText(lastRouteLine));
        emittedRouteLine = lastRouteLine;
      }
      out.push(redactText(entry.raw));
      captureRemaining = 24;
      continue;
    }
    if (captureRemaining > 0) {
      out.push(redactText(entry.raw));
      captureRemaining--;
      if (/^═{6,}/.test(stripLogPrefix(entry.raw))) captureRemaining = 0;
    }
  }

  const joined = out.join('\n');
  if (Buffer.byteLength(joined, 'utf8') <= maxBytes) return joined;
  const suffix = '\n... [truncated to 64 KiB boundary]\n';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let buf = Buffer.from(joined, 'utf8').subarray(0, budget);
  // Avoid splitting a multi-byte UTF-8 character at the boundary.
  let text = buf.toString('utf8');
  while (Buffer.byteLength(text, 'utf8') > budget) text = text.slice(0, -1);
  return text + suffix;
}

/** Independently compute expected VAT amount from item inputs (discount deducted BEFORE VAT). */
export function computeExpectedVat(opts: {discountedPrice: number; vendorVatRegistered: boolean; vatRate: number}): number {
  if (!opts.vendorVatRegistered) return 0;
  return Number((opts.discountedPrice * opts.vatRate).toFixed(2));
}

const pickDotted = (obj: any, dotted: string): unknown =>
  dotted.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);

/** Extract a list of product records from common DRF / paginated / enveloped search responses. */
function extractProductRows(json: any): any[] {
  if (!json) return [];
  if (Array.isArray(json)) return json;
  if (Array.isArray(json.results)) return json.results;
  if (Array.isArray(json.data)) return json.data;
  if (Array.isArray(json.data?.results)) return json.data.results;
  if (Array.isArray(json.data?.products)) return json.data.products;
  if (Array.isArray(json.products)) return json.products;
  return [];
}

/** Extract cart summary payload and item ids across enveloped or flat API responses. */
function extractCartSummary(json: any): {vatAmount?: number; itemIds: (string | number)[]} {
  const body = json?.data && typeof json.data === 'object' ? json.data : json;
  const rawVat = body?.vat_amount ?? body?.total_vat ?? body?.vat;
  const vatAmount = rawVat !== undefined && rawVat !== null && Number.isFinite(Number(rawVat)) ? Number(rawVat) : undefined;
  const itemIds: (string | number)[] = [];
  for (const v of Array.isArray(body?.vendors) ? body.vendors : []) {
    for (const item of Array.isArray(v?.items) ? v.items : []) {
      if (item?.id !== undefined && item?.id !== null) itemIds.push(item.id);
    }
  }
  for (const item of Array.isArray(body?.items) ? body.items : []) {
    if (item?.id !== undefined && item?.id !== null) itemIds.push(item.id);
  }
  return {vatAmount, itemIds};
}

/** Plain-English Owner Decision Card registry (deduplicated, schema-validated). */
export class DecisionCardCollector {
  private readonly cards = new Map<string, OwnerDecisionCard>();

  add(input: Omit<OwnerDecisionCard, 'id'> & {id?: string}) {
    const id = input.id ?? 'dc-' + crypto.createHash('sha256').update(`${input.screen.route}\u0000${input.title.toLowerCase()}`).digest('hex').slice(0, 12);
    if (this.cards.has(id)) return this.cards.get(id)!;
    const parsed = ownerDecisionCardSchema.safeParse({...input, id});
    if (!parsed.success) return undefined;
    this.cards.set(id, parsed.data);
    return parsed.data;
  }

  list(): OwnerDecisionCard[] {
    return [...this.cards.values()];
  }
}

/** Format human-readable steps from a concrete trace slice (never exposing secrets). */
export function humanStepsFromTrace(trace: ExploreStepRecord[], maxSteps = 8): string[] {
  const steps = trace.slice(-maxSteps).map(r => {
    const a = r.action;
    if (a.kind === 'tap') return `On ${r.fromRoute}, tap "${a.label}"`;
    if (a.kind === 'double-tap') return `On ${r.fromRoute}, double-tap "${a.label}"`;
    if (a.kind === 'type') return `On ${r.fromRoute}, enter ${a.isSecret ? '[synthetic credential]' : JSON.stringify(a.text.slice(0, 40))} into "${a.label}"`;
    if (a.kind === 'scroll') return `On ${r.fromRoute}, scroll ${a.direction.toLowerCase()}`;
    if (a.kind === 'swipe') return `On ${r.fromRoute}, swipe ${a.direction.toLowerCase()}`;
    if (a.kind === 'pull-to-refresh') return `On ${r.fromRoute}, pull to refresh`;
    if (a.kind === 'long-press') return `On ${r.fromRoute}, long-press "${a.label}"`;
    if (a.kind === 'ime-submit') return `On ${r.fromRoute}, press IME ${a.key ?? 'ENTER'}`;
    if (a.kind === 'back') return `On ${r.fromRoute}, press Back${(a.count ?? 1) > 1 ? ` (${a.count}x)` : ''}`;
    if (a.kind === 'hide-keyboard') return `On ${r.fromRoute}, dismiss keyboard`;
    if (a.kind === 'open-link') return `Open deep link ${a.url}`;
    return `Relaunch the app`;
  });
  return steps.length ? steps : ['Launch the app and observe the current screen'];
}

export type VisitedRouteSnapshot = {
  route: string;
  stateId: string;
  labels: string[];
  screenshotRef?: string;
  stepIndex: number;
};

/**
 * Execute declarative independent oracles (backend VAT math, stock-0 refusal, API state,
 * visited-route UI expectations, Mailpit delivery) using job-scoped credentials and
 * TargetClient (`X-TestingAgent-Run: <exploreJobId>`). Never relies on explorer self-grading.
 */
export async function runDeclarativeOracles(opts: {
  job: any;
  oracles: MobileOracleSpec[];
  apiTarget?: any;
  mailpitUrl?: string;
  deviceProfile: string;
  runStartedAt: Date;
  visitedRoutes: Map<string, VisitedRouteSnapshot>;
  trace: ExploreStepRecord[];
  decisionCards: DecisionCardCollector;
  signal?: AbortSignal;
}): Promise<{outcomes: OracleOutcome[]; findings: OracleFinding[]}> {
  const outcomes: OracleOutcome[] = [];
  const findings: OracleFinding[] = [];
  if (!opts.oracles.length) return {outcomes, findings};

  const rolesNeeded = [...new Set(opts.oracles.flatMap(o => ('role' in o && o.role ? [o.role] : [])))];
  const {found: accounts} = rolesNeeded.length ? await resolveAccounts(opts.job, rolesNeeded) : {found: {} as Record<string, Record<string, string>>};
  const client = opts.job.environment?.config?.origin ? new TargetClient(opts.job.environment.config.origin, opts.job, {signal: opts.signal}) : undefined;
  const authCache = new Map<string, {token?: string; headers?: Record<string, string>}>();

  const authFor = async (role: string) => {
    if (authCache.has(role)) return authCache.get(role);
    if (!client || !opts.apiTarget?.auth || !accounts[role]) return undefined;
    try {
      const creds = await signIn(client, opts.apiTarget.auth, accounts[role], role);
      authCache.set(role, creds);
      return creds;
    } catch {
      return undefined;
    }
  };

  for (const spec of opts.oracles) {
    opts.signal?.throwIfAborted();

    if (spec.kind === 'ui-route-check') {
      const match = [...opts.visitedRoutes.values()].find(v => routePatternMatches(spec.routePattern, v.route));
      if (!match) {
        outcomes.push({id: spec.id, kind: spec.kind, status: 'skipped', summary: `Route ${spec.routePattern} was not visited during exploration`});
        continue;
      }
      const joined = match.labels.map(l => l.toLowerCase());
      const missingReq = spec.requireLabels.filter(req => !joined.some(l => l.includes(req.toLowerCase())));
      const foundForbid = spec.forbidLabels.filter(forb => joined.some(l => l.includes(forb.toLowerCase())));
      if (!missingReq.length && !foundForbid.length) {
        outcomes.push({id: spec.id, kind: spec.kind, status: 'passed', summary: `UI expectations held on ${match.route}`});
        continue;
      }
      const problem = [
        missingReq.length ? `missing expected labels: ${missingReq.join(', ')}` : '',
        foundForbid.length ? `unexpected forbidden labels shown: ${foundForbid.join(', ')}` : '',
      ].filter(Boolean).join('; ');
      if (spec.ambiguous) {
        opts.decisionCards.add({
          title: spec.title,
          screen: {route: match.route, stateId: match.stateId},
          summary: `On ${match.route}, the screen showed a potential product mismatch (${problem}). Please decide whether this should be treated as a defect or accepted as intended behavior.`,
          minimalSteps: humanStepsFromTrace(opts.trace.slice(0, match.stepIndex + 1)),
          screenshotRef: match.screenshotRef,
          brdCitation: spec.brdCitation ?? 'Silent or conflicting in locked product rules',
          choices: [
            {id: 'file-bug', label: 'Treat as a real bug and enforce this rule', effect: 'file-bug'},
            {id: 'accept-rule', label: 'Current app behavior is intentional (record as rule)', effect: 'accept-rule'},
            {id: 'defer', label: 'Defer for product design review', effect: 'defer'},
          ],
        });
        outcomes.push({id: spec.id, kind: spec.kind, status: 'decision-needed', summary: `Emitted Owner Decision Card: ${problem}`});
      } else {
        findings.push({
          oracleId: spec.id,
          defectClass: spec.defectClass,
          severity: spec.severity,
          location: match.route,
          signature: `${spec.id}:${problem}`,
          title: `${spec.title} (${problem})`.slice(0, 220),
          detail: {route: match.route, missingReq, foundForbid, brdCitation: spec.brdCitation},
        });
        outcomes.push({id: spec.id, kind: spec.kind, status: 'failed', summary: problem, detail: {missingReq, foundForbid}});
      }
      continue;
    }

    if (spec.kind === 'mailpit-check') {
      const match = [...opts.visitedRoutes.values()].find(v => routePatternMatches(spec.routePattern, v.route));
      if (!match) {
        outcomes.push({id: spec.id, kind: spec.kind, status: 'skipped', summary: `Route ${spec.routePattern} was not visited; Mailpit check skipped`});
        continue;
      }
      if (!opts.mailpitUrl || !accounts[spec.role]?.email) {
        outcomes.push({id: spec.id, kind: spec.kind, status: 'blocked', summary: 'Mailpit URL or synthetic role email unavailable'});
        continue;
      }
      try {
        const mp = new Mailpit(opts.mailpitUrl);
        const query = `to:"${accounts[spec.role].email}"` + (spec.subjectContains ? ` subject:"${spec.subjectContains}"` : '');
        const msgs = (await mp.search(query, 20)).filter(m => Date.parse(m.Created) >= opts.runStartedAt.getTime() - 2000);
        if (msgs.length >= spec.expectMinMessages) {
          outcomes.push({id: spec.id, kind: spec.kind, status: 'passed', summary: `Mailpit confirmed ${msgs.length} email(s) delivered during the run`});
        } else {
          findings.push({
            oracleId: spec.id,
            defectClass: 'brd-mail-missing',
            severity: 'P2',
            location: match.route,
            signature: `${spec.id}:expected-${spec.expectMinMessages}-got-${msgs.length}`,
            title: `Expected at least ${spec.expectMinMessages} email(s) on ${match.route}, but Mailpit received ${msgs.length}`,
            detail: {received: msgs.length, expected: spec.expectMinMessages, brdCitation: spec.brdCitation},
          });
          outcomes.push({id: spec.id, kind: spec.kind, status: 'failed', summary: `Mailpit received ${msgs.length}/${spec.expectMinMessages} expected messages`});
        }
      } catch (e: any) {
        outcomes.push({id: spec.id, kind: spec.kind, status: 'blocked', summary: `Mailpit unreachable: ${String(e?.message ?? e).slice(0, 120)}`});
      }
      continue;
    }

    if (!client) {
      outcomes.push({id: spec.id, kind: spec.kind, status: 'blocked', summary: 'No target HTTP origin available'});
      continue;
    }
    const auth = await authFor(spec.role);
    if (!auth) {
      outcomes.push({id: spec.id, kind: spec.kind, status: 'blocked', summary: `Could not authenticate role ${spec.role} for independent backend oracle`});
      continue;
    }

    if (spec.kind === 'api-state-check') {
      try {
        const r = await client.request(spec.method, spec.path, {token: auth.token, headers: auth.headers, identity: spec.role, timeoutMs: 15_000});
        const statusOk = spec.expectStatus.includes(r.status);
        const val = spec.expectPath ? pickDotted(r.json, spec.expectPath) : undefined;
        const valOk = spec.expectPath === undefined || val === spec.expectValue;
        if (statusOk && valOk) {
          outcomes.push({id: spec.id, kind: spec.kind, status: 'passed', summary: `${spec.method} ${spec.path} answered HTTP ${r.status}`});
        } else {
          const reason = !statusOk ? `HTTP ${r.status} (expected ${spec.expectStatus.join('/')})` : `${spec.expectPath}=${JSON.stringify(val)} (expected ${JSON.stringify(spec.expectValue)})`;
          findings.push({
            oracleId: spec.id,
            defectClass: 'brd-api-invariant',
            severity: spec.severity,
            location: `${spec.method} ${spec.path}`,
            signature: `${spec.id}:${reason}`,
            title: `Independent backend check ${spec.id} failed: ${reason}`.slice(0, 220),
            detail: {status: r.status, observedValue: val, expectedValue: spec.expectValue, brdCitation: spec.brdCitation},
          });
          outcomes.push({id: spec.id, kind: spec.kind, status: 'failed', summary: reason});
        }
      } catch (e: any) {
        outcomes.push({id: spec.id, kind: spec.kind, status: 'blocked', summary: `API check error: ${String(e?.message ?? e).slice(0, 140)}`});
      }
      continue;
    }

    if (spec.kind === 'stock-zero-check') {
      try {
        const q = `${spec.searchPath}${spec.searchPath.includes('?') ? '&' : '?'}${encodeURIComponent(spec.searchQueryParam)}=${encodeURIComponent(spec.productName)}`;
        const found = await client.request('GET', q, {token: auth.token, headers: auth.headers, identity: spec.role, timeoutMs: 15_000});
        const row = extractProductRows(found.json).find(p => String(p?.name ?? '').toLowerCase() === spec.productName.toLowerCase());
        if (!row?.id) {
          outcomes.push({id: spec.id, kind: spec.kind, status: 'blocked', summary: `Seeded product "${spec.productName}" not found via ${spec.searchPath}`});
          continue;
        }
        const added = await client.request('POST', spec.addToCartPath, {
          token: auth.token, headers: auth.headers, identity: spec.role, body: {product_id: row.id, quantity: 1}, timeoutMs: 15_000,
        });
        if (added.status >= 400 && added.status < 500) {
          outcomes.push({id: spec.id, kind: spec.kind, status: 'passed', summary: `Out-of-stock product "${spec.productName}" correctly rejected (HTTP ${added.status})`});
        } else {
          findings.push({
            oracleId: spec.id,
            defectClass: 'brd-stock-violation',
            severity: 'P1',
            location: `POST ${spec.addToCartPath}`,
            signature: `${spec.id}:status-${added.status}`,
            title: `Out-of-stock product "${spec.productName}" (stock=0) returned HTTP ${added.status} instead of 4xx rejection`,
            detail: {productId: row.id, status: added.status, brdCitation: spec.brdCitation},
          });
          outcomes.push({id: spec.id, kind: spec.kind, status: 'failed', summary: `Out-of-stock product returned HTTP ${added.status}`});
        }
      } catch (e: any) {
        outcomes.push({id: spec.id, kind: spec.kind, status: 'blocked', summary: `Stock check error: ${String(e?.message ?? e).slice(0, 140)}`});
      }
      continue;
    }

    if (spec.kind === 'vat-discount-check') {
      const caseResults: Record<string, unknown>[] = [];
      let anyFailed = false;
      let anyChecked = false;
      const cleanupCart = async () => {
        if (!spec.removeItemPathTemplate) return;
        const sum = await client.request('GET', spec.cartSummaryPath, {token: auth.token, headers: auth.headers, identity: spec.role, timeoutMs: 15_000}).catch(() => undefined);
        const {itemIds} = extractCartSummary(sum?.json);
        for (const id of itemIds) {
          const delPath = spec.removeItemPathTemplate.replace('{id}', String(id));
          await client.request('DELETE', delPath, {token: auth.token, headers: auth.headers, identity: spec.role, timeoutMs: 10_000}).catch(() => undefined);
        }
      };

      try {
        await cleanupCart();
        for (const c of spec.cases) {
          const q = `${spec.searchPath}${spec.searchPath.includes('?') ? '&' : '?'}${encodeURIComponent(spec.searchQueryParam)}=${encodeURIComponent(c.productName)}`;
          const found = await client.request('GET', q, {token: auth.token, headers: auth.headers, identity: spec.role, timeoutMs: 15_000});
          const row = extractProductRows(found.json).find(p => String(p?.name ?? '').toLowerCase() === c.productName.toLowerCase());
          if (!row?.id) {
            caseResults.push({label: c.label, status: 'blocked', reason: `Product "${c.productName}" not found`});
            continue;
          }
          const added = await client.request('POST', spec.addToCartPath, {
            token: auth.token, headers: auth.headers, identity: spec.role, body: {product_id: row.id, quantity: 1}, timeoutMs: 15_000,
          });
          if (added.status < 200 || added.status >= 300) {
            caseResults.push({label: c.label, status: 'blocked', reason: `Add to cart returned HTTP ${added.status}`});
            continue;
          }
          const summary = await client.request('GET', spec.cartSummaryPath, {token: auth.token, headers: auth.headers, identity: spec.role, timeoutMs: 15_000});
          const {vatAmount} = extractCartSummary(summary.json);
          await cleanupCart();
          if (vatAmount === undefined) {
            caseResults.push({label: c.label, status: 'blocked', reason: 'Cart summary omitted vat_amount'});
            continue;
          }
          anyChecked = true;
          const expectedVat = computeExpectedVat({discountedPrice: c.discountedPrice, vendorVatRegistered: c.vendorVatRegistered, vatRate: spec.vatRate});
          const match = Math.abs(vatAmount - expectedVat) <= 0.02;
          caseResults.push({label: c.label, productId: row.id, originalPrice: c.originalPrice, discountedPrice: c.discountedPrice, vendorVatRegistered: c.vendorVatRegistered, expectedVat, observedVat: vatAmount, pass: match});
          if (!match) {
            anyFailed = true;
            findings.push({
              oracleId: spec.id,
              defectClass: 'brd-vat-mismatch',
              severity: 'P1',
              location: `GET ${spec.cartSummaryPath}`,
              signature: `${spec.id}:${c.label}:expected-${expectedVat}-observed-${vatAmount}`,
              title: `VAT calculation mismatch on "${c.label}": expected ${expectedVat.toFixed(2)} (on discounted ${c.discountedPrice}), backend returned ${vatAmount.toFixed(2)}`,
              detail: {case: c.label, originalPrice: c.originalPrice, discountedPrice: c.discountedPrice, vendorVatRegistered: c.vendorVatRegistered, expectedVat, observedVat: vatAmount, brdCitation: spec.brdCitation},
            });
          }
        }
        outcomes.push({
          id: spec.id,
          kind: spec.kind,
          status: anyFailed ? 'failed' : anyChecked ? 'passed' : 'blocked',
          summary: anyFailed ? 'Backend VAT calculation violated discounted-base / vendor-registration rule' : anyChecked ? 'All VAT cases matched expected discounted-base calculations' : 'No VAT cases could be checked',
          detail: {cases: caseResults},
        });
      } catch (e: any) {
        await cleanupCart().catch(() => undefined);
        outcomes.push({id: spec.id, kind: spec.kind, status: 'blocked', summary: `VAT oracle error: ${String(e?.message ?? e).slice(0, 140)}`, detail: {cases: caseResults}});
      }
    }
  }

  return {outcomes, findings};
}

/** Convert confirmed independent oracle findings into v2 `Assertion` objects (failures only; explorer never emits pass assertions). */
export function oracleFindingsToAssertions(findings: OracleFinding[], deviceProfile: string): Assertion[] {
  return findings.map(f => ({
    probe: {
      surface: f.location.startsWith('GET ') || f.location.startsWith('POST ') ? 'api' as const : 'android' as const,
      location: f.location,
      deviceProfile,
      defectClass: f.defectClass,
    },
    status: 'failed' as const,
    severity: f.severity,
    signature: f.signature,
    title: f.title,
  }));
}

export type StepTimingRecord = {
  stepIndex: number;
  route: string;
  stateId: string;
  actionKind: string;
  actionLabel: string;
  startedAtMs: number;
  endedAtMs: number;
  changed: boolean;
  beforeLabels: string[];
  afterLabels: string[];
  screenshotRef?: string;
};

export type SilentApiFailureFinding = {
  stepIndex: number;
  route: string;
  stateId: string;
  actionKind: string;
  actionLabel: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  screenshotRef?: string;
};

const UI_FEEDBACK_KEYWORDS_RE = /\b(?:error|failed|failure|invalid|required|unable|sorry|oops|try again|retry|out of stock|unavailable|not found|denied|forbidden|expired|incorrect|wrong|cannot|can't|please enter|warning|alert|something went wrong|network|offline|timeout)\b/i;

/**
 * M6 Silent API Failure Detector: correlates interactive user taps/submits whose screen state did NOT change
 * and displayed NO new feedback/error label against correlated 4xx/5xx API responses (excluding 401 auth refresh).
 */
export function detectSilentApiFailures(
  steps: StepTimingRecord[],
  requests: CorrelatedRequest[],
): SilentApiFailureFinding[] {
  const failing = requests.filter(
    r => r.timestampMs !== undefined && r.status >= 400 && r.status !== 401,
  );
  if (!steps.length || !failing.length) return [];

  const results: SilentApiFailureFinding[] = [];
  const seen = new Set<string>();

  for (const step of steps) {
    if (step.changed) continue;
    if (step.actionKind !== 'tap' && step.actionKind !== 'double-tap' && step.actionKind !== 'type') continue;

    const beforeSet = new Set(step.beforeLabels.map(l => l.trim().toLowerCase()).filter(Boolean));
    const newLabels = step.afterLabels
      .map(l => l.trim())
      .filter(l => l.length > 0 && !beforeSet.has(l.toLowerCase()));
    const showedFeedback = newLabels.some(l => UI_FEEDBACK_KEYWORDS_RE.test(l));
    if (showedFeedback) continue;

    const match = failing.find(
      r => r.timestampMs! >= step.startedAtMs - 500 && r.timestampMs! <= step.endedAtMs + 1500,
    );
    if (!match) continue;

    const opPath = match.matchedOp ?? fallbackOpKey(match.method, match.path);
    const dedupKey = `${step.route}|${step.actionLabel.toLowerCase()}|${opPath}|${match.status}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    results.push({
      stepIndex: step.stepIndex,
      route: step.route,
      stateId: step.stateId,
      actionKind: step.actionKind,
      actionLabel: step.actionLabel,
      method: match.method,
      path: match.path,
      status: match.status,
      durationMs: match.durationMs,
      screenshotRef: step.screenshotRef,
    });
  }

  return results;
}

export type UiHealthSnapshotEntry = {
  route: string;
  stateId: string;
  atMs: number;
  displayMode: string;
  health: BridgeUiHealth;
  screenshotRef?: string;
};

export type UiHealthAuditReport = {
  snapshotsCaptured: number;
  routesAudited: number;
  totals: {
    rawErrorTexts: number;
    stuckLoaders: number;
    brokenImages: number;
    clippedTexts: number;
    ellipsizedTexts: number;
  };
  rawErrorFindings: {route: string; stateId: string; displayMode: string; text: string; rect: [number, number, number, number]; screenshotRef?: string}[];
  stuckLoaderFindings: {route: string; stateId: string; displayMode: string; spinnerType: string; durationMs: number; screenshotRef?: string}[];
  brokenImageFindings: {route: string; stateId: string; displayMode: string; count: number; width: number; height: number; reason: string; screenshotRef?: string}[];
  clippedTextFindings: {route: string; stateId: string; displayMode: string; text: string; overflow: string; overflowsViewport: boolean; screenshotRef?: string}[];
};

/**
 * M6 Deterministic UI Health Analyzer: converts raw `ext.testingagent.uiHealth` snapshots into deduplicated
 * findings for raw error leakage, stuck loaders (>=5s across two snapshots on the same screen with 0 new requests),
 * broken visible images, and hard-clipped / viewport-overflowing text.
 */
export function evaluateUiHealthSnapshots(
  snapshots: UiHealthSnapshotEntry[],
  requests: CorrelatedRequest[] = [],
): UiHealthAuditReport {
  const routes = new Set<string>();
  const rawErrorFindings: UiHealthAuditReport['rawErrorFindings'] = [];
  const stuckLoaderFindings: UiHealthAuditReport['stuckLoaderFindings'] = [];
  const brokenImageFindings: UiHealthAuditReport['brokenImageFindings'] = [];
  const clippedTextFindings: UiHealthAuditReport['clippedTextFindings'] = [];

  const seenRaw = new Set<string>();
  const seenBroken = new Set<string>();
  const seenClipped = new Set<string>();
  const seenEllipsized = new Set<string>();
  const seenStuck = new Set<string>();
  let ellipsizedTexts = 0;

  // Track earliest spinner observation per (route, stateId, displayMode) for >=5s stuck-loader verification.
  const firstSpinnerByState = new Map<string, {atMs: number; spinnerType: string; screenshotRef?: string}>();

  const sorted = [...snapshots].sort((a, b) => a.atMs - b.atMs);
  for (const snap of sorted) {
    routes.add(snap.route);
    const h = snap.health;

    for (const err of h.rawErrorTexts.samples) {
      const key = `${snap.route}|${err.text.toLowerCase()}`;
      if (seenRaw.has(key)) continue;
      seenRaw.add(key);
      rawErrorFindings.push({
        route: snap.route,
        stateId: snap.stateId,
        displayMode: snap.displayMode,
        text: err.text,
        rect: err.rect,
        screenshotRef: snap.screenshotRef,
      });
    }

    for (const img of h.brokenImages.samples) {
      const bucket = `${snap.route}|${snap.displayMode}|${Math.round(img.rect[0] / 32)}|${Math.round(img.rect[1] / 32)}`;
      if (seenBroken.has(bucket)) continue;
      seenBroken.add(bucket);
      brokenImageFindings.push({
        route: snap.route,
        stateId: snap.stateId,
        displayMode: snap.displayMode,
        count: h.brokenImages.count,
        width: img.width,
        height: img.height,
        reason: img.reason,
        screenshotRef: snap.screenshotRef,
      });
    }

    for (const clip of h.clippedTexts.samples) {
      if (clip.overflow === 'ellipsis' && !clip.overflowsViewport) {
        const eKey = `${snap.route}|${snap.displayMode}|${clip.text.toLowerCase().slice(0, 48)}`;
        if (!seenEllipsized.has(eKey)) {
          seenEllipsized.add(eKey);
          ellipsizedTexts++;
        }
        continue;
      }
      const key = `${snap.route}|${snap.displayMode}|${clip.text.toLowerCase().slice(0, 48)}`;
      if (seenClipped.has(key)) continue;
      seenClipped.add(key);
      clippedTextFindings.push({
        route: snap.route,
        stateId: snap.stateId,
        displayMode: snap.displayMode,
        text: clip.text,
        overflow: clip.overflow,
        overflowsViewport: clip.overflowsViewport,
        screenshotRef: snap.screenshotRef,
      });
    }

    const spinnerKey = `${snap.route}|${snap.stateId}|${snap.displayMode}`;
    if (h.activeSpinners.count > 0) {
      const prev = firstSpinnerByState.get(spinnerKey);
      const spinnerType = h.activeSpinners.samples[0]?.type ?? 'Spinner';
      if (!prev) {
        firstSpinnerByState.set(spinnerKey, {atMs: snap.atMs, spinnerType, screenshotRef: snap.screenshotRef});
      } else if (snap.atMs - prev.atMs >= 5000 && !seenStuck.has(spinnerKey)) {
        const requestsBetween = requests.some(
          r => r.timestampMs !== undefined && r.timestampMs >= prev.atMs && r.timestampMs <= snap.atMs,
        );
        if (!requestsBetween) {
          seenStuck.add(spinnerKey);
          stuckLoaderFindings.push({
            route: snap.route,
            stateId: snap.stateId,
            displayMode: snap.displayMode,
            spinnerType: prev.spinnerType,
            durationMs: snap.atMs - prev.atMs,
            screenshotRef: snap.screenshotRef ?? prev.screenshotRef,
          });
        }
      }
    } else {
      firstSpinnerByState.delete(spinnerKey);
    }
  }

  return {
    snapshotsCaptured: snapshots.length,
    routesAudited: routes.size,
    totals: {
      rawErrorTexts: rawErrorFindings.length,
      stuckLoaders: stuckLoaderFindings.length,
      brokenImages: brokenImageFindings.length,
      clippedTexts: clippedTextFindings.length,
      ellipsizedTexts,
    },
    rawErrorFindings,
    stuckLoaderFindings,
    brokenImageFindings,
    clippedTextFindings,
  };
}
