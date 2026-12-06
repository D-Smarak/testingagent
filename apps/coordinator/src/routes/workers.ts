import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {ENGINE_POLICY, LANES, class1SubscriptionList, effectivePolicy, isDeviceJob, jobDeviceIds, jobEligibleForWorker, laneOf, maxDataClass, parseSlotRequest, routableWorker, scenarioLeaseDeviceIds,
  slotAllows, stagingFleetAllows, type Lane, type SlotJob, type SlotRequest} from '../../../../packages/contracts/src/index.ts';
import {digest, redact} from '../config.ts';
import {admin, ownsJob, transaction} from '../auth/guards.ts';
import {setting, executionSettings} from '../db/settings.ts';
import {audit} from '../services/audit.ts';
import {hasGrant, isDeviceEngine} from '../services/devices.ts';
import {decideJob, evidenceDataClass, inputEvidenceRefs, resolveEnvironment} from '../services/policy.ts';
import {cleanupJobSecrets} from '../services/session-secrets.ts';
import {completeJob, finalizeEvidence, REQUIRED_REPAIR_EVIDENCE} from '../services/results.ts';
import {diagnoseInputs, incidentHistory, investigationHistory, investigationProfiles, investigationSocketHistory, uxInputs} from '../services/analysis.ts';
import {GetObjectCommand} from '@aws-sdk/client-s3';
import {z} from 'zod';
import type {BusEvent} from '../services/event-bus.ts';
import {acquireAllLeases, declaredLeasesSchema} from '../services/leases.ts';
import {ROUTING_COLUMNS, ROUTING_JOINS, routingJob} from '../services/routing.ts';
import type {Deps} from './types.ts';

const LEASE = "interval '90 seconds'";
export const LEASE_SECONDS = 90;
export const MAX_LEASE_WAIT_MS = 25_000;
const LEASE_RECHECK_MS = 5_000;
/** C2 routing scan: queued candidates read per page, and at most this many pages per lease attempt. */
export const ROUTING_SCAN_BATCH = 100;
export const ROUTING_SCAN_PAGES = 20;

/** The pre-C2 lease predicates ($1 = engines, $2 = worker id): device owner + freshness and resource leases. */
const LEASABLE = `j.status='queued' AND j.engine=ANY($1)
           AND (j.device_id IS NULL OR EXISTS(SELECT 1 FROM devices d WHERE d.id=j.device_id AND d.worker_id=$2 AND d.info->>'status'='connected' AND d.last_seen>now()-interval '60 seconds'))
           AND (j.engine!='repair' OR NOT EXISTS(SELECT 1 FROM resource_leases WHERE name='source:'||j.project_id::text))
           AND (j.device_id IS NULL OR NOT EXISTS(SELECT 1 FROM resource_leases WHERE name='device:'||j.device_id))
           AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(j.input->'resourceLeases')='array' THEN j.input->'resourceLeases' ELSE '[]'::jsonb END) rl
             JOIN resource_leases r ON r.name = rl->>'name' AND r.expires_at > now() WHERE r.lease_mode='exclusive' OR rl->>'mode'='exclusive')
           AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN j.engine='mobile-scenario' AND jsonb_typeof(j.input->'devices')='array' THEN j.input->'devices' ELSE '[]'::jsonb END) sd
             WHERE NOT EXISTS(SELECT 1 FROM devices d WHERE d.id=sd->>'deviceId' AND d.worker_id=$2 AND d.info->>'status'='connected' AND d.last_seen>now()-interval '60 seconds')
                OR EXISTS(SELECT 1 FROM resource_leases r WHERE r.name='device:'||(sd->>'deviceId')))`;

/** Extra scan columns for D-42 device slots (scan rows only; never returned to the worker). */
const SLOT_COLUMNS = "routing_env.kind AS slot_env_kind, j.input->'devices' AS slot_scenario_devices, j.input->'promptRun' AS slot_prompt_run";
const slotJobOf = (row: Record<string, any>): SlotJob => ({engine: String(row.routing_engine), device_id: row.routing_device_id ?? null, input: {devices: row.slot_scenario_devices}});
type Q = {query: (sql: string, params?: unknown[]) => Promise<{rows: any[]}>};

