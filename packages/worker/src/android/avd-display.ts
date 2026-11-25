import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import type {MobileExplorePersona} from '../../../contracts/src/index.ts';
import {state} from '../config.ts';
import {parseAvdName} from './avd.ts';

/**
 * M7 persona × display matrix: font scale and dark mode, on TestingAgent-owned `ta-*` AVDs ONLY.
 *
 * These are device-global settings, so they are hard-blocked on physical phones. The generic broker path
 * (`checkAdbCommand`) keeps refusing `settings`/`cmd uimode`; only `DeviceBroker.runAvdDisplayCommand` may run the exact
 * commands below, and it re-verifies AVD identity before EVERY command (never cached):
 *   1. serial matches `^emulator-\d+$`,
 *   2. the emulator console reports an AVD name matching `^ta-[a-z0-9-]{1,40}$`,
 *   3. `getprop ro.boot.qemu` or `ro.kernel.qemu` is `1`.
 * Prior values are snapshotted into a restore marker BEFORE anything changes; restore runs in `finally` and again at the
 * start of the next run on that AVD (crash recovery). On a physical device the engine records
 * `skipped-physical-device` and runs the persona unchanged, so physical execution is never blocked.
 */
export const FONT_SCALES = ['0.85', '1.0', '1.3', '1.5', '1.8', '2.0'] as const;
export const displayOverrideSchema = z.strictObject({
  fontScale: z.enum(FONT_SCALES).optional(),
  night: z.boolean().optional(),
});
export type DisplayOverride = z.infer<typeof displayOverrideSchema>;

/** Default persona display profiles (owner-approved: only `unicode-a11y` gets 200% font + dark mode by default). */
export const PERSONA_DISPLAY_PROFILES: Partial<Record<MobileExplorePersona, DisplayOverride>> = {
  'unicode-a11y': {fontScale: '2.0', night: true},
};

/** `displayOverride` job input: `'persona'` (default profile), `'off'`, or an explicit override. */
export const displayOverrideInputSchema = z.union([z.literal('persona'), z.literal('off'), displayOverrideSchema]).default('persona');

export function resolveDisplayOverride(input: unknown, persona: MobileExplorePersona): DisplayOverride | undefined {
  const parsed = displayOverrideInputSchema.safeParse(input ?? 'persona');
  if (!parsed.success || parsed.data === 'off') return undefined;
  const o = parsed.data === 'persona' ? PERSONA_DISPLAY_PROFILES[persona] : parsed.data;
  return o && (o.fontScale || o.night !== undefined) ? o : undefined;
}

/** Display variant suffix following the Tier 1 `profile@scale` convention (e.g. `@2x-dark`). */
export function displayVariant(o: DisplayOverride) {
  const scale = o.fontScale ? `@${Number(o.fontScale)}x` : '';
  return `${scale}${o.night ? '-dark' : o.night === false ? '-light' : ''}` || '@default';
}

const EXACT = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The exact display commands; everything else is refused. Pure, for the broker and tests. */
export function checkAvdDisplayCommand(args: string[]): void {
  const ok = EXACT(args, ['shell', 'settings', 'get', 'system', 'font_scale']) ||
    (args.length === 6 && EXACT(args.slice(0, 5), ['shell', 'settings', 'put', 'system', 'font_scale']) && (FONT_SCALES as readonly string[]).includes(args[5])) ||
    EXACT(args, ['shell', 'cmd', 'uimode', 'night']) ||
    (args.length === 5 && EXACT(args.slice(0, 4), ['shell', 'cmd', 'uimode', 'night']) && ['yes', 'no', 'auto'].includes(args[4]));
  if (!ok) throw Object.assign(Error(`AVD display command refused: ${args.slice(0, 6).join(' ')}`), {deviceCommandRefused: true, policyBlocked: true});
}

type AdbLike = {serial: string; adb: (args: string[], opts?: {timeout?: number}) => Promise<{code: number; stdout: string; stderr?: string}>};

