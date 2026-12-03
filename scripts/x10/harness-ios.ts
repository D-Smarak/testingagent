// W10 X3.4 / X8.1 — the iOS half of the direct device harness: the real core loop (`explore-core.ts`) over the
// companion driver (`explore-driver-companion.ts`) on a TestingAgent iOS simulator, against the fixture backend on the
// Mac's loopback (the simulator shares it: no port mapping).
//
// Safety: `IosAppSession` gates every companion call on the exact local iOS allowlist and the per-device grant
// (`.state/ios-grants.json`); nothing here changes simulator settings, other apps or the home screen. Lane `local`
// only, one virtual device at a time and the 6 GiB floor are checked by the packet before this module is loaded.
//
// Difference from the Android harness, stated, not hidden: the C6 session offers no uninstall or data clear, so app
// state (a signed-in session) can carry over between slots on the same simulator; each slot relaunches the app.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {ExplorerProfile} from '../../packages/contracts/src/index.ts';
import {FIXTURE_AUTH_PREFIXES, FIXTURE_AUTH_STEPS, FIXTURE_DENY} from './harness.ts';

export type IosExploreOptions = {
  udid: string;
  bundleId: string;
  /** Simulator `.app` directory (installed before the slot). */
  app: string;
  profile: ExplorerProfile;
  seed: number;
  maxSteps: number;
  maxMinutes: number;
  rankLevels?: ('L0' | 'L1' | 'L2' | 'L3' | 'L4')[];
  creds: {email?: string; password?: string};
  authenticate: boolean;
  outDir: string;
};

export type IosExploreOutcome = {
  platform: 'ios';
  status: 'passed' | 'blocked';
  summary: string;
  steps: number;
  states: number;
  tapRoutes: string[];
  graphRoutes: string[];
  bootstrapSucceeded: boolean;
  findings: {probe: {surface: string; location: string; defectClass: string}; signature: string; title: string; severity: string; status: 'failed'}[];
  reward?: {total: number; byKind: Record<string, {events: number; paid: number}>};
  driverStats: Record<string, number>;
  ms: number;
};

/** sha256 over the `.app` bundle's files (sorted relative paths + bytes): the ledger's build identity. */
export function appBundleSha256(dir: string): string {
  const h = crypto.createHash('sha256');
  const walk = (d: string): string[] => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(dir).sort()) { h.update(path.relative(dir, f)); h.update(fs.readFileSync(f)); }
  return h.digest('hex');
}

export async function exploreOnceIos(o: IosExploreOptions): Promise<IosExploreOutcome> {
  const {assertGranted, installApp, IosAppSession} = await import('../../packages/worker/src/ios/session.ts');
  const {CompanionExploreDriver, iosSessionTransport} = await import('../../packages/worker/src/engines/flutter/explore-driver-companion.ts');
  const {exploreDirect} = await import('../../packages/worker/src/engines/flutter/explore-direct.ts');
  const {humanInputFor} = await import('../../packages/worker/src/engines/flutter/explore-human.ts');
  assertGranted(o.udid, o.bundleId);
  await installApp('simulator', o.udid, o.bundleId, o.app);
  const session = new IosAppSession(o.udid, o.bundleId, 'simulator');
  const driver = new CompanionExploreDriver(iosSessionTransport(session), {denyRegex: new RegExp(FIXTURE_DENY, 'i'), human: humanInputFor('companion', 'fast')});
  try {
    await driver.start();
    const r = await exploreDirect({
      driver, profile: o.profile, seed: o.seed, maxSteps: o.maxSteps, maxMinutes: o.maxMinutes, outDir: o.outDir, denyActionPattern: FIXTURE_DENY,
      sampleInputs: ['TA bench', '42'], authSteps: FIXTURE_AUTH_STEPS as any, authRoutePrefixes: FIXTURE_AUTH_PREFIXES, authenticate: o.authenticate, creds: o.creds,
      buildId: appBundleSha256(o.app), deviceProfile: 'ios-simulator', ...(o.rankLevels ? {w10: {levels: o.rankLevels}} : {}),
    });
    const blocked = o.authenticate && !r.bootstrapSucceeded;
    return {
      platform: 'ios', status: blocked ? 'blocked' : 'passed', summary: blocked ? 'fixture sign-in did not leave the auth routes' : `${r.steps} steps, ${r.tapRoutes.length} routes`,
      steps: r.steps, states: r.states, tapRoutes: r.tapRoutes, graphRoutes: r.graphRoutes, bootstrapSucceeded: r.bootstrapSucceeded, findings: r.findings,
      ...(r.reward ? {reward: {total: r.reward.total, byKind: r.reward.byKind as Record<string, {events: number; paid: number}>}} : {}),
      driverStats: {...driver.stats}, ms: r.ms,
    };
  } finally {
    await driver.close().catch(() => undefined);
  }
}