/** Devices in use by running staging device jobs across the fleet (for the 600 req/min fleet cap, D-36). */
async function runningStagingDevices(c: Q): Promise<string[]> {
  const rows = (await c.query(`SELECT j.engine, j.device_id, j.input FROM jobs j JOIN environments e ON e.id=j.environment_id
    WHERE j.status='running' AND e.kind='staging' AND j.device_id IS NOT NULL`)).rows;
  return rows.filter(r => isDeviceJob(r)).flatMap(r => jobDeviceIds(r));
}

/**
 * D-42 two-user prompt run started side by side (`input.promptRun.together`): a part starts only when every other part's
 * device is free of jobs outside the run (and not still tearing down on this worker), so both accounts start together
 * instead of one waiting behind an unrelated job. A start gate only; device exclusion stays with the resource leases.
 */
async function togetherReady(c: Q, row: Record<string, any>, slot: SlotRequest): Promise<boolean> {
  const runId = row.slot_prompt_run?.id;
  if (row.slot_prompt_run?.together !== true || typeof runId !== 'string') return true;
  const sibs = (await c.query(`SELECT id, engine, device_id, input FROM jobs WHERE input->'promptRun'->>'id'=$1 AND id<>$2 AND status IN ('queued','running')`, [runId, row.id])).rows;
  const run = new Set<string>([String(row.id), ...sibs.map(s => String(s.id))]);
  const mine = new Set(jobDeviceIds(slotJobOf(row)));
  for (const sib of sibs) for (const d of jobDeviceIds(sib)) {
    if (mine.has(d)) continue;
    const holders = (await c.query('SELECT job_id FROM resource_leases WHERE name=$1 AND expires_at>now()', ['device:' + d])).rows.map(h => String(h.job_id));
    if (holders.some(h => !run.has(h))) return false;
    if (!holders.length && slot.busyDevices?.includes(d)) return false;
  }
  return true;
}

/** Which bus events can make a queued job leasable for this lane: a queued/finished job or a released resource lease. */
export function leaseRelevant(e: BusEvent, lane: Lane | undefined) {
  if (e.type === 'bus.reset' || e.type === 'lease.released') return true;
  if (e.type !== 'job.updated') return false;
  const status = e.data.status;
  if (status === 'queued') return !lane || !e.data.lane || e.data.lane === lane;
  return ['passed', 'failed', 'blocked', 'cancelled'].includes(String(status));
}

/** Per-step progress envelope streamed by long-running engines (`POST /api/v1/worker/step-event`). */
const stepEventSchema = z.object({
  index: z.number().int().min(0).max(100_000),
  phase: z.string().max(40).optional(),
  route: z.string().max(240).optional(),
  action: z.string().max(240).optional(),
  source: z.string().max(40).optional(),
  cacheHit: z.boolean().optional(),
  healed: z.boolean().optional(),
  latencyMs: z.number().min(0).max(3_600_000).optional(),
  defects: z.array(z.string().max(200)).max(20).optional(),
  note: z.string().max(400).optional(),
}).strict();

