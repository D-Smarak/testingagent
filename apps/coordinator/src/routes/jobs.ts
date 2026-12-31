import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import type {Readable} from 'node:stream';
import {artifactSchema, ENGINE_POLICY, isLoopbackKind, jobSchema} from '../../../../packages/contracts/src/index.ts';
import {config, redact} from '../config.ts';
import {admin, ownsJob, transaction} from '../auth/guards.ts';
import {actorOf, adminOrDeveloper, developerActor, developerView, isDeveloper} from '../auth/developer.ts';
import {audit} from '../services/audit.ts';
import {createJob} from '../services/job-create.ts';
import {explainQueuedJob} from '../services/routing.ts';
import {recentIncidentsSql} from '../services/recent.ts';
import {getEvidence, putEvidenceStream, ArtifactStreamError} from '../storage.ts';
import {scopedToken} from '../models.ts';
import type {Deps} from './types.ts';

export async function jobRoutes(app: FastifyInstance, deps: Deps) {
  const {db} = deps;

  app.post('/api/v1/jobs', async (req: any, reply) => {
    adminOrDeveloper(req);
    // C1: a developer job must be observe-class (decideObserveOnly) and is refused before any row exists.
    const r = await createJob(db, req.body, actorOf(req, 'admin'), {developer: developerActor(req)});
    if (r.denied) return reply.code(403).send(r.denied);
    return isDeveloper(req) ? developerView(r.job) : r.job;
  });

  app.get('/api/v1/jobs/:id', async (req: any, reply) => {
    adminOrDeveloper(req);
    const id = req.params.id;
    const [job, events, artifacts, assertions, incidents] = await Promise.all([
      db.query('SELECT * FROM jobs WHERE id=$1', [id]),
      db.query('SELECT * FROM job_events WHERE job_id=$1 ORDER BY id', [id]),
      db.query('SELECT * FROM artifacts WHERE job_id=$1 ORDER BY created_at', [id]),
      db.query('SELECT probe_key,status,fingerprint,details FROM job_assertions WHERE job_id=$1 ORDER BY id', [id]),
      db.query(
        `SELECT id,title,status,severity,surface,location,device_profile,defect_class,occurrence_count,kanban_stage,updated_at
         FROM incidents WHERE job_id=$1 OR last_job_id=$1 ORDER BY updated_at DESC LIMIT 50`,
        [id],
      ),
    ]);
    if (!job.rows[0]) return reply.code(404).send({error: 'Unknown job'});
    // C2: a queued job says which worker it is waiting for, instead of sitting in a silent queue.
    const routing = job.rows[0].status === 'queued' ? await explainQueuedJob(db, id) : undefined;
    const view = isDeveloper(req) ? developerView : <T>(v: T) => v;
    return view({
      ...job.rows[0],
      ...(routing ? {routing} : {}),
      events: events.rows,
      artifacts: artifacts.rows,
      assertions: assertions.rows,
      incidents: incidents.rows.map(r => ({...r, title: redact(String(r.title ?? ''))})),
    });
  });

  // A new job preserves the original evidence and rechecks today's policy against the same saved inputs.
  app.post('/api/v1/jobs/:id/reproduce', async (req: any, reply) => {
    admin(req);
    const job = (await db.query(`SELECT j.*, e.name AS env_name, e.kind AS env_kind
      FROM jobs j JOIN environments e ON e.id=j.environment_id WHERE j.id=$1`, [req.params.id])).rows[0];
    if (!job) return reply.code(404).send({error: 'Job has no recorded environment'});
    if (!isLoopbackKind(job.env_kind) || job.device_id || job.input?.mutatingHttp === true || job.input?.clearState === true ||
        ENGINE_POLICY[job.engine as keyof typeof ENGINE_POLICY] !== 'observe')
      return reply.code(403).send({error: 'Reproduction requires a completed read-only job in a local environment'});
    if (!['passed', 'failed', 'blocked'].includes(job.status))
      return reply.code(409).send({error: 'Wait for the original job to finish'});
    const {denied, job: replay} = await createJob(db, {
      projectId: job.project_id, engine: job.engine, input: job.input, environment: job.env_name,
      targetId: job.target_id ?? undefined, scenarioId: job.scenario_id ?? undefined, testType: job.test_type ?? undefined, maxAttempts: 1,
    }, 'operator-reproduction', {parentJobId: job.id});
    if (denied) return reply.code(403).send(denied);
    return {id: replay.id, status: replay.status, parentJobId: job.id};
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
    const rows = (await db.query(recentIncidentsSql)).rows;
    return open ? rows.filter(i => i.status !== 'resolved') : rows;
  });

  app.get('/api/v1/incidents/:id', async (req: any) => {
    adminOrDeveloper(req);
    const view = isDeveloper(req) ? developerView : <T>(v: T) => v;
    const incident = (await db.query('SELECT * FROM incidents WHERE id=$1', [req.params.id])).rows[0];
    if (!incident) throw Error('Unknown incident');
    const sourceJobId = incident.last_job_id ?? incident.job_id;
    const [attempts, artifacts, occurrences, diagnoses, decisionCards, sourceJob] = await Promise.all([
      db.query('SELECT * FROM repair_attempts WHERE incident_id=$1 ORDER BY created_at', [incident.id]),
      db.query('SELECT * FROM artifacts WHERE job_id=$1 ORDER BY created_at', [sourceJobId]),
      db.query('SELECT job_id,seen_at,summary FROM incident_occurrences WHERE incident_id=$1 ORDER BY id DESC LIMIT 100', [incident.id]),
      db.query(
        `SELECT id,job_id,status,verdict,confidence,summary,root_cause,suggested_fix,invariant,citations,rejected_citations,log_quotes,model,created_at
         FROM incident_diagnoses WHERE incident_id=$1 ORDER BY (status='grounded') DESC, created_at DESC LIMIT 5`,
        [incident.id],
      ),
      db.query(
        'SELECT id,title,route,summary,minimal_steps,screenshot_ref,brd_citation,status,selected_choice,owner_note FROM decision_cards WHERE created_incident_id=$1 ORDER BY created_at DESC LIMIT 5',
        [incident.id],
      ),
      sourceJobId
        ? db.query("SELECT id,engine,status,device_id,surface,result->>'summary' AS summary,created_at FROM jobs WHERE id=$1", [sourceJobId])
        : Promise.resolve({rows: []}),
    ]);

    // Pick the best matching screenshot for this incident's route/profile (never an unrelated screen)
    const imageArtifacts = artifacts.rows.filter(
      a => a.status === 'available' && (a.mime?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(String(a.name ?? ''))),
    );
    const loc = String(incident.location ?? '').trim();
    const locSlug = !loc || loc === '/' ? 'root' : loc.replace(/^\/+/, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
    const profileSlug = String(incident.device_profile ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
    const isUx = String(incident.defect_class ?? '').startsWith('ux-');
    const routeImages = locSlug
      ? imageArtifacts.filter(a => String(a.name ?? '').toLowerCase().includes(locSlug))
      : [];
    const chosen =
      (isUx ? routeImages.find(a => String(a.name).toLowerCase().startsWith('ux-') && (!profileSlug || String(a.name).toLowerCase().includes(profileSlug))) : undefined) ??
      (isUx ? routeImages.find(a => String(a.name).toLowerCase().startsWith('ux-')) : undefined) ??
      routeImages.find(a => !profileSlug || String(a.name).toLowerCase().includes(profileSlug)) ??
      routeImages[0] ??
      null;

    return view({
      ...incident,
      title: redact(String(incident.title ?? '')),
      attempts: attempts.rows,
      artifacts: artifacts.rows,
      occurrences: occurrences.rows,
      diagnoses: diagnoses.rows.map(d => ({
        id: d.id,
        jobId: d.job_id,
        status: d.status,
        verdict: d.verdict,
        confidence: d.confidence,
        summary: redact(String(d.summary ?? '')),
        rootCause: d.status === 'grounded' ? redact(String(d.root_cause ?? '')) : '',
        suggestedFix: d.status === 'grounded' ? redact(String(d.suggested_fix ?? '')) : '',
        invariant: d.invariant,
        citations: Array.isArray(d.citations)
          ? d.citations.map((c: any) => ({repo: c.repo, file: c.file, line: c.line, quote: redact(String(c.quote ?? '')), role: c.role}))
          : [],
        rejectedCitations: Array.isArray(d.rejected_citations) ? d.rejected_citations.length : 0,
        logQuotes: Array.isArray(d.log_quotes) ? d.log_quotes.map((q: string) => redact(String(q))) : [],
        model: d.model,
        createdAt: d.created_at,
      })),
      decisionCards: decisionCards.rows,
      sourceJob: sourceJob.rows[0] ?? null,
      primaryScreenshot: chosen
        ? {id: chosen.id, name: chosen.name, url: `/api/v1/artifacts/${chosen.id}`}
        : null,
    });
  });

  // Operator triage: dismiss a false positive or accepted risk. Recurrences stay suppressed but are still counted.
  app.post('/api/v1/incidents/:id/dismiss', async (req: any) => {
    admin(req);
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 10) throw Error('A dismissal reason (at least 10 characters) is required');
    const r = await db.query(
      "UPDATE incidents SET status='dismissed', kanban_stage='resolved', resolution=COALESCE(resolution,'{}')||jsonb_build_object('dismissedBy','admin','reason',$2::text,'dismissedAt',now()), updated_at=now() WHERE id=$1 AND status<>'resolved' RETURNING id",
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
