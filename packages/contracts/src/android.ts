/**
 * Phase A Android authorization (owner-approved). Exact string match only: no prefixes,
 * no case folding, no trimming. Anything else – including the production app
 * `com.nepolive.nepo_live`, system packages and launchers – is rejected.
 * A package must additionally be granted per device (device_package_grants).
 * Changing this list requires a reviewed migration because the DB CHECK mirrors it.
 */
export const ANDROID_PACKAGE_ALLOWLIST = [
  'internal.testingagent.pilot',
  'com.nepolive.nepo_live.dev',
  'com.nepolive.nepo_live.stg',
] as const;
export type AllowlistedPackage = (typeof ANDROID_PACKAGE_ALLOWLIST)[number];

/** Explicitly named so error messages and tests are unambiguous. */
export const EXPLICITLY_FORBIDDEN_PACKAGES = ['com.nepolive.nepo_live'] as const;

export function isAllowlistedPackage(value: unknown): value is AllowlistedPackage {
  return typeof value === 'string' && (ANDROID_PACKAGE_ALLOWLIST as readonly string[]).includes(value);
}

export const PACKAGE_DENIED_MESSAGE =
  'Only the authorized pilot or allowlisted NepoLive dev/stg Android packages are allowed';

export function assertAllowlistedPackage(value: unknown): AllowlistedPackage {
  if (!isAllowlistedPackage(value)) throw Object.assign(Error(`${PACKAGE_DENIED_MESSAGE}: ${String(value).slice(0, 120)}`), {statusCode: 400});
  return value;
}
