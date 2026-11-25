import {IOS_ALLOWED_BUNDLE_IDS} from '../../../contracts/src/ios-build.ts';
import {workerConfig} from '../config.ts';

export const IOS_BUNDLE_ID = /^(?=.{1,160}$)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+){1,8}$/;
export const localIOSBundleIds: readonly string[] = Object.freeze(workerConfig.iosAllowedBundleIds.length
  ? [...workerConfig.iosAllowedBundleIds] : [...IOS_ALLOWED_BUNDLE_IDS]);

/** Exact match against the local owner's dev/stg configuration. Default is empty. */
export function assertIOSBundleId(bundleId: string, allowlist = localIOSBundleIds) {
  if (!IOS_BUNDLE_ID.test(bundleId) || !allowlist.includes(bundleId)) {
    throw Error('iOS bundle ID is not on the local dev/stg allowlist');
  }
  return bundleId;
}
