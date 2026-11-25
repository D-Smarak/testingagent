import {z} from 'zod';
import {severitySchema} from './incident.ts';
import {routePrefixScore} from './target-knowledge.ts';

type Severity = z.infer<typeof severitySchema>;

/**
 * M8 Phase 8D: Bombadil-style Temporal UI Invariant Evaluator (pure, zero side effects).
 *
 * Checks cross-step safety (`Always`), bounded-liveness (`Eventually within K steps / T ms`),
 * and monotonicity properties across mobile exploration traces, `uiHealth` snapshots, and
 * correlated API observations — both post-run across all strategies and live mid-walk in `fast-check`.
 */

export const monotonicStatusRuleSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  /** Route or prefix (`/*` supported) where this status progression applies. */
  routePattern: z.string().regex(/^\/[A-Za-z0-9_./:{}-]{0,160}\*?$/),
  /** Ordered status tokens from lowest rank to highest rank (e.g. `['sent', 'delivered', 'read']`). */
  orderedStates: z.array(z.string().min(1).max(60)).min(2).max(10),
  severity: severitySchema.default('P1'),
  title: z.string().min(4).max(180),
  brdCitation: z.string().max(240).optional(),
});
export type MonotonicStatusRule = z.infer<typeof monotonicStatusRuleSchema>;

export type TemporalTraceStep = {
  step?: number;
  fromRoute?: string;
  toRoute?: string;
  fromState?: string;
  toState?: string;
  action?: {kind?: string; label?: string; count?: number};
  changed?: boolean;
  foregroundLost?: boolean;
  defects?: string[];
  /** Optional observed UI labels on the landed screen for live monotonicity checks. */
  observedLabels?: string[];
  hasSpinner?: boolean;
  rawErrorText?: string;
};

export type TemporalInvariantViolation = {
  propertyId: string;
  kind: 'safety' | 'bounded-liveness' | 'monotonicity';
  formula: string;
  severity: Severity;
  route: string;
  violatingStepIndex: number;
  windowStartStepIndex: number;
  evidence: string;
  brdCitation?: string;
};

export type TemporalPropertySummary = {
  id: string;
  kind: 'safety' | 'bounded-liveness' | 'monotonicity';
  formula: string;
  status: 'passed' | 'failed';
  violationCount: number;
};

export type TemporalInvariantReport = {
  checkedProperties: number;
  passedProperties: number;
  failedProperties: number;
  properties: TemporalPropertySummary[];
  violations: TemporalInvariantViolation[];
};

const ROOT_ROUTES = new Set(['/', '/home', '/welcome', '/splash', '/unknown']);
const RAW_ERR_RE = /\b(?:type 'Null' is not a subtype|RangeError|FormatException|NoSuchMethodError|Unhandled Exception|Null check operator used on a null value|RenderFlex overflowed)\b/i;

function matchRoute(pattern: string, route: string): boolean {
  return routePrefixScore([pattern], route) > 0;
}

function findStepForRoute(trace: TemporalTraceStep[], route: string, preferredLabel?: string): number {
  if (preferredLabel) {
    const low = preferredLabel.toLowerCase();
    const exact = trace.findIndex(s => (s.fromRoute === route || s.toRoute === route) && String(s.action?.label ?? '').toLowerCase().includes(low));
    if (exact >= 0) return exact;
  }
  const idx = trace.findIndex(s => s.toRoute === route || s.fromRoute === route);
  return idx >= 0 ? idx : 0;
}

