/**
 * W10 X1.1 — generic deterministic checks the gym loop registers by default.
 *
 * They see driver observations and act results only (never the gym's ground truth), the same signals a real driver
 * reports: the app crashed, the Flutter error screen is shown, an API call failed with 5xx, a spinner stayed up.
 * X4 check families replace or extend these through the `CheckRegistry`.
 */
import type {CheckFinding, DriverActResult, DriverObservation, ExploreCheck} from '../engines/flutter/explore-driver.ts';
import {CheckRegistry} from '../engines/flutter/explore-driver.ts';
import {normalizeRoute, type ExploreStepAction} from '../engines/flutter/explore-graph.ts';

export const crashCheck: ExploreCheck = {
  family: 'crash',
  onAct(_step: ExploreStepAction, result: DriverActResult, before: DriverObservation, _after: DriverObservation, index: number): CheckFinding[] {
    if (!result.leftApp || result.reason !== 'app-crashed') return [];
    const route = before.route ? normalizeRoute(before.route) : null;
    return [{family: 'crash', signature: `crash|${route}`, severity: 'critical', message: `App crashed on ${route}`, route, step: index}];
  },
};

export const errorScreenCheck: ExploreCheck = {
  family: 'error-screen',
  onObservation(obs: DriverObservation, step: number): CheckFinding[] {
    if (!obs.uiHealth?.errorScreen) return [];
    const route = obs.route ? normalizeRoute(obs.route) : null;
    return [{family: 'error-screen', signature: `error-screen|${route}`, severity: 'high', message: `Error screen on ${route}: ${(obs.uiHealth.rawErrorText ?? [])[0] ?? ''}`.trim(), route, step}];
  },
};

export const api5xxCheck: ExploreCheck = {
  family: 'api-5xx',
  onAct(_step, result, before, _after, index): CheckFinding[] {
    const route = before.route ? normalizeRoute(before.route) : null;
    return (result.apiOps ?? []).filter((o) => o.status >= 500).map((o) => ({
      family: 'api-5xx', signature: `api-5xx|${o.method} ${o.pathShape}`, severity: 'high' as const, message: `${o.method} ${o.pathShape} returned ${o.status}`, route, step: index,
    }));
  },
};

/** A spinner seen on the same route in two observations at least `minMs` apart. */
export function stuckSpinnerCheck(minMs = 5000): ExploreCheck {
  const firstSeen = new Map<string, number>();
  return {
    family: 'stuck-spinner',
    onObservation(obs, step) {
      const route = obs.route ? normalizeRoute(obs.route) : null;
      const key = `${route}`;
      if (!obs.uiHealth?.spinners) { firstSeen.delete(key); return []; }
      const t0 = firstSeen.get(key);
      if (t0 === undefined) { firstSeen.set(key, obs.atMs); return []; }
      if (obs.atMs - t0 < minMs) return [];
      return [{family: 'stuck-spinner', signature: `stuck-spinner|${route}`, severity: 'medium', message: `Spinner on ${route} for ${Math.round((obs.atMs - t0) / 1000)}s`, route, step}];
    },
  };
}

/** The default check set for gym runs. */
export function gymDefaultChecks(): CheckRegistry {
  return new CheckRegistry().register(crashCheck).register(errorScreenCheck).register(api5xxCheck).register(stuckSpinnerCheck());
}
