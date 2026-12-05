/**
 * W10 X2.4/X8 — the fixture's loopback-HTTP lane (pure policy; no I/O).
 *
 * Every mobile build and exploration path requires a loopback **HTTPS** origin whose certificate is pinned into the
 * build identity. The W10 bench fixture (`targets/ta-bench-mobile`, `fixtures/ta-bench-social`) is plain HTTP on
 * `127.0.0.1:18490`, reached from a phone through `adb reverse`, and has zero product-app code. This module is the one
 * narrow exception, so that the fixture can run through the coordinator (`apk-import` → `mobile-explore`):
 *
 *  - the environment kind is `local` (never staging, qa-clone or production);
 *  - the origin is `http://127.0.0.1:<port>` or `http://localhost:<port>`, with an explicit port and nothing else
 *    (no credentials, path, query or fragment);
 *  - **every** flavor of the project's Flutter target is the fixture package `internal.testingagent.pilot`, and the job
 *    package is that package too. A product project (its dev/stg packages) never qualifies, even with an HTTP origin;
 *  - the build identity still pins the APK by sha256 and records `transport: 'loopback-http'` with no certificate pin.
 *
 * Anything else falls back to the unchanged loopback-HTTPS rules.
 */

import {STAGING_TRANSPORT, isStagingIdentity, stagingHttpsOrigin} from './staging-lane.ts';

export const FIXTURE_PACKAGE = 'internal.testingagent.pilot';
export const FIXTURE_TRANSPORT = 'loopback-http';

export type FixtureLaneDecision = {allowed: true; origin: string} | {allowed: false; reason: string};

/** A plain-HTTP loopback origin with an explicit port and nothing else, or undefined. */
export function loopbackHttpOrigin(origin: unknown): URL | undefined {
  if (typeof origin !== 'string') return undefined;
  let url: URL;
  try { url = new URL(origin); } catch { return undefined; }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) return undefined;
  if (!url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined;
  return url;
}

/**
 * May this job use the fixture's loopback-HTTP lane? `flavorPackages` are the packages of every flavor of the
 * project's Flutter target; `packageName` is the job's package.
 */
export function fixtureHttpLaneDecision(o: {environmentKind: string | null | undefined; origin: unknown; flavorPackages: readonly string[]; packageName: string | null | undefined}): FixtureLaneDecision {
  if (o.environmentKind !== 'local') return {allowed: false, reason: `The loopback-HTTP fixture lane needs a local environment (got ${o.environmentKind ?? 'none'})`};
  const url = loopbackHttpOrigin(o.origin);
  if (!url) return {allowed: false, reason: 'The loopback-HTTP fixture lane needs an origin http://127.0.0.1:<port> or http://localhost:<port> and nothing else'};
  if (!o.flavorPackages.length || o.flavorPackages.some(p => p !== FIXTURE_PACKAGE))
    return {allowed: false, reason: `The loopback-HTTP fixture lane is only for projects whose every flavor is ${FIXTURE_PACKAGE}`};
  if (o.packageName !== FIXTURE_PACKAGE) return {allowed: false, reason: `The loopback-HTTP fixture lane is only for the package ${FIXTURE_PACKAGE}`};
  return {allowed: true, origin: url.origin};
}

/** The build identity fields for an APK on the fixture lane (no certificate: the transport is plain HTTP on loopback). */
export function fixtureIdentityTransport() {
  return {transport: FIXTURE_TRANSPORT, pinnedSha256: null} as const;
}

export type BuildIdentityCheck = {ok: true} | {ok: false; reason: string};

/**
 * Pure part of the explorer's identity check. HTTPS: the identity's pin must equal the live certificate (as before).
 * Fixture lane: the identity must say `transport: 'loopback-http'` and carry no pin. Both: the APK sha256, package and
 * origin must match, and the identity must come from a verified synthetic environment.
 */
export function checkBuildIdentity(identity: any, want: {buildSha256: string; packageName: string; origin: string; fixtureLane: boolean; liveCertificateSha256?: string; environmentKind?: string}): BuildIdentityCheck {
  if (!identity || typeof identity !== 'object') return {ok: false, reason: 'Missing build identity'};
  // W11 (D-36): production never runs a build; a staging lane accepts only a staging identity (staging-lane.ts), and a
  // staging identity is refused on every other lane.
  if (want.environmentKind === 'production') return {ok: false, reason: 'Builds never run on a production environment'};
  if (want.environmentKind === 'staging') return checkStagingBuildIdentity(identity, want);
  if (isStagingIdentity(identity)) return {ok: false, reason: 'A staging build cannot run on a synthetic lane'};
  if (identity.syntheticEnvironmentVerified !== true || identity.sha256 !== want.buildSha256 || identity.packageName !== want.packageName || identity.origin !== want.origin)
    return {ok: false, reason: 'Local APK identity changed'};
  if (want.fixtureLane) {
    if (identity.transport !== FIXTURE_TRANSPORT || identity.pinnedSha256 != null) return {ok: false, reason: 'Fixture build identity must be loopback-http with no certificate pin'};
    return {ok: true};
  }
  if (identity.transport === FIXTURE_TRANSPORT) return {ok: false, reason: 'A loopback-http build cannot run on an HTTPS lane'};
  if (typeof identity.pinnedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(identity.pinnedSha256) || identity.pinnedSha256 !== want.liveCertificateSha256)
    return {ok: false, reason: 'HTTPS certificate changed'};
  return {ok: true};
}

/**
 * W11 staging lane (D-36): the identity must be the one `apk-import` writes for a `staging` environment (kind, transport,
 * no certificate pin, explicitly not synthetic) and match the APK sha256, the package and the environment's public
 * HTTPS origin exactly. A synthetic (loopback) identity is refused here.
 */
export function checkStagingBuildIdentity(identity: any, want: {buildSha256: string; packageName: string; origin: string}): BuildIdentityCheck {
  if (!identity || typeof identity !== 'object') return {ok: false, reason: 'Missing build identity'};
  if (identity.syntheticEnvironmentVerified !== false || identity.environmentKind !== 'staging' || identity.transport !== STAGING_TRANSPORT)
    return {ok: false, reason: 'A synthetic (local) build cannot run on the staging lane; import the staging APK for this environment'};
  if (identity.pinnedSha256 != null) return {ok: false, reason: 'A staging build identity carries no certificate pin'};
  if (!stagingHttpsOrigin(want.origin) || identity.origin !== want.origin) return {ok: false, reason: 'Staging build identity origin does not match the environment'};
  if (typeof identity.sha256 !== 'string' || identity.sha256 !== want.buildSha256 || identity.packageName !== want.packageName)
    return {ok: false, reason: 'Staging APK identity changed'};
  return {ok: true};
}
