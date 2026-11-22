import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {ENGINE_POLICY, LANES, laneOf, type Lane} from '../../../../packages/contracts/src/index.ts';
import {digest, redact} from '../config.ts';
import {admin, ownsJob, transaction} from '../auth/guards.ts';
import {setting, executionSettings} from '../db/settings.ts';
import {audit} from '../services/audit.ts';
import {hasGrant, isDeviceEngine} from '../services/devices.ts';
import {decideJob, resolveEnvironment} from '../services/policy.ts';
import {completeJob, finalizeEvidence, REQUIRED_REPAIR_EVIDENCE} from '../services/results.ts';
import {diagnoseInputs, incidentHistory, investigationHistory, investigationProfiles, investigationSocketHistory, uxInputs} from '../services/analysis.ts';
import {GetObjectCommand} from '@aws-sdk/client-s3';
import type {Deps} from './types.ts';

const LEASE = "interval '90 seconds'";
export const LEASE_SECONDS = 90;

export async function workerRoutes(app: FastifyInstance, {db, s3, bucket}: Deps) {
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
    if (!Array.isArray(req.body?.jobs) && req.body?.jobId && !jobs[req.body.jobId]?.active) return {ok: true, jobActive: false};
    return {ok: true, jobActive: true, leaseSeconds: LEASE_SECONDS, jobs};
  });

  app.post('/api/v1/worker/lease', async (req: any) => {
    const workerId = req.identity.workerId;
    if (!workerId) throw Error('Worker required');
    const worker = (await db.query('SELECT capabilities FROM workers WHERE id=$1', [workerId])).rows[0];
    const lane = LANES.includes(req.body?.lane) ? (req.body.lane as Lane) : undefined;
    const engines = (worker.capabilities.engines || []).filter((e: string) => !lane || laneOf(e) === lane);
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query('DELETE FROM resource_leases WHERE expires_at<now()');
      const r = await c.query(
        `SELECT j.*, p.config AS project, p.schema_version AS project_schema_version FROM jobs j JOIN projects p ON p.id=j.project_id
         WHERE j.status='queued' AND j.engine=ANY($1)
           AND (j.device_id IS NULL OR EXISTS(SELECT 1 FROM devices d WHERE d.id=j.device_id AND d.worker_id=$2 AND d.info->>'status'='connected' AND d.last_seen>now()-interval '60 seconds'))
           AND (j.engine!='repair' OR NOT EXISTS(SELECT 1 FROM resource_leases WHERE name='source:'||j.project_id::text))
           AND (j.device_id IS NULL OR NOT EXISTS(SELECT 1 FROM resource_leases WHERE name='device:'||j.device_id))
         ORDER BY j.created_at FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
        [engines, workerId],
      );
      const job = r.rows[0];
      if (!job) {
        await c.query('COMMIT');
        return {job: null};
      }
      // Re-check policy at lease time: the environment, kill switch or device grants may have changed since creation.
      const env = await resolveEnvironment(c, {id: job.project_id, config: job.project, schema_version: job.project_schema_version}, job.environment_id ? (await c.query('SELECT name FROM environments WHERE id=$1', [job.environment_id])).rows[0]?.name : undefined);
      // Jobs created through the API always carry a known engine; Phase 1 probes inserted directly with
      // synthetic engines (scripts/queue-checks.ts) and no environment keep their historical lease behavior.
      const known = job.engine in ENGINE_POLICY;
      const decision = known || job.environment_id ? await decideJob(c, env, job.engine, {config: job.project}, job.input || {}) : ({allowed: true} as const);
      const pkg = job.policy_snapshot?.packageName ?? job.project?.packageName;
      const grantOk = !isDeviceEngine(job.engine) || (job.device_id && pkg && (await hasGrant(c, job.device_id, pkg)));
      if (!decision.allowed || !grantOk) {
        const reason = !decision.allowed ? decision.reason : 'Device package grant missing at lease time';
        await c.query("UPDATE jobs SET status='blocked',result=$2,updated_at=now() WHERE id=$1", [job.id, {status: 'blocked', summary: reason, evidence: [], details: {policyBlocked: true}}]);
        await audit(c, 'coordinator', 'policy.lease-denied', job.id, {engine: job.engine, reason});
        await c.query('COMMIT');
        return {job: null};
      }
      const fence = crypto.randomUUID();
      for (const name of [job.device_id ? 'device:' + job.device_id : null, job.engine === 'repair' ? 'source:' + job.project_id : null]) {
        if (!name) continue;
        if (name.startsWith('device:')) {
          const device = (await c.query("SELECT 1 FROM devices WHERE id=$1 AND worker_id=$2 AND last_seen>now()-interval '60 seconds'", [job.device_id, workerId])).rows[0];
          if (!device) {
            await c.query('ROLLBACK');
            return {job: null};
          }
        }
        const lock = await c.query(`INSERT INTO resource_leases(name,job_id,fence,expires_at) VALUES($1,$2,$3,now()+${LEASE}) ON CONFLICT DO NOTHING RETURNING name`, [name, job.id, fence]);
        if (!lock.rowCount) {
          await c.query('ROLLBACK');
          return {job: null};
        }
      }
      await c.query(`UPDATE jobs SET status='running',worker_id=$2,fence=$3,lease_until=now()+${LEASE},attempts=attempts+1,updated_at=now() WHERE id=$1`, [job.id, workerId, fence]);
      await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'leased',$2)", [job.id, {workerId, fence}]);
      // A4 model engines read only what the coordinator resolved here; the event is the authorization record.
      const diagnose = job.engine === 'diagnose' ? await diagnoseInputs(c, job) : undefined;
      const history = job.engine === 'investigate' ? await investigationHistory(c, job.project_id, env.id!) : undefined;
      const profiles = job.engine === 'investigate' ? await investigationProfiles(c, job.project_id, env.id!) : undefined;
      const socketHistory = job.engine === 'investigate' ? await investigationSocketHistory(c, job.project_id, env.id!) : undefined;
      if (diagnose) await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'diagnose_inputs',$2)", [job.id, {incidentIds: diagnose.incidents.map(i => i.id), artifactIds: diagnose.incidents.map(i => i.correlatedLogsArtifactId).filter(Boolean)}]);
      const ux = job.engine === 'ux-review' ? await uxInputs(c, job) : undefined;
      if (ux) await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'ux_inputs',$2)", [job.id, {artifactIds: ux.images.map(i => i.artifactId), sha256: ux.images.map(i => i.sha256), sources: ux.sources}]);
      await c.query('COMMIT');
      return {
        job: {
          ...job,
          status: 'running',
          fence,
          leaseSeconds: LEASE_SECONDS,
          packageName: pkg,
          environment: {name: env.name, kind: env.kind, safety: env.safety, config: env.config},
          execution: await executionSettings(db),
          modelRoles: await setting('models', db),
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
