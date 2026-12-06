import type {FastifyInstance} from 'fastify';
import {assertAllowlistedPackage, assertCoordinatorIOSBundleId, d28DeviceRefusal, isD28IOSBundleId, isGrantableIOSDevice} from '../../../../packages/contracts/src/index.ts';
import {admin} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import type {Deps} from './types.ts';

export async function deviceRoutes(app: FastifyInstance, {db}: Deps) {
  app.get('/api/v1/devices', async (req: any) => {
    admin(req);
    return (
      await db.query(
        "SELECT d.*, COALESCE(json_agg(g.package_name ORDER BY g.package_name) FILTER (WHERE g.package_name IS NOT NULL),'[]') AS grants FROM devices d LEFT JOIN device_package_grants g ON g.device_id=d.id GROUP BY d.id ORDER BY d.id",
      )
    ).rows;
  });

  app.post('/api/v1/devices/:id/grants', async (req: any, reply) => {
    admin(req);
    // D-28: the one iOS id outside the Android allowlist is the app's prod_phase1 bundle, granted only in its scope
    // (a ta-* simulator of a mac-lab worker; 403 otherwise). Every other id must be on the Android allowlist (400 first).
    const d28 = isD28IOSBundleId(req.body?.packageName);
    const pkg: string = d28 ? req.body.packageName : assertAllowlistedPackage(req.body?.packageName);
    const device = (await db.query('SELECT id,kind,avd_name,platform FROM devices WHERE id=$1', [req.params.id])).rows[0];
    if (!device) return reply.code(404).send({error: 'Unknown device; attach it so the worker reports it first'});
    if (d28) {
      const scope = (await db.query(`SELECT d.info->>'name' AS name, w.capabilities->>'site' AS site FROM devices d JOIN workers w ON w.id=d.worker_id WHERE d.id=$1`, [device.id])).rows[0];
      const refusal = d28DeviceRefusal({...device, name: scope?.name ?? null, site: scope?.site ?? null});
      if (refusal) return reply.code(403).send({error: refusal});
    } else if (device.platform === 'ios') {
      // X2.5/X5.5: iOS grants, exact iOS bundle allowlist, only on a well-formed iOS simulator or phone (fail-closed, 403).
      if (!isGrantableIOSDevice(device)) return reply.code(403).send({error: 'iOS grants require an ios:simulator:* simulator or ios:physical:* phone'});
      try { assertCoordinatorIOSBundleId(pkg); } catch (e: any) { return reply.code(403).send({error: e.message}); }
    } else if (device.platform !== 'android') return reply.code(403).send({error: 'Android package grants require an Android device'});
    if (device.kind === 'emulator' && !/^ta-/.test(device.avd_name ?? '')) return reply.code(403).send({error: 'Emulator grants are only for TestingAgent-owned ta-* AVDs'});
    await db.query('INSERT INTO device_package_grants(device_id,package_name,granted_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [device.id, pkg, 'admin']);
    await audit(db, 'admin', 'device.grant', device.id, {packageName: pkg, kind: device.kind, avd: device.avd_name ?? undefined});
    return {ok: true, deviceId: device.id, packageName: pkg};
  });

  app.delete('/api/v1/devices/:id/grants/:packageName', async (req: any) => {
    admin(req);
    const r = await db.query('DELETE FROM device_package_grants WHERE device_id=$1 AND package_name=$2', [req.params.id, req.params.packageName]);
    await audit(db, 'admin', 'device.revoke-grant', req.params.id, {packageName: req.params.packageName, removed: r.rowCount});
    return {ok: true, removed: r.rowCount};
  });
}
