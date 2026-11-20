import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {digest, equal, redact, runtime} from '../config.ts';
import {admin} from '../auth/guards.ts';
import {setting} from '../db/settings.ts';
import {modelsCatalog} from '../models.ts';
import {baoSealed, baoStatus} from '../secrets/bao.ts';
import type {Deps} from './types.ts';

export async function systemRoutes(app: FastifyInstance, {db}: Deps) {
  app.get('/health', async (_req, reply) => {
    try {
      await db.query('SELECT 1');
      return {status: 'ok', service: 'testingagent'};
    } catch {
      return reply.code(503).send({status: 'unavailable'});
    }
  });

  app.get('/metrics', async (_req, reply) => {
    const counts = (await db.query('SELECT status, count(*) FROM jobs GROUP BY status')).rows;
    const incidents = Number((await db.query("SELECT count(*) FROM incidents WHERE status!='resolved'")).rows[0].count);
    const usage = Number((await db.query('SELECT COALESCE(SUM(COALESCE(actual_usd,reserved_usd)),0) AS total FROM model_usage')).rows[0].total);
    const lines = [
      '# HELP testingagent_jobs Number of jobs by state',
      '# TYPE testingagent_jobs gauge',
      ...counts.map(r => `testingagent_jobs{status="${r.status}"} ${r.count}`),
      `testingagent_open_incidents ${incidents}`,
      `testingagent_model_spend_usd ${usage}`,
      `testingagent_process_rss_bytes ${process.memoryUsage().rss}`,
    ];
    if (baoStatus.ttlSeconds !== null) lines.push(`testingagent_bao_token_ttl_seconds ${baoStatus.ttlSeconds}`);
    const sealed = await baoSealed();
    if (sealed !== null) lines.push('# HELP testingagent_bao_sealed 1 when OpenBao is sealed (credentials and model calls unavailable)', `testingagent_bao_sealed ${sealed ? 1 : 0}`);
    return reply.type('text/plain; version=0.0.4').send(lines.join('\n') + '\n');
  });

  app.post('/api/v1/session', async (req: any, reply) => {
    if (!equal(String(req.body?.token || ''), runtime.adminToken)) return reply.code(401).send({error: 'Invalid administrator token'});
    reply.setCookie('ta_session', runtime.adminToken, {httpOnly: true, sameSite: 'strict', path: '/', maxAge: 28800, secure: req.protocol === 'https'});
    return {ok: true};
  });
  app.delete('/api/v1/session', async (_req, reply) => {
    reply.clearCookie('ta_session', {path: '/'});
    return {ok: true};
  });

  app.get('/api/v1/overview', async (req: any) => {
    admin(req);
    const [projects, jobs, incidents, workers, devices, integrations, budget, models, usage, environments] = await Promise.all([
      db.query('SELECT * FROM projects ORDER BY created_at DESC'),
      db.query('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 100'),
      db.query('SELECT * FROM incidents ORDER BY updated_at DESC LIMIT 100'),
      db.query('SELECT id,name,capabilities,last_seen,revoked FROM workers'),
      db.query("SELECT d.*, COALESCE(json_agg(g.package_name) FILTER (WHERE g.package_name IS NOT NULL),'[]') AS grants FROM devices d LEFT JOIN device_package_grants g ON g.device_id=d.id GROUP BY d.id"),
      db.query('SELECT * FROM integration_runs ORDER BY tool'),
      setting('budget', db),
      setting('models', db),
      db.query('SELECT COALESCE(SUM(COALESCE(actual_usd,reserved_usd)),0) AS total,COALESCE(SUM(actual_usd),0) AS actual,COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END),0) AS reserved FROM model_usage'),
      db.query('SELECT e.id,e.name,e.kind,e.project_id FROM environments e ORDER BY e.name'),
    ]);
    return {
      projects: projects.rows, jobs: jobs.rows, incidents: incidents.rows, workers: workers.rows, devices: devices.rows,
      integrations: integrations.rows, environments: environments.rows, budget, models,
      spendUsd: Number(usage.rows[0].total), actualUsd: Number(usage.rows[0].actual), reservedUsd: Number(usage.rows[0].reserved),
    };
  });

  app.get('/api/v1/settings/:key', async (req: any) => {
    admin(req);
    return setting(req.params.key, db);
  });

  app.put('/api/v1/settings/budget', async (req: any) => {
    admin(req);
    const {limitUsd, maxParallel = 2, maxOutputTokens = 4096, requestTimeoutSeconds = 120, freeOnly = false} = req.body;
    if (
      !Number.isFinite(limitUsd) || limitUsd < 0 || !Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 10 ||
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 128 || maxOutputTokens > 16384 ||
      requestTimeoutSeconds < 5 || requestTimeoutSeconds > 300 || typeof freeOnly !== 'boolean'
    )
      throw Error('Invalid budget settings');
    const value = {limitUsd, maxParallel, maxOutputTokens, requestTimeoutSeconds, freeOnly};
    await db.query("UPDATE settings SET value=$1 WHERE key='budget'", [value]);
    return value;
  });

  app.put('/api/v1/settings/models', async (req: any) => {
    admin(req);
    const value = req.body;
    for (const role of ['triage', 'coding', 'vision', 'verification', 'escalation']) if (typeof value[role] !== 'string') throw Error('Missing model role ' + role);
    const catalog = await modelsCatalog();
    for (const model of Object.values(value)) if (!catalog.data.some((m: any) => m.id === model)) throw Error('Unavailable model ' + model);
    await db.query("UPDATE settings SET value=$1 WHERE key='models'", [value]);
    return value;
  });

  app.post('/api/v1/models/refresh', async (req: any) => {
    admin(req);
    const roles = await setting('models', db);
    const catalog = await modelsCatalog(true);
    return Object.entries(roles).map(([role, id]) => {
      const m = catalog.data.find((m: any) => m.id === id);
      return {role, id, available: !!m, inputModalities: m?.architecture?.input_modalities, toolCalling: m?.supported_parameters?.includes('tools'), pricing: m?.pricing};
    });
  });

  app.post('/api/v1/integrations/:tool', async (req: any) => {
    admin(req);
    const {status, result} = req.body;
    if (!['pass', 'fail', 'blocked', 'unverified'].includes(status)) throw Error('Invalid integration status');
    await db.query(
      'INSERT INTO integration_runs(tool,status,result) VALUES($1,$2,$3) ON CONFLICT(tool) DO UPDATE SET status=excluded.status,result=excluded.result,updated_at=now()',
      [req.params.tool, status, JSON.parse(redact(JSON.stringify(result)))],
    );
    return {ok: true};
  });

  app.post('/api/v1/alerts', async (req: any) => {
    admin(req);
    let added = 0;
    for (const alert of req.body.alerts || [req.body]) {
      const fingerprint = digest(JSON.stringify(alert.labels || alert.name || alert));
      if (alert.status === 'resolved') {
        await db.query("UPDATE incidents SET status='resolved',resolution=$2,updated_at=now() WHERE fingerprint=$1", [fingerprint, {source: 'monitor', alert}]);
      } else {
        await db.query(
          "INSERT INTO incidents(id,fingerprint,title,details) VALUES($1,$2,$3,$4) ON CONFLICT(fingerprint) DO UPDATE SET details=excluded.details,status='detected',updated_at=now()",
          [crypto.randomUUID(), fingerprint, String(alert.annotations?.summary || alert.labels?.alertname || alert.name || 'Monitoring alert').slice(0, 240), alert],
        );
        added++;
      }
    }
    return {ok: true, added};
  });
}
