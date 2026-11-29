import type {FastifyInstance} from 'fastify';
import {admin} from '../auth/guards.ts';
import {adminOrDeveloper} from '../auth/developer.ts';
import {audit} from '../services/audit.ts';
import {tick} from '../services/scheduler.ts';
import {retentionPlan, retentionRun} from '../services/retention.ts';
import {shotName} from '../services/analysis.ts';
import type {Deps} from './types.ts';

/** A5 operations: scheduler state and controls, circuit breakers, evidence retention. Admin only. */
export async function operationsRoutes(app: FastifyInstance, {db, s3, bucket}: Deps) {
  app.get('/api/v1/schedules', async (req: any) => {
    admin(req);
    const schedules = (await db.query(`SELECT s.id,s.name,s.source,s.calendar,s.meta,s.created_by,s.cadence,s.interval_seconds,s.enabled,s.declared,s.next_run_at,s.last_run_at,s.consecutive_failures,s.backoff_until,p.name AS project,
      (SELECT row_to_json(r) FROM (SELECT slot_at,status,reason,array_length(job_ids,1) AS jobs FROM schedule_runs WHERE schedule_id=s.id ORDER BY slot_at DESC LIMIT 1) r) AS last_run,
      (SELECT json_object_agg(status, n) FROM (SELECT status, count(*) AS n FROM schedule_runs WHERE schedule_id=s.id GROUP BY status) c) AS runs
      FROM schedules s JOIN projects p ON p.id=s.project_id ORDER BY p.name, s.name`)).rows;
    const scheduler = (await db.query("SELECT value FROM settings WHERE key='scheduler'")).rows[0]?.value ?? {enabled: false};
    return {scheduler, schedules};
  });
  app.get('/api/v1/schedules/:id/runs', async (req: any) => {
    admin(req);
    return (await db.query('SELECT id,slot_at,status,reason,job_ids,created_at,finished_at FROM schedule_runs WHERE schedule_id=$1 ORDER BY slot_at DESC LIMIT 200', [req.params.id])).rows;
  });
  for (const [action, enabled] of [['enable', true], ['disable', false]] as const)
    app.post(`/api/v1/schedules/:id/${action}`, async (req: any) => {
      admin(req);
      const r = await db.query("UPDATE schedules SET enabled=$2,updated_at=now() WHERE (id::text=$1 OR name=$1) AND (declared OR source='dashboard') RETURNING id,name,enabled", [req.params.id, enabled]);
      if (!r.rowCount) throw Object.assign(Error('Unknown or undeclared schedule'), {statusCode: 404});
      await audit(db, 'admin', 'schedule.' + action, r.rows[0].name);
      return r.rows[0];
    });
  app.post('/api/v1/schedules/:id/run-now', async (req: any) => {
    admin(req);
    const s = (await db.query("SELECT id,name FROM schedules WHERE (id::text=$1 OR name=$1) AND (declared OR source='dashboard')", [req.params.id])).rows[0];
    if (!s) throw Object.assign(Error('Unknown or undeclared schedule'), {statusCode: 404});
    await audit(db, 'admin', 'schedule.run-now', s.name);
    return tick(db, {force: s.id});
  });
  app.put('/api/v1/settings/scheduler', async (req: any) => {
    admin(req);
    const enabled = req.body?.enabled === true;
    await db.query("INSERT INTO settings(key,value) VALUES('scheduler',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [{enabled}]);
    await audit(db, 'admin', 'scheduler.' + (enabled ? 'enable' : 'disable'), null);
    return {enabled};
  });
  app.get('/api/v1/breakers', async (req: any) => {
    admin(req);
    return (await db.query('SELECT key,state,failures,opened_at,next_probe_at,last_error,updated_at FROM circuit_breakers ORDER BY key')).rows;
  });
  const scope = (q: any) => ({projectName: q?.project ? String(q.project) : undefined, standardDays: q?.days !== undefined && q?.days !== null ? Math.max(0, Number(q.days)) : undefined, scheduledOnly: q?.scheduledOnly === true || q?.scheduledOnly === 'true'});
  app.get('/api/v1/retention/plan', async (req: any) => {
    admin(req);
    const plan = await retentionPlan(db, scope(req.query));
    return {...plan, items: plan.items.slice(0, 200)};
  });
  app.post('/api/v1/retention/run', async (req: any) => {
    admin(req);
    return retentionRun(db, s3, bucket, scope(req.body));
  });

  const projectId = async (name: string) => {
    const p = (await db.query('SELECT id FROM projects WHERE name=$1', [name])).rows[0];
    if (!p) throw Object.assign(Error('Unknown project'), {statusCode: 404});
    return p.id as string;
  };
  /** Latest probe status per location × device profile (last 7 days), with the screenshot of that run when one exists. */
  app.get('/api/v1/projects/:name/matrix', async (req: any) => {
    admin(req);
    const id = await projectId(req.params.name);
    const surface = ['web', 'flutter', 'android', 'api'].includes(req.query?.surface) ? req.query.surface : 'web';
    const cells = (await db.query(`WITH latest AS (
        SELECT DISTINCT ON (a.probe_key) a.status, a.job_id, a.details->'probe' AS probe, a.recorded_at FROM job_assertions a JOIN jobs j ON j.id=a.job_id
        WHERE j.project_id=$1 AND a.recorded_at > now() - interval '7 days' AND a.details->'probe'->>'surface'=$2 AND a.details->'probe'->>'deviceProfile' <> 'any'
        ORDER BY a.probe_key, a.recorded_at DESC)
      SELECT probe->>'location' AS location, probe->>'deviceProfile' AS profile, count(*) FILTER (WHERE status='failed')::int AS failed,
        count(*) FILTER (WHERE status='passed')::int AS passed, count(*) FILTER (WHERE status='blocked')::int AS blocked,
        COALESCE(array_agg(DISTINCT probe->>'defectClass') FILTER (WHERE status='failed'), '{}') AS classes, max(recorded_at) AS at, (array_agg(job_id ORDER BY recorded_at DESC))[1] AS job_id
      FROM latest GROUP BY 1,2 ORDER BY 1,2`, [id, surface])).rows;
    const jobs = [...new Set(cells.map(c => c.job_id))];
    const shots = jobs.length ? (await db.query("SELECT id,job_id,name FROM artifacts WHERE job_id=ANY($1::uuid[]) AND status='available' AND (name LIKE 'shot-%' OR name LIKE 'ux-%')", [jobs])).rows : [];
    const byKey = new Map(shots.map(a => [a.job_id + '/' + a.name, a.id]));
    return {surface, locations: [...new Set(cells.map(c => c.location))], profiles: [...new Set(cells.map(c => c.profile))].sort(),
      cells: cells.map(c => ({...c, screenshotId: byKey.get(c.job_id + '/' + shotName(c.profile, c.location)) ?? null}))};
  });
  app.get('/api/v1/projects/:name/coverage', async (req: any) => {
    adminOrDeveloper(req);
    const id = await projectId(req.params.name);
    return (await db.query(`SELECT surface, location, count(DISTINCT device_profile)::int AS profiles, sum(visit_count)::int AS visits, max(last_visited_at) AS last_visited, bool_or(discovered_by='explorer') AS explorer
      FROM screen_coverage WHERE project_id=$1 GROUP BY surface, location ORDER BY surface, max(last_visited_at)`, [id])).rows;
  });
}
