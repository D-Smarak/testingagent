/**
 * Family 10 — cross-device: what user B sees after user A acts (a two-device scenario timeline).
 * Plants: a message B never sees; a message B sees twice (exactly-once broken); messages out of order on B; a read
 * status that goes backwards on A.
 * Decoys: B offline, then sees everything once within the delivery window; a message A unsent before delivery;
 * status skipping a rung forwards (sent → read); a run that ended before the delivery window closed (inconclusive).
 */
import {checkLiveTemporalGuard, type MonotonicStatusRule, type TemporalTraceStep} from '../../../../../contracts/src/temporal-invariants.ts';
import type {CheckFinding} from '../explore-driver.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';

export const CROSS_DEVICE = 'cross-device';

export type CrossDeviceEvent =
  | {kind: 'send'; device: string; to: string; atMs: number; msgId: string}
  | {kind: 'unsend'; device: string; atMs: number; msgId: string}
  | {kind: 'observe'; device: string; atMs: number; step?: number; messages: {id: string; status?: string}[]};

export type CrossDeviceInput = {
  events: CrossDeviceEvent[];
  route?: string;
  /** How long B may take to show A's message (default 15 s). */
  deliveryWindowMs?: number;
  /** Status order on the sender's side, lowest first (default sent < delivered < read). */
  orderedStates?: string[];
};

export function detectCrossDevice(input: CrossDeviceInput): CheckFinding[] {
  const route = input.route ?? '/chat';
  const window = input.deliveryWindowMs ?? 15_000;
  const states = input.orderedStates ?? ['sent', 'delivered', 'read'];
  const events = [...input.events].sort((a, b) => a.atMs - b.atMs);
  const out: CheckFinding[] = [];
  const sends = events.filter((e): e is Extract<CrossDeviceEvent, {kind: 'send'}> => e.kind === 'send');
  const unsent = new Map(events.filter(e => e.kind === 'unsend').map(e => [e.msgId, e.atMs]));
  const observations = events.filter((e): e is Extract<CrossDeviceEvent, {kind: 'observe'}> => e.kind === 'observe');

  for (const s of sends) {
    const recv = observations.filter(o => o.device === s.to && o.atMs >= s.atMs);
    const seen = recv.some(o => o.messages.some(m => m.id === s.msgId));
    const unsentAt = unsent.get(s.msgId);
    const pastDeadline = recv.some(o => o.atMs >= s.atMs + window);
    if (!seen && pastDeadline && unsentAt === undefined) {
      out.push(finding(CROSS_DEVICE, 'never-delivered', 'high', `Message ${s.msgId} sent by ${s.device} at ${s.atMs} ms never appeared on ${s.to} within ${window} ms`, route, recv[recv.length - 1]?.step ?? 0, 'never-delivered'));
    }
  }
  for (const o of observations) {
    const counts = new Map<string, number>();
    for (const m of o.messages) counts.set(m.id, (counts.get(m.id) ?? 0) + 1);
    for (const [id, n] of counts) {
      if (n > 1) out.push(finding(CROSS_DEVICE, 'duplicate-delivery', 'high', `Message ${id} shown ${n} times on ${o.device} (exactly-once broken)`, route, o.step ?? 0, 'duplicate'));
    }
  }
  // Order on each recipient: the last observation's order of A's messages must follow the send order.
  for (const to of new Set(sends.map(s => s.to))) {
    const last = observations.filter(o => o.device === to).at(-1);
    if (!last) continue;
    const sendOrder = sends.filter(s => s.to === to).map(s => s.msgId);
    const shown = last.messages.map(m => m.id).filter((id, i, all) => sendOrder.includes(id) && all.indexOf(id) === i);
    const expected = sendOrder.filter(id => shown.includes(id));
    if (shown.join('|') !== expected.join('|')) {
      out.push(finding(CROSS_DEVICE, 'out-of-order', 'medium', `${to} shows messages in order ${shown.join(', ')}; they were sent ${expected.join(', ')}`, route, last.step ?? 0, 'out-of-order'));
    }
  }
  // Status monotonicity on the sender, per message, through the shared temporal-invariant evaluator.
  const rule: MonotonicStatusRule = {id: 'message-status', routePattern: '/thread', orderedStates: states, severity: 'P1', title: 'Message status only moves forward'};
  for (const s of sends) {
    const trace: TemporalTraceStep[] = observations
      .filter(o => o.device === s.device)
      .flatMap(o => o.messages.filter(m => m.id === s.msgId && m.status).map(m => ({step: o.step, toRoute: '/thread', observedLabels: [String(m.status)]})));
    const v = checkLiveTemporalGuard(trace, [rule]).find(x => x.propertyId === 'no-status-regression:message-status');
    if (v) out.push(finding(CROSS_DEVICE, 'status-backwards', 'high', `Message ${s.msgId} status went backwards on ${s.device}: ${v.evidence.replace(/^.*?: /, '').slice(0, 160)}`, route, trace[v.violatingStepIndex]?.step ?? 0, 'status-backwards'));
  }
  return dedupe(out);
}

export const crossDeviceFamily: CheckFamily<CrossDeviceInput> = {
  n: 10, family: CROSS_DEVICE, title: 'Cross-device',
  analyze: detectCrossDevice,
  // Batch-only: needs the merged timeline of two devices (X5 scenario runner), not one device's step stream.
  createCheck: () => ({family: CROSS_DEVICE}),
};
