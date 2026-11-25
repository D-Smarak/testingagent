import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {SESSION_ENGINES, sessionCommandSchema, sessionStartSchema} from '../../../../packages/contracts/src/index.ts';
import {redact} from '../config.ts';
import {admin, ownsJob} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {createJob} from '../services/job-create.ts';
import type {BusEvent} from '../services/event-bus.ts';
import type {Deps} from './types.ts';

const SESSION_ENGINE_NAMES = Object.values(SESSION_ENGINES) as string[];
const clean = (v: unknown) => JSON.parse(redact(JSON.stringify(v ?? null)));

/**
 * M9 warm interactive sessions. A session is a job (`session-web` / `session-mobile`), so creation goes through the
 * single policy path (`createJob`: environment ceiling, production kill switch, device package + grant) and the worker
 * holds it under the normal lease + fence. Commands are rows in `session_commands`; the worker long-polls them with its
 * fence, and the admin caller waits on the EventBus for the result. At most one live session per surface.
 */
export async function sessionRoutes(app: FastifyInstance, {db, events}: Deps) {
  const waitFor = (pred: (e: BusEvent) => boolean, ms: number, signal?: AbortSignal) =>
    events ? events.waitFor(pred, ms, signal) : new Promise<undefined>(r => setTimeout(() => r(undefined), Math.min(ms, 1000)));

  app.post('/api/v1/sessions', async (req: any, reply) => {
    admin(req);
    const input = sessionStartSchema.parse(req.body);
    const project = (await db.query('SELECT id, config FROM projects WHERE name=$1', [input.project])).rows[0];
    if (!project) return reply.code(404).send({error: 'Unknown project'});
    const engine = SESSION_ENGINES[input.surface];
    const live = (await db.query("SELECT id FROM jobs WHERE engine=$1 AND status IN ('queued','running') LIMIT 1", [engine])).rows[0];
    if (live) return reply.code(409).send({error: `A ${input.surface} session is already active`, sessionId: live.id});
    const targets = (project.config?.targets ?? []).filter((t: any) => t.environment === input.environment &&
      (input.surface === 'web' ? t.kind === 'web' : t.kind === 'flutter') && (!input.targetId || t.id === input.targetId));
    if (input.surface === 'web' && targets.length !== 1) return reply.code(400).send({error: 'Select exactly one web target for this environment (targetId)'});
    const created = await createJob(db, {
      projectId: project.id, engine, environment: input.environment, maxAttempts: 1,
      ...(targets[0] ? {targetId: targets[0].id} : {}),
      ...(input.deviceId ? {deviceId: input.deviceId} : {}), ...(input.packageName ? {packageName: input.packageName} : {}),
      input: {surface: input.surface, baseUrl: input.baseUrl, idleTimeoutMs: input.idleTimeoutMs, resetFixtures: input.resetFixtures,
        locatorMode: input.locatorMode, allowModel: input.allowModel, branch: input.branch, ...(input.model ? {model: input.model} : {}),
        ...(input.locatorWeights ? {locatorWeights: input.locatorWeights} : {}), ...(input.locatorThresholds ? {locatorThresholds: input.locatorThresholds} : {}),
        ...(input.structuralRescue ? {structuralRescue: true} : {})},
    }, 'admin');
    if ('denied' in created && created.denied) return reply.code(403).send(created.denied);
    const job = (created as any).job;
    await audit(db, 'admin', 'session.start', job.id, {engine, environment: input.environment, deviceId: input.deviceId});
    // Wait (bounded) for the worker to pick the session up so the caller gets a usable session id.
    const deadline = Date.now() + Math.min(60_000, Math.max(1000, Number(req.body?.waitReadyMs) || 45_000));
    for (;;) {
      const row = (await db.query('SELECT status, result FROM jobs WHERE id=$1', [job.id])).rows[0];
      const ready = (await db.query("SELECT 1 FROM job_events WHERE job_id=$1 AND kind='session_ready'", [job.id])).rowCount;
      if (ready || row.status !== 'queued' && row.status !== 'running') return {sessionId: job.id, status: row.status, ready: !!ready, result: row.result ?? undefined};
      if (Date.now() > deadline) return {sessionId: job.id, status: row.status, ready: false};
      await waitFor(e => (e.type === 'job.updated' && e.data.id === job.id) || (e.type === 'job.event' && e.data.jobId === job.id), deadline - Date.now());
    }
  });

  app.get('/api/v1/sessions/:id', async (req: any) => {
    admin(req);
    const job = (await db.query('SELECT id, engine, status, input, result, created_at, updated_at FROM jobs WHERE id=$1 AND engine = ANY($2)', [req.params.id, SESSION_ENGINE_NAMES])).rows[0];
    if (!job) throw Object.assign(Error('Unknown session'), {statusCode: 404});
    const commands = (await db.query('SELECT seq, status, command->>\'op\' AS op, created_at, updated_at FROM session_commands WHERE job_id=$1 ORDER BY seq DESC LIMIT 50', [job.id])).rows;
    return {...job, commands};
  });

  /** Queue one command and wait for its result (default 60 s). The command is validated before it reaches the worker. */
  app.post('/api/v1/sessions/:id/commands', async (req: any, reply) => {
    admin(req);
    const command = sessionCommandSchema.parse(req.body?.command);
    const timeoutMs = Math.max(1000, Math.min(180_000, Number(req.body?.timeoutMs) || 60_000));
    const job = (await db.query('SELECT id, status FROM jobs WHERE id=$1 AND engine = ANY($2)', [req.params.id, SESSION_ENGINE_NAMES])).rows[0];
    if (!job) return reply.code(404).send({error: 'Unknown session'});
    if (job.status !== 'running') return reply.code(409).send({error: `Session is ${job.status}`});
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO session_commands(id,job_id,seq,command) VALUES($1,$2,(SELECT COALESCE(MAX(seq),0)+1 FROM session_commands WHERE job_id=$2),$3)`,
      [id, job.id, clean(command)]);
    const gone = new AbortController();
    reply.raw.on('close', () => !reply.raw.writableFinished && gone.abort());
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const row = (await db.query('SELECT status, result FROM session_commands WHERE id=$1', [id])).rows[0];
      if (row.status === 'done' || row.status === 'failed') return {commandId: id, status: row.status, result: row.result};
      const jobNow = (await db.query('SELECT status FROM jobs WHERE id=$1', [job.id])).rows[0];
      if (jobNow.status !== 'running') {
        await db.query("UPDATE session_commands SET status='expired', updated_at=now() WHERE id=$1 AND status IN ('queued','running')", [id]);
        return reply.code(409).send({error: `Session ended (${jobNow.status}) before the command finished`});
      }
      if (Date.now() > deadline || gone.signal.aborted) {
        await db.query("UPDATE session_commands SET status='expired', updated_at=now() WHERE id=$1 AND status='queued'", [id]);
        return reply.code(504).send({error: 'Session command timed out', commandId: id});
      }
      await waitFor(e => (e.type === 'session.command' && e.data.id === id) || (e.type === 'job.updated' && e.data.id === job.id), Math.min(5000, deadline - Date.now()), gone.signal);
    }
  });

  app.delete('/api/v1/sessions/:id', async (req: any) => {
    admin(req);
    const job = (await db.query('SELECT id, status FROM jobs WHERE id=$1 AND engine = ANY($2)', [req.params.id, SESSION_ENGINE_NAMES])).rows[0];
    if (!job) throw Object.assign(Error('Unknown session'), {statusCode: 404});
    if (job.status === 'queued') {
      await db.query("UPDATE jobs SET status='cancelled', updated_at=now() WHERE id=$1 AND status='queued'", [job.id]);
      return {sessionId: job.id, status: 'cancelled'};
    }
    if (job.status === 'running') {
      await db.query(`INSERT INTO session_commands(id,job_id,seq,command) VALUES($1,$2,(SELECT COALESCE(MAX(seq),0)+1 FROM session_commands WHERE job_id=$2),'{"op":"stop"}')`,
        [crypto.randomUUID(), job.id]);
      const ended = await waitFor(e => e.type === 'job.updated' && e.data.id === job.id && e.data.status !== 'running', 15_000);
      return {sessionId: job.id, status: ended ? String(ended.data.status ?? 'stopping') : 'stopping'};
    }
    return {sessionId: job.id, status: job.status};
  });

  // ---- worker side (fenced to the holding worker) ----
  app.post('/api/v1/worker/session/ready', async (req: any) => {
    const {jobId, fence, info} = req.body || {};
    const job = await ownsJob(db, req, jobId, fence);
    if (job.status !== 'running' || !SESSION_ENGINE_NAMES.includes(job.engine)) throw Object.assign(Error('Not a running session'), {statusCode: 409});
    await db.query("INSERT INTO job_events(job_id,kind,data) VALUES($1,'session_ready',$2)", [jobId, clean(info ?? {})]);
    return {ok: true};
  });

  /** Next queued command for this session (long-poll up to `waitMs`, max 25 s). Marks it running. */
  app.post('/api/v1/worker/session/next', async (req: any, reply) => {
    const {jobId, fence} = req.body || {};
    const job = await ownsJob(db, req, jobId, fence);
    if (job.status !== 'running' || !SESSION_ENGINE_NAMES.includes(job.engine)) return {command: null, active: false};
    const waitMs = Math.max(0, Math.min(25_000, Number(req.body?.waitMs) || 0));
    const gone = new AbortController();
    reply.raw.on('close', () => !reply.raw.writableFinished && gone.abort());
    const deadline = Date.now() + waitMs;
    for (;;) {
      const r = await db.query(
        `UPDATE session_commands SET status='running', updated_at=now() WHERE id=(SELECT id FROM session_commands WHERE job_id=$1 AND status='queued' ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED)
         RETURNING id, seq, command`, [jobId]);
      if (r.rowCount) return {command: r.rows[0], active: true};
      if (Date.now() >= deadline || gone.signal.aborted) return {command: null, active: true};
      await waitFor(e => e.type === 'session.command' && e.data.jobId === jobId && e.data.status === 'queued', Math.min(5000, deadline - Date.now()), gone.signal);
    }
  });

  app.post('/api/v1/worker/session/result', {bodyLimit: 2 * 1024 * 1024}, async (req: any) => {
    const {jobId, fence, commandId, ok, result} = req.body || {};
    await ownsJob(db, req, jobId, fence);
    const r = await db.query("UPDATE session_commands SET status=$3, result=$4, updated_at=now() WHERE id=$1 AND job_id=$2 AND status='running' RETURNING id",
      [commandId, jobId, ok ? 'done' : 'failed', JSON.stringify(clean(result))]);
    if (!r.rowCount) throw Object.assign(Error('Unknown or finished session command'), {statusCode: 409});
    return {ok: true};
  });
}
