import type {MonotonicStatusRule, TemporalTraceStep} from './temporal-invariants.ts';
import {evaluateTemporalInvariants} from './temporal-invariants.ts';
import type {Scenario, ScenarioCheck} from './scenario.ts';
import {scenarioRouteMatches} from './scenario.ts';

/**
 * W10 X5.3 — cross-device checks. Pure functions over per-device timelines: they see only what each device showed
 * (labels, routes), what each role typed and when, captured values and backend probe answers. They never see the
 * orchestrator's opinion of the run, so the scenario engine cannot grade itself.
 */

export type ScenarioTimelineEntry = {
  role: string;
  /** Scenario clock (ms since the run started). */
  atMs: number;
  kind: 'step' | 'observe' | 'barrier' | 'capture' | 'backend' | 'lifecycle' | 'expectation';
  stepId?: string;
  stepIndex?: number;
  /** `ui` step action (tap, type …) or lifecycle event. */
  action?: string;
  /** Text this role typed in a `type` step (synthetic only). */
  typed?: string;
  route?: string | null;
  /** Visible labels, in screen order (top to bottom). */
  labels?: string[];
  ok?: boolean;
  /** Captured or probed value. */
  name?: string;
  value?: number | string | boolean | null;
  error?: string;
  /** An `optional` step that did not complete and was skipped (W11). */
  skipped?: boolean;
};

export type ScenarioTimelines = Record<string, ScenarioTimelineEntry[]>;

export type CrossDeviceFinding = {
  family: 'cross-device';
  check: ScenarioCheck['kind'];
  checkId: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  /** Stable dedup key: check kind, id and the offending token or capture. */
  signature: string;
  message: string;
  roles: string[];
  evidence: {role: string; atMs: number; detail: string}[];
};

const finding = (c: {kind: ScenarioCheck['kind']; id: string}, severity: CrossDeviceFinding['severity'], key: string, message: string, roles: string[], evidence: CrossDeviceFinding['evidence']): CrossDeviceFinding =>
  ({family: 'cross-device', check: c.kind, checkId: c.id, severity, signature: `${c.kind}:${c.id}:${key}`, message, roles, evidence});

const observations = (t: ScenarioTimelines, role: string, route?: string) =>
  (t[role] ?? []).filter(e => e.labels && (e.kind === 'observe' || e.kind === 'step' || e.kind === 'expectation') && scenarioRouteMatches(route, e.route));

/** Tokens in one label list, in screen order; a token repeated across labels appears repeatedly. */
export function tokensOnScreen(labels: string[], pattern: string): string[] {
  const re = new RegExp(pattern, 'g');
  const out: string[] = [];
  for (const l of labels) for (const m of l.matchAll(re)) out.push(m[0]);
  return out;
}

/** What the sender typed that matches the token pattern, with the time each send completed. */
export function sentTokens(t: ScenarioTimelines, sender: string, pattern: string): {token: string; atMs: number}[] {
  const re = new RegExp(pattern);
  const out: {token: string; atMs: number}[] = [];
  for (const e of t[sender] ?? []) {
    if (e.kind !== 'step' || e.action !== 'type' || e.ok === false || !e.typed) continue;
    const m = re.exec(e.typed);
    if (m) out.push({token: m[0], atMs: e.atMs});
  }
  return out;
}

const firstSeen = (t: ScenarioTimelines, role: string, pattern: string, route?: string) => {
  const seen = new Map<string, number>();
  for (const e of observations(t, role, route)) {
    for (const tok of tokensOnScreen(e.labels!, pattern)) if (!seen.has(tok)) seen.set(tok, e.atMs);
  }
  return seen;
};

/** Delivery: every sent token reaches the receiver within `withinMs` of its send. */
export function checkDelivery(t: ScenarioTimelines, c: Extract<ScenarioCheck, {kind: 'delivery'}>): CrossDeviceFinding[] {
  const obs = observations(t, c.receiver, c.route);
  return sentTokens(t, c.sender, c.tokenPattern).flatMap(s => {
    const at = obs.find(e => e.atMs >= s.atMs && tokensOnScreen(e.labels!, c.tokenPattern).includes(s.token))?.atMs;
    if (at !== undefined && at - s.atMs <= c.withinMs) return [];
    return [finding(c, 'high', s.token, at !== undefined
      ? `${c.receiver} saw ${s.token} ${at - s.atMs} ms after ${c.sender} sent it (limit ${c.withinMs} ms)`
      : `${c.receiver} never saw ${s.token} sent by ${c.sender}`, [c.sender, c.receiver], [{role: c.sender, atMs: s.atMs, detail: `sent ${s.token}`}])];
  });
}

