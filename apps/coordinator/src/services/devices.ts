import type pg from 'pg';
import {assertAllowlistedPackage, d28DeviceRefusal, DEVICE_ENGINES, isCoordinatorIOSBundleId, isD28IOSBundleId, isGrantableIOSBundleId, isGrantableIOSDevice, isIOSDeviceEngine, type Engine} from '../../../../packages/contracts/src/index.ts';

type Querier = pg.Pool | pg.PoolClient;

export const isDeviceEngine = (engine: string) => (DEVICE_ENGINES as string[]).includes(engine);

/**
 * A grant counts only for a physical device, or for an emulator running a TestingAgent-owned `ta-*` AVD: emulator
 * serials (emulator-5554) are reused by any AVD, so the AVD name reported by the worker is part of the check.
 */
export async function hasGrant(q: Querier, deviceId: string, packageName: string) {
  if ((await q.query(`SELECT 1 FROM device_package_grants g JOIN devices d ON d.id=g.device_id
    WHERE g.device_id=$1 AND g.package_name=$2 AND d.platform='android' AND (d.kind <> 'emulator' OR d.avd_name LIKE 'ta-%')`, [deviceId, packageName])).rowCount) return true;
  // X2.5/X5.5: an iOS simulator (`ios:simulator:*`) or iOS phone (`ios:physical:*`) counts too, but only for an
  // allowlisted iOS bundle id (`contracts/src/ios-grants.ts`, exact match, fail-closed).
  if (!deviceId.startsWith('ios:')) return false;
  // D-28: the app's prod_phase1 bundle counts only on a ta-* simulator owned by a mac-lab worker (re-read here, so a
  // device that moved to another worker or was renamed loses the grant at lease time too).
  if (isD28IOSBundleId(packageName)) {
    const d = (await q.query(`SELECT d.id, d.platform, d.kind, d.info->>'name' AS name, w.capabilities->>'site' AS site FROM device_package_grants g
      JOIN devices d ON d.id=g.device_id JOIN workers w ON w.id=d.worker_id WHERE g.device_id=$1 AND g.package_name=$2 AND d.platform='ios'`, [deviceId, packageName])).rows[0];
    return Boolean(d) && !d28DeviceRefusal(d);
  }
  if (!isCoordinatorIOSBundleId(packageName)) return false;
  const row = (await q.query(`SELECT d.id, d.platform, d.kind FROM device_package_grants g JOIN devices d ON d.id=g.device_id
    WHERE g.device_id=$1 AND g.package_name=$2 AND d.platform='ios'`, [deviceId, packageName])).rows[0];
  return Boolean(row) && isGrantableIOSDevice(row);
}

/** Resolve the package a device job will touch: explicit job value first, then the legacy project field. */
export function jobPackage(engine: Engine | string, explicit: string | undefined, projectConfig: any): string | undefined {
  if (!isDeviceEngine(engine)) return undefined;
  return explicit ?? projectConfig?.packageName;
}

/** Fail-closed: allowlisted package AND an explicit grant on this device. */
export async function assertDevicePackage(q: Querier, deviceId: string | null | undefined, packageName: string | undefined) {
  const pkg = assertAllowlistedPackage(packageName);
  if (!deviceId) throw Object.assign(Error('Device engines require an explicit device'), {statusCode: 400});
  if (!(await hasGrant(q, deviceId, pkg))) throw Object.assign(Error(`Device ${deviceId} has no grant for package ${pkg}`), {statusCode: 403, code: 'device-grant-missing'});
  return pkg;
}

/**
 * D-42: the iOS counterpart of `assertDevicePackage` for iOS device engines (`ios-explore`): a grantable iOS bundle id
 * (exact) and an explicit grant on this iOS device (`hasGrant`, D-28 scope included). Fail-closed.
 */
export async function assertIOSDeviceBundle(q: Querier, engine: string, deviceId: string | null | undefined, bundleId: string | undefined) {
  if (!isIOSDeviceEngine(engine)) throw Object.assign(Error(`${engine} is not an iOS device engine`), {statusCode: 400});
  if (!isGrantableIOSBundleId(bundleId)) throw Object.assign(Error(`iOS bundle ${String(bundleId ?? 'none').slice(0, 120)} is not grantable`), {statusCode: 400, code: 'ios-bundle-denied'});
  if (!deviceId || !deviceId.startsWith('ios:')) throw Object.assign(Error(`${engine} requires an explicit iOS device`), {statusCode: 400});
  if (!(await hasGrant(q, deviceId, bundleId))) throw Object.assign(Error(`Device ${deviceId} has no grant for iOS bundle ${bundleId}`), {statusCode: 403, code: 'device-grant-missing'});
  return bundleId;
}