export async function workerRoutes(app: FastifyInstance, {db, s3, bucket, events}: Deps) {
  app.post('/api/v1/pairing', async (req: any) => {
    admin(req);
    const code = crypto.randomBytes(12).toString('hex');
    await db.query("INSERT INTO pairing_codes(code_hash,expires_at) VALUES($1,now()+interval '5 minutes')", [digest(code)]);
    return {code, expiresInSeconds: 300};
  });

  app.post('/api/v1/worker/join', async (req: any) => {
    const {code, name, capabilities = {}} = req.body || {};
    if (!code || typeof name !== 'string') throw Error('Pairing code and name required');
    const found = await db.query('DELETE FROM pairing_codes WHERE code_hash=$1 AND expires_at>now() RETURNING code_hash', [digest(code)]);
    if (!found.rowCount) throw Error('Invalid or expired pairing code');
    const id = crypto.randomUUID(), token = crypto.randomBytes(32).toString('hex');
    await db.query('INSERT INTO workers(id,name,token_hash,capabilities) VALUES($1,$2,$3,$4)', [id, name, digest(token), capabilities]);
    return {id, token};
  });

  app.post('/api/v1/workers/:id/revoke', async (req: any) => {
    admin(req);
    await db.query('UPDATE workers SET revoked=true WHERE id=$1', [req.params.id]);
    return {ok: true};
  });

  app.post('/api/v1/worker/heartbeat', async (req: any) => {
    const id = req.identity.workerId;
    if (!id) throw Error('Worker identity required');
    const devices: any[] = Array.isArray(req.body?.devices) ? req.body.devices : [];
    await db.query('UPDATE workers SET last_seen=now(),capabilities=$2 WHERE id=$1', [id, req.body?.capabilities || {}]);
    await db.query("UPDATE devices SET info=jsonb_set(info,'{status}','\"disconnected\"') WHERE worker_id=$1 AND NOT(id=ANY($2::text[]))", [id, devices.map(d => d.id)]);
    for (const device of devices) {
      if (!device.id || !device.info) continue;
      const platform = device.platform === 'ios' ? 'ios' : 'android';
      const kind = ['physical', 'emulator', 'simulator'].includes(device.kind) ? device.kind : 'physical';
      await db.query(
        `INSERT INTO devices(id,worker_id,info,platform,kind,avd_name) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET worker_id=excluded.worker_id,info=excluded.info,platform=excluded.platform,kind=excluded.kind,avd_name=CASE WHEN excluded.kind='emulator' THEN excluded.avd_name ELSE COALESCE(excluded.avd_name,devices.avd_name) END,last_seen=now()`,
        [device.id, id, device.info, platform, kind, typeof device.avdName === 'string' ? device.avdName : null],
      );
    }
    // Lane workers renew several jobs per heartbeat; older single-job workers send jobId/fence.
    const held: {jobId: string; fence: string}[] = Array.isArray(req.body?.jobs) ? req.body.jobs.slice(0, 8) : req.body?.jobId ? [{jobId: req.body.jobId, fence: req.body.fence}] : [];
    const jobs: Record<string, {active: boolean; leaseSeconds?: number}> = {};
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const h of held) {
      // A malformed id or fence is simply not an active lease; it must not fail the heartbeat for the other jobs.
      if (!uuid.test(String(h?.jobId)) || !uuid.test(String(h?.fence))) {
        if (typeof h?.jobId === 'string') jobs[h.jobId] = {active: false};
        continue;
      }
      const r = await db.query(`UPDATE jobs SET lease_until=now()+${LEASE},updated_at=now() WHERE id=$1 AND worker_id=$2 AND fence=$3 AND status='running' RETURNING id`, [h.jobId, id, h.fence]);
      if (!r.rowCount) jobs[h.jobId] = {active: false};
      else {
        await db.query(`UPDATE resource_leases SET expires_at=now()+${LEASE} WHERE job_id=$1 AND fence=$2`, [h.jobId, h.fence]);
        jobs[h.jobId] = {active: true, leaseSeconds: LEASE_SECONDS};
      }
    }
    events?.publish('worker.heartbeat', {workerId: id, devices: devices.length, jobs: held.length});
    if (!Array.isArray(req.body?.jobs) && req.body?.jobId && !jobs[req.body.jobId]?.active) return {ok: true, jobActive: false};
    return {ok: true, jobActive: true, leaseSeconds: LEASE_SECONDS, jobs};
  });

  /** One lease attempt (M8 semantics plus C2 routing): the oldest queued job this worker may lease, or `{job: null}`. */
  async function tryLease(workerId: string, lane: Lane | undefined, slot: SlotRequest = {}): Promise<{job: any}> {
    const worker = (await db.query('SELECT capabilities FROM workers WHERE id=$1', [workerId])).rows[0];
    const engines = (worker.capabilities.engines || []).filter((e: string) => !lane || laneOf(e) === lane);
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query('DELETE FROM resource_leases WHERE expires_at<now()');
      // C2 fleet routing: the queued jobs this worker may lease are scanned in order (no row locks), the pure
      // requirement check picks the ones whose device, platform, environment host site and tools this worker
      // satisfies, and only those ids go to the unchanged FOR UPDATE SKIP LOCKED claim. An ineligible job is never
      // locked or touched: it stays queued for a matching worker, and the jobs behind it remain leasable.
      const routable = routableWorker(workerId, worker.capabilities);
      let job: any;
      let cursor: [string, string] | undefined;
      for (let page = 0; page < ROUTING_SCAN_PAGES && !job; page++) {
        const scan = (await c.query(
          `SELECT j.id, j.created_at::text AS routing_cursor, ${ROUTING_COLUMNS}, ${SLOT_COLUMNS} FROM jobs j ${ROUTING_JOINS}
           WHERE ${LEASABLE} AND ($3::timestamptz IS NULL OR (j.created_at, j.id) > ($3::timestamptz, $4::uuid))
           ORDER BY j.created_at, j.id LIMIT ${ROUTING_SCAN_BATCH}`,
          [engines, workerId, cursor?.[0] ?? null, cursor?.[1] ?? null],
        )).rows;
        // D-42 device slots: a device-only slot takes only device jobs, never on a device this worker still uses; a staging
        // device job waits while the fleet is at its device cap; a side-by-side prompt run part waits for its peers' devices.
        const candidates = scan.filter(row => jobEligibleForWorker(routable, routingJob(row)) && slotAllows(slotJobOf(row), slot));
        let staging: string[] | undefined;
        const eligible: string[] = [];
        for (const row of candidates) {
          if (row.slot_env_kind === 'staging' && isDeviceJob(slotJobOf(row))) {
            staging ??= await runningStagingDevices(c);
            if (!stagingFleetAllows(staging, jobDeviceIds(slotJobOf(row)))) continue;
          }
          if (row.slot_prompt_run && !(await togetherReady(c, row, slot))) continue;
          eligible.push(row.id);
        }
        if (eligible.length) {
          const r = await c.query(
            `SELECT j.*, p.config AS project, p.schema_version AS project_schema_version, ${ROUTING_COLUMNS}
             FROM jobs j JOIN projects p ON p.id=j.project_id ${ROUTING_JOINS}
             WHERE ${LEASABLE} AND j.id=ANY($3::uuid[])
             ORDER BY j.created_at FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
            [engines, workerId, eligible],
          );
          job = r.rows[0];
        }
        if (scan.length < ROUTING_SCAN_BATCH) break;
        const last = scan[scan.length - 1];
        cursor = [last.routing_cursor, last.id];
      }
      if (!job) {
        await c.query('COMMIT');
        return {job: null};
      }
      // Re-check under the row lock: the environment or device owner may have changed since the scan.
      if (!jobEligibleForWorker(routable, routingJob(job)) || !slotAllows(job, slot)) {
        await c.query('ROLLBACK');
        return {job: null};
      }
      for (const key of Object.keys(job)) if (key.startsWith('routing_')) delete job[key];
      // Re-check policy at lease time: the environment, kill switch or device grants may have changed since creation.
      const env = await resolveEnvironment(c, {id: job.project_id, config: job.project, schema_version: job.project_schema_version}, job.environment_id ? (await c.query('SELECT name FROM environments WHERE id=$1', [job.environment_id])).rows[0]?.name : undefined);
      // Jobs created through the API always carry a known engine; Phase 1 probes inserted directly with
      // synthetic engines (scripts/queue-checks.ts) and no environment keep their historical lease behavior.
      const known = job.engine in ENGINE_POLICY;
      // A4 model engines read only what the coordinator resolves here (read-only queries). The data class is the
      // stricter of the stored class, the environment's class and the class of every piece of evidence the job will
      // actually receive (CONTRACTS.md §6 inheritance), and the policy is re-decided with it.
      const diagnose = job.engine === 'diagnose' ? await diagnoseInputs(c, job) : undefined;
      const ux = job.engine === 'ux-review' ? await uxInputs(c, job) : undefined;
      const refs = inputEvidenceRefs(job.input, job.parent_job_id);
      const dataClass = maxDataClass(job.data_class, env.dataClass, await evidenceDataClass(c, job.project_id, {
        jobIds: [...refs.jobIds, ...(diagnose?.incidents.map(i => i.lastJobId) ?? []), ...(ux?.images.map((i: any) => i.sourceJobId) ?? [])],
        incidentIds: [...refs.incidentIds, ...(diagnose?.incidents.map(i => i.id) ?? [])],
      }));
      if (dataClass !== job.data_class) await c.query('UPDATE jobs SET data_class=$2 WHERE id=$1 AND data_class<$2', [job.id, dataClass]);
      const decision = known || job.environment_id ? await decideJob(c, env, job.engine, {config: job.project}, job.input || {}, dataClass, {observeOnly: job.policy_snapshot?.observeOnly === true}) : ({allowed: true} as const);
      const pkg = job.policy_snapshot?.packageName ?? job.project?.packageName;
      // W10 X5.2: a mobile-scenario job leases every device it drives (anchor included); each needs its own grant.
      let deviceIds: string[] = job.device_id ? [job.device_id] : [];
      let scenarioInputOk = true;
      if (job.engine === 'mobile-scenario') {
        try { deviceIds = scenarioLeaseDeviceIds(job.input, job.device_id); } catch { scenarioInputOk = false; }
      }
      let grantOk = !isDeviceEngine(job.engine) || !!(job.device_id && pkg && scenarioInputOk);
      if (grantOk && isDeviceEngine(job.engine)) for (const id of deviceIds) if (!(await hasGrant(c, id, pkg))) { grantOk = false; break; }
      if (!decision.allowed || !grantOk) {
        const reason = !decision.allowed ? decision.reason : !scenarioInputOk ? 'Invalid mobile-scenario input' : 'Device package grant missing at lease time';
        await c.query("UPDATE jobs SET status='blocked',result=$2,updated_at=now() WHERE id=$1", [job.id, {status: 'blocked', summary: reason, evidence: [], details: {policyBlocked: true}}]);
        await audit(c, 'coordinator', 'policy.lease-denied', job.id, {engine: job.engine, reason});
        await c.query('COMMIT');
        return {job: null};
      }
      // D-36 fleet cap (≤ 600 req/min on staging = 5 devices at ≤ 120 req/min each), serialized fleet-wide: the count
      // and this job's claim commit together, so two workers cannot both take the last staging device slot.
      if (env.kind === 'staging' && isDeviceJob(job)) {
        await c.query("SELECT pg_advisory_xact_lock(hashtext('ta-staging-fleet-devices'))");
        if (!stagingFleetAllows(await runningStagingDevices(c), deviceIds)) {
          await c.query('ROLLBACK');
          return {job: null};
        }
      }
      const fence = crypto.randomUUID();
      // Device and source trees are always exclusive; declared account/fixture leases may be shared (M9 cooperative leases).
      const declared = declaredLeasesSchema.safeParse(job.input?.resourceLeases ?? []);
      if (!declared.success) {
        await c.query("UPDATE jobs SET status='blocked',result=$2,updated_at=now() WHERE id=$1", [job.id, {status: 'blocked', summary: 'Invalid resourceLeases declaration', evidence: [], details: {policyBlocked: true}}]);
        await c.query('COMMIT');
        return {job: null};
      }
      const wanted: {name: string; mode: 'shared' | 'exclusive'}[] = [
        ...deviceIds.map(id => ({name: 'device:' + id, mode: 'exclusive' as const})),
        ...(job.engine === 'repair' ? [{name: 'source:' + job.project_id, mode: 'exclusive' as const}] : []),
        ...declared.data,
      ];
      // W10 X5.2: sorted, all or nothing (a multi-device job never holds some devices while waiting for others), with
      // the device ownership/freshness check per device; any failure releases every row and rolls back.
      const acquired = await acquireAllLeases(c, wanted, job.id, fence, LEASE, async name => !name.startsWith('device:') ||
        !!(await c.query("SELECT 1 FROM devices WHERE id=$1 AND worker_id=$2 AND last_seen>now()-interval '60 seconds'", [name.slice('device:'.length), workerId])).rows[0]);
      if (!acquired.ok) {
        await c.query('ROLLBACK');
        return {job: null};
      }
      await c.query(`UPDATE jobs SET status='running',worker_id=$2,fence=$3,lease_until=now()+${LEASE},attempts=attempts+1,updated_at=now() WHERE id=$1`, [job.id, workerId, fence]);
      await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'leased',$2)", [job.id, {workerId, fence}]);
      // A4 model engines read only what the coordinator resolved above; the event is the authorization record.
      const history = job.engine === 'investigate' ? await investigationHistory(c, job.project_id, env.id!) : undefined;
      const profiles = job.engine === 'investigate' ? await investigationProfiles(c, job.project_id, env.id!) : undefined;
      const socketHistory = job.engine === 'investigate' ? await investigationSocketHistory(c, job.project_id, env.id!) : undefined;
      if (diagnose) await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'diagnose_inputs',$2)", [job.id, {incidentIds: diagnose.incidents.map(i => i.id), artifactIds: diagnose.incidents.map(i => i.correlatedLogsArtifactId).filter(Boolean)}]);
      if (ux) await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'ux_inputs',$2)", [job.id, {artifactIds: ux.images.map(i => i.artifactId), sha256: ux.images.map(i => i.sha256), sources: ux.sources}]);
      await c.query('COMMIT');
      const modelRoles = await setting('models', db);
      return {
        job: {
          ...job,
          status: 'running',
          fence,
          leaseSeconds: LEASE_SECONDS,
          packageName: pkg,
          data_class: dataClass,
          // The effective policy (production and staging ceilings applied), so worker-side limits match decide().
          environment: {name: env.name, kind: env.kind, safety: effectivePolicy(env.kind, env.safety), config: env.config, dataClass: env.dataClass},
          execution: await executionSettings(db),
          modelRoles,
          // The worker's own Class 1 check for subscription CLIs it runs outside the gateway (CONTRACTS.md §6, D-30).
          modelAccess: {dataClass, class1Subscription: class1SubscriptionList(modelRoles)},
          ...(job.engine === 'repair' && job.input?.incidentId ? {incidentHistory: await incidentHistory(db, job.project_id, job.input.incidentId)} : {}),
          ...(diagnose ? {diagnose} : {}),
          ...(history ? {investigationHistory: history} : {}),
          ...(profiles ? {investigationProfiles: profiles} : {}),
          ...(socketHistory ? {investigationSocketHistory: socketHistory} : {}),
          ...(ux ? {uxInputs: ux} : {}),
        },
      };
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  }

  /**
   * M9 long-poll lease. `waitMs` 0 (default) keeps the M8 single-attempt contract. With `waitMs` up to 25 s the request
   * stays open: a matching `job.updated` / `lease.released` notification from the EventBus re-runs the
   * `FOR UPDATE SKIP LOCKED` attempt immediately, and a short re-check timer covers time-based eligibility (device
   * heartbeats, lease expiry) and a lost LISTEN connection. No pool connection is held while waiting, and the listener
   * is removed when the client disconnects.
   */
  app.post('/api/v1/worker/lease', async (req: any, reply) => {
    const workerId = req.identity.workerId;
    if (!workerId) throw Error('Worker required');
    const lane = LANES.includes(req.body?.lane) ? (req.body.lane as Lane) : undefined;
    const waitMs = Math.max(0, Math.min(MAX_LEASE_WAIT_MS, Math.floor(Number(req.body?.waitMs) || 0)));
    // D-42 device slots (`deviceOnly`, `busyDevices`); absent = the old single-slot request.
    const slot = parseSlotRequest(req.body);
    if (!waitMs || !events) return tryLease(workerId, lane, slot);
    let dirty = false;
    let wake: (() => void) | undefined;
    const onEvent = (e: BusEvent) => {
      if (!leaseRelevant(e, lane)) return;
      dirty = true;
      wake?.();
    };
    const gone = new AbortController();
    const onClose = () => { if (!reply.raw.writableFinished) gone.abort(); };
    events.on('event', onEvent);
    reply.raw.on('close', onClose);
    try {
      const deadline = Date.now() + waitMs;
      for (;;) {
        dirty = false;
        const result = await tryLease(workerId, lane, slot);
        if (result.job || gone.signal.aborted) return result;
        const left = deadline - Date.now();
        if (left <= 0) return {job: null};
        if (!dirty) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => { wake = undefined; resolve(); }, Math.min(left, LEASE_RECHECK_MS));
            wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
            gone.signal.addEventListener('abort', () => wake?.(), {once: true});
          });
        }
        if (gone.signal.aborted) return {job: null};
      }
    } finally {
      events.off('event', onEvent);
      reply.raw.off('close', onClose);
    }
  });

  /**
   * M9 live step progress for long-running engines, fenced to the holding worker. Stored as a `step` job event (the
   * insert trigger fans it out over SSE). Bounded and redacted; never changes job state.
   */
  app.post('/api/v1/worker/step-event', {bodyLimit: 64 * 1024}, async (req: any) => {
    const {jobId, fence, step} = req.body || {};
    const job = await ownsJob(db, req, jobId, fence);
    if (job.status !== 'running') throw Object.assign(Error('Job no longer running'), {statusCode: 409});
    const parsed = stepEventSchema.parse(step);
    const clean = JSON.parse(redact(JSON.stringify(parsed)));
    const r = await db.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'step',$2) RETURNING id", [jobId, clean]);
    return {ok: true, id: Number(r.rows[0].id)};
  });

  app.post('/api/v1/worker/result', {bodyLimit: 8 * 1024 * 1024}, async (req: any) => {
    const {jobId, fence, result} = req.body || {};
    const job = await ownsJob(db, req, jobId, fence);
    if (job.status !== 'running') throw Error('Job no longer running');
    if (!['passed', 'failed', 'blocked'].includes(result?.status)) throw Error('Invalid result');
    const clean = JSON.parse(redact(JSON.stringify(result)));
    if (job.engine === 'repair' && clean.status === 'passed') {
      const names = (await db.query("SELECT name FROM artifacts WHERE job_id=$1 AND status='available'", [jobId])).rows.map(a => a.name);
      if (REQUIRED_REPAIR_EVIDENCE.some(n => !names.includes(n))) {
        clean.status = 'blocked';
        clean.summary = 'Required repair evidence is missing from durable storage';
        clean.details = {...clean.details, verified: false};
      }
    }
    await transaction(db, c => completeJob(c, job, clean, fence));
    await cleanupJobSecrets(db, jobId).catch(() => {});
    return {ok: true};
  });

  app.post('/api/v1/worker/finalize-evidence', async (req: any) => {
    const {jobId, fence} = req.body;
    const job = await ownsJob(db, req, jobId, fence);
    if (job.status === 'passed') return {ok: true};
    const candidate = job.result?.details?.verificationCandidate;
    if (job.status !== 'blocked' || !job.result?.details?.evidencePending || candidate?.status !== 'passed') throw Error('No pending verified result to finalize');
    const artifacts = (await db.query("SELECT name,sha256,id FROM artifacts WHERE job_id=$1 AND status='available'", [jobId])).rows;
    for (const item of candidate.evidence) {
      const a = artifacts.find(a => a.name === item.name.replace(/[^a-zA-Z0-9._-]/g, '_') && a.sha256 === item.sha256);
      if (!a) throw Error('Evidence recovery incomplete');
      item.status = 'available';
      item.id = a.id;
    }
    if (job.engine === 'repair' && !REQUIRED_REPAIR_EVIDENCE.every(n => artifacts.some(a => a.name === n))) throw Error('Required repair evidence missing');
    await transaction(db, c => finalizeEvidence(c, job, candidate));
    return {ok: true};
  });

  /**
   * Source evidence for a running A4 job: only artifacts the coordinator resolved into this job's inputs at lease
   * time, only for the worker holding the job with the current fence.
   */
  app.get('/api/v1/worker/jobs/:id/inputs/:artifactId', async (req: any, reply) => {
    if (req.identity?.role !== 'worker') throw Object.assign(Error('Worker required'), {statusCode: 403});
    const job = await ownsJob(db, req, req.params.id);
    if (job.status !== 'running') throw Object.assign(Error('Job is not running'), {statusCode: 409});
    const allowed = (await db.query("SELECT 1 FROM job_events WHERE job_id=$1 AND kind IN ('ux_inputs','diagnose_inputs') AND data->'artifactIds' ? $2", [job.id, String(req.params.artifactId)])).rowCount;
    if (!allowed) throw Object.assign(Error('Artifact is not an input of this job'), {statusCode: 403});
    const artifact = (await db.query("SELECT object_key,mime,size,sha256 FROM artifacts WHERE id=$1 AND status='available'", [req.params.artifactId])).rows[0];
    if (!artifact) return reply.code(404).send({error: 'Artifact unavailable'});
    const object = await s3.send(new GetObjectCommand({Bucket: bucket, Key: artifact.object_key}));
    reply.header('X-Artifact-Sha256', artifact.sha256).type(artifact.mime);
    return reply.send(object.Body);
  });

  app.get('/api/v1/worker/lessons/:projectId', async (req: any) => {
    if (req.identity.role !== 'worker') throw Error('Worker required');
    return (await db.query('SELECT content FROM lessons WHERE project_id=$1 AND verified ORDER BY created_at DESC LIMIT 10', [req.params.projectId])).rows;
  });
}
