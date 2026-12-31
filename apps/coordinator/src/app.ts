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
import {sessionSecretRoutes} from './routes/session-secrets.ts';
import {operationsRoutes} from './routes/operations.ts';
import {qaPlatformRoutes} from './routes/qa-platform.ts';
import {eventRoutes} from './routes/events.ts';
import {sessionRoutes} from './routes/sessions.ts';
import {scenarioRoutes} from './routes/scenario.ts';
import {experimentRoutes} from './routes/experiments.ts';
import {locatorRoutes} from './routes/locator.ts';
import {devVerifyRoutes} from './routes/dev-verify.ts';
import {workspaceRoutes} from './routes/workspace.ts';
import {buildRoutes} from './routes/builds.ts';
import {explorationMemoryRoutes} from './routes/exploration-memory.ts';
import {worldGraphRoutes} from './routes/world-graph.ts';
import {campaignRoutes} from './routes/campaigns.ts';
import {developerRoutes} from './routes/developers.ts';
import {exportRoutes} from './routes/exports.ts';
import {ownIssueRoutes} from './routes/own-issues.ts';
import {promptRunRoutes} from './routes/prompt-runs.ts';
import {testTypeRoutes} from './routes/test-types.ts';
import {chatRoutes} from './routes/chat.ts';
import {EventBus} from './services/event-bus.ts';
import type {Deps} from './routes/types.ts';

/** Build the HTTP application. Tests inject a throwaway database and bucket through `deps`. */
export async function buildApp(deps: Deps, opts: {dashboard?: boolean; logLevel?: string} = {}) {
  const app = Fastify({
    logger: {
      level: opts.logLevel ?? 'warn', redact: ['req.headers.authorization', 'req.headers.cookie', 'req.body.token', 'req.body.apiKey', 'req.body.value'],
      // D-42: a share token is a path segment (/share/v1/<token>/…); it never reaches a log line.
      serializers: {req: (req: any) => ({method: req.method, url: String(req.url ?? '').replace(/\/share\/v1\/[^/?#]+/, '/share/v1/[token]'), hostname: req.hostname, remoteAddress: req.ip})},
    },
    bodyLimit: 1024 * 1024,
  });
  await app.register(cookie);
  // Evidence uploads arrive as raw streams and are hashed/stored without buffering (routes/jobs.ts).
  app.addContentTypeParser('application/octet-stream', {bodyLimit: deps.artifactMaxBytes}, (_req, payload, done) => done(null, payload));
  app.setErrorHandler((e: any, _req, reply) => {
    const status = e.statusCode || (e.name === 'ZodError' ? 400 : 400);
    reply.code(status).send({error: redact(e.message || String(e)).slice(0, 800), ...(e.code && typeof e.code === 'string' && !e.code.startsWith('FST_') ? {code: e.code} : {})});
  });
  // C1: every registered route (method + pattern), so tests can prove the developer allowlist is deny-by-default.
  const registeredRoutes: {method: string; url: string}[] = [];
  app.addHook('onRoute', r => {
    for (const method of [r.method].flat()) registeredRoutes.push({method: String(method), url: r.url});
  });
  app.decorate('registeredRoutes', registeredRoutes);
  registerAuth(app, deps.db, deps.allowedOrigins);
  // M9: one LISTEN connection per coordinator. If Postgres is briefly unreachable the bus reconnects in the background;
  // long-polls still re-check on a short timer, so dispatch degrades to polling instead of failing.
  if (!deps.events) {
    deps.events = EventBus.fromPool(deps.db);
    await deps.events.start().catch(e => app.log.warn('EventBus LISTEN unavailable, retrying: ' + redact(String(e))));
    const events = deps.events;
    app.addHook('onClose', async () => events.stop());
  }
  for (const routes of [systemRoutes, projectRoutes, jobRoutes, deviceRoutes, workerRoutes, modelGatewayRoutes, credentialRoutes, sessionSecretRoutes, operationsRoutes, qaPlatformRoutes, eventRoutes, sessionRoutes, scenarioRoutes, experimentRoutes, locatorRoutes, devVerifyRoutes, workspaceRoutes, buildRoutes, worldGraphRoutes, explorationMemoryRoutes, campaignRoutes, developerRoutes, ownIssueRoutes, promptRunRoutes, testTypeRoutes, chatRoutes, exportRoutes]) await routes(app, deps);

  const dashboard = path.join(root, 'apps/dashboard/dist');
  if (opts.dashboard !== false && fs.existsSync(dashboard)) {
    await app.register(fastifyStatic, {root: dashboard, prefix: '/'});
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/model/') || req.url.startsWith('/share/')) return reply.code(404).send({error: 'Not found'});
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
