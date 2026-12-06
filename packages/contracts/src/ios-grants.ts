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
 */
import {ANDROID_PACKAGE_ALLOWLIST, assertAllowlistedPackage} from './android.ts';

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
    return {packageName: assertCoordinatorIOSBundleId(opts.bundleId ?? opts.package)};
  }
  if (opts.bundleId) throw Error('--bundle-id is only for ios:* devices; Android devices take --package');
  return {packageName: assertAllowlistedPackage(opts.package)};
}