/** Order: first-seen order follows send order, and no thread screen shows them out of order. */
export function checkOrder(t: ScenarioTimelines, c: Extract<ScenarioCheck, {kind: 'order'}>): CrossDeviceFinding[] {
  const sent = sentTokens(t, c.sender, c.tokenPattern).map(s => s.token);
  const rank = new Map(sent.map((tok, i) => [tok, i]));
  const out: CrossDeviceFinding[] = [];
  for (const e of observations(t, c.receiver, c.route)) {
    const shown = [...new Set(tokensOnScreen(e.labels!, c.tokenPattern))].filter(tok => rank.has(tok)).map(tok => rank.get(tok)!);
    const ordered = c.newestFirst ? shown.every((r, i) => i === 0 || shown[i - 1] > r) : shown.every((r, i) => i === 0 || shown[i - 1] < r);
    if (!ordered) {
      out.push(finding(c, 'high', 'screen', `${c.receiver}'s screen shows ${shown.map(r => sent[r]).join(', ')} out of send order`, [c.sender, c.receiver], [{role: c.receiver, atMs: e.atMs, detail: (e.labels ?? []).join(' | ').slice(0, 300)}]));
      break;
    }
  }
  const seen = firstSeen(t, c.receiver, c.tokenPattern, c.route);
  const arrival = sent.filter(tok => seen.has(tok)).sort((a, b) => seen.get(a)! - seen.get(b)! || rank.get(a)! - rank.get(b)!);
  const inversions = arrival.findIndex((tok, i) => i > 0 && rank.get(arrival[i - 1])! > rank.get(tok)!);
  if (inversions > 0) out.push(finding(c, 'medium', 'arrival', `${c.receiver} first saw ${arrival[inversions]} before ${arrival[inversions - 1]}, against send order`, [c.sender, c.receiver],
    [{role: c.receiver, atMs: seen.get(arrival[inversions])!, detail: `first ${arrival[inversions]}`}]));
  return out;
}

/** Exactly once: no single screen of the receiver shows one token twice. */
export function checkExactlyOnce(t: ScenarioTimelines, c: Extract<ScenarioCheck, {kind: 'exactlyOnce'}>): CrossDeviceFinding[] {
  const flagged = new Set<string>();
  const out: CrossDeviceFinding[] = [];
  for (const e of observations(t, c.receiver, c.route)) {
    const counts = new Map<string, number>();
    for (const tok of tokensOnScreen(e.labels!, c.tokenPattern)) counts.set(tok, (counts.get(tok) ?? 0) + 1);
    for (const [tok, n] of counts) if (n > 1 && !flagged.has(tok)) {
      flagged.add(tok);
      out.push(finding(c, 'high', tok, `${c.receiver} sees ${tok} ${n} times on one screen (${e.route ?? 'unknown route'})`, [c.receiver], [{role: c.receiver, atMs: e.atMs, detail: `${n}x ${tok}`}]));
    }
  }
  return out;
}

/** Status never goes backwards on the observer's screens: the M8 `monotonicRules` evaluator over this timeline. */
export function checkMonotonic(t: ScenarioTimelines, c: Extract<ScenarioCheck, {kind: 'monotonic'}>): CrossDeviceFinding[] {
  const trace: TemporalTraceStep[] = observations(t, c.observer).map((e, i) => ({step: i, toRoute: e.route ?? '/unknown', observedLabels: e.labels}));
  const rule: MonotonicStatusRule = c.rule;
  const report = evaluateTemporalInvariants({trace, monotonicRules: [rule]});
  const obs = observations(t, c.observer);
  return report.violations.filter(v => v.kind === 'monotonicity').map(v => finding(c, 'high', rule.id, v.evidence, [c.observer],
    [{role: c.observer, atMs: obs[v.violatingStepIndex]?.atMs ?? -1, detail: v.formula}]));
}

