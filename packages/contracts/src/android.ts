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

/**
 * D-28 (owner, 2026-11-28/29; D-42 job path): the app's `prod_phase1` iOS build carries its production iOS bundle id and
 * talks to `staging-live`. The one iOS id the grants CHECK holds besides this allowlist (migration 0021). Its scope is
 * enforced in `ios-grants.ts` (`d28DeviceRefusal`) and `ios-explore.ts` (`iosExploreLaneDecision`). Not an Android package.
 */
export const D28_IOS_BUNDLE_ID = 'com.nepolive.nepoLive';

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

/**
 * Runtime ("dangerous") permissions the broker may grant or revoke for its own granted package (`pm grant|revoke`).
 * An exact list, not a pattern: `pm grant` also accepts development permissions such as WRITE_SECURE_SETTINGS,
 * which would let an app change global device settings, so anything not listed here is refused.
 */
export const ANDROID_RUNTIME_PERMISSIONS = [
  'CAMERA', 'RECORD_AUDIO', 'ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION', 'POST_NOTIFICATIONS',
  'READ_CONTACTS', 'WRITE_CONTACTS', 'READ_MEDIA_IMAGES', 'READ_MEDIA_VIDEO', 'READ_MEDIA_AUDIO', 'READ_MEDIA_VISUAL_USER_SELECTED',
  'READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE', 'READ_PHONE_STATE', 'CALL_PHONE', 'BLUETOOTH_CONNECT', 'BLUETOOTH_SCAN',
  'READ_CALENDAR', 'WRITE_CALENDAR',
].map(name => 'android.permission.' + name);

/** Maestro `launchApp.permissions` names (Android subset) → the runtime permissions each one covers. */
export const PERMISSION_GROUPS: Record<string, string[]> = {
  camera: ['CAMERA'],
  microphone: ['RECORD_AUDIO'],
  location: ['ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION'],
  notifications: ['POST_NOTIFICATIONS'],
  contacts: ['READ_CONTACTS', 'WRITE_CONTACTS'],
  medialibrary: ['READ_MEDIA_IMAGES', 'READ_MEDIA_VIDEO', 'READ_MEDIA_AUDIO', 'READ_MEDIA_VISUAL_USER_SELECTED'],
  storage: ['READ_EXTERNAL_STORAGE', 'WRITE_EXTERNAL_STORAGE'],
  phone: ['READ_PHONE_STATE', 'CALL_PHONE'],
  bluetooth: ['BLUETOOTH_CONNECT', 'BLUETOOTH_SCAN'],
  calendar: ['READ_CALENDAR', 'WRITE_CALENDAR'],
};
for (const names of Object.values(PERMISSION_GROUPS)) for (const n of names) if (!ANDROID_RUNTIME_PERMISSIONS.includes('android.permission.' + n)) throw Error('Unlisted permission ' + n);

/** Text `adb shell input text` can type safely: the device shell re-parses it, so only shell-inert ASCII is allowed. */
export const ADB_TEXT = /^[A-Za-z0-9 @._+,:=/-]{1,256}$/;
