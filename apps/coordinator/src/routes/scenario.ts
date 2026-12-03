import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {crossWorkerChildSpecs, planScenarioJob, scenarioChildCommandAllowed, sessionCommandSchema} from '../../../../packages/contracts/src/index.ts';
import {redact} from '../config.ts';
import {ownsJob} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {createJob} from '../services/job-create.ts';
import type {BusEvent} from '../services/event-bus.ts';
import type {Deps} from './types.ts';

const clean = (v: unknown) => JSON.parse(redact(JSON.stringify(v ?? null)));
const CHILD_ENGINES = ['session-mobile', 'session-web'];

/**
 * W10 X5.2 cross-worker scenarios. A `mobile-scenario` job in `cross-worker` mode (the orchestrator) asks the
 * coordinator to create one child `session-mobile` / `session-web` job per remote role (normal creation path: policy,
 * package allowlist, device grant; `parent_job_id` links them), then drives each child with ordinary session
 * commands relayed here. Every route is fenced to the orchestrator's current lease, and a command can only reach the
 * orchestrator's own running children. Creation is all or nothing: if any child is denied, the ones already created
 * are cancelled. The live proof of this mode is device-side (bar M4 "D").
 */
export async function scenarioRoutes(app: FastifyInstance, {db, events}: Deps) {
  const waitFor = (pred: (e: BusEvent) => boolean, ms: number, signal?: AbortSignal) =>
    events ? events.waitFor(pred, ms, signal) : new Promise<undefined>(r => setTimeout(() => r(undefined), Math.min(ms, 1000)));

  async function orchestrator(req: any) {
    if (req.identity?.role !== 'worker') throw Object.assign(Error('Worker required'), {statusCode: 403});
    const job = await ownsJob(db, req, req.body?.jobId, req.body?.fence);
    if (job.engine !== 'mobile-scenario' || job.status !== 'running') throw Object.assign(Error('Not a running scenario orchestrator'), {statusCode: 409});
    return job;
  }
  const children = async (jobId: string) => (await db.query(
    "SELECT id, engine, status, device_id, input->>'scenarioRole' AS role FROM jobs WHERE parent_job_id=$1 AND engine = ANY($2) ORDER BY input->>'scenarioRole'", [jobId, CHILD_ENGINES])).rows;

  app.post('/api/v1/worker/scenario/children', async (req: any, reply) => {
    const job = await orchestrator(req);
    const envName = job.environment_id ? (await db.query('SELECT name FROM environments WHERE id=$1', [job.environment_id])).rows[0]?.name : undefined;
    const plan = planScenarioJob(job.input, job.device_id, envName ?? 'local');
    if (plan.input.mode !== 'cross-worker') return reply.code(400).send({error: 'Only a cross-worker scenario has child sessions'});
    const existing = await children(job.id);
    if (existing.length) return {children: existing};
    const created: string[] = [];
    for (const spec of crossWorkerChildSpecs(plan)) {
      let result: any;
      try {
        result = await createJob(db, {
          projectId: job.project_id, engine: spec.engine, maxAttempts: 1, ...(envName ? {environment: envName} : {}),
          ...(spec.deviceId ? {deviceId: spec.deviceId} : {}), ...(spec.packageName ? {packageName: spec.packageName} : {}),
          input: {surface: spec.surface, idleTimeoutMs: 120_000, locatorMode: 'cache', allowModel: false, branch: 'scenario', resetFixtures: false, scenarioParent: job.id, scenarioRole: spec.role},
        }, `scenario:${job.id}`, {parentJobId: job.id});
      } catch (e: any) {
        result = {denied: {error: String(e?.message ?? e).slice(0, 300), code: e?.code ?? 'child-create-failed'}};
      }
      if (result.denied) {
        if (created.length) await db.query("UPDATE jobs SET status='cancelled', updated_at=now() WHERE id = ANY($1::uuid[]) AND status='queued'", [created]);
        await audit(db, `scenario:${job.id}`, 'scenario.children-denied', job.id, {role: spec.role, code: result.denied.code});
        return reply.code(403).send({error: `Child session for role ${spec.role} denied: ${result.denied.error}`, role: spec.role});
      }
      created.push(result.job.id);
    }
    await audit(db, `scenario:${job.id}`, 'scenario.children-created', job.id, {children: created.length});
    return {children: await children(job.id)};
  });

  app.post('/api/v1/worker/scenario/children/status', async (req: any) => {
    const job = await orchestrator(req);
    return {children: await children(job.id)};
  });

  /** Queue one session command on an own running child and wait (bounded) for its result. */
  app.post('/api/v1/worker/scenario/command', {bodyLimit: 256 * 1024}, async (req: any, reply) => {
    const job = await orchestrator(req);
    const child = (await db.query('SELECT id, parent_job_id, engine, status FROM jobs WHERE id=$1', [String(req.body?.childJobId ?? '')])).rows[0];
    const allowed = scenarioChildCommandAllowed(job.id, child);
    if (!allowed.allowed) return reply.code(allowed.status).send({error: allowed.reason});
    const command = sessionCommandSchema.parse(req.body?.command);
    const timeoutMs = Math.max(1000, Math.min(60_000, Number(req.body?.timeoutMs) || 30_000));
    const id = crypto.randomUUID();
    await db.query(`INSERT INTO session_commands(id,job_id,seq,command) VALUES($1,$2,(SELECT COALESCE(MAX(seq),0)+1 FROM session_commands WHERE job_id=$2),$3)`, [id, child.id, clean(command)]);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const row = (await db.query('SELECT status, result FROM session_commands WHERE id=$1', [id])).rows[0];
      if (row.status === 'done' || row.status === 'failed') return {commandId: id, status: row.status, result: row.result};
      const now = (await db.query('SELECT status FROM jobs WHERE id=$1', [child.id])).rows[0];
      if (now.status !== 'running' || Date.now() > deadline) {
        await db.query("UPDATE session_commands SET status='expired', updated_at=now() WHERE id=$1 AND status IN ('queued','running')", [id]);
        return {commandId: id, status: 'expired', result: {error: now.status !== 'running' ? `Child session ${now.status}` : 'Command timed out'}};
      }
      await waitFor(e => (e.type === 'session.command' && e.data.id === id) || (e.type === 'job.updated' && e.data.id === child.id), Math.min(5000, deadline - Date.now()));
    }
  });

  /** Stop every child: running ones get a stop command, queued ones are cancelled (release on any failure). */
  app.post('/api/v1/worker/scenario/stop-children', async (req: any) => {
    const job = await orchestrator(req);
    const list = await children(job.id);
    for (const c of list) {
      if (c.status === 'queued') await db.query("UPDATE jobs SET status='cancelled', updated_at=now() WHERE id=$1 AND status='queued'", [c.id]);
      if (c.status === 'running') await db.query(`INSERT INTO session_commands(id,job_id,seq,command) VALUES($1,$2,(SELECT COALESCE(MAX(seq),0)+1 FROM session_commands WHERE job_id=$2),'{"op":"stop"}')`, [crypto.randomUUID(), c.id]);
    }
    return {stopped: list.length};
  });
}
