import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {digest, equal, redact, runtime} from '../config.ts';
import {admin} from '../auth/guards.ts';
import {setting} from '../db/settings.ts';
import {accountQuota, attestFreeTier, catalogEntry, cooldowns, decisionRequest, gateway, modelProbes, modelsCatalog, probeDecisionModel, probeFresh, providerSettings, quotas, tierSettings} from '../models.ts';
import {benchmarkDecisionModel, benchmarkModel, probeModel} from '../services/model-probe.ts';
import fs from 'node:fs';
import path from 'node:path';
import {root} from '../config.ts';
import {buildDossier, renderDossierHtml, renderSarif} from '../services/dossier.ts';
import {buildDigest, digestMarkdown} from '../services/digest.ts';
import {digestSettings, generateNightlyDigest, parseDigestSettings, parseSince, validTimeZone} from '../services/nightly-digest.ts';
import {config} from '../config.ts';
import {z} from 'zod';
import {hostRuleSchema} from '../../../../packages/contracts/src/environment.ts';
import {CLASS1_SUBSCRIPTION_SETTING, MODEL_PROVIDERS, MODEL_TIERS, ROLE_TIER, SUBSCRIPTION_ROLES, class1SubscriptionSchema, isSubscriptionModel, modelProvidersSchema, modelTierSchema, modelTiersSchema, providerOf} from '../../../../packages/contracts/src/models.ts';
import {baoSealed, baoStatus} from '../secrets/bao.ts';
import type {Deps} from './types.ts';
import {audit} from '../services/audit.ts';
import {collectPipelineMetrics, renderMetrics} from '../services/metrics.ts';
import {recentIncidentsSql, recentJobsSql} from '../services/recent.ts';

