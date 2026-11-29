import {humanStepsFromTrace} from './explore-oracles.ts';
import {normalizeRoute, type ExploreStepRecord} from './explore-graph.ts';

/**
 * Final job status of a mobile exploration run.
 * W10 X0.2: a run whose configured sign-in failed and that saw no API traffic tested nothing behind the sign-in
 * screen, so it is `blocked` (never `passed`); a blocked run resolves no incident.
 */
export function exploreRunStatus(o: {failed: boolean; diagnosticsComplete: boolean; backendLogsRead: boolean; signInAttempted: boolean; signInSucceeded: boolean; observedRequests: number}):
  {status: 'passed' | 'failed' | 'blocked'; reason?: string} {
  if (o.failed) return {status: 'failed'};
  if (!o.diagnosticsComplete || !o.backendLogsRead) return {status: 'blocked'};
  if (o.signInAttempted && !o.signInSucceeded && o.observedRequests === 0) {
    return {status: 'blocked', reason: 'sign-in failed and no API traffic was observed; nothing behind the sign-in screen was tested'};
  }
  return {status: 'passed'};
}

/**
 * Human-readable minimal steps for a decision card about `screen`: the trace up to the last step that reached that
 * screen (exact state first, then route), not the trace up to wherever the run ended. The start screen needs no
 * step; a screen the trace never reached keeps the previous behaviour (the recent trace).
 */
export function stepsToScreen(trace: ExploreStepRecord[], screen: {route: string; stateId: string}): string[] {
  const lastIndex = (pred: (r: ExploreStepRecord) => boolean) => {
    for (let i = trace.length - 1; i >= 0; i--) if (pred(trace[i])) return i;
    return -1;
  };
  let end = lastIndex(r => r.toState === screen.stateId);
  if (end < 0) end = lastIndex(r => r.toRoute === screen.route);
  if (end >= 0) return humanStepsFromTrace(trace.slice(0, end + 1));
  if (trace[0] && (trace[0].fromState === screen.stateId || trace[0].fromRoute === screen.route)) return humanStepsFromTrace([]);
  return humanStepsFromTrace(trace);
}

/**
 * Route a captured screenshot is recorded under. Explicit metadata wins; a file label such as
 * `occlusion-/sign-in` names the route after its prefix; otherwise the last observed route (the screen on display).
 */
export function shotRoute(label: string, metaRoute: string | undefined, lastRoute: string | undefined): string {
  if (metaRoute) return normalizeRoute(metaRoute);
  const slash = label.indexOf('/');
  if (slash >= 0) return normalizeRoute(label.slice(slash));
  return normalizeRoute(lastRoute);
}
