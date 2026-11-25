import type pg from 'pg';
import {z} from 'zod';

/**
 * M9 cooperative resource leases: many `shared` holders OR one `exclusive` owner per resource name (devices, source
 * trees, accounts, fixtures). Acquisition is serialized per name by a transaction-scoped advisory lock, so the
 * check-then-insert cannot race (model-checked as SharedExclusiveLeaseExclusion in specs/formal/CoordinatorLifecycle.tla).
 */
export const LEASE_NAME = /^(?:device|source|account|fixture|worktree):[A-Za-z0-9_.:@/-]{1,160}$/;
export const declaredLeasesSchema = z.array(z.object({name: z.string().regex(/^(?:account|fixture):[A-Za-z0-9_.:@/-]{1,120}$/), mode: z.enum(['shared', 'exclusive'])}).strict()).max(8);
export type LeaseMode = 'shared' | 'exclusive';

/** Pure decision used by the SQL path and by the model checker: can `mode` be granted given the live holders? */
export function leaseGrantable(mode: LeaseMode, live: {mode: LeaseMode; holder: string}[], holder: string) {
  const others = live.filter(l => l.holder !== holder);
  return mode === 'exclusive' ? others.length === 0 : others.every(l => l.mode === 'shared');
}

/** Acquire inside the caller's transaction. Returns false (no row written) when the request conflicts. */
export async function acquireLease(c: pg.PoolClient, name: string, mode: LeaseMode, jobId: string, fence: string, leaseSql: string) {
  if (!LEASE_NAME.test(name)) throw Object.assign(Error('Invalid resource lease name'), {statusCode: 400});
  await c.query("SELECT pg_advisory_xact_lock(hashtext('ta-lease:' || $1))", [name]);
  const live = (await c.query('SELECT lease_mode AS mode, COALESCE(holder_key, job_id::text) AS holder FROM resource_leases WHERE name=$1 AND expires_at>now()', [name])).rows;
  const holder = jobId + ':' + fence;
  if (!leaseGrantable(mode, live, holder)) return false;
  const r = await c.query(
    `INSERT INTO resource_leases(name,job_id,fence,expires_at,lease_mode,holder_key) VALUES($1,$2,$3,now()+${leaseSql},$4,$5) ON CONFLICT DO NOTHING RETURNING name`,
    [name, jobId, fence, mode, holder]);
  return !!r.rowCount;
}