function highestStatusRank(labels: string[], orderedStates: string[]): {rank: number; token: string} | undefined {
  const joined = labels.join(' \n ').toLowerCase();
  if (!joined.trim()) return undefined;
  let best: {rank: number; token: string} | undefined;
  for (let i = 0; i < orderedStates.length; i++) {
    const token = orderedStates[i];
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-z0-9])${escaped.toLowerCase()}(?:$|[^a-z0-9])`);
    if (re.test(joined)) best = {rank: i, token};
  }
  return best;
}

/**
 * Evaluate Bombadil-style temporal safety, bounded-liveness, and monotonicity invariants across
 * a completed exploration trace + `uiHealth` + correlated silent API failure artifacts.
 */
export function evaluateTemporalInvariants(opts: {
  trace: TemporalTraceStep[];
  uiHealth?: {
    rawErrorFindings?: {route: string; sample?: string; text?: string; count?: number}[];
    stuckLoaderFindings?: {route: string; durationMs?: number; count?: number}[];
  } | null;
  silentApiFailures?: {route: string; actionLabel: string; method: string; path: string; status: number}[] | null;
  monotonicRules?: MonotonicStatusRule[] | null;
  /** Optional map of stateId -> sampleLabels (from ScreenGraph nodes) for post-run monotonicity checks. */
  stateLabels?: Map<string, string[]> | Record<string, string[]>;
}): TemporalInvariantReport {
  const trace = Array.isArray(opts.trace) ? opts.trace : [];
  const monotonicRules = Array.isArray(opts.monotonicRules) ? opts.monotonicRules : [];
  const violations: TemporalInvariantViolation[] = [];

  const getLabels = (step: TemporalTraceStep): string[] => {
    if (Array.isArray(step.observedLabels) && step.observedLabels.length) return step.observedLabels;
    const sid = step.toState;
    if (!sid || !opts.stateLabels) return [];
    if (opts.stateLabels instanceof Map) return opts.stateLabels.get(sid) ?? [];
    return opts.stateLabels[sid] ?? [];
  };

  // 1. Bounded Liveness: no-infinite-spinner
  const seenStuckRoutes = new Set<string>();
  for (const stuck of opts.uiHealth?.stuckLoaderFindings ?? []) {
    if (seenStuckRoutes.has(stuck.route)) continue;
    seenStuckRoutes.add(stuck.route);
    const idx = findStepForRoute(trace, stuck.route);
    violations.push({
      propertyId: 'no-infinite-spinner',
      kind: 'bounded-liveness',
      formula: 'G (spinner(r) -> F[<=5s] (!spinner(r) | routeChange | errorState))',
      severity: 'P1',
      route: stuck.route,
      violatingStepIndex: idx,
      windowStartStepIndex: idx,
      evidence: `Loading indicator remained stuck on ${stuck.route} for ${stuck.durationMs ?? '>=5000'} ms without completing or showing an error.`,
    });
  }
  let spinnerStreak = 0;
  let spinnerStart = 0;
  let spinnerRoute = '';
  for (let i = 0; i < trace.length; i++) {
    const s = trace[i];
    const r = String(s.toRoute ?? s.fromRoute ?? '/unknown');
    if (s.hasSpinner && !s.changed && (spinnerStreak === 0 || r === spinnerRoute)) {
      if (spinnerStreak === 0) {
        spinnerStart = i;
        spinnerRoute = r;
      }
      spinnerStreak++;
      if (spinnerStreak >= 3 && !seenStuckRoutes.has(r)) {
        seenStuckRoutes.add(r);
        violations.push({
          propertyId: 'no-infinite-spinner',
          kind: 'bounded-liveness',
          formula: 'G (spinner(r) -> F[<=3 steps] (!spinner(r) | routeChange | errorState))',
          severity: 'P1',
          route: r,
          violatingStepIndex: i,
          windowStartStepIndex: spinnerStart,
          evidence: `Spinner persisted unchanged across ${spinnerStreak} consecutive steps on ${r}.`,
        });
      }
    } else {
      spinnerStreak = 0;
    }
  }

  // 2. Safety: no-foreground-escape (consecutive unrecovered escapes or run ending outside app)
  let fgLostStreak = 0;
  let fgLostStart = 0;
  const fgRoutes = new Set<string>();
  for (let i = 0; i < trace.length; i++) {
    const s = trace[i];
    const r = String(s.fromRoute ?? s.toRoute ?? '/unknown');
    if (s.foregroundLost) {
      if (fgLostStreak === 0) fgLostStart = i;
      fgLostStreak++;
      if ((fgLostStreak >= 2 || i === trace.length - 1) && !fgRoutes.has(r)) {
        fgRoutes.add(r);
        violations.push({
          propertyId: 'no-foreground-escape',
          kind: 'safety',
          formula: 'G (inAppAction -> F[<=1] foregroundInApp)',
          severity: 'P2',
          route: r,
          violatingStepIndex: i,
          windowStartStepIndex: fgLostStart,
          evidence: `App left foreground on ${r} (step #${i + 1}) and failed to recover immediately.`,
        });
      }
    } else {
      fgLostStreak = 0;
    }
  }

  // 3. Safety: no-silent-error-swallow
  const seenSilent = new Set<string>();
  for (const sf of opts.silentApiFailures ?? []) {
    const k = `${sf.route}|${sf.method}|${sf.path}|${sf.status}`;
    if (seenSilent.has(k)) continue;
    seenSilent.add(k);
    const idx = findStepForRoute(trace, sf.route, sf.actionLabel);
    violations.push({
      propertyId: 'no-silent-error-swallow',
      kind: 'safety',
      formula: 'G ((tap & http4xx5xx) -> (uiChanged | visibleErrorFeedback))',
      severity: sf.status >= 500 ? 'P1' : 'P2',
      route: sf.route,
      violatingStepIndex: idx,
      windowStartStepIndex: idx,
      evidence: `Tap "${sf.actionLabel}" on ${sf.route} triggered ${sf.method} ${sf.path} (HTTP ${sf.status}) with zero UI change or error banner.`,
    });
  }

  // 4. Bounded Liveness: no-navigation-trap (>= 3 consecutive no-op Back presses on same non-root route)
  let backStreak = 0;
  let backStart = 0;
  let backRoute = '';
  const trappedRoutes = new Set<string>();
  for (let i = 0; i < trace.length; i++) {
    const s = trace[i];
    const fromR = String(s.fromRoute ?? '/unknown');
    const toR = String(s.toRoute ?? fromR);
    if (s.action?.kind === 'back' && !s.changed && fromR === toR && !ROOT_ROUTES.has(fromR)) {
      if (backStreak === 0 || fromR !== backRoute) {
        backStreak = 1;
        backStart = i;
        backRoute = fromR;
      } else {
        backStreak++;
      }
      if (backStreak >= 3 && !trappedRoutes.has(fromR)) {
        trappedRoutes.add(fromR);
        violations.push({
          propertyId: 'no-navigation-trap',
          kind: 'bounded-liveness',
          formula: 'G (back(nonRoot) -> F[<=3] (routeChange | stateChange))',
          severity: 'P2',
          route: fromR,
          violatingStepIndex: i,
          windowStartStepIndex: backStart,
          evidence: `Pressing Back ${backStreak} consecutive times on non-root route ${fromR} left state unchanged (navigation trap / dead end).`,
        });
      }
    } else {
      backStreak = 0;
    }
  }

  // 5. Safety: no-raw-error-leak
  const rawErrRoutes = new Set<string>();
  for (const r of opts.uiHealth?.rawErrorFindings ?? []) {
    if (rawErrRoutes.has(r.route)) continue;
    rawErrRoutes.add(r.route);
    const idx = findStepForRoute(trace, r.route);
    violations.push({
      propertyId: 'no-raw-error-leak',
      kind: 'safety',
      formula: 'G (!rawDeveloperExceptionVisible)',
      severity: 'P1',
      route: r.route,
      violatingStepIndex: idx,
      windowStartStepIndex: idx,
      evidence: `Raw developer error text rendered on ${r.route}: "${String(r.sample ?? r.text ?? '').slice(0, 140)}".`,
    });
  }
  for (let i = 0; i < trace.length; i++) {
    const s = trace[i];
    const r = String(s.toRoute ?? s.fromRoute ?? '/unknown');
    const sample = s.rawErrorText || (s.observedLabels ?? []).find(l => RAW_ERR_RE.test(l));
    if (sample && !rawErrRoutes.has(r)) {
      rawErrRoutes.add(r);
      violations.push({
        propertyId: 'no-raw-error-leak',
        kind: 'safety',
        formula: 'G (!rawDeveloperExceptionVisible)',
        severity: 'P1',
        route: r,
        violatingStepIndex: i,
        windowStartStepIndex: i,
        evidence: `Raw developer error string observed at step #${i + 1} on ${r}: "${sample.slice(0, 140)}".`,
      });
    }
  }

  // 6. Monotonicity Safety: no-status-regression:<rule.id>
  for (const rule of monotonicRules) {
    let highWater: {rank: number; token: string; stepIndex: number; route: string} | undefined;
    let violated = false;
    for (let i = 0; i < trace.length; i++) {
      const s = trace[i];
      const r = String(s.toRoute ?? s.fromRoute ?? '/unknown');
      if (!matchRoute(rule.routePattern, r)) {
        // Leaving the route resets per-visit continuity so separate visits don't false-trigger.
        highWater = undefined;
        continue;
      }
      const obs = highestStatusRank(getLabels(s), rule.orderedStates);
      if (!obs) continue;
      if (highWater && highWater.route === r && obs.rank < highWater.rank && !violated) {
        violated = true;
        violations.push({
          propertyId: `no-status-regression:${rule.id}`,
          kind: 'monotonicity',
          formula: `G (${rule.orderedStates.join(' <= ')} on ${rule.routePattern})`,
          severity: rule.severity,
          route: r,
          violatingStepIndex: i,
          windowStartStepIndex: highWater.stepIndex,
          evidence: `${rule.title}: observed status regressed from "${highWater.token}" (step #${highWater.stepIndex + 1}) back to "${obs.token}" (step #${i + 1}) on ${r}.`,
          brdCitation: rule.brdCitation,
        });
      } else if (!highWater || obs.rank > highWater.rank) {
        highWater = {rank: obs.rank, token: obs.token, stepIndex: i, route: r};
      }
    }
  }

  const baseProperties: {id: string; kind: TemporalPropertySummary['kind']; formula: string}[] = [
    {id: 'no-infinite-spinner', kind: 'bounded-liveness', formula: 'G (spinner(r) -> F[<=5s] (!spinner(r) | routeChange | errorState))'},
    {id: 'no-foreground-escape', kind: 'safety', formula: 'G (inAppAction -> F[<=1] foregroundInApp)'},
    {id: 'no-silent-error-swallow', kind: 'safety', formula: 'G ((tap & http4xx5xx) -> (uiChanged | visibleErrorFeedback))'},
    {id: 'no-navigation-trap', kind: 'bounded-liveness', formula: 'G (back(nonRoot) -> F[<=3] (routeChange | stateChange))'},
    {id: 'no-raw-error-leak', kind: 'safety', formula: 'G (!rawDeveloperExceptionVisible)'},
    ...monotonicRules.map(r => ({
      id: `no-status-regression:${r.id}`,
      kind: 'monotonicity' as const,
      formula: `G (${r.orderedStates.join(' <= ')} on ${r.routePattern})`,
    })),
  ];

  const properties: TemporalPropertySummary[] = baseProperties.map(p => {
    const count = violations.filter(v => v.propertyId === p.id).length;
    return {...p, status: count > 0 ? 'failed' : 'passed', violationCount: count};
  });

  const failedProperties = properties.filter(p => p.status === 'failed').length;
  return {
    checkedProperties: properties.length,
    passedProperties: properties.length - failedProperties,
    failedProperties,
    properties,
    violations,
  };
}

/** Fast incremental temporal check used mid-walk inside `fast-check` command execution. */
export function checkLiveTemporalGuard(
  recentSteps: TemporalTraceStep[],
  monotonicRules: MonotonicStatusRule[] = [],
): TemporalInvariantViolation[] {
  return evaluateTemporalInvariants({trace: recentSteps, monotonicRules}).violations;
}
