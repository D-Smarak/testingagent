/**
 * W10 X6.3 — the realism safety gate. Fail-closed.
 *
 * - Every case needs a synthetic lane (`local`, `qa-clone`, `fixture`, `gym`): exploration runs on synthetic lanes
 *   only (plan §7.10; CONTRACTS §4 allows no `mobile-explore` on `staging-live`). Class D additionally needs one by
 *   definition: lane-side shaping is never done to a shared lane.
 * - Class C (real OS presses, rotation) is refused on physical devices.
 * - OD-12 safe default: a real Home or app-switch press is never emitted for a physical phone. Abstract
 *   `background` / `interrupt` steps compile to the in-app lifecycle signal there; to a real press only on an
 *   emulator or simulator that hands the case an `OsControl`.
 * - Blocked cases and platform refusals (e.g. system back on iOS) are refused with their reason.
 */
import {isSyntheticLane} from '../explore-human-calibrate.ts';
import {REALISM_CASES} from './cases.ts';
import type {RealismCapability, RealismCase, RealismDevice, RealismStep} from './types.ts';

export type RealismRefusal = {id: string; reason: string};

export type RealismSelection = {
  allowed: RealismCase[];
  refused: RealismRefusal[];
  /** How abstract background / interrupt steps run on this device. */
  lifecycleMode: 'in-app-signal' | 'os-press';
};

export function realismRefusal(c: RealismCase, device: RealismDevice): string | undefined {
  if (!isSyntheticLane(device.lane)) return `lane '${device.lane}' is not synthetic: realism cases run on synthetic lanes only`;
  if (c.status === 'blocked') return `blocked: ${c.blockedBy ?? 'not implemented'}`;
  const platformReason = c.refusedOn?.[device.platform];
  if (platformReason) return `not on ${device.platform}: ${platformReason}`;
  if (device.physical && c.usesClasses.includes('C')) {
    return c.status === 'partial' ? `class C part only (emulator/simulator); on a physical device: ${c.blockedBy ?? 'not implemented'}` : 'class C: emulator or simulator only';
  }
  return undefined;
}

/**
 * The cases a device may run. `opts.osControl` says whether the device hands cases an `OsControl` (an emulator or
 * simulator host); it is ignored for physical devices.
 */
export function realismCasesFor(device: RealismDevice, opts: {osControl?: boolean; cases?: readonly RealismCase[]} = {}): RealismSelection {
  const allowed: RealismCase[] = [], refused: RealismRefusal[] = [];
  for (const c of opts.cases ?? REALISM_CASES) {
    const reason = realismRefusal(c, device);
    if (reason) refused.push({id: c.id, reason}); else allowed.push(c);
  }
  return {allowed, refused, lifecycleMode: !device.physical && opts.osControl ? 'os-press' : 'in-app-signal'};
}

/** Compile abstract steps for a device. Throws if the result would press a real OS key on a physical device. */
export function compileSteps(steps: readonly RealismStep[], device: RealismDevice, opts: {osControl?: boolean} = {}): RealismStep[] {
  const osPress = !device.physical && !!opts.osControl;
  const out: RealismStep[] = [];
  for (const s of steps) {
    if (s.op === 'background') {
      if (osPress) out.push({op: 'os', call: 'home'}, {op: 'wait', ms: s.holdMs}, {op: 'os', call: 'front'});
      else out.push({op: 'lifecycle', event: 'inactive'}, {op: 'lifecycle', event: 'pause'}, {op: 'wait', ms: s.holdMs}, {op: 'lifecycle', event: 'resume'});
    } else if (s.op === 'interrupt') {
      if (osPress) out.push({op: 'os', call: 'app-switch'}, {op: 'wait', ms: s.holdMs}, {op: 'os', call: 'front'});
      else out.push({op: 'lifecycle', event: 'inactive'}, {op: 'wait', ms: s.holdMs}, {op: 'lifecycle', event: 'resume'});
    } else out.push(s);
  }
  if (device.physical && out.some((s) => s.op === 'os')) throw new Error('realism gate: OS-level step refused on a physical device');
  return out;
}

const STEP_CAPS: Partial<Record<RealismStep['op'], RealismCapability>> = {
  lifecycle: 'lifecycle', os: 'os', relaunch: 'relaunch', navigate: 'navigate', network: 'network', 'fail-next': 'network',
  'expire-session': 'network', display: 'display', session: 'session', permission: 'permissions', peer: 'peer', 'type-plan': 'keyboard', backspace: 'keyboard',
};

/** Capabilities a compiled script needs. */
export function capabilitiesOf(steps: readonly RealismStep[]): RealismCapability[] {
  return [...new Set(steps.map((s) => STEP_CAPS[s.op]).filter((c): c is RealismCapability => !!c))].sort();
}
