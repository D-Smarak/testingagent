import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import type {Readable} from 'node:stream';
import {artifactSchema, ENGINE_POLICY, jobSchema} from '../../../../packages/contracts/src/index.ts';
import {config, redact} from '../config.ts';
import {admin, ownsJob, transaction} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {assertDevicePackage, isDeviceEngine, jobPackage} from '../services/devices.ts';
import {decideJob, resolveEnvironment} from '../services/policy.ts';
import {getEvidence, putEvidenceStream, ArtifactStreamError} from '../storage.ts';
import {scopedToken} from '../models.ts';
import type {Deps} from './types.ts';

export async function jobRoutes(app: FastifyInstance, deps: Deps) {
  const {db} = deps;

  app.post('/api/v1/jobs', async (req: any, reply) => {
    admin(req);
    const job = jobSchema.parse(req.body);
    const project = (await db.query('SELECT * FROM projects WHERE id=$1', [job.projectId])).rows[0];
    if (!project) throw Error('Unknown project');
    const env = await resolveEnvironment(db, project, job.environment);
    const decision = await decideJob(db, env, job.engine, project, job.input);
    if (!decision.allowed) {
      await audit(db, 'admin', 'policy.denied', project.name, {engine: job.engine, environment: env.name, kind: env.kind, code: decision.code});
      return reply.code(403).send({error: decision.reason, code: decision.code});
    }
    let packageName: string | undefined;
    if (isDeviceEngine(job.engine)) {
      try {
        packageName = await assertDevicePackage(db, job.deviceId, jobPackage(job.engine, job.packageName, project.config));
      } catch (e: any) {
        await audit(db, 'admin', 'policy.denied', project.name, {engine: job.engine, deviceId: job.deviceId, packageName: job.packageName ?? project.config?.packageName, code: e.code || 'package-denied'});
        throw e;
      }
    }
    const snapshot = {environment: env.name, kind: env.kind, engineClass: ENGINE_POLICY[job.engine], packageName, decidedAt: new Date().toISOString()};
    const id = crypto.randomUUID();
    const inserted = await db.query(
      `INSERT INTO jobs(id,project_id,engine,input,device_id,max_attempts,environment_id,target_id,scenario_id,idempotency_key,policy_snapshot)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (project_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`,
      [id, job.projectId, job.engine, job.input, job.deviceId || null, job.maxAttempts, env.id, job.targetId ?? null, job.scenarioId ?? null, job.idempotencyKey ?? null, snapshot],
    );
    if (inserted.rowCount) return inserted.rows[0];
    return {...(await db.query('SELECT * FROM jobs WHERE project_id=$1 AND idempotency_key=$2', [job.projectId, job.idempotencyKey])).rows[0], deduplicated: true};
  });

  app.get('/api/v1/jobs/:id', async (req: any) => {
    admin(req);
    const id = req.params.id;
    const [job, events, artifacts, assertions] = await Promise.all([
      db.query('SELECT * FROM jobs WHERE id=$1', [id]),
      db.query('SELECT * FROM job_events WHERE job_id=$1 ORDER BY id', [id]),
      db.query('SELECT * FROM artifacts WHERE job_id=$1 ORDER BY created_at', [id]),
      db.query('SELECT probe_key,status,fingerprint,details FROM job_assertions WHERE job_id=$1 ORDER BY id', [id]),
    ]);
    return {...job.rows[0], events: events.rows, artifacts: artifacts.rows, assertions: assertions.rows};
  });

  app.post('/api/v1/jobs/:id/cancel', async (req: any) => {
    admin(req);
    await db.query("UPDATE jobs SET status='cancelled',updated_at=now() WHERE id=$1 AND status IN ('queued','running')", [req.params.id]);
    await db.query('UPDATE model_tokens SET revoked=true WHERE job_id=$1', [req.params.id]);
    return {ok: true};
  });

  app.post('/api/v1/jobs/:id/retry', async (req: any) =>
    transaction(db, async c => {
      admin(req);
      const job = (await c.query('SELECT * FROM jobs WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
      if (!job || !['failed', 'blocked', 'interrupted'].includes(job.status) || job.attempts >= job.max_attempts) throw Error('Job cannot be retried within its attempt limit');
      await c.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'retry_requested',$2)", [
        job.id, {previousStatus: job.status, previousResult: job.result, reason: String(req.body?.reason || 'Operator requested recovery').slice(0, 500)},
      ]);
      await c.query("UPDATE jobs SET status='queued',result=NULL,fence=NULL,worker_id=NULL,lease_until=NULL,updated_at=now() WHERE id=$1", [job.id]);
      await c.query('DELETE FROM resource_leases WHERE job_id=$1', [job.id]);
      return {ok: true, jobId: job.id};
    }),
  );

  app.get('/api/v1/incidents', async (req: any) => {
    admin(req);
    const open = req.query?.open === 'true';
    return (await db.query(`SELECT * FROM incidents ${open ? "WHERE status<>'resolved'" : ''} ORDER BY updated_at DESC LIMIT 500`)).rows;
  });

  app.get('/api/v1/incidents/:id', async (req: any) => {
    admin(req);
    const incident = (await db.query('SELECT * FROM incidents WHERE id=$1', [req.params.id])).rows[0];
    if (!incident) throw Error('Unknown incident');
    const [attempts, artifacts, occurrences] = await Promise.all([
      db.query('SELECT * FROM repair_attempts WHERE incident_id=$1 ORDER BY created_at', [incident.id]),
      db.query('SELECT * FROM artifacts WHERE job_id=$1', [incident.job_id]),
      db.query('SELECT job_id,seen_at,summary FROM incident_occurrences WHERE incident_id=$1 ORDER BY id DESC LIMIT 100', [incident.id]),
    ]);
    return {...incident, attempts: attempts.rows, artifacts: artifacts.rows, occurrences: occurrences.rows};
  });

  // Operator triage: dismiss a false positive or accepted risk. Recurrences stay suppressed but are still counted.
  app.post('/api/v1/incidents/:id/dismiss', async (req: any) => {
    admin(req);
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 10) throw Error('A dismissal reason (at least 10 characters) is required');
    const r = await db.query(
      "UPDATE incidents SET status='dismissed', resolution=COALESCE(resolution,'{}')||jsonb_build_object('dismissedBy','admin','reason',$2::text,'dismissedAt',now()), updated_at=now() WHERE id=$1 AND status<>'resolved' RETURNING id",
      [req.params.id, reason.slice(0, 500)],
    );
    if (!r.rowCount) throw Object.assign(Error('Incident not found or already resolved'), {statusCode: 404});
    await audit(db, 'admin', 'incident.dismiss', req.params.id, {reason: reason.slice(0, 500)});
    return {ok: true, id: req.params.id, status: 'dismissed'};
  });

  app.get('/api/v1/artifacts/:id', async (req: any, reply) => {
    admin(req);
    const artifact = (await db.query("SELECT * FROM artifacts WHERE id=$1 AND status='available'", [req.params.id])).rows[0];
    if (!artifact) return reply.code(404).send({error: 'Artifact unavailable'});
    const result = await getEvidence(artifact.object_key);
    reply
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `inline; filename="${artifact.name}"`)
      .type(artifact.mime);
    return reply.send(result.Body);
  });

  // Streaming evidence upload: the body is never buffered; size and sha256 are verified in flight.
  app.post('/api/v1/jobs/:id/artifacts', async (req: any, reply) => {
    const body = req.body as Readable;
    try {
      if (req.identity.role !== 'admin') {
        const history = await db.query("SELECT 1 FROM job_events WHERE job_id=$1 AND kind='leased' AND data->>'workerId'=$2 AND data->>'fence'=$3", [req.params.id, req.identity.workerId, req.headers['x-job-fence']]);
        if (!history.rowCount) throw Object.assign(Error('Evidence upload lease history denied'), {statusCode: 403});
      } else await ownsJob(db, req, req.params.id);
      const declared = Number(req.headers['x-artifact-size'] ?? req.headers['content-length']);
      if (!Number.isSafeInteger(declared) || declared < 0) throw Object.assign(Error('Artifact size header required'), {statusCode: 411});
      if (declared > deps.artifactMaxBytes) throw Object.assign(Error('Artifact exceeds the configured maximum size'), {statusCode: 413});
      const meta = artifactSchema.parse({jobId: req.params.id, name: req.headers['x-artifact-name'], mime: req.headers['x-artifact-mime'], sha256: req.headers['x-artifact-sha256'], size: declared});
      const key = `jobs/${meta.jobId}/${meta.sha256}/${meta.name}`;
      const row = (
        await db.query(
          'INSERT INTO artifacts(id,job_id,name,mime,sha256,size,object_key) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(job_id,name,sha256) DO UPDATE SET name=excluded.name RETURNING *',
          [crypto.randomUUID(), meta.jobId, meta.name, meta.mime, meta.sha256, meta.size, key],
        )
      ).rows[0];
      await putEvidenceStream({key, body, size: meta.size, mime: meta.mime, sha256: meta.sha256, bucket: deps.bucket, client: deps.s3});
      await db.query("UPDATE artifacts SET status='available' WHERE id=$1", [row.id]);
      return {...row, status: 'available'};
    } catch (e: any) {
      body?.resume?.();
      if (e instanceof ArtifactStreamError) return reply.code(e.statusCode).send({error: e.message});
      throw e;
    }
  });

  app.post('/api/v1/jobs/:id/events', async (req: any) => {
    await ownsJob(db, req, req.params.id);
    const data = JSON.parse(redact(JSON.stringify(req.body.data || {})));
    await db.query('INSERT INTO job_events(job_id,kind,data) VALUES($1,$2,$3)', [req.params.id, String(req.body.kind).slice(0, 100), data]);
    return {ok: true};
  });

  app.post('/api/v1/jobs/:id/model-token', async (req: any) => {
    const job = await ownsJob(db, req, req.params.id);
    if (job.status !== 'running') throw Error('Job is not running');
    return {token: await scopedToken(job.id, db), baseUrl: config.publicUrl + '/model/v1'};
  });
}
