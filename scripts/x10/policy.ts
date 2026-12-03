// W10 X8.1 — pure safety rules and static inputs for the proof packets (unit-tested without devices).
//
// - Android packages: exact match against the TestingAgent allowlist, plus an explicit per-device grant.
// - Lanes: exploration, scenario and learning packets run on synthetic lanes only (D-31, CONTRACTS §4). The fixture
//   backend on the Mac's loopback, reached by `adb reverse`, is the `local` lane.
// - Host floors: ≥ 6 GiB available memory before an AVD or simulator boots (not re-measured for an AVD adb already
//   lists as running; at most one AVD), ≥ 40 GB free on the SSD (mac-lab AGENT §4).
import fs from 'node:fs';
import path from 'node:path';
import {ANDROID_PACKAGE_ALLOWLIST} from '../../packages/contracts/src/android.ts';

export const FIXTURE_PACKAGE = 'internal.testingagent.pilot';
export const NEPOLIVE_PACKAGES = ['com.nepolive.nepo_live.dev', 'com.nepolive.nepo_live.stg'] as const;
/** Never a target, even if someone edits the allowlist by mistake. */
export const PROHIBITED_PACKAGES = ['com.nepolive.nepo_live'] as const;

export const SYNTHETIC_LANES = ['local', 'qa-clone'] as const;
export const REFUSED_LANES = ['staging-live', 'staging', 'production'] as const;

export const MIN_FREE_RAM_BYTES = 6 * 1024 ** 3;
export const MIN_FREE_DISK_BYTES = 40 * 1000 ** 3;

/**
 * The 6 GiB floor is a boot guard (AGENTS.md: "6 GiB available host RAM boot guard"). Packets never boot a device:
 * an Android emulator that adb already lists as `device` has booted, so its memory is already in use and measuring
 * the floor with it running double-counts it. The floor applies when a virtual device may still boot: an iOS
 * simulator (the packet cannot tell whether it is booted) or an emulator adb does not list as `device`.
 * The one-AVD rule is separate and always applies.
 */
export function ramGuard(devices: readonly {kind: string; state: string}[], ios: boolean): 'boot' | 'running' | 'none' | 'too-many-avds' {
  const emulators = devices.filter(d => d.kind === 'emulator');
  if (emulators.length > 1) return 'too-many-avds';
  if (ios || emulators.some(d => d.state !== 'device')) return 'boot';
  return emulators.length ? 'running' : 'none';
}

export const FIXTURE_PORT = 18490;

export type Refusal = {refused: true; reason: string; detail: string} | {refused: false};

/** Exact allowlist match; the production app and everything else is refused. */
export function packageRefusal(pkg: string): Refusal {
  if ((PROHIBITED_PACKAGES as readonly string[]).includes(pkg)) return {refused: true, reason: 'package-prohibited', detail: `${pkg} is the production app: prohibited everywhere`};
  if (!(ANDROID_PACKAGE_ALLOWLIST as readonly string[]).includes(pkg)) return {refused: true, reason: 'package-not-allowlisted', detail: `${pkg} is not on the exact allowlist (${ANDROID_PACKAGE_ALLOWLIST.join(', ')})`};
  return {refused: false};
}

/** Every packet explores, runs scenarios or learns, so every packet refuses non-synthetic lanes. */
export function laneRefusal(lane: string): Refusal {
  if ((REFUSED_LANES as readonly string[]).includes(lane)) {
    return {refused: true, reason: 'lane-refused', detail: `lane ${lane}: exploration, scenarios and learning run on synthetic lanes only (D-31, CONTRACTS §4)`};
  }
  if (!(SYNTHETIC_LANES as readonly string[]).includes(lane)) return {refused: true, reason: 'lane-unknown', detail: `lane ${lane} is not a known synthetic lane (${SYNTHETIC_LANES.join(', ')})`};
  return {refused: false};
}

export type DeviceGrantRow = {id: string; grants: string[]};

/** Per-device grant: the device id (its serial) must carry the exact package. */
export function hasDeviceGrant(rows: readonly DeviceGrantRow[], serial: string, pkg: string): boolean {
  return rows.some(r => r.id === serial && Array.isArray(r.grants) && r.grants.includes(pkg));
}

