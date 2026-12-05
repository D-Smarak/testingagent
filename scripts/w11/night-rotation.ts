/** W11 Y1.1: deterministic rotation of accounts x feature areas x personas x seeds (pure; no I/O). */
export const PERSONAS = ['default', 'first-time-user', 'unicode-a11y', 'impatient-buyer', 'edge-input'] as const;
export const DEFAULT_ROLES = ['user1', 'host1', 'seller1', 'user2', 'host2', 'seller2'];
export type Area = {id: string; goal: string};
export type SlotAssignment = {slot: number; device: string; role: string; area: string; goal: string; persona: string; seed: number};
export type RotationConfig = {devices: string[]; roles: string[]; areas: Area[]; personas?: readonly string[]; hold?: number; seedBase?: number};

/**
 * Account: a device keeps one account for `hold` consecutive slots (a switch needs sign-out and sign-in; `hold` 0 = never switch); device i in
 * block b takes roles[(i + b) % R] (a shift of one per block: coprime with any R, so every device meets every role), so with D <= R no account is on two devices in one slot, and every account cycles
 * through every device over time. Area: rotates every slot; devices of one slot get different areas when A >= D.
 */
export function assignSlot(cfg: RotationConfig, slot: number): SlotAssignment[] {
  const {devices, roles, areas} = cfg;
  const personas = cfg.personas ?? PERSONAS;
  // hold 0: a device keeps its first account (roles[i]) for the whole night; no account switch at all.
  const hold = cfg.hold === 0 ? Infinity : Math.max(1, cfg.hold ?? 4);
  if (!devices.length || !roles.length || !areas.length) throw Error('rotation needs devices, roles and areas');
  if (devices.length > roles.length) throw Error(`${devices.length} devices need at least as many roles (got ${roles.length})`);
  const D = devices.length, block = Math.floor(slot / hold);
  const stride = Math.max(1, Math.floor(areas.length / D));
  return devices.map((device, i) => {
    const area = areas[(slot + i * stride) % areas.length]!;
    return {slot, device, role: roles[(i + block) % roles.length]!, area: area.id, goal: area.goal,
      persona: personas[(slot + i * 2 + block) % personas.length]!, seed: (cfg.seedBase ?? 20261205) + slot * 100 + i};
  });
}
export const assignmentKey = (slot: number, device: string) => `${slot}:${device}`;
