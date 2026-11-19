import type pg from 'pg';
import {assertAllowlistedPackage, DEVICE_ENGINES, type Engine} from '../../../../packages/contracts/src/index.ts';

type Querier = pg.Pool | pg.PoolClient;

export const isDeviceEngine = (engine: string) => (DEVICE_ENGINES as string[]).includes(engine);

export async function hasGrant(q: Querier, deviceId: string, packageName: string) {
  return !!(await q.query('SELECT 1 FROM device_package_grants WHERE device_id=$1 AND package_name=$2', [deviceId, packageName])).rowCount;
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
