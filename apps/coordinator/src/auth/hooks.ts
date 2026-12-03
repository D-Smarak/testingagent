import type {FastifyInstance} from 'fastify';
import type pg from 'pg';
import {config, digest, equal, runtime} from '../config.ts';
import {developerIdentity, developerRouteAllowed} from './developer.ts';

const WORKER_JOB_ROUTE = /^\/api\/v1\/jobs\/[^/]+\/(events|artifacts|model-token|credentials|build-upload|session-secrets\/[^/]+)$/;

/**
 * Authenticate admin (token/cookie), job-scoped model tokens, worker tokens and C1 developer tokens (Bearer only);
 * enforce worker capability scope, the developer route allowlist (deny by default) and CSRF origin.
 */
export function registerAuth(app: FastifyInstance, db: pg.Pool, allowedOrigins = config.allowedOrigins) {
  app.addHook('onRequest', async (req: any, reply) => {
    const url = req.url.split('?')[0];
    if (!url.startsWith('/api/v1') && !url.startsWith('/model/v1')) return;
    if (url === '/api/v1/session' && req.method === 'POST') return;
    if (url === '/api/v1/worker/join' && req.method === 'POST') return;
    const auth = req.headers.authorization;
    const token = auth?.startsWith('Bearer ') ? auth.slice(7) : req.cookies.ta_session;
    if (!token) return reply.code(401).send({error: 'Authentication required'});

    if (equal(token, runtime.adminToken)) {
      req.identity = {role: 'admin'};
      if (!auth && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        const origin = req.headers.origin;
        if (!origin || !allowedOrigins.includes(origin)) return reply.code(403).send({error: 'Invalid request origin'});
      }
      if (url.startsWith('/model/v1')) return reply.code(403).send({error: 'Use a job-scoped model token'});
      return;
    }

    if (url.startsWith('/model/v1')) {
      const t = (await db.query('SELECT job_id FROM model_tokens WHERE token_hash=$1 AND expires_at>now() AND NOT revoked', [digest(token)])).rows[0];
      if (!t) {
        if (auth && (await developerIdentity(db, token))) return reply.code(403).send({error: 'Developer capability denied'});
        return reply.code(401).send({error: 'Invalid or expired job token'});
      }
      req.identity = {role: 'model', jobId: t.job_id};
      return;
    }

    const worker = (await db.query('SELECT id FROM workers WHERE token_hash=$1 AND NOT revoked', [digest(token)])).rows[0];
    if (!worker) {
      // C1: a developer token is accepted only as a Bearer header (never a cookie), and only on allowlisted routes.
      const developer = auth ? await developerIdentity(db, token) : undefined;
      if (!developer) return reply.code(401).send({error: 'Invalid credentials'});
      req.identity = developer;
      if (!developerRouteAllowed(req.method, req.routeOptions?.url)) return reply.code(403).send({error: 'Developer capability denied'});
      return;
    }
    req.identity = {role: 'worker', workerId: worker.id};
    if (!url.startsWith('/api/v1/worker/') && !WORKER_JOB_ROUTE.test(url)) return reply.code(403).send({error: 'Worker capability denied'});
  });
}
