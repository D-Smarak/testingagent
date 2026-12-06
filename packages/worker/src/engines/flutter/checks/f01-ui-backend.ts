/**
 * Family 1 — UI against backend: what the screen says against the API responses it depends on.
 * Plants: error shown on a success; "no items" with data; count differs from list; "offline" while requests succeed.
 * Decoys: a deliberate empty state with an empty API list; a validation hint; a paginated count that matches `total`;
 * an offline banner while requests really fail.
 */
import {routeShape} from '../../../../../contracts/src/finding-rank.ts';
import {parseLooseNumber} from '../explore-missions.ts';
import type {CheckFinding, DriverObservation} from '../explore-driver.ts';
import type {ExploreStepAction} from '../explore-graph.ts';
import {describeControl, endpointShape, parseNetworkLogLine, safeLabel} from '../finding-text.ts';
import {dedupe, finding, type ApiFact, type CheckFamily, type FactfulActResult} from './common.ts';

export const UI_BACKEND = 'ui-backend';

export type UiBackendInput = {route: string | null; step: number; labels: string[]; api: ApiFact[]};

/** Load/operation failure phrases (not field validation: "required", "invalid email" are specified hints). */
const FAILURE_RE = /\b(?:something went wrong|failed to (?:load|fetch|save|send|update)|could ?n[o']t (?:load|fetch|save|send)|unable to (?:load|fetch|save|send)|an error (?:has )?occurred|error (?:loading|fetching)|server error|request failed)\b/i;
const EMPTY_RE = /^(?:no (?:items?|results?|orders?|products?|messages?|data|records?|posts?|notifications?)(?: (?:yet|found|here))?|nothing (?:here|to show|found)|(?:the )?list is empty|0 (?:items?|results?|orders?|products?))[.!]?$/i;
const OFFLINE_RE = /\b(?:you(?:'re| are) offline|no internet(?: connection)?|no (?:network )?connection|check your (?:internet|connection)|offline mode)\b/i;
const COUNT_RE = /^(?:.*?\(\s*([\d०-९]+)\s*\)|([\d०-९][\d०-९,]*)\s+(?:items?|results?|orders?|products?|messages?|posts?|records?))$/i;

const ok = (a: ApiFact) => a.status >= 200 && a.status < 300 && !a.networkError;
const failed = (a: ApiFact) => a.networkError || a.status === 0 || a.status >= 500;

export function detectUiBackend(input: UiBackendInput): CheckFinding[] {
  const {route, step, api} = input;
  if (!api.length) return []; // nothing to compare against: never guess
  const labels = input.labels.map(l => l.trim()).filter(Boolean);
  const out: CheckFinding[] = [];
  const allOk = api.every(ok);
  const lists = api.filter(a => ok(a) && a.method.toUpperCase() === 'GET' && typeof a.itemCount === 'number');

  const where = routeShape(route);
  // D-42: quote only the matched app phrase, never the rest of the label (it may carry user content).
  const failure = labels.map(l => FAILURE_RE.exec(l)?.[0]).find(Boolean);
  if (failure && allOk) {
    out.push(finding(UI_BACKEND, 'error-on-success', 'high', `${where} showed a failure message ("${failure}") while all ${api.length} API responses in the same step succeeded`, route, step, failure.toLowerCase()));
  }
  const empty = labels.find(l => EMPTY_RE.test(l));
  const withData = lists.find(a => (a.total ?? a.itemCount ?? 0) > 0);
  if (empty && withData) {
    out.push(finding(UI_BACKEND, 'empty-with-data', 'high', `${where} showed "${empty.slice(0, 60)}" while ${withData.method} ${endpointShape(withData.pathShape)} returned ${withData.itemCount} item(s)`, route, step, endpointShape(withData.pathShape)));
  }
  // Count shown vs list returned: only when exactly one list response is on the screen (no guessing which one).
  if (lists.length === 1) {
    const list = lists[0];
    for (const l of labels) {
      const m = COUNT_RE.exec(l);
      if (!m) continue;
      const shown = parseLooseNumber(m[1] ?? m[2]);
      const expected = list.total ?? list.itemCount!;
      if (shown === undefined || shown === expected) continue;
      // A partial page shows the page size only when the server gave no total; both agree then.
      if (list.total === undefined && shown === list.itemCount) continue;
      const name = m[1] !== undefined ? safeLabel(l.slice(0, l.lastIndexOf('(')).trim()) : safeLabel(l.replace(/^[\d०-९,]+\s+/, ''));
      const shape = endpointShape(list.pathShape);
      out.push(finding(UI_BACKEND, 'count-mismatch', 'medium', `${name ? `The "${name}" count` : 'A count'} on ${where} showed ${shown}; ${list.method} ${shape} returned ${expected}`, route, step, `${shape} ${name ?? 'count'}`));
      break;
    }
  }
  const offline = labels.map(l => OFFLINE_RE.exec(l)?.[0]).find(Boolean);
  if (offline && api.some(ok) && !api.some(failed)) {
    out.push(finding(UI_BACKEND, 'offline-while-online', 'medium', `${where} showed "${offline}" while API requests in the same step succeeded`, route, step, offline.toLowerCase()));
  }
  return dedupe(out);
}

// ---------------------------------------------------------------------------------------------------------------
// D-42: API health seen from the app side (HTTP errors per action, identical repeated requests, slow responses).
// ---------------------------------------------------------------------------------------------------------------

/**
 * One HTTP exchange attributed to a screen. `group` is the screen visit or step the request belongs to (requests in
 * the same group are compared for repeats). `identity` tells identical requests apart (a digest of the exact target);
 * without it, only endpoints with no parameter segment are compared. `trigger` is an already-masked description of the
 * action that preceded the request ("Tapping the \"Send\" button"); without it the request is attributed to the screen.
 */
export type ApiEvent = {route: string | null; step: number; group: string; method: string; endpoint: string; status?: number; ms?: number;
  atMs?: number; identity?: string; trigger?: string};

export type ApiHealthOptions = {slowMs?: number; verySlowMs?: number; repeatWindowMs?: number};

const secs = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Deterministic API-health findings from app-side request facts:
 *  - `http-error`: an action (or a screen load) got HTTP 5xx (high) or 4xx other than 401 (medium) from an endpoint.
 *  - `repeated-request`: the same request (same method and exact target) sent 2+ times in one screen visit or step,
 *    within `repeatWindowMs` when times are known. GET: low (medium at 4+); a repeated change request: medium.
 *  - `slow-response`: a response that took `slowMs` (default 3 s; low) or `verySlowMs` (default 8 s; medium).
 * Endpoints are shapes (`endpointShape`), so the same defect on another id merges. Wording states what was observed.
 */
export function detectApiHealth(events: readonly ApiEvent[], opts: ApiHealthOptions = {}): CheckFinding[] {
  const slowMs = opts.slowMs ?? 3000, verySlowMs = opts.verySlowMs ?? 8000, windowMs = opts.repeatWindowMs ?? 3000;
  const out: CheckFinding[] = [];
  const lead = (e: ApiEvent) => (e.trigger ? `${e.trigger} on ${routeShape(e.route)}` : `While ${routeShape(e.route)} was showing, the app`);

  // HTTP errors: one finding per (route, method endpoint, status class); the count is how often it was seen.
  const errors = new Map<string, {e: ApiEvent; n: number}>();
  for (const e of events) {
    if (e.status === undefined || e.status < 400 || e.status === 401) continue;
    const endpoint = endpointShape(e.endpoint);
    const k = `${routeShape(e.route)}|${e.method} ${endpoint}|${Math.floor(e.status / 100)}`;
    const cur = errors.get(k);
    if (cur) { cur.n++; if (!cur.e.trigger && e.trigger) cur.e = {...e, endpoint}; } else errors.set(k, {e: {...e, endpoint}, n: 1});
  }
  for (const {e, n} of errors.values()) {
    out.push(finding(UI_BACKEND, 'http-error', e.status! >= 500 ? 'high' : 'medium',
      `${lead(e)} ${e.trigger ? 'was followed by' : 'got'} HTTP ${e.status} from ${e.method} ${e.endpoint}${n > 1 ? ` (${n} times)` : ''}`, e.route, e.step, `${e.method} ${e.endpoint} ${e.status}`));
  }

  // Identical repeated requests in one screen visit / step.
  const byGroup = new Map<string, ApiEvent[]>();
  for (const e of events) {
    const endpoint = endpointShape(e.endpoint);
    const id = e.identity ?? (endpoint.includes(':') || endpoint.includes('{') ? undefined : `${e.method} ${endpoint}`);
    if (!id || (e.status !== undefined && e.status >= 400)) continue; // failing repeats are retries: http-error covers them
    const k = `${e.group}|${id}`;
    byGroup.set(k, [...(byGroup.get(k) ?? []), {...e, endpoint}]);
  }
  for (const list of byGroup.values()) {
    if (list.length < 2) continue;
    const timed = list.filter(e => e.atMs !== undefined).sort((a, b) => a.atMs! - b.atMs!);
    let n = list.length, spanMs: number | undefined;
    if (timed.length === list.length) {
      // Largest run of identical requests inside the window.
      let best = 1, bestSpan = 0;
      for (let i = 0, j = 0; j < timed.length; j++) {
        while (timed[j].atMs! - timed[i].atMs! > windowMs) i++;
        if (j - i + 1 > best) { best = j - i + 1; bestSpan = timed[j].atMs! - timed[i].atMs!; }
      }
      n = best; spanMs = bestSpan;
    }
    if (n < 2) continue;
    const e = list[0];
    const change = MUTATING.has(e.method.toUpperCase());
    const sev = change ? 'medium' : n >= 4 ? 'medium' : 'low';
    out.push(finding(UI_BACKEND, 'repeated-request', sev,
      `${lead(e)} ${e.trigger ? 'was followed by' : 'sent'} ${n} identical ${e.method} ${e.endpoint} requests${spanMs !== undefined ? ` within ${secs(spanMs)}` : ' in one step'}`,
      e.route, e.step, `${e.method} ${e.endpoint}`));
  }

  // Slow responses: one per (route, method endpoint), reporting the slowest.
  const slow = new Map<string, {e: ApiEvent; n: number}>();
  for (const e of events) {
    if (!e.ms || e.ms < slowMs) continue;
    const endpoint = endpointShape(e.endpoint);
    const k = `${routeShape(e.route)}|${e.method} ${endpoint}`;
    const cur = slow.get(k);
    if (!cur) slow.set(k, {e: {...e, endpoint}, n: 1});
    else { cur.n++; if (e.ms > cur.e.ms!) cur.e = {...e, endpoint}; }
  }
  for (const {e, n} of slow.values()) {
    out.push(finding(UI_BACKEND, 'slow-response', e.ms! >= verySlowMs ? 'medium' : 'low',
      `${e.method} ${e.endpoint} took ${secs(e.ms!)} to respond${e.status ? ` (HTTP ${e.status})` : ''} on ${routeShape(e.route)}${n > 1 ? ` (slowest of ${n} responses over ${secs(slowMs)})` : ''}`,
      e.route, e.step, `${e.method} ${e.endpoint}`));
  }
  return dedupe(out);
}

/** A driver step described without user content, as the start of a sentence ("Tapping the \"Send\" button"). */
export function describeStep(step: ExploreStepAction, before?: DriverObservation): string {
  switch (step.kind) {
    case 'tap': case 'double-tap': case 'long-press': {
      const kind = before?.actions.find(a => a.id === step.actionId)?.kind ?? 'button';
      const verb = step.kind === 'tap' ? 'Tapping' : step.kind === 'double-tap' ? 'Double-tapping' : 'Long-pressing';
      return `${verb} ${describeControl(step.label, kind)}`;
    }
    case 'type': return `Typing into ${describeControl(step.label, 'textField')}`;
    case 'scroll': return `Scrolling ${step.direction.toLowerCase()}`;
    case 'swipe': return `Swiping ${step.direction.toLowerCase()}`;
    case 'pull-to-refresh': return 'Pulling to refresh';
    case 'ime-submit': return 'Submitting from the keyboard';
    case 'back': return 'Pressing back';
    case 'hide-keyboard': return 'Hiding the keyboard';
    case 'open-link': return 'Opening a deep link';
    case 'relaunch': return 'Relaunching the app';
  }
}

/** A recorded explorer step, enough to say which action a logged request followed. */
export type TimedStep = {route: string; stepIndex: number; actionKind: string; actionLabel: string; startedAtMs: number; endedAtMs: number};

/**
 * App-side HTTP lines in a pid-scoped `-v epoch` logcat (`<sec.ms> pid tid L tag: … GET /path … 200 … 123 ms`), each
 * attributed to the route of the last `TA_ROUTE` line and grouped per screen visit. A request that falls inside a
 * recorded step's window on that route (from 0.5 s before the step to 1.5 s after it) is attributed to that step's
 * action. Lines without a timestamp, or older than `sinceSec`, are ignored. Query strings and ids never leave here.
 */
export function apiEventsFromAppLog(appLog: string, sinceSec: number, steps: readonly TimedStep[] = []): ApiEvent[] {
  const out: ApiEvent[] = [];
  let route: string | null = null, visit = 0;
  for (const raw of appLog.split('\n')) {
    const ts = Number(raw.trim().split(/\s+/, 1)[0]);
    if (!Number.isFinite(ts) || ts < sinceSec) continue;
    const r = /\bTA_ROUTE (\S{1,200})/.exec(raw);
    if (r) { if (routeShape(r[1]) !== routeShape(route)) visit++; route = r[1]; continue; }
    if (/testingagent request method=/.test(raw)) continue; // backend access lines are read elsewhere
    const ev = parseNetworkLogLine(raw);
    if (!ev) continue;
    const atMs = Math.round(ts * 1000);
    const st = steps.find(s => routeShape(s.route) === routeShape(route) && atMs >= s.startedAtMs - 500 && atMs <= s.endedAtMs + 1500);
    const trigger = st ? describeTiming(st) : undefined;
    out.push({route, step: st?.stepIndex ?? 0, group: `visit-${visit}`, method: ev.method, endpoint: ev.endpoint, identity: ev.identity, atMs,
      ...(ev.status !== undefined ? {status: ev.status} : {}), ...(ev.ms !== undefined ? {ms: ev.ms} : {}), ...(trigger ? {trigger} : {})});
  }
  return out;
}

const OTHER_STEPS: Record<string, string> = {
  back: 'Pressing back', 'pull-to-refresh': 'Pulling to refresh', relaunch: 'Relaunching the app', scroll: 'Scrolling', swipe: 'Swiping',
  'open-link': 'Opening a deep link', 'ime-submit': 'Submitting from the keyboard', 'hide-keyboard': 'Hiding the keyboard',
};

/** A recorded step described without user content; undefined for a kind it does not know. */
function describeTiming(s: TimedStep): string | undefined {
  const base = {actionId: '', label: s.actionLabel, center: [0, 0] as [number, number]};
  if (s.actionKind === 'type') return describeStep({kind: 'type', ...base, text: ''});
  if (s.actionKind === 'tap' || s.actionKind === 'double-tap' || s.actionKind === 'long-press') return describeStep({kind: s.actionKind, ...base});
  return OTHER_STEPS[s.actionKind];
}

export const uiBackendFamily: CheckFamily<UiBackendInput> = {
  n: 1, family: UI_BACKEND, title: 'UI against backend',
  analyze: detectUiBackend,
  createCheck: () => {
    const seen = new Set<string>();
    return {
      family: UI_BACKEND,
      onAct(step, result, before, after, index) {
        const facts: ApiFact[] = (result as FactfulActResult).apiFacts
          ?? (result.apiOps ?? []).map(o => ({method: o.method, pathShape: o.pathShape, status: o.status, ms: o.ms}));
        const trigger = describeStep(step, before);
        // Requests made during the action belong to the screen it was taken on. Status 0 means "not logged".
        const events: ApiEvent[] = facts.map(f => ({route: before.route, step: index, group: `step-${index}`, method: f.method.toUpperCase(),
          endpoint: f.pathShape, ...(f.status ? {status: f.status} : {}), ...(f.ms ? {ms: f.ms} : {}), ...(f.atMs !== undefined ? {atMs: f.atMs} : {}), trigger}));
        const found = [...detectUiBackend({route: after.route, step: index, labels: after.labels, api: facts}), ...detectApiHealth(events)]
          .filter(f => !seen.has(f.signature));
        for (const f of found) seen.add(f.signature);
        return found;
      },
    };
  },
};