/** Parse `bin/testingagent device list --json` output (coordinator `/api/v1/devices` rows). */
export function parseGrantRows(raw: unknown): DeviceGrantRow[] {
  const rows = Array.isArray(raw) ? raw : [];
  return rows.filter((r: any) => r && typeof r.id === 'string').map((r: any) => ({id: r.id, grants: Array.isArray(r.grants) ? r.grants.filter((g: unknown) => typeof g === 'string') : []}));
}

/** `git rev-parse HEAD` against an expected commit (full or ≥ 7-character prefix). */
export function shaMatches(actual: string | null, expected: string | undefined): boolean {
  if (!actual || !expected) return false;
  const e = expected.trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(e) && actual.toLowerCase().startsWith(e);
}

export type AdbDevice = {serial: string; state: string; model?: string; kind: 'physical' | 'emulator'};

/** Parse `adb devices -l`. */
export function parseAdbDevices(stdout: string): AdbDevice[] {
  return stdout.split('\n').slice(1).map(l => l.trim()).filter(Boolean).flatMap(l => {
    const [serial, state, ...rest] = l.split(/\s+/);
    if (!serial || !state) return [];
    const model = rest.find(t => t.startsWith('model:'))?.slice(6);
    return [{serial, state, model, kind: serial.startsWith('emulator-') ? 'emulator' as const : 'physical' as const}];
  });
}

/** Choose devices by last-4 (or full serial) selectors; empty selector = every authorized device. */
export function selectDevices(all: readonly AdbDevice[], selectors: readonly string[]): {chosen: AdbDevice[]; unknown: string[]} {
  const authorized = all.filter(d => d.state === 'device');
  if (!selectors.length) return {chosen: authorized, unknown: []};
  const chosen: AdbDevice[] = [], unknown: string[] = [];
  for (const sel of selectors) {
    const s = sel.replace(/^…/, '');
    const hits = authorized.filter(d => d.serial === s || d.serial.replace(/[^A-Za-z0-9]/g, '').endsWith(s));
    if (hits.length === 1) { if (!chosen.includes(hits[0])) chosen.push(hits[0]); } else unknown.push(sel);
  }
  return {chosen, unknown};
}

// ---- Static fixture inputs -----------------------------------------------------------------------------------------

export type FixtureRoute = {pattern: string; needsExtra: boolean; access: string; tabRoot: boolean};

/** Parse the fixture's route table (`lib/routes.dart`): nested `AppRoute(path: ...)` entries with their flags. */
export function parseFixtureRoutes(source: string): FixtureRoute[] {
  const out: FixtureRoute[] = [];
  // Line based, inside `buildRoutes()`: one `AppRoute(path: ...)` per line; a line ending in `<AppRoute>[` opens its
  // children; each leading `]` closes one level.
  const start = source.indexOf('buildRoutes()');
  if (start < 0) return out;
  const parents: string[] = [];
  for (const line of source.slice(start).split('\n').slice(1)) {
    const t = line.trim();
    if (/^\];/.test(t)) break;
    for (const ch of t.match(/^\]+/)?.[0] ?? '') { void ch; parents.pop(); }
    const m = t.match(/AppRoute\(\s*path:\s*'([^']+)'(.*)$/);
    if (!m) continue;
    const seg = m[1], flags = m[2].split('builder:')[0];
    const parent = parents.at(-1) ?? '';
    const full = seg.startsWith('/') ? seg : `${parent.replace(/\/$/, '')}/${seg}`;
    out.push({pattern: full, needsExtra: /needsExtra:\s*true/.test(flags), access: flags.match(/access:\s*Access\.(\w+)/)?.[1] ?? 'user', tabRoot: /tabRoot:\s*true/.test(flags)});
    if (/<AppRoute>\[\s*$/.test(t)) parents.push(full);
  }
  return out;
}

export function fixtureRoutes(repoRoot: string): FixtureRoute[] {
  return parseFixtureRoutes(fs.readFileSync(path.join(repoRoot, 'fixtures/ta-bench-mobile/lib/routes.dart'), 'utf8'));
}

