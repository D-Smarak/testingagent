/**
 * Family 3 — lifecycle: app state across pause, resume, kill and relaunch.
 * Plants: form cleared on resume; crash (or error screen) on resume while a request was in flight; the screen lost
 * on resume.
 * Decoys: a form cleared after kill + relaunch (unsaved drafts are not kept by specification); a redirect to sign-in
 * after a pause longer than the declared session timeout; obscured (password) fields, which drivers never read.
 */
import {routeShape} from '../../../../../contracts/src/finding-rank.ts';
import type {CheckFinding, DriverObservation} from '../explore-driver.ts';
import {safeLabel} from '../finding-text.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';

/** D-42: a field named by its label only when that is plain app chrome. */
const fieldName = (key: string) => {
  const safe = safeLabel(key.replace(/^textField:/, '').replace(/_/g, ' '));
  return safe ? `The "${safe}" field` : 'A text field';
};

export const LIFECYCLE = 'lifecycle';

export type LifecycleObs = Pick<DriverObservation, 'route' | 'stateId' | 'labels' | 'foreground' | 'actions' | 'uiHealth'>;
export type LifecycleEvent =
  | {kind: 'observe'; atMs: number; step?: number; obs: LifecycleObs}
  | {kind: 'lifecycle'; atMs: number; event: 'pause' | 'resume' | 'kill' | 'relaunch' | 'inactive' | 'detach'}
  | {kind: 'request'; atMs: number; phase: 'start' | 'end'; id: string};

export type LifecycleInput = {timeline: LifecycleEvent[]; sessionTimeoutMs?: number; loginRoutes?: string[]};

const fieldKey = (a: LifecycleObs['actions'][number]) => a.controlKey || a.identifier || a.label || a.hint;
const filledFields = (o: LifecycleObs) => new Map(o.actions.filter(a => a.kind === 'textField' && !a.obscured && (a.value ?? '').trim()).map(a => [fieldKey(a), a]));

export function detectLifecycle(input: LifecycleInput): CheckFinding[] {
  const out: CheckFinding[] = [];
  const events = [...input.timeline].sort((a, b) => a.atMs - b.atMs);
  const loginRoutes = new Set((input.loginRoutes ?? ['/login', '/sign-in', '/signin', '/auth']).map(r => routeShape(r)));
  const inflight = new Set<string>();
  let lastObs: {obs: LifecycleObs; step: number} | undefined;
  let paused: {atMs: number; obs?: {obs: LifecycleObs; step: number}; inflight: number} | undefined;
  let awaitingResumeObs = false;
  let killed = false;
  for (const e of events) {
    if (e.kind === 'request') { if (e.phase === 'start') inflight.add(e.id); else inflight.delete(e.id); continue; }
    if (e.kind === 'lifecycle') {
      if (e.event === 'pause' || e.event === 'inactive') { if (!paused) paused = {atMs: e.atMs, obs: lastObs, inflight: inflight.size}; }
      else if (e.event === 'kill' || e.event === 'detach') { killed = true; }
      else if (e.event === 'relaunch') { killed = true; paused = undefined; awaitingResumeObs = false; }
      else if (e.event === 'resume' && paused) { awaitingResumeObs = !killed; if (killed) paused = undefined; }
      continue;
    }
    const step = e.step ?? 0;
    if (awaitingResumeObs && paused) {
      const before = paused.obs;
      const pausedMs = e.atMs - paused.atMs;
      const during = paused.inflight > 0 ? ' while a request was in flight' : '';
      if (!e.obs.foreground || e.obs.uiHealth?.errorScreen) {
        out.push(finding(LIFECYCLE, 'crash-on-resume', 'critical', `App ${!e.obs.foreground ? 'left the foreground' : 'showed an error screen'} on resume${during}`, before?.obs.route ?? e.obs.route, step, during ? 'inflight' : ''));
      } else if (before) {
        const sameScreen = routeShape(before.obs.route) === routeShape(e.obs.route);
        const toLogin = loginRoutes.has(routeShape(e.obs.route));
        const timedOut = input.sessionTimeoutMs !== undefined && pausedMs >= input.sessionTimeoutMs;
        if (!sameScreen && !(toLogin && timedOut)) {
          out.push(finding(LIFECYCLE, 'screen-lost-on-resume', 'medium', `Resume after ${pausedMs} ms landed on ${routeShape(e.obs.route)} instead of ${routeShape(before.obs.route)}`, before.obs.route, step, routeShape(e.obs.route)));
        }
        if (sameScreen) {
          const was = filledFields(before.obs);
          const now = new Map(e.obs.actions.filter(a => a.kind === 'textField').map(a => [fieldKey(a), a]));
          for (const [k] of was) {
            const after = now.get(k);
            if (after && !(after.value ?? '').trim()) {
              out.push(finding(LIFECYCLE, 'form-cleared-on-resume', 'high', `${fieldName(k)} on ${routeShape(e.obs.route)} was filled before pause and was empty after resume`, e.obs.route, step, safeLabel(k.replace(/^textField:/, '').replace(/_/g, ' ')) ? k : 'textField:user-content'));
            }
          }
        }
      }
      awaitingResumeObs = false;
      paused = undefined;
    }
    if (killed && e.obs.foreground) killed = false;
    lastObs = {obs: e.obs, step};
  }
  return dedupe(out);
}

export const lifecycleFamily: CheckFamily<LifecycleInput> = {
  n: 3, family: LIFECYCLE, title: 'Lifecycle',
  analyze: detectLifecycle,
  // Streaming: the explorer's own `relaunch` step is the only lifecycle event it reports per step; pause/resume
  // timelines come from `ExploreDriver.lifecycle` runs and go through `analyze`.
  createCheck: () => {
    const seen = new Set<string>();
    return {
      family: LIFECYCLE,
      onAct(step, result, before, after, index) {
        if (step.kind !== 'relaunch' || !result.performed) return [];
        if (after.foreground && !after.uiHealth?.errorScreen) return [];
        const f = finding(LIFECYCLE, 'crash-on-relaunch', 'critical', `App ${after.foreground ? 'showed an error screen' : 'is not in the foreground'} after relaunch`, before.route, index);
        if (seen.has(f.signature)) return [];
        seen.add(f.signature);
        return [f];
      },
    };
  },
};
