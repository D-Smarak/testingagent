import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {sessionSecretCreateSchema} from '../../../../packages/contracts/src/index.ts';
import {admin, ownsJob} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {deleteSecret, readSecret, writeSecret} from '../secrets/bao.ts';
import {sessionSecretPath} from '../services/session-secrets.ts';
import type {Deps} from './types.ts';

const META = 'id, name, kind, scope, job_id, created_by, created_at, expires_at, last_used_at';

/** Per-session and project secrets. Values go to OpenBao only; no response here ever carries a value (not even its length). */
export async function sessionSecretRoutes(app: FastifyInstance, {db}: Deps) {
  const project = async (name: string) => {
    const p = (await db.query('SELECT id, name FROM projects WHERE name=$1', [name])).rows[0];
    if (!p) throw Object.assign(Error('Unknown project'), {statusCode: 404});
    return p;
  };

  app.post('/api/v1/projects/:name/session-secrets', async (req: any, reply) => {
    admin(req);
    reply.header('Cache-Control', 'no-store');
    const p = await project(req.params.name);
    const body = sessionSecretCreateSchema.parse(req.body);
    if ((await db.query('SELECT 1 FROM session_secrets WHERE project_id=$1 AND lower(name)=lower($2) AND deleted_at IS NULL', [p.id, body.name])).rowCount)
      throw Object.assign(Error(`A secret named "${body.name}" already exists in this project`), {statusCode: 409});
    const id = crypto.randomUUID();
    const baoPath = sessionSecretPath(p.name, id);
    await writeSecret(baoPath, {value: body.value});
    try {
      const row = (await db.query(
        `INSERT INTO session_secrets(id, project_id, name, kind, scope, bao_path, created_by, expires_at)
         VALUES($1,$2,$3,$4,$5,$6,'admin', CASE WHEN $5='session' THEN now() + interval '24 hours' END) RETURNING ${META}`,
        [id, p.id, body.name, body.kind, body.scope, baoPath])).rows[0];
      await audit(db, 'admin', 'session-secret.created', id, {project: p.name, name: body.name, kind: body.kind, scope: body.scope});
      return row;
    } catch (e) {
      await deleteSecret(baoPath).catch(() => {});
      throw e;
    }
  });

  app.get('/api/v1/projects/:name/session-secrets', async (req: any, reply) => {
    admin(req);
    reply.header('Cache-Control', 'no-store');
    const p = await project(req.params.name);
    return (await db.query(`SELECT ${META} FROM session_secrets WHERE project_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC`, [p.id])).rows;
  });

  app.delete('/api/v1/projects/:name/session-secrets/:id', async (req: any, reply) => {
    admin(req);
    reply.header('Cache-Control', 'no-store');
    const p = await project(req.params.name);
    const row = (await db.query('SELECT id, bao_path, name FROM session_secrets WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL', [req.params.id, p.id])).rows[0];
    if (!row) throw Object.assign(Error('Unknown secret'), {statusCode: 404});
    await deleteSecret(row.bao_path);
    await db.query('UPDATE session_secrets SET deleted_at=now() WHERE id=$1', [row.id]);
    await audit(db, 'admin', 'session-secret.deleted', row.id, {project: p.name, name: row.name, reason: 'admin'});
    return {ok: true};
  });

  // Worker resolution: fenced job owner, running, secret listed in the job's own names-only input.
  app.post('/api/v1/jobs/:id/session-secrets/:secretId', async (req: any, reply) => {
    const job = await ownsJob(db, req, req.params.id);
    if (req.identity.role !== 'worker') return reply.code(403).send({error: 'Only the job worker may resolve session secrets'});
    if (job.status !== 'running') throw Error('Job is not running');
    const listed = Array.isArray(job.input?.sessionSecrets) && job.input.sessionSecrets.some((s: any) => s?.id === req.params.secretId);
    const row = listed ? (await db.query('SELECT id, name, kind, bao_path FROM session_secrets WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL', [req.params.secretId, job.project_id])).rows[0] : null;
    if (!row) {
      await audit(db, 'worker:' + req.identity.workerId, 'session-secret.denied', job.id, {secretId: req.params.secretId});
      return reply.code(403).send({error: 'Secret is not attached to this job'});
    }
    const value = String((await readSecret(row.bao_path)).value ?? '');
    await db.query('UPDATE session_secrets SET last_used_at=now() WHERE id=$1', [row.id]);
    await audit(db, 'worker:' + req.identity.workerId, 'session-secret.resolved', job.id, {secretId: row.id, name: row.name});
    reply.header('Cache-Control', 'no-store');
    return {name: row.name, kind: row.kind, value};
  });
}
