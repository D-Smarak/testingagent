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

/**
 * W10 X5.2 multi-resource acquisition order. Duplicate names merge (exclusive wins) and names sort by code point, so
 * every acquirer takes the per-name advisory locks in one global order: two jobs that each need several devices can
 * never hold one lock while waiting for the other's (no wait cycle, model-checked as NoLockWaitCycle in
 * specs/formal/MultiDeviceLease.tla).
 */
export function orderLeaseRequests(wanted: {name: string; mode: LeaseMode}[]): {name: string; mode: LeaseMode}[] {
  const merged = new Map<string, LeaseMode>();
  for (const {name, mode} of wanted) merged.set(name, merged.get(name) === 'exclusive' || mode === 'exclusive' ? 'exclusive' : 'shared');
  return [...merged.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(name => ({name, mode: merged.get(name)!}));
}

export type AcquireAllResult = {ok: true; names: string[]} | {ok: false; failed: string; reason: 'precheck' | 'conflict'};

/**
 * W10 X5.2 all-or-nothing acquisition inside the caller's transaction: sorted order, an optional per-name precheck
 * (device ownership and freshness), and on the first failure every row this job+fence wrote is deleted before
 * returning, so no partial hold survives even if the caller forgot to roll back (the caller still rolls back).
 * Rows share the job's fence, so heartbeat renewal, completion and expiry release all of them together
 * (NoPartialHold, FencedRelease in specs/formal/MultiDeviceLease.tla).
 */
export async function acquireAllLeases(c: pg.PoolClient, wanted: {name: string; mode: LeaseMode}[], jobId: string, fence: string, leaseSql: string,
  precheck?: (name: string) => Promise<boolean>): Promise<AcquireAllResult> {
  const ordered = orderLeaseRequests(wanted);
  for (const {name} of ordered) if (!LEASE_NAME.test(name)) throw Object.assign(Error('Invalid resource lease name'), {statusCode: 400});
  const names: string[] = [];
  for (const {name, mode} of ordered) {
    const pre = precheck ? await precheck(name) : true;
    const granted = pre && (await acquireLease(c, name, mode, jobId, fence, leaseSql));
    if (!granted) {
      if (names.length) await c.query('DELETE FROM resource_leases WHERE job_id=$1 AND fence=$2', [jobId, fence]);
      return {ok: false, failed: name, reason: pre ? 'conflict' : 'precheck'};
    }
    names.push(name);
  }
  return {ok: true, names};
}