/** Captured values by name (last capture wins), from every role's timeline. */
export function capturedValues(t: ScenarioTimelines): Map<string, number | string | boolean | null> {
  const out = new Map<string, number | string | boolean | null>();
  for (const entries of Object.values(t)) for (const e of entries) if (e.kind === 'capture' && e.name) out.set(e.name, e.value ?? null);
  return out;
}

/** Counters and balances: Σ coefficient × (after − before) equals the expected sum. */
export function checkConservation(t: ScenarioTimelines, c: Extract<ScenarioCheck, {kind: 'conservation'}>): CrossDeviceFinding[] {
  const values = capturedValues(t);
  const missing = c.terms.flatMap(term => [term.before, term.after]).filter(n => typeof values.get(n) !== 'number');
  if (missing.length) return [finding(c, 'medium', 'missing', `Conservation ${c.id} cannot be judged: no numeric capture for ${[...new Set(missing)].join(', ')}`, [], [])];
  const sum = c.terms.reduce((acc, term) => acc + term.coefficient * ((values.get(term.after) as number) - (values.get(term.before) as number)), 0);
  if (Math.abs(sum - c.expectedSum) <= c.tolerance) return [];
  return [finding(c, 'critical', 'sum', `Conservation ${c.id} broken: Σ = ${sum}, expected ${c.expectedSum}${c.tolerance ? ` ± ${c.tolerance}` : ''} (${c.terms.map(term => `${term.coefficient}×(${term.after}−${term.before})`).join(' + ')})`, [],
    c.terms.map(term => ({role: '-', atMs: -1, detail: `${term.before}=${values.get(term.before)} ${term.after}=${values.get(term.after)}`})))];
}

/** A number on any screen of the listed roles never drops below zero. */
export function checkNonNegative(t: ScenarioTimelines, c: Extract<ScenarioCheck, {kind: 'nonNegative'}>): CrossDeviceFinding[] {
  const re = new RegExp(c.pattern);
  const roles = c.roles ?? Object.keys(t);
  for (const role of roles) for (const e of observations(t, role, c.route)) for (const l of e.labels!) {
    const m = re.exec(l);
    const n = m ? Number(String(m[1]).replace(/[,\s]/g, '')) : NaN;
    if (Number.isFinite(n) && n < 0) return [finding(c, 'critical', role, `${role} sees a negative value (${n}) in "${l.slice(0, 120)}"`, [role], [{role, atMs: e.atMs, detail: l.slice(0, 200)}])];
  }
  const values = capturedValues(t);
  for (const name of c.captures) {
    const v = values.get(name);
    if (typeof v === 'number' && v < 0) return [finding(c, 'critical', name, `Captured ${name} is negative (${v})`, [], [{role: '-', atMs: -1, detail: `${name}=${v}`}])];
  }
  return [];
}

const stepTime = (t: ScenarioTimelines, ref: {role: string; step: string}) =>
  (t[ref.role] ?? []).find(e => (e.kind === 'step' || e.kind === 'lifecycle' || e.kind === 'barrier' || e.kind === 'capture') && e.stepId === ref.step)?.atMs;

