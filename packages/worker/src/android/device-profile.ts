import {DEVICE_PROFILES} from '../../../contracts/src/index.ts';
import {AVD_PROFILES, parseAvdName} from './avd.ts';
import type {DeviceBroker} from './broker.ts';

/**
 * The incident `deviceProfile` of an Android device: what screen class a finding was seen on, never which unit.
 * Findings from different screen sizes must not collapse into one incident, and the same defect seen on two
 * phones of the same size must. Physical phones and AVDs go through the same display-metric path; a
 * TestingAgent-owned `ta-*` AVD may map onto its declared Tier 1 profile first.
 */
export type ResolvedDeviceProfile = {id: string; source: 'avd' | 'display' | 'unknown'; display?: {px: [number, number]; dpi: number; dp: [number, number]}};

/** `dumpsys window displays` → the default display's initial (physical) size and density. */
export function parseDisplay(dumpsys: string): {w: number; h: number; dpi: number} | undefined {
  const match = dumpsys.match(/\binit=(\d{2,5})x(\d{2,5})\s+(\d{2,4})dpi\b/);
  if (!match) return undefined;
  const [w, h, dpi] = match.slice(1).map(Number);
  return w > 0 && h > 0 && dpi >= 72 ? {w, h, dpi} : undefined;
}

/** Portrait-normalized logical size in dp, matched onto a Tier 1 Android profile when exact (±1 dp). */
export function profileFromDisplay(display: {w: number; h: number; dpi: number}): ResolvedDeviceProfile {
  const dp = [display.w, display.h].map(px => Math.round(px * 160 / display.dpi)).sort((a, b) => a - b) as [number, number];
  const known = DEVICE_PROFILES.find(p => p.platformHint === 'android' &&
    Math.abs(Math.min(p.logical.w, p.logical.h) - dp[0]) <= 1 && Math.abs(Math.max(p.logical.w, p.logical.h) - dp[1]) <= 1);
  return {id: known?.id ?? `android-${dp[0]}x${dp[1]}dp`, source: 'display', display: {px: [display.w, display.h], dpi: display.dpi, dp}};
}

export async function resolveDeviceProfile(broker: DeviceBroker): Promise<ResolvedDeviceProfile> {
  if (/^emulator-\d+$/.test(broker.serial)) {
    const console = await broker.adb(['emu', 'avd', 'name'], {timeout: 5000}).catch(() => undefined);
    const name = console?.code === 0 ? parseAvdName(console.stdout) : undefined;
    const declared = name ? AVD_PROFILES[name]?.profile : undefined;
    if (declared) return {id: declared, source: 'avd'};
  }
  const displays = await broker.adb(['shell', 'dumpsys', 'window', 'displays'], {timeout: 5000}).catch(() => undefined);
  const display = displays?.code === 0 ? parseDisplay(displays.stdout) : undefined;
  // Unknown display metrics stay distinguishable from every real profile without identifying the unit.
  return display ? profileFromDisplay(display) : {id: 'android-unknown-display', source: 'unknown'};
}
