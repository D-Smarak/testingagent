/**
 * The explorer's build identity check (pure policy; no I/O).
 *
 * Every synthetic mobile build and exploration path requires a loopback **HTTPS** origin whose certificate is pinned
 * into the build identity; the W11 staging lane (`staging-lane.ts`) is the one exception and has its own identity.
 *
 * D-43 (2026-12-06): the W10 bench fixture app (`ta-bench-mobile`) and its plain-HTTP loopback lane were removed. A
 * build identity that still says `transport: 'loopback-http'` (the retired fixture lane) is refused on every lane.
 */

import {STAGING_TRANSPORT, isStagingIdentity, stagingHttpsOrigin} from './staging-lane.ts';

/** The retired W10 fixture lane's transport (D-43): never accepted any more. */
export const RETIRED_LOOPBACK_HTTP_TRANSPORT = 'loopback-http';

export type BuildIdentityCheck = {ok: true} | {ok: false; reason: string};

/**
 * Pure part of the explorer's identity check. Synthetic lanes: the identity's pin must equal the live certificate, and
 * the APK sha256, package and origin must match an identity from a verified synthetic environment. Staging: see
 * `checkStagingBuildIdentity`. Production: refused.
 */
export function checkBuildIdentity(identity: any, want: {buildSha256: string; packageName: string; origin: string; liveCertificateSha256?: string; environmentKind?: string}): BuildIdentityCheck {
  if (!identity || typeof identity !== 'object') return {ok: false, reason: 'Missing build identity'};
  // W11 (D-36): production never runs a build; a staging lane accepts only a staging identity (staging-lane.ts), and a
  // staging identity is refused on every other lane.
  if (want.environmentKind === 'production') return {ok: false, reason: 'Builds never run on a production environment'};
  if (want.environmentKind === 'staging') return checkStagingBuildIdentity(identity, want);
  if (isStagingIdentity(identity)) return {ok: false, reason: 'A staging build cannot run on a synthetic lane'};
  if (identity.syntheticEnvironmentVerified !== true || identity.sha256 !== want.buildSha256 || identity.packageName !== want.packageName || identity.origin !== want.origin)
    return {ok: false, reason: 'Local APK identity changed'};
  if (identity.transport === RETIRED_LOOPBACK_HTTP_TRANSPORT) return {ok: false, reason: 'A loopback-http build (the retired W10 fixture lane, D-43) cannot run'};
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
