/**
 * Family 12 — network faults: behaviour under slow, offline, error and timeout profiles (toxiproxy / gym faults).
 * Plants: an endless spinner (still spinning long after the fault cleared); a duplicate change after retry (two
 * successful orders from one intent after a timeout).
 * Decoys: a spinner during a slow fault that clears within the grace period; an offline message with a spinner
 * while the network is really down (bounded); a retry with an idempotency key the server deduplicated (same result
 * id); two separate orders far apart in time.
 */
import type {CheckFinding} from '../explore-driver.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';

export const NETWORK_FAULTS = 'network-faults';

export type FaultWindow = {profile: 'slow' | 'offline' | 'error' | 'timeout'; fromMs: number; toMs: number};
export type FaultScreen = {atMs: number; route: string | null; stateId: string; spinners: number; labels: string[]; step?: number};
export type FaultRequest = {method: string; pathShape: string; status: number; atMs: number; networkError?: boolean; timedOut?: boolean; idempotencyKey?: string; resultId?: string};
export type NetworkFaultsInput = {
  faults: FaultWindow[];
  screens: FaultScreen[];
  requests: FaultRequest[];
  /** After a fault clears, how long a spinner may keep going (default 10 s). */
  recoveryGraceMs?: number;
  /** Longest acceptable spinner while a fault is active without any feedback text (default 30 s). */
  maxSpinnerMs?: number;
  /** Window in which two successful changes after a failed attempt count as one intent (default 60 s). */
  retryWindowMs?: number;
};

const FEEDBACK_RE = /\b(?:offline|no (?:internet|connection)|retry|try again|failed|error|timed? ?out|slow connection|reconnecting)\b/i;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const ok = (r: FaultRequest) => r.status >= 200 && r.status < 300 && !r.networkError && !r.timedOut;
const bad = (r: FaultRequest) => !!r.networkError || !!r.timedOut || r.status === 0 || r.status >= 500;

export function detectNetworkFaults(input: NetworkFaultsInput): CheckFinding[] {
  const grace = input.recoveryGraceMs ?? 10_000, maxSpin = input.maxSpinnerMs ?? 30_000, retryWin = input.retryWindowMs ?? 60_000;
  const out: CheckFinding[] = [];
  const faultAt = (t: number) => input.faults.find(f => t >= f.fromMs && t <= f.toMs);
  const lastFaultEndBefore = (t: number) => Math.max(-Infinity, ...input.faults.filter(f => f.fromMs <= t).map(f => f.toMs));

  // Continuous spinner runs per (route, stateId).
  const screens = [...input.screens].sort((a, b) => a.atMs - b.atMs);
  const runs: {route: string | null; stateId: string; start: number; end: number; feedback: boolean; step: number}[] = [];
  let open: (typeof runs)[number] | undefined;
  for (const s of screens) {
    const same = open && open.route === s.route && open.stateId === s.stateId;
    if (s.spinners > 0) {
      if (same) { open!.end = s.atMs; open!.feedback ||= s.labels.some(l => FEEDBACK_RE.test(l)); open!.step = s.step ?? open!.step; }
      else { if (open) runs.push(open); open = {route: s.route, stateId: s.stateId, start: s.atMs, end: s.atMs, feedback: s.labels.some(l => FEEDBACK_RE.test(l)), step: s.step ?? 0}; }
    } else if (open) { runs.push(open); open = undefined; }
  }
  if (open) runs.push(open);
  for (const r of runs) {
    const cleared = lastFaultEndBefore(r.end);
    const pastRecovery = Number.isFinite(cleared) && !faultAt(r.end) && r.end - Math.max(r.start, cleared) >= grace;
    const endlessInFault = r.end - r.start >= maxSpin && !r.feedback;
    if (pastRecovery || endlessInFault) {
      out.push(finding(NETWORK_FAULTS, 'endless-spinner', 'high',
        pastRecovery ? `Spinner still running ${Math.round((r.end - Math.max(r.start, cleared)) / 1000)} s after the network fault cleared` : `Spinner ran ${Math.round((r.end - r.start) / 1000)} s with no feedback to the user`,
        r.route, r.step, 'spinner'));
    }
  }

  // Duplicate change after retry: two successful mutations of one op inside the window, after a failed attempt or
  // during a fault, not deduplicated by the server.
  const reqs = [...input.requests].sort((a, b) => a.atMs - b.atMs);
  const byOp = new Map<string, FaultRequest[]>();
  for (const r of reqs) if (MUTATING.has(r.method.toUpperCase())) byOp.set(`${r.method.toUpperCase()} ${r.pathShape}`, [...(byOp.get(`${r.method.toUpperCase()} ${r.pathShape}`) ?? []), r]);
  for (const [op, list] of byOp) {
    const success = list.filter(ok);
    for (let i = 1; i < success.length; i++) {
      const a = success[i - 1], b = success[i];
      if (b.atMs - a.atMs > retryWin) continue;
      const retried = list.some(r => bad(r) && r.atMs <= b.atMs && r.atMs >= a.atMs - retryWin) || !!faultAt(a.atMs) || !!faultAt(b.atMs);
      if (!retried) continue;
      const deduped = (a.resultId !== undefined && a.resultId === b.resultId) || (a.idempotencyKey !== undefined && a.idempotencyKey === b.idempotencyKey && a.resultId === b.resultId);
      if (deduped) continue;
      out.push(finding(NETWORK_FAULTS, 'duplicate-change-after-retry', 'critical', `${op} succeeded twice ${b.atMs - a.atMs} ms apart after a failed attempt (results ${a.resultId ?? '?'} and ${b.resultId ?? '?'})`, null, 0, op));
      break;
    }
  }
  return dedupe(out);
}

export const networkFaultsFamily: CheckFamily<NetworkFaultsInput> = {
  n: 12, family: NETWORK_FAULTS, title: 'Network faults',
  analyze: detectNetworkFaults,
  // Batch-only: needs the fault schedule from the fault-UX pass (`fault-ux.ts` applies toxics) and the request log.
  createCheck: () => ({family: NETWORK_FAULTS}),
};