/** Does a concrete route (`/shop/product/3`) match a pattern (`/shop/product/:productId`)? */
export function routeMatchesPattern(route: string, pattern: string): boolean {
  const a = route.split('?')[0].replace(/\/+$/, '').split('/');
  const b = pattern.replace(/\/+$/, '').split('/');
  return a.length === b.length && b.every((seg, i) => seg.startsWith(':') ? a[i].length > 0 : seg === a[i]);
}

export type OpenPlant = {id: string; family: string; side: string; route?: string; realismCase?: {number: number; name: string} | null; crossDevice?: boolean; switch?: Record<string, string>};

/** Open ground truth only (`ground-truth.json`). The held-out file is never opened by a packet. */
export function openPlants(repoRoot: string): OpenPlant[] {
  const file = path.join(repoRoot, 'fixtures/ta-bench-mobile/ground-truth.json');
  if (/heldout/i.test(file)) throw Error('held-out ground truth is never read by a packet');
  const g = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(g.plants) ? g.plants : [];
}

/** Realism-only open plants: reachable only under a realism case (H2). */
export const realismOnlyPlants = (plants: readonly OpenPlant[]) => plants.filter(p => p.realismCase && typeof p.realismCase.number === 'number');

/** The documented synthetic bench accounts (`fixtures/ta-bench-mobile/requirements.md` §1). Not secrets. */
export const FIXTURE_ACCOUNTS = Object.freeze({
  userA: {email: 'usera@bench.test', password: 'bench-usera-1'},
  userB: {email: 'userb@bench.test', password: 'bench-userb-1'},
});
/** The same accounts for scenario runs (P4): role sign-in plus a synthetic mobile number for checkout (SHOP-4). */
export const FIXTURE_SCENARIO_ACCOUNTS = Object.freeze({
  userA: {...FIXTURE_ACCOUNTS.userA, phone: '9800000001'},
  userB: {...FIXTURE_ACCOUNTS.userB, phone: '9800000002'},
});

export type DiagnosticPlant = {id: string; route: string; trigger: string; switch?: Record<string, string>; expect?: {classifier?: string; freezeMs?: number}};

/** Diagnostics-only plants (open ground truth, key `diagnostic`): never scored, never in `TA_PLANTS=all`. */
export function diagnosticPlants(repoRoot: string): DiagnosticPlant[] {
  const g = JSON.parse(fs.readFileSync(path.join(repoRoot, 'fixtures/ta-bench-mobile/ground-truth.json'), 'utf8'));
  return Array.isArray(g.diagnostic?.plants) ? g.diagnostic.plants : [];
}

/** The row a diagnostic plant's trigger names (`Tap "<label>"…`). */
export const diagnosticLabel = (p: DiagnosticPlant) => /"([^"]+)"/.exec(p.trigger)?.[1] ?? null;

/** A wrong password for the "sign-in failed" probe (P1). Synthetic. */
export const FIXTURE_WRONG_PASSWORD = 'bench-wrong-0';

/** `bootstrap.sh`'s bridge pin, the pin in `ios-overlays.json`, and the bridge file's actual sha256. */
export function bridgePins(repoRoot: string, sha256: (file: string) => string) {
  const boot = fs.readFileSync(path.join(repoRoot, 'fixtures/ta-bench-mobile/bootstrap.sh'), 'utf8').match(/^BRIDGE_SHA256=([0-9a-f]{64})$/m)?.[1] ?? null;
  const overlays = JSON.parse(fs.readFileSync(path.join(repoRoot, 'targets/nepolive/flutter/ios-overlays.json'), 'utf8'));
  const overlayPins = [...JSON.stringify(overlays).matchAll(/"from":"targets\/nepolive\/flutter\/testingagent_bridge\.dart","to":"lib\/testingagent_bridge\.dart","sha256":"([0-9a-f]{64})"/g)].map(m => m[1]);
  const actual = sha256(path.join(repoRoot, 'targets/nepolive/flutter/testingagent_bridge.dart'));
  return {bootstrap: boot, overlays: [...new Set(overlayPins)], actual};
}