/** Identity check against a real `ta-*` AVD. Throws `policyBlocked` on anything else (physical phones included). */
export async function verifyTaAvd(b: AdbLike): Promise<string> {
  const refuse = (why: string) => {
    throw Object.assign(Error(`Display overrides are allowed only on TestingAgent-owned ta-* AVDs (${why})`), {policyBlocked: true, physicalOrForeign: true});
  };
  if (!/^emulator-\d+$/.test(b.serial)) refuse('serial is not an emulator');
  const name = await b.adb(['emu', 'avd', 'name'], {timeout: 5000}).catch(() => undefined);
  const avd = name && name.code === 0 ? parseAvdName(name.stdout) : undefined;
  if (!avd || !/^ta-[a-z0-9-]{1,40}$/.test(avd)) refuse('emulator console did not report a ta-* AVD name');
  let qemu = false;
  for (const prop of ['ro.boot.qemu', 'ro.kernel.qemu']) {
    const r = await b.adb(['shell', 'getprop', prop], {timeout: 5000}).catch(() => undefined);
    if (r?.code === 0 && r.stdout.trim() === '1') qemu = true;
  }
  if (!qemu) refuse('device does not report ro.boot.qemu/ro.kernel.qemu=1');
  return avd!;
}

type DisplayRunner = {serial: string; runAvdDisplayCommand: (args: string[]) => Promise<{code: number; stdout: string; stderr?: string}>};
export type DisplayState = {fontScale: string; night: 'yes' | 'no' | 'auto'};
const markerDir = () => path.join(state, 'avd-display');
const markerFile = (avd: string) => path.join(markerDir(), `${avd.replace(/[^a-z0-9-]/g, '')}.json`);

async function readDisplay(b: DisplayRunner): Promise<DisplayState> {
  const fs1 = await b.runAvdDisplayCommand(['shell', 'settings', 'get', 'system', 'font_scale']);
  const raw = fs1.stdout.trim();
  const n = Number(raw === 'null' || raw === '' ? '1.0' : raw);
  const fontScale = (FONT_SCALES as readonly string[]).find(s => Math.abs(Number(s) - n) < 0.001) ?? '1.0';
  const nm = await b.runAvdDisplayCommand(['shell', 'cmd', 'uimode', 'night']);
  const night = /\byes\b/i.test(nm.stdout) ? 'yes' : /\bauto\b/i.test(nm.stdout) ? 'auto' : 'no';
  return {fontScale, night};
}

async function writeDisplay(b: DisplayRunner, s: Partial<DisplayState>) {
  if (s.fontScale) {
    const r = await b.runAvdDisplayCommand(['shell', 'settings', 'put', 'system', 'font_scale', s.fontScale]);
    if (r.code) throw Error('Could not set font_scale on the AVD');
  }
  if (s.night) {
    const r = await b.runAvdDisplayCommand(['shell', 'cmd', 'uimode', 'night', s.night]);
    if (r.code) throw Error('Could not set night mode on the AVD');
  }
}

export type AppliedDisplay = {status: 'applied'; avd: string; variant: string; prior: DisplayState; applied: DisplayState};

/** Restore a leftover marker for this AVD (crash recovery). Returns the restored state, if any. */
export async function reconcileAvdDisplay(b: DisplayRunner, avd: string): Promise<DisplayState | undefined> {
  const file = markerFile(avd);
  if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink()) return undefined;
  const m = JSON.parse(fs.readFileSync(file, 'utf8'));
  await writeDisplay(b, m.prior);
  const now = await readDisplay(b);
  if (now.fontScale !== m.prior.fontScale || now.night !== m.prior.night) throw Error('AVD display restore readback mismatch');
  fs.rmSync(file, {force: true});
  return now;
}

/** Snapshot → marker → apply → readback. Caller MUST call `restoreAvdDisplay` in `finally`. */
export async function applyAvdDisplay(b: DisplayRunner, avd: string, o: DisplayOverride, jobId: string): Promise<AppliedDisplay> {
  await reconcileAvdDisplay(b, avd);
  const prior = await readDisplay(b);
  const target: DisplayState = {fontScale: o.fontScale ?? prior.fontScale, night: o.night === undefined ? prior.night : o.night ? 'yes' : 'no'};
  fs.mkdirSync(markerDir(), {recursive: true, mode: 0o700});
  fs.writeFileSync(markerFile(avd), JSON.stringify({avd, serial: b.serial, jobId, prior, target, at: new Date().toISOString()}), {mode: 0o600});
  await writeDisplay(b, target);
  const applied = await readDisplay(b);
  return {status: 'applied', avd, variant: displayVariant(o), prior, applied};
}

export async function restoreAvdDisplay(b: DisplayRunner, avd: string): Promise<DisplayState | undefined> {
  return reconcileAvdDisplay(b, avd);
}
