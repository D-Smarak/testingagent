import type pg from 'pg';
import {explainRouting, routableWorker, type RoutingExplanation, type RoutingJob} from '../../../../packages/contracts/src/index.ts';

type Querier = pg.Pool | pg.PoolClient;

/**
 * C2 fleet routing inputs, read in the same statement as the job row. The device owner is the `devices` row the
 * heartbeat maintains (the single source of truth for ownership); the environment fields come from its stored config.
 * Every column is prefixed `routing_` so the lease route can strip them before the job goes to the worker.
 */
export const ROUTING_JOINS = 'LEFT JOIN environments routing_env ON routing_env.id=j.environment_id LEFT JOIN devices routing_dev ON routing_dev.id=j.device_id';
export const ROUTING_COLUMNS = [
  'j.engine AS routing_engine',
  'j.device_id AS routing_device_id',
  "j.input->'resourceLeases' AS routing_resource_leases",
  "routing_env.config->>'hostSite' AS routing_host_site",
  "routing_env.config->'logs'->>'kind' AS routing_log_kind",
  "(routing_env.config->'fixtures'->'restore') IS NOT NULL AS routing_fixture_restore",
  'routing_dev.worker_id AS routing_device_worker',
  'routing_dev.platform AS routing_device_platform',
  "COALESCE(routing_dev.info->>'status'='connected' AND routing_dev.last_seen>now()-interval '60 seconds', false) AS routing_device_connected",
].join(', ');

/** Map a row carrying ROUTING_COLUMNS to the pure resolver's input. */
export function routingJob(row: Record<string, any>): RoutingJob {
  const hasEnv = row.routing_host_site != null || row.routing_log_kind != null || row.routing_fixture_restore === true;
  return {
    engine: String(row.routing_engine),
    deviceId: row.routing_device_id ?? null,
    device: row.routing_device_id && row.routing_device_worker
      ? {id: row.routing_device_id, workerId: row.routing_device_worker, platform: row.routing_device_platform === 'ios' ? 'ios' : 'android', connected: row.routing_device_connected === true}
      : null,
    input: {resourceLeases: row.routing_resource_leases},
    environment: hasEnv
      ? {hostSite: row.routing_host_site ?? undefined, logs: row.routing_log_kind ? {kind: row.routing_log_kind} : undefined, fixtures: row.routing_fixture_restore ? {restore: true} : undefined}
      : null,
  };
}

/** Workers that can currently lease: not revoked and seen within the lease window. */
const ACTIVE_WORKERS = "SELECT id,capabilities FROM workers WHERE NOT revoked AND last_seen>now()-interval '90 seconds'";

/**
 * Why a queued job has not been leased: its resolved requirements, the active workers that satisfy them, and a
 * plain-language `waitingFor` when no active worker does (read-only; no state change, no migration).
 */
export async function explainQueuedJob(q: Querier, jobId: string): Promise<RoutingExplanation | undefined> {
  const row = (await q.query(`SELECT ${ROUTING_COLUMNS} FROM jobs j ${ROUTING_JOINS} WHERE j.id=$1 AND j.status='queued'`, [jobId])).rows[0];
  if (!row) return undefined;
  const workers = (await q.query(ACTIVE_WORKERS)).rows.map(w => routableWorker(w.id, w.capabilities));
  const explanation = explainRouting(routingJob(row), workers);
  if (!workers.length) return {...explanation, waitingFor: `no active worker (none sent a heartbeat in the last 90 seconds); needs ${explanation.waitingFor}`};
  return explanation;
}