/** Offline catch-up: what was sent while the receiver was away arrives after it returns, once, in order, within T. */
export function checkOfflineCatchUp(t: ScenarioTimelines, c: Extract<ScenarioCheck, {kind: 'offlineCatchUp'}>): CrossDeviceFinding[] {
  const off = stepTime(t, c.offlineAt), on = stepTime(t, c.onlineAt);
  if (off === undefined || on === undefined) return [finding(c, 'medium', 'window', `Offline window ${c.offlineAt.step}..${c.onlineAt.step} was not reached by ${c.receiver}`, [c.receiver], [])];
  const during = sentTokens(t, c.sender, c.tokenPattern).filter(s => s.atMs >= off && s.atMs <= on);
  const out: CrossDeviceFinding[] = [];
  if (!during.length) return [finding(c, 'medium', 'nothing-sent', `${c.sender} sent nothing while ${c.receiver} was away`, [c.sender], [])];
  const after = observations(t, c.receiver, c.route).filter(e => e.atMs >= on);
  const seenAt = new Map<string, number>();
  for (const e of after) for (const tok of tokensOnScreen(e.labels!, c.tokenPattern)) if (!seenAt.has(tok)) seenAt.set(tok, e.atMs);
  for (const s of during) {
    const at = seenAt.get(s.token);
    if (at === undefined || at - on > c.withinMs)
      out.push(finding(c, 'high', s.token, at === undefined ? `${c.receiver} never caught up on ${s.token} after returning` : `${c.receiver} caught up on ${s.token} ${at - on} ms after returning (limit ${c.withinMs} ms)`, [c.sender, c.receiver], [{role: c.sender, atMs: s.atMs, detail: `sent ${s.token} while away`}]));
  }
  for (const e of after) {
    const toks = tokensOnScreen(e.labels!, c.tokenPattern).filter(tok => during.some(s => s.token === tok));
    const dup = toks.find((tok, i) => toks.indexOf(tok) !== i);
    if (dup) { out.push(finding(c, 'high', `dup:${dup}`, `${c.receiver} shows ${dup} twice after catching up`, [c.receiver], [{role: c.receiver, atMs: e.atMs, detail: toks.join(', ')}])); break; }
    const ranks = [...new Set(toks)].map(tok => during.findIndex(s => s.token === tok));
    if (ranks.some((r, i) => i > 0 && ranks[i - 1] > r)) { out.push(finding(c, 'high', 'order', `${c.receiver} shows caught-up messages out of order: ${[...new Set(toks)].join(', ')}`, [c.receiver], [{role: c.receiver, atMs: e.atMs, detail: toks.join(', ')}])); break; }
  }
  return out;
}

/** Two (or more) buyers and one item: exactly one success; the others see the specified refusal (a decoy, not a bug). */
export function checkSingleWinner(t: ScenarioTimelines, c: Extract<ScenarioCheck, {kind: 'singleWinner'}>): CrossDeviceFinding[] {
  const lower = (s: string) => s.toLowerCase();
  const outcome = c.buyers.map(b => {
    const at = stepTime(t, b);
    const window = observations(t, b.role).filter(e => at !== undefined && e.atMs >= at && e.atMs - at <= c.withinMs);
    const success = window.find(e => e.labels!.some(l => lower(l).includes(lower(c.successText))));
    const failure = c.failureText ? window.find(e => e.labels!.some(l => lower(l).includes(lower(c.failureText!)))) : undefined;
    return {role: b.role, at, success, failure};
  });
  const winners = outcome.filter(o => o.success);
  if (winners.length === 1) {
    const silent = outcome.filter(o => !o.success && c.failureText && !o.failure);
    return silent.map(o => finding(c, 'medium', `silent:${o.role}`, `${o.role} lost the race but never saw "${c.failureText}"`, [o.role], []));
  }
  if (winners.length === 0) return [finding(c, 'high', 'none', `No buyer saw "${c.successText}"`, c.buyers.map(b => b.role), [])];
  return [finding(c, 'critical', 'many', `${winners.length} buyers saw "${c.successText}" for one item: ${winners.map(w => w.role).join(', ')}`, winners.map(w => w.role),
    winners.map(w => ({role: w.role, atMs: w.success!.atMs, detail: c.successText})))];
}

/** Run one check. */
export function runScenarioCheck(t: ScenarioTimelines, c: ScenarioCheck): CrossDeviceFinding[] {
  switch (c.kind) {
    case 'delivery': return checkDelivery(t, c);
    case 'order': return checkOrder(t, c);
    case 'exactlyOnce': return checkExactlyOnce(t, c);
    case 'monotonic': return checkMonotonic(t, c);
    case 'conservation': return checkConservation(t, c);
    case 'nonNegative': return checkNonNegative(t, c);
    case 'offlineCatchUp': return checkOfflineCatchUp(t, c);
    case 'singleWinner': return checkSingleWinner(t, c);
  }
}

/** Every declared check of a scenario, over its timelines. */
export function evaluateScenarioChecks(scenario: Pick<Scenario, 'checks'>, t: ScenarioTimelines): {checkId: string; kind: ScenarioCheck['kind']; passed: boolean; findings: CrossDeviceFinding[]}[] {
  return scenario.checks.map(c => {
    const findings = runScenarioCheck(t, c);
    return {checkId: c.id, kind: c.kind, passed: findings.length === 0, findings};
  });
}