export async function systemRoutes(app: FastifyInstance, deps: Deps) {
  const {db} = deps;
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
    lines.push(`testingagent_model_quota_exhausted ${accountQuota.until > Date.now() ? 1 : 0}`);
    for (const provider of MODEL_PROVIDERS) {
      lines.push(`testingagent_provider_quota_exhausted{provider="${provider}"} ${quotas[provider].until > Date.now() ? 1 : 0}`);
    }
    const sealed = await baoSealed();
    if (sealed !== null) lines.push('# HELP testingagent_bao_sealed 1 when OpenBao is sealed (credentials and model calls unavailable)', `testingagent_bao_sealed ${sealed ? 1 : 0}`);
    lines.push(...renderMetrics(await collectPipelineMetrics(db)));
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
      db.query(recentJobsSql),
      db.query(recentIncidentsSql),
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

  /** Add-only: protects hosts (`example.com`, `127.0.0.1:8000`) from every project on this install. */
  app.put('/api/v1/settings/protected-hosts', async (req: any) => {
    admin(req);
    const add = z.array(hostRuleSchema).min(1).max(100).parse(req.body?.hosts);
    const row = await db.query(
      `INSERT INTO settings(key,value) VALUES('protectedHosts',jsonb_build_object('hosts',$1::jsonb)) ON CONFLICT(key) DO UPDATE
       SET value=jsonb_build_object('hosts',(SELECT jsonb_agg(DISTINCT h) FROM jsonb_array_elements(settings.value->'hosts' || $1::jsonb) h)) RETURNING value`,
      [JSON.stringify([...new Set(add.map(h => h.toLowerCase()))])],
    );
    await audit(db, 'admin', 'protected-hosts.add', null, {hosts: add});
    return row.rows[0].value;
  });

  /** D-43: digest time. `{time:"10:00", timeZone:"Asia/Kathmandu", enabled, since, runDigests}`; GET shows the effective values. */
  app.get('/api/v1/settings/digest/effective', async (req: any) => {
    admin(req);
    return digestSettings(db);
  });
  app.put('/api/v1/settings/digest', async (req: any) => {
    admin(req);
    const b = req.body ?? {};
    if (b.time !== undefined && !(typeof b.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time))) throw Object.assign(Error('time must be HH:MM (24-hour)'), {statusCode: 400});
    if (b.timeZone !== undefined && !validTimeZone(b.timeZone)) throw Object.assign(Error('timeZone must be an IANA name such as Asia/Kathmandu'), {statusCode: 400});
    if (b.since !== undefined) parseSince(String(b.since));
    const value = parseDigestSettings({...b, time: b.time ?? '10:00', timeZone: b.timeZone ?? 'Asia/Kathmandu'});
    await db.query("INSERT INTO settings(key,value) VALUES('digest',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [value]);
    await audit(db, 'admin', 'digest.settings', null, value);
    return value;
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
    // Owner decision D-30: exact subscription ids approved for Class 1 (live data) jobs. Not a role; default empty.
    const previous = await setting('models', db);
    let class1: string[] | undefined;
    if (value[CLASS1_SUBSCRIPTION_SETTING] !== undefined) {
      const parsed = class1SubscriptionSchema.safeParse(value[CLASS1_SUBSCRIPTION_SETTING]);
      if (!parsed.success) throw Object.assign(Error(`Invalid ${CLASS1_SUBSCRIPTION_SETTING}: ${parsed.error.issues.map(i => i.message).join('; ')}`), {statusCode: 400});
      class1 = parsed.data;
    }
    const budget = await setting('budget', db);
    for (const [role, model] of Object.entries(value)) {
      if (role === CLASS1_SUBSCRIPTION_SETTING) continue;
      if (isSubscriptionModel(model)) {
        if (!SUBSCRIPTION_ROLES.includes(role)) throw Object.assign(Error(`Subscription model ${model} is only allowed for: ${SUBSCRIPTION_ROLES.join(', ')}`), {statusCode: 400});
        continue;
      }
      // Only a new choice needs the catalog: without a gateway key nothing is listed, and re-checking the stored roles
      // would refuse every change, even one to a subscription CLI. The gateway still admits each call on its own.
      if (previous?.[role] === model) continue;
      const {entry, reason} = await catalogEntry(String(model), {pool: db, freeOnly: !!budget?.freeOnly});
      if (!entry) throw Error('Unavailable model ' + model + (reason && reason !== 'not-in-catalog' ? ` (${reason})` : ''));
    }
    if (class1 !== undefined) value[CLASS1_SUBSCRIPTION_SETTING] = class1;
    await db.query("UPDATE settings SET value=$1 WHERE key='models'", [value]);
    const before = previous?.[CLASS1_SUBSCRIPTION_SETTING] ?? [];
    if (JSON.stringify(before) !== JSON.stringify(class1 ?? []))
      await audit(db, 'admin', 'models.class1-subscription', 'models', {before, after: class1 ?? []});
    return value;
  });

  app.post('/api/v1/models/refresh', async (req: any) => {
    admin(req);
    const roles = await setting('models', db);
    const catalog = await modelsCatalog(true);
    return Object.entries(roles).filter(([role]) => role !== CLASS1_SUBSCRIPTION_SETTING).map(([role, id]) => {
      if (isSubscriptionModel(id)) return {role, id, provider: String(id).split(':')[0] + '-subscription', available: null, note: 'Runs sandboxed on the worker through the local CLI sign-in (Claude/Gemini only after a passing live probe); not in the gateway catalog'};
      const m = providerOf(String(id)) === 'openrouter' ? catalog.data.find((m: any) => m.id === id) : undefined;
      return {role, id, provider: providerOf(String(id)), available: providerOf(String(id)) === 'openrouter' ? !!m : null, inputModalities: m?.architecture?.input_modalities, toolCalling: m?.supported_parameters?.includes('tools'), pricing: m?.pricing};
    });
  });

  app.get('/api/v1/models/tiers', async (req: any) => {
    admin(req);
    const now = Date.now();
    return {
      ...(await tierSettings(db)), probes: await modelProbes(db),
      decisionProbes: (await setting('decisionProbes', db)) ?? {},
      cooldowns: Object.fromEntries([...cooldowns].filter(([, c]) => c.until > now).map(([m, c]) => [m, {reason: c.reason, secondsLeft: Math.round((c.until - now) / 1000)}])),
      accountQuota: accountQuota.until > now ? {exhausted: true, resetsAt: new Date(accountQuota.until).toISOString(), limitPerDay: accountQuota.limit, reason: accountQuota.reason} : {exhausted: false},
      providerQuotas: Object.fromEntries(MODEL_PROVIDERS.map(p => [p, quotas[p].until > now ? {exhausted: true, resetsAt: new Date(quotas[p].until).toISOString(), reason: quotas[p].reason} : {exhausted: false}])),
      providers: await providerSettings(db),
    };
  });

  /** Live admission probe for System One decision models (`explabs/clef` via `/v1/systemone`). */
  app.post('/api/v1/models/decision-probe', async (req: any) => {
    admin(req);
    const model = String(req.body?.model || 'explabs/clef');
    const result = await probeDecisionModel(db, model);
    await audit(db, 'admin', 'models.decision-probe', model, {pass: result.pass, latencyMs: result.latencyMs});
    return result;
  });

  /** M7: frozen golden suite graded through a System One decision model (refuses if the suite was edited). */
  app.post('/api/v1/models/decision-benchmark', async (req: any) => {
    admin(req);
    const model = String(req.body?.model || 'explabs/clef');
    const raw = fs.readFileSync(path.join(root, 'tests/golden/cases.json'));
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    if (sha256 !== fs.readFileSync(path.join(root, 'tests/golden/cases.sha256'), 'utf8').trim()) throw Object.assign(Error('Golden suite changed; scores would not be comparable'), {statusCode: 409});
    const result = await benchmarkDecisionModel(db, model, {...JSON.parse(raw.toString()), sha256});
    await audit(db, 'admin', 'models.decision-benchmark', model, {score: result.score, complete: result.complete});
    return result;
  });

  /** Admin bounded System One decision call (triage, routing, offline calibration checks). */
  app.post('/api/v1/models/decide', async (req: any) => {
    admin(req);
    return decisionRequest(null, req.body ?? {}, {pool: db});
  });

  /** Live admission probes. Each probe is metered in model_usage (tier 'probe'); free-only prevents calling priced models. */
  app.post('/api/v1/models/probe', async (req: any) => {
    admin(req);
    const tiers = await tierSettings(db);
    const roles = (await setting('models', db)) ?? {};
    const tier = req.body?.tier ? modelTierSchema.parse(req.body.tier) : undefined;
    const requested: string[] = Array.isArray(req.body?.models) && req.body.models.length ? req.body.models
      : tier ? tiers.tiers[tier] : [...new Set([...Object.values(tiers.tiers).flat(), ...Object.entries(roles).filter(([r, m]) => ROLE_TIER[r] && !isSubscriptionModel(m)).map(([, m]) => m as string)])];
    if (requested.length > 12 || requested.some(m => typeof m !== 'string')) throw Object.assign(Error('Probe at most 12 models per call'), {statusCode: 400});
    const results = [];
    for (const model of requested) {
      const image = tier === 'vision' || tiers.tiers.vision.includes(model) || roles.vision === model || req.body?.image === true;
      results.push(await probeModel(db, model, {image}));
    }
    return results;
  });

  /** Frozen golden benchmark (tests/golden) for up to 3 free candidates; refuses to run if the suite was edited. */
  app.post('/api/v1/models/benchmark', async (req: any) => {
    admin(req);
    const models: string[] = Array.isArray(req.body?.models) ? req.body.models.slice(0, 3) : [];
    if (!models.length) throw Object.assign(Error('models required'), {statusCode: 400});
    const raw = fs.readFileSync(path.join(root, 'tests/golden/cases.json'));
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    if (sha256 !== fs.readFileSync(path.join(root, 'tests/golden/cases.sha256'), 'utf8').trim()) throw Object.assign(Error('Golden suite changed; scores would not be comparable'), {statusCode: 409});
    const suite = {...JSON.parse(raw.toString()), sha256};
    const out = [];
    for (const model of models) out.push(await benchmarkModel(db, model, suite));
    return out;
  });

  /** Replace the tier pools. Every candidate must be $0 (free-only) and hold a fresh passing probe, or be the configured role model. */
  app.put('/api/v1/settings/model-tiers', async (req: any) => {
    admin(req);
    const value = modelTiersSchema.parse(req.body);
    const budget = await setting('budget', db);
    const roles: Record<string, string> = (await setting('models', db)) ?? {};
    const probes = await modelProbes(db);
    const current = await tierSettings(db);
    const benchmarks: Record<string, any> = (await setting('modelBenchmarks', db)) ?? {};
    for (const tier of MODEL_TIERS)
      for (const model of value.tiers[tier]) {
        const {entry, reason} = await catalogEntry(model, {pool: db, freeOnly: !!budget?.freeOnly, refresh: true});
        if (!entry) throw Object.assign(Error('Unavailable model ' + model + (reason && reason !== 'not-in-catalog' ? ` (${reason})` : '')), {statusCode: 400});
        const zero = [entry.pricing?.prompt, entry.pricing?.completion, entry.pricing?.request || 0, entry.pricing?.image || 0].every((v: any) => Number(v) === 0);
        if (budget?.freeOnly && !zero) throw Object.assign(Error('Free-only policy rejects nonzero pricing for ' + model), {statusCode: 400});
        const configured = Object.entries(roles).some(([role, id]) => id === model && ROLE_TIER[role] === tier);
        const probe = probes[model];
        if (!configured && (!probeFresh(probe, value.probeMaxAgeDays) || (tier === 'vision' && probe?.imageVerdict !== true)))
          throw Object.assign(Error(`${model} has no fresh passing probe${tier === 'vision' ? ' with an image verdict' : ''}; run testingagent models probe first`), {statusCode: 400});
        // New admissions also need a complete frozen golden-suite score; members already pooled are grandfathered.
        const alreadyPooled = MODEL_TIERS.some(t => current.tiers[t].includes(model));
        const bench = benchmarks[model];
        if (!configured && !alreadyPooled && !(bench?.complete === true && Number(bench.score) >= value.minBenchmarkScore))
          throw Object.assign(Error(`${model} needs a complete golden benchmark score of at least ${value.minBenchmarkScore} before pooling (testingagent models benchmark ${model})`), {statusCode: 400});
      }
    await db.query("INSERT INTO settings(key,value) VALUES('modelTiers',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [value]);
    return value;
  });

  /**
   * Owner declaration for a second free provider. Enabling AI Studio never makes it usable by itself: under
   * free-only the gateway also needs `billing: free-tier` and a fresh live attestation (POST .../attest).
   */
  app.put('/api/v1/settings/model-providers', async (req: any) => {
    admin(req);
    const current = await providerSettings(db);
    const body = req.body ?? {};
    const next = modelProvidersSchema.parse({
      ...current,
      aistudio: {...current.aistudio, ...(body.aistudio ?? {}), attestation: current.aistudio.attestation, models: current.aistudio.models},
      explabs: {...current.explabs, ...(body.explabs ?? {}), models: current.explabs.models},
    });
    await db.query("INSERT INTO settings(key,value) VALUES('modelProviders',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [next]);
    const target = body.explabs ? 'explabs' : 'aistudio';
    await audit(db, 'admin', 'model-providers.update', target, {aistudio: {enabled: next.aistudio.enabled, billing: next.aistudio.billing}, explabs: {enabled: next.explabs.enabled, billing: next.explabs.billing, allowedFreeModels: next.explabs.allowedFreeModels}});
    return next;
  });
  app.get('/api/v1/models/providers/explabs/catalog', async (req: any) => {
    admin(req);
    const settings = (await providerSettings(db)).explabs;
    const {explabsModels} = await import('../models.ts');
    const ids = [...(await explabsModels(settings.baseUrl, req.query?.refresh === 'true'))].sort();
    return {provider: 'explabs', baseUrl: settings.baseUrl, count: ids.length, models: ids};
  });
  app.post('/api/v1/models/providers/aistudio/attest', async (req: any) => {
    admin(req);
    const result = await attestFreeTier(db);
    await audit(db, 'admin', 'model-providers.attest', 'aistudio', result);
    return result;
  });

  /** Engineering Bug Dossier for one project: `format=html` (self-contained), `sarif` (2.1.0) or `json`. Admin only. */
  app.get('/api/v1/projects/:name/dossier', async (req: any, reply) => {
    admin(req);
    const format = String(req.query?.format ?? 'json');
    const dossier = await buildDossier(db, {project: req.params.name, publicUrl: config.publicUrl, s3: deps.s3, bucket: deps.bucket, maxScreenshots: format === 'html' ? 24 : 0});
    if (format === 'html') return reply.type('text/html; charset=utf-8').send(renderDossierHtml(dossier));
    if (format === 'sarif') return reply.type('application/sarif+json').send(JSON.stringify(renderSarif(dossier)));
    return dossier;
  });

  /** Weekly signal digest (read-only): `format=markdown` or JSON. */
  app.get('/api/v1/digest', async (req: any, reply) => {
    admin(req);
    const digest = await buildDigest(db, {days: Number(req.query?.days ?? 7), project: req.query?.project});
    return req.query?.format === 'markdown' ? reply.type('text/markdown; charset=utf-8').send(digestMarkdown(digest)) : digest;
  });

  /** W11 Y2.1: nightly digests of the staging runs (Markdown + summary), newest first. */
  app.get('/api/v1/digests', async (req: any) => {
    admin(req);
    const limit = Math.min(Math.max(1, Number(req.query?.limit ?? 14) || 14), 60);
    // D-43: daily and run digests are listed together; `kind=daily` or `kind=run` picks one sort.
    const kind = req.query?.kind === 'run' ? "WHERE trigger='run'" : req.query?.kind === 'daily' ? "WHERE trigger<>'run'" : '';
    return (await db.query(`SELECT id,digest_day,trigger,prompt_run_id,since_at,until_at,summary,created_at FROM nightly_digests ${kind} ORDER BY created_at DESC LIMIT $1`, [limit])).rows;
  });
  /** D-43: the run digest of one dashboard prompt run (made by the digest timer once every linked job has finished). */
  app.get('/api/v1/digests/run/:runId', async (req: any, reply) => {
    admin(req);
    if (!/^[0-9a-f-]{36}$/i.test(req.params.runId)) throw Object.assign(Error('Unknown prompt run'), {statusCode: 404});
    const row = (await db.query('SELECT * FROM nightly_digests WHERE prompt_run_id=$1', [req.params.runId])).rows[0];
    if (!row) throw Object.assign(Error('No digest for this run yet: it is made a few minutes after every part has finished'), {statusCode: 404});
    return req.query?.format === 'markdown' ? reply.type('text/markdown; charset=utf-8').send(row.markdown) : row;
  });
  app.get('/api/v1/digests/:id', async (req: any, reply) => {
    admin(req);
    const latest = req.params.id === 'latest';
    if (!latest && !/^[0-9a-f-]{36}$/i.test(req.params.id)) throw Object.assign(Error('Unknown digest'), {statusCode: 404});
    // `latest` is the newest daily digest (scheduled or made by hand); run digests are read by id or by run.
    const row = (await db.query(`SELECT * FROM nightly_digests ${latest ? "WHERE trigger<>'run'" : 'WHERE id=$1'} ORDER BY created_at DESC LIMIT 1`, latest ? [] : [req.params.id])).rows[0];
    if (!row) throw Object.assign(Error('No digest yet'), {statusCode: 404});
    return req.query?.format === 'markdown' ? reply.type('text/markdown; charset=utf-8').send(row.markdown) : row;
  });
  app.post('/api/v1/digests', async (req: any) => {
    admin(req);
    const b = req.body ?? {};
    const trigger = b.trigger === 'dashboard' ? 'dashboard' : 'cli';
    const r = await generateNightlyDigest(db, trigger, {since: typeof b.since === 'string' ? b.since : undefined,
      environment: typeof b.environment === 'string' ? b.environment : undefined, project: typeof b.project === 'string' ? b.project : undefined});
    await audit(db, 'admin', 'digest.generate', r.id ?? 'unsaved', {trigger, since: r.digest.sinceIso});
    return {id: r.id, markdown: r.markdown, digest: r.digest};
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
        await db.query("UPDATE incidents SET status='resolved',kanban_stage='resolved',resolution=$2,updated_at=now() WHERE fingerprint=$1 AND status NOT IN ('resolved','dismissed')", [fingerprint, {source: 'monitor', alert}]);
      } else {
        await db.query(
          "INSERT INTO incidents(id,fingerprint,title,kanban_stage,details) VALUES($1,$2,$3,'triage',$4) ON CONFLICT(fingerprint) DO UPDATE SET details=excluded.details,status='detected',kanban_stage='triage',updated_at=now()",
          [crypto.randomUUID(), fingerprint, String(alert.annotations?.summary || alert.labels?.alertname || alert.name || 'Monitoring alert').slice(0, 240), alert],
        );
        added++;
      }
    }
    return {ok: true, added};
  });
}
