import type {FastifyInstance} from 'fastify';
import {credentialRefSchema} from '../../../../packages/contracts/src/index.ts';
import {admin, ownsJob} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {readSecret, secretExists, writeSecret, assertTargetPath} from '../secrets/bao.ts';
import type {Deps} from './types.ts';

/** Engines that may resolve test-account credentials, and for which purposes. */
const CREDENTIAL_ENGINES = new Set(['web', 'api-authz', 'api-contract', 'api-fuzz', 'api-race', 'ws-auth', 'infra-security', 'mobile-flow', 'flutter-build']);

export async function credentialRoutes(app: FastifyInstance, {db}: Deps) {
  // Admin writes a target secret (e.g. a synthetic account). Values are never returned or logged.
  app.put('/api/v1/secrets/*', async (req: any) => {
    admin(req);
    const p = assertTargetPath(String(req.params['*']));
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length) throw Error('Secret body must be a non-empty JSON object');
    const data: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) {
      if (!/^[A-Za-z0-9_]{1,64}$/.test(k) || typeof v !== 'string' || v.length > 8192) throw Error('Secret fields must be short string values');
      data[k] = v;
    }
    await writeSecret(p, data);
    await audit(db, 'admin', 'secret.write', p, {fields: Object.keys(data)});
    return {ok: true, path: p, fields: Object.keys(data)};
  });

  app.get('/api/v1/secrets/*', async (req: any) => {
    admin(req);
    const p = assertTargetPath(String(req.params['*']));
    return {path: p, exists: await secretExists(p)};
  });

  // Job-scoped resolution: fenced job owner, running, engine allowed, and the ref declared by the job's environment.
  app.post('/api/v1/jobs/:id/credentials', async (req: any, reply) => {
    const job = await ownsJob(db, req, req.params.id);
    if (req.identity.role !== 'worker') return reply.code(403).send({error: 'Only the job worker may resolve credentials'});
    if (job.status !== 'running') throw Error('Job is not running');
    const ref = credentialRefSchema.parse(req.body?.ref);
    if (!CREDENTIAL_ENGINES.has(job.engine)) throw Object.assign(Error('Engine may not resolve credentials'), {statusCode: 403});
    const env = job.environment_id ? (await db.query('SELECT config FROM environments WHERE id=$1', [job.environment_id])).rows[0]?.config : null;
    const declared = new Set<string>([...Object.values(env?.accounts ?? {}), ...(env?.extraCredentialRefs ?? [])] as string[]);
    if (!declared.has(ref)) {
      await audit(db, 'worker:' + req.identity.workerId, 'credential.denied', job.id, {ref});
      return reply.code(403).send({error: 'Credential is not declared for this job environment'});
    }
    const value = await readSecret(ref.slice('bao:'.length));
    await audit(db, 'worker:' + req.identity.workerId, 'credential.resolved', job.id, {ref, engine: job.engine});
    reply.header('Cache-Control', 'no-store');
    return {ref, value};
  });
}
