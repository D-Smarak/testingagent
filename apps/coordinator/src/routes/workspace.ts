import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {
  EFFORT_BUDGET, FAILURE_CATEGORIES, KNOWLEDGE_CATEGORIES, auditKnowledgeText, classificationSettingsSchema, dashboardScheduleSchema, describeCalendar,
  knowledgeItemSchema, nextCalendarRun, scheduleSchema, scheduleSlug, type FailureCategory,
} from '../../../../packages/contracts/src/index.ts';
import {admin} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {classificationSettings, classifyIncidentByOwner} from '../services/classification.ts';
import {resolveProject} from '../services/qa-platform.ts';
import type {Deps} from './types.ts';

const bad = (message: string, statusCode = 400) => Object.assign(Error(message), {statusCode});
const DAY = 86_400_000;

/**
 * Momentic-parity workspace API (2026-11-26): calendar schedules created from the dashboard, owner-authored knowledge
 * items, failure classification rules and a usage read model. Admin only; everything is audited.
 */
export async function workspaceRoutes(app: FastifyInstance, {db}: Deps) {
  // ---------- Schedules created in the dashboard ----------
  app.post('/api/v1/projects/:name/schedules', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const body = dashboardScheduleSchema.parse(req.body ?? {});
    const env = (await db.query('SELECT id,name,kind FROM environments WHERE project_id=$1 AND name=$2', [project.id, body.environment])).rows[0];
    if (!env) throw bad('Unknown environment for this project');
    if (env.kind === 'production') throw bad('Schedules may not target a production environment', 403);
    const targets: any[] = project.config?.targets ?? [];
    const budget = EFFORT_BUDGET[body.platform][body.effort];
    let job: Record<string, unknown>;
    if (body.platform === 'web') {
      const t = targets.find(x => x.kind === 'web' && x.environment === env.name && (!body.target || x.id === body.target));
      if (!t) throw bad('This environment has no web target');
      job = {engine: 'web', target: t.id, input: {mode: 'explore', goal: body.goal, ...budget}};
    } else {
      const t = targets.find(x => x.kind === 'flutter' && x.environment === env.name);
      const packageName = t?.flavors?.dev?.packageName ?? Object.values(t?.flavors ?? {})[0]?.['packageName' as never];
      if (!t || !packageName) throw bad('This environment has no Android app target');
      // `latest` = the newest passed local build; with no granted device the slot is skipped, never failed.
      job = {engine: 'mobile-explore', target: t.id, packageName, device: body.device, input: {buildJobId: 'latest', strategy: 'ai', goals: [body.goal.slice(0, 240)], ...budget}};
    }
    const cal = body.calendar;
    const minutes = cal.frequency === 'hourly' ? 60 : cal.frequency === 'weekly' ? 10080 : 1440;
    const cadence = cal.frequency === 'hourly' ? 'smoke' : cal.frequency === 'weekly' ? 'security' : 'exploration';
    const name = scheduleSlug(body.name);
    const spec = scheduleSchema.parse({name, cadence, environment: env.name, intervalMinutes: minutes, jitterSeconds: 0, enabled: true, jobs: [job]});
    const next = new Date(nextCalendarRun(cal, Date.now()));
    const r = await db.query(
      `INSERT INTO schedules(id,project_id,environment_id,name,cadence,interval_seconds,jitter_seconds,spec,enabled,declared,next_run_at,source,calendar,created_by,meta)
       VALUES($1,$2,$3,$4,$5,$6,0,$7,true,false,$8,'dashboard',$9,$10,$11) ON CONFLICT(project_id,name) DO NOTHING RETURNING id,name,next_run_at`,
      [crypto.randomUUID(), project.id, env.id, name, cadence, minutes * 60, spec, next, cal, 'admin', {title: body.name, goal: body.goal, platform: body.platform, effort: body.effort, environment: env.name}]);
    if (!r.rowCount) throw bad('A schedule with this name already exists', 409);
    await audit(db, 'admin', 'schedule.create', name, {project: project.name, calendar: cal, platform: body.platform, environment: env.name});
    const scheduler = (await db.query("SELECT value FROM settings WHERE key='scheduler'")).rows[0]?.value;
    return {...r.rows[0], when: describeCalendar(cal), schedulerEnabled: scheduler?.enabled === true};
  });

  app.delete('/api/v1/schedules/:id', async (req: any) => {
    admin(req);
    const r = await db.query("DELETE FROM schedules WHERE id::text=$1 AND source='dashboard' RETURNING name", [req.params.id]);
    if (!r.rowCount) throw bad('Only schedules created in the dashboard can be deleted; manifest schedules are removed from project.json', 404);
    await audit(db, 'admin', 'schedule.delete', r.rows[0].name);
    return {deleted: r.rows[0].name};
  });

  // ---------- Knowledge items ----------
  app.get('/api/v1/knowledge-categories', async (req: any) => {
    admin(req);
    return KNOWLEDGE_CATEGORIES;
  });
  app.get('/api/v1/projects/:name/knowledge-items', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    return (await db.query('SELECT * FROM knowledge_items WHERE project_id=$1 ORDER BY category, term', [project.id])).rows;
  });
  const checked = (body: unknown) => {
    const item = knowledgeItemSchema.parse(body ?? {});
    // Same hygiene audit as target MEMORY.md: no prompt-injection markers, bounded size. Secrets are redacted at the
    // model gateway too, but knowledge must not carry them in the first place.
    const issues = [item.term, item.definition, ...item.examples].flatMap(t => auditKnowledgeText(t, 2000));
    if (/(password|passwd|api[_-]?key|secret|token)\s*[:=]\s*\S{6,}/i.test([item.definition, ...item.examples].join('\n'))) issues.push('looks-like-a-credential');
    if (issues.length) throw bad('Knowledge item rejected: ' + [...new Set(issues)].join(', '));
    return item;
  };
  app.post('/api/v1/projects/:name/knowledge-items', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const i = checked(req.body);
    const r = await db.query(
      `INSERT INTO knowledge_items(id,project_id,category,term,definition,examples,platform_scope,environment_scope,enabled,created_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'admin') ON CONFLICT(project_id,category,term) DO NOTHING RETURNING *`,
      [crypto.randomUUID(), project.id, i.category, i.term, i.definition, JSON.stringify(i.examples), i.platformScope, i.environmentScope, i.enabled]);
    if (!r.rowCount) throw bad('This term already exists in that category', 409);
    await audit(db, 'admin', 'knowledge.item.create', project.name, {category: i.category, term: i.term});
    return r.rows[0];
  });
  app.put('/api/v1/projects/:name/knowledge-items/:id', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const i = checked(req.body);
    const r = await db.query(
      `UPDATE knowledge_items SET category=$3,term=$4,definition=$5,examples=$6,platform_scope=$7,environment_scope=$8,enabled=$9,updated_at=now()
       WHERE id::text=$1 AND project_id=$2 RETURNING *`,
      [req.params.id, project.id, i.category, i.term, i.definition, JSON.stringify(i.examples), i.platformScope, i.environmentScope, i.enabled]);
    if (!r.rowCount) throw bad('Unknown knowledge item', 404);
    await audit(db, 'admin', 'knowledge.item.update', project.name, {id: req.params.id});
    return r.rows[0];
  });
  app.delete('/api/v1/projects/:name/knowledge-items/:id', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const r = await db.query('DELETE FROM knowledge_items WHERE id::text=$1 AND project_id=$2 RETURNING term', [req.params.id, project.id]);
    if (!r.rowCount) throw bad('Unknown knowledge item', 404);
    await audit(db, 'admin', 'knowledge.item.delete', project.name, {term: r.rows[0].term});
    return {deleted: true};
  });

  // ---------- Failure classification ----------
  app.get('/api/v1/settings/classification', async (req: any) => {
    admin(req);
    return {settings: await classificationSettings(db), categories: FAILURE_CATEGORIES};
  });
  app.put('/api/v1/settings/classification', async (req: any) => {
    admin(req);
    const value = classificationSettingsSchema.parse(req.body ?? {});
    if (value.actions.bug === 'heal') throw bad('A bug cannot be set to heal: bugs must fail or warn');
    await db.query("INSERT INTO settings(key,value) VALUES('classification',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [value]);
    await audit(db, 'admin', 'classification.update', null, value);
    return value;
  });
  app.post('/api/v1/incidents/:id/classify', async (req: any) => {
    admin(req);
    const category = String(req.body?.classification ?? '') as FailureCategory;
    if (!(category in FAILURE_CATEGORIES)) throw bad('Unknown classification');
    const r = await classifyIncidentByOwner(db, req.params.id, category);
    if (!r) throw bad('Unknown incident', 404);
    await audit(db, 'admin', 'incident.classify', req.params.id, r);
    return r;
  });

  // ---------- Usage ----------
  app.get('/api/v1/usage', async (req: any) => {
    admin(req);
    const q = req.query ?? {};
    const to = q.to ? new Date(String(q.to)) : new Date();
    const from = q.from ? new Date(String(q.from)) : new Date(to.getTime() - 29 * DAY);
    if (Number.isNaN(+from) || Number.isNaN(+to) || +to < +from || +to - +from > 400 * DAY) throw bad('Invalid date range (max 400 days)');
    const project = q.project ? await resolveProject(db, String(q.project)) : undefined;
    const pid = project?.id ?? null;
    const params = [from, to, pid];
    const [sessions, steps, models] = await Promise.all([
      db.query(`SELECT date_trunc('day', created_at)::date AS day,
          CASE WHEN engine IN ('mobile-explore','mobile-flow','session-mobile','repro-gate-mobile','android-profile','install','maestro') THEN 'android'
               WHEN engine IN ('web','session-web','repro-gate') THEN 'web' ELSE 'other' END AS platform,
          count(*)::int AS sessions,
          count(*) FILTER (WHERE status='failed')::int AS failed,
          COALESCE(sum(EXTRACT(epoch FROM (updated_at-created_at))) FILTER (WHERE status IN ('passed','failed','blocked','cancelled','interrupted')),0)::float AS seconds
        FROM jobs WHERE created_at >= $1 AND created_at < $2::timestamptz + interval '1 day' AND ($3::uuid IS NULL OR project_id=$3) GROUP BY 1,2 ORDER BY 1`, params),
      // Steps per session: the live step index (mobile) or the explorer's own step count (web); step events are
      // coalesced while streaming, so counting event rows would undercount.
      db.query(`SELECT date_trunc('day', j.created_at)::date AS day, sum(GREATEST(
          COALESCE((SELECT max((e.data->>'index')::int)+1 FROM job_events e WHERE e.job_id=j.id AND e.kind='step'), 0),
          COALESCE((j.result#>>'{details,explorer,steps}')::int, 0), COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(j.result#>'{details,trace}')='array' THEN j.result#>'{details,trace}' END), 0)))::int AS steps
        FROM jobs j WHERE j.created_at >= $1 AND j.created_at < $2::timestamptz + interval '1 day' AND ($3::uuid IS NULL OR j.project_id=$3) GROUP BY 1 ORDER BY 1`, params),
      db.query(`SELECT date_trunc('day', m.created_at)::date AS day, count(*)::int AS calls, COALESCE(sum(m.input_tokens),0)::bigint AS input_tokens,
          COALESCE(sum(m.output_tokens),0)::bigint AS output_tokens, COALESCE(sum(COALESCE(m.actual_usd, 0)),0)::float AS usd
        FROM model_usage m LEFT JOIN jobs j ON j.id=m.job_id
        WHERE m.created_at >= $1 AND m.created_at < $2::timestamptz + interval '1 day' AND ($3::uuid IS NULL OR j.project_id=$3) GROUP BY 1 ORDER BY 1`, params),
    ]);
    const days: Record<string, any> = {};
    for (let t = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()); t <= +to; t += DAY)
      days[new Date(t).toISOString().slice(0, 10)] = {day: new Date(t).toISOString().slice(0, 10), sessions: 0, failed: 0, web: 0, android: 0, other: 0, minutes: 0, steps: 0, modelCalls: 0, inputTokens: 0, outputTokens: 0, usd: 0};
    const key = (d: any) => new Date(d).toISOString().slice(0, 10);
    for (const r of sessions.rows) {
      const d = days[key(r.day)];
      if (!d) continue;
      d.sessions += r.sessions;
      d.failed += r.failed;
      d[r.platform] += r.sessions;
      d.minutes += Math.round(r.seconds / 6) / 10;
    }
    for (const r of steps.rows) if (days[key(r.day)]) days[key(r.day)].steps += r.steps;
    for (const r of models.rows) {
      const d = days[key(r.day)];
      if (!d) continue;
      Object.assign(d, {modelCalls: r.calls, inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), usd: Number(r.usd.toFixed(4))});
    }
    const series = Object.values(days);
    const sum = (k: string) => series.reduce((n: number, d: any) => n + d[k], 0);
    const budget = (await db.query("SELECT value FROM settings WHERE key='budget'")).rows[0]?.value ?? {};
    return {from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10), project: project?.name ?? null,
      totals: {sessions: sum('sessions'), failed: sum('failed'), steps: sum('steps'), minutes: Math.round(sum('minutes')), modelCalls: sum('modelCalls'), inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), usd: Number(sum('usd').toFixed(4))},
      budget: {freeOnly: budget.freeOnly !== false, limitUsd: budget.limitUsd ?? null}, series};
  });
}
