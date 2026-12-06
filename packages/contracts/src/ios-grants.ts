/**
 * W10 X2.5/X5.5 — iOS device grants on the coordinator (pure policy; no I/O).
 *
 * The worker already refuses any iOS bundle id that is not an exact entry of its local allowlist
 * (`packages/worker/src/ios/policy.ts` `assertIOSBundleId`) and keeps its own per-device grants
 * (`.state/ios-grants.json`, `scripts/ios-device.ts`). The coordinator now holds per-device iOS grants too, so a job
 * (for example the `session-mobile` child of a cross-worker scenario role) can name an iOS device and pass the same
 * fail-closed grant check as an Android device. The rules:
 *
 *  - exact match against `COORDINATOR_IOS_BUNDLE_IDS`: same bundle-id syntax as the worker, no prefixes, no case
 *    folding, no trimming. Anything else (including every production bundle id) is refused;
 *  - the device is an iOS simulator reported as `ios:simulator:<udid>` or an iOS phone reported as
 *    `ios:physical:<udid>` (the ids `packages/worker/src/ios/devices.ts` reports), with the matching kind;
 *  - the grant is a row of `device_package_grants`. That table's CHECK holds only the Android package allowlist, so
 *    today the coordinator list is the TestingAgent pilot id `internal.testingagent.pilot` alone (the same id on both
 *    platforms; the W10 fixture app that used it was removed by D-43). Adding the owner-approved dev/stg iOS bundle ids (D-22) needs a reviewed
 *    migration that widens that CHECK; until then they are refused here (fail-closed), not stored elsewhere.
 *  - D-42: migration 0021 adds exactly one iOS id to that CHECK, the D-28 bundle, and only in the D-28 scope below.
 */
import {ANDROID_PACKAGE_ALLOWLIST, D28_IOS_BUNDLE_ID, assertAllowlistedPackage} from './android.ts';

/** The worker's bundle-id syntax (`packages/worker/src/ios/policy.ts`). */
export const IOS_BUNDLE_ID_PATTERN = /^(?=.{1,160}$)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+){1,8}$/;

/** Bundle ids the coordinator may grant on an iOS device. Every entry must also be in the grants table's CHECK. */
export const COORDINATOR_IOS_BUNDLE_IDS: readonly string[] = Object.freeze(['internal.testingagent.pilot']);

/** iOS device ids as the worker reports them, with the kind each prefix implies. */
export const IOS_DEVICE_ID = /^ios:(simulator|physical):[A-Za-z0-9-]{1,64}$/;

export function isCoordinatorIOSBundleId(value: unknown): value is string {
  return typeof value === 'string' && IOS_BUNDLE_ID_PATTERN.test(value) && COORDINATOR_IOS_BUNDLE_IDS.includes(value)
    && (ANDROID_PACKAGE_ALLOWLIST as readonly string[]).includes(value);
}

/**
 * D-28 (owner, 2026-11-28/29): the target app's `prod_phase1` iOS build carries the production bundle id and its API backend
 * is `staging-live`. It is grantable on the coordinator only in that scope, and nowhere else:
 *  - on an iOS **simulator** (`ios:simulator:*`) whose reported simulator name starts with `ta-` (the `ta-iphone`
 *    simulator; the lab iPhone 11 has no working route, D-42 uses simulators), owned by a worker at site `mac-lab`;
 *  - for the `ios-explore` engine only, on a `staging` environment (`iosExploreLaneDecision`, ios-explore.ts).
 * The Android production app stays prohibited everywhere (`android.ts`); `productionEnabled` stays false. The id itself
 * (`D28_IOS_BUNDLE_ID`) lives with the app policy in `android.ts`.
 */
export const D28_IOS_SITES: readonly string[] = Object.freeze(['mac-lab']);
export const D28_IOS_ENVIRONMENT_KINDS: readonly string[] = Object.freeze(['staging']);
export const D28_IOS_ENGINES: readonly string[] = Object.freeze(['ios-explore']);
/** TestingAgent-owned simulator names (the `ta-*` rule of Android AVDs). */
export const TA_SIMULATOR_NAME = /^ta-[a-z0-9-]{1,40}$/;

export const isD28IOSBundleId = (value: unknown): value is string => value === D28_IOS_BUNDLE_ID;

/** Any bundle id the coordinator may hold an iOS grant for: the allowlist, plus the D-28 bundle in its scope. */
export const isGrantableIOSBundleId = (value: unknown): value is string => isCoordinatorIOSBundleId(value) || isD28IOSBundleId(value);

/**
 * May the D-28 bundle be granted on (or used with) this device? A simulator id of the right kind, a `ta-*` simulator
 * name reported by the worker, and an owning worker whose site is `mac-lab`. Undefined = allowed.
 */
export function d28DeviceRefusal(device: {id: string; platform?: string | null; kind?: string | null; name?: string | null; site?: string | null}): string | undefined {
  if (!isGrantableIOSDevice(device) || device.kind !== 'simulator') return `${D28_IOS_BUNDLE_ID} is granted only on an ios:simulator:* simulator (D-28)`;
  if (typeof device.name !== 'string' || !TA_SIMULATOR_NAME.test(device.name)) return `${D28_IOS_BUNDLE_ID} is granted only on a TestingAgent-owned ta-* simulator (the worker reports its name)`;
  if (typeof device.site !== 'string' || !D28_IOS_SITES.includes(device.site)) return `${D28_IOS_BUNDLE_ID} is granted only on a simulator of site ${D28_IOS_SITES.join(', ')} (D-28)`;
  return undefined;
}

export const IOS_BUNDLE_DENIED_MESSAGE = 'Only the allowlisted TestingAgent iOS bundle ids may be granted on an iOS device';

export function assertCoordinatorIOSBundleId(value: unknown): string {
  if (!isCoordinatorIOSBundleId(value)) throw Object.assign(Error(`${IOS_BUNDLE_DENIED_MESSAGE}: ${String(value).slice(0, 120)}`), {statusCode: 403});
  return value;
}

/** Is this a well-formed iOS device of the kind its id names (`ios:simulator:*` simulator, `ios:physical:*` phone)? */
export function isGrantableIOSDevice(device: {id: string; platform?: string | null; kind?: string | null}): boolean {
  const m = IOS_DEVICE_ID.exec(device.id);
  return device.platform === 'ios' && Boolean(m) && m![1] === device.kind;
}

/**
 * `testingagent device grant <deviceId>`: the grant request body. An `ios:*` device takes `--bundle-id` (or
 * `--package` holding the same id) and must name an allowlisted iOS bundle id; any other device takes an allowlisted
 * Android `--package`.
 */
export function deviceGrantRequest(deviceId: string, opts: {package?: string; bundleId?: string}): {packageName: string} {
  if (deviceId.startsWith('ios:')) {
    if (opts.package && opts.bundleId && opts.package !== opts.bundleId) throw Error('Give the iOS bundle id once (--bundle-id)');
    const bundleId = opts.bundleId ?? opts.package;
    // D-28: the coordinator decides the scope (ta-* simulator of mac-lab); the CLI only passes the exact id through.
    if (isD28IOSBundleId(bundleId) && deviceId.startsWith('ios:simulator:')) return {packageName: bundleId};
    return {packageName: assertCoordinatorIOSBundleId(bundleId)};
  }
  if (opts.bundleId) throw Error('--bundle-id is only for ios:* devices; Android devices take --package');
  return {packageName: assertAllowlistedPackage(opts.package)};
}
