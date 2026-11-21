import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import cookie from '@fastify/cookie';
import {config, redact, root} from './config.ts';
import {registerAuth} from './auth/hooks.ts';
import {systemRoutes} from './routes/system.ts';
import {projectRoutes} from './routes/projects.ts';
import {jobRoutes} from './routes/jobs.ts';
import {deviceRoutes} from './routes/devices.ts';
import {workerRoutes} from './routes/workers.ts';
import {modelGatewayRoutes} from './routes/model-gateway.ts';
import {credentialRoutes} from './routes/credentials.ts';
import {operationsRoutes} from './routes/operations.ts';
import type {Deps} from './routes/types.ts';

/** Build the HTTP application. Tests inject a throwaway database and bucket through `deps`. */
export async function buildApp(deps: Deps, opts: {dashboard?: boolean; logLevel?: string} = {}) {
  const app = Fastify({
    logger: {level: opts.logLevel ?? 'warn', redact: ['req.headers.authorization', 'req.headers.cookie', 'req.body.token', 'req.body.apiKey']},
    bodyLimit: 1024 * 1024,
  });
  await app.register(cookie);
  // Evidence uploads arrive as raw streams and are hashed/stored without buffering (routes/jobs.ts).
  app.addContentTypeParser('application/octet-stream', {bodyLimit: deps.artifactMaxBytes}, (_req, payload, done) => done(null, payload));
  app.setErrorHandler((e: any, _req, reply) => {
    const status = e.statusCode || (e.name === 'ZodError' ? 400 : 400);
    reply.code(status).send({error: redact(e.message || String(e)).slice(0, 800), ...(e.code && typeof e.code === 'string' && !e.code.startsWith('FST_') ? {code: e.code} : {})});
  });
  registerAuth(app, deps.db, deps.allowedOrigins);
  for (const routes of [systemRoutes, projectRoutes, jobRoutes, deviceRoutes, workerRoutes, modelGatewayRoutes, credentialRoutes, operationsRoutes]) await routes(app, deps);

  const dashboard = path.join(root, 'apps/dashboard/dist');
  if (opts.dashboard !== false && fs.existsSync(dashboard)) {
    await app.register(fastifyStatic, {root: dashboard, prefix: '/'});
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/model/')) return reply.code(404).send({error: 'Not found'});
      return reply.sendFile('index.html');
    });
  }
  return app;
}

export const defaultDeps = async (): Promise<Deps> => {
  const {db} = await import('./db/pool.ts');
  const {s3} = await import('./storage.ts');
  return {db, s3, bucket: config.bucket, artifactMaxBytes: config.artifactMaxBytes, allowedOrigins: config.allowedOrigins};
};
